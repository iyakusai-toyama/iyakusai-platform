# -*- coding: utf-8 -*-
"""統合アプリの「AI の使用量」に渡すまとめ(usage_log.usage_snapshot)と、Bot の外の処理の記帳。合成データだけを使う。"""
import asyncio
import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from iyakusai_bot import usage_log as U  # noqa: E402
from iyakusai_bot.assistant_cog import Assistant  # noqa: E402

NOW = datetime(2027, 1, 1, 12, 0, tzinfo=U.JST)
ANSWER = {"usage": {"input_tokens": 10, "cache_creation_input_tokens": 200, "cache_read_input_tokens": 3000,
                    "output_tokens": 40}, "total_cost_usd": 0.0123456789, "duration_ms": 900}


class UsageCase(unittest.TestCase):
    def setUp(self):
        base = tempfile.TemporaryDirectory()
        self.addCleanup(base.cleanup)
        self.data, self.shared = Path(base.name, "data"), Path(base.name, "ai-usage")
        self.data.mkdir()
        self.own = U.UsageLog(self.data)

    def write(self, path: Path, *entries) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join((e if isinstance(e, str) else json.dumps(e, ensure_ascii=False)) + "\n" for e in entries),
                        encoding="utf-8")


class SnapshotTests(UsageCase):
    def test_calls_are_grouped_by_day_use_and_model_without_names(self):
        doc = {"command": "/doc", "user": "合成 花子", "model": "m1", "in": 1, "cache_w": 2, "cache_r": 3, "out": 4, "cost_usd": 0.5}
        self.write(self.own.path, {"ts": "2026-12-31T23:59:00+09:00", **doc}, {"ts": "2026-12-31T15:30:00+00:00", **doc},
                   {"ts": "2027-01-01T01:00:00+09:00", **doc}, {"ts": "2027-01-01T02:00:00+09:00", **doc, "model": "m2"})
        self.write(self.shared / "screening.jsonl", {"ts": "2027-01-01T03:00:00+09:00", "command": "screening", "model": "m1", "out": 7})
        snapshot = U.usage_snapshot(self.own, self.shared, 150.0, NOW)
        self.assertEqual([(r["date"], r["use"], r["model"], r["calls"], r["tokensIn"], r["tokensOut"], r["usd"]) for r in snapshot["rows"]],
                         [("2026-12-31", "/doc", "m1", 1, 6, 4, 0.5), ("2027-01-01", "/doc", "m1", 2, 12, 8, 1.0),
                          ("2027-01-01", "/doc", "m2", 1, 6, 4, 0.5), ("2027-01-01", "screening", "m1", 1, 0, 7, 0)])
        self.assertEqual(snapshot["sources"], {"bot": "2026-12-31", "screening": "2027-01-01", "minutes": None, "catalog": None})
        self.assertEqual((snapshot["updatedAt"], snapshot["usdJpy"]), ("2027-01-01T12:00:00+09:00", 150.0))
        self.assertNotIn("花子", json.dumps(snapshot, ensure_ascii=False))

    def test_only_the_last_ninety_days_but_the_start_of_the_record_is_kept(self):
        self.write(self.own.path, {"ts": "2026-07-13T09:00:00+09:00", "command": "/ask"},
                   {"ts": "2026-10-03T23:59:00+09:00", "command": "/ask"}, {"ts": "2026-10-04T00:00:00+09:00", "command": "/ask"})
        snapshot = U.usage_snapshot(self.own, self.shared, 160.0, NOW)
        self.assertEqual([r["date"] for r in snapshot["rows"]], ["2026-10-04"])
        self.assertEqual(snapshot["sources"]["bot"], "2026-07-13")

    def test_broken_lines_do_not_stop_it(self):
        self.write(self.own.path, "{こわれた", "3", {"command": "/ask"},
                   {"ts": "2027-01-01T01:00:00", "in": None, "out": "多い", "cost_usd": -1})
        self.assertEqual(U.usage_snapshot(self.own, self.shared, 160.0, NOW)["rows"],
                         [{"date": "2027-01-01", "use": "?", "model": "?", "calls": 1, "tokensIn": 0, "tokensOut": 0, "usd": 0.0}])

    def test_an_unmounted_drive_is_an_error_not_an_empty_answer(self):
        with self.assertRaises(OSError):
            U.usage_snapshot(U.UsageLog(self.data / "外れた"), self.shared, 160.0, NOW)

    def test_a_cli_answer_becomes_one_line_of_the_same_shape(self):
        path = self.shared / "screening.jsonl"
        U.record_cli_call(path, "screening", "m1", ANSWER)
        U.record_cli_call(path, "screening", "m1", {"is_error": True, "usage": {"input_tokens": 0}, "total_cost_usd": 0})
        entry, = (json.loads(line) for line in path.read_text(encoding="utf-8").splitlines())
        self.assertIsNotNone(datetime.fromisoformat(entry.pop("ts")).tzinfo)
        self.assertEqual(entry, {"command": "screening", "model": "m1", "in": 10, "cache_w": 200, "cache_r": 3000, "out": 40,
                                 "cost_usd": 0.012346, "dur_ms": 900})

    def test_a_record_that_cannot_be_written_stops_nothing(self):
        self.shared.write_text("フォルダではない", encoding="utf-8")
        with self.assertLogs("iyakusai.usage", "WARNING"):
            U.record_cli_call(self.shared / "screening.jsonl", "screening", "m1", ANSWER)


class CopyTests(UsageCase):
    """Bot が連携口に渡す写し。"""

    def copy(self, data_dir: Path) -> None:
        cog = SimpleNamespace(store=self.store, bot=SimpleNamespace(
            cfg=SimpleNamespace(data_dir=data_dir, ai_usage_dir=self.shared, ai_usd_jpy=160.0)))
        asyncio.run(Assistant.ai_usage.coro(cog))

    def setUp(self):
        super().setUp()
        self.meta = {}
        self.store = SimpleNamespace(set_meta=self.meta.__setitem__)

    def test_the_copy_is_kept_when_the_drive_is_away(self):
        self.write(self.own.path, {"ts": datetime.now(U.JST).isoformat(), "command": "/ask", "out": 5})
        self.copy(self.data)
        kept = self.meta["ai_usage"]
        self.assertEqual(json.loads(kept)["rows"][0]["tokensOut"], 5)
        with self.assertLogs("iyakusai.assistant", "WARNING"):
            self.copy(self.data / "外れた")
        self.assertEqual(self.meta["ai_usage"], kept)


class ScreeningRecordTests(unittest.TestCase):
    def setUp(self):
        try:
            from iyakusai_bot import screening_run
        except ImportError:
            self.skipTest("fcntl が無い(Windows)。本番と CI は Linux")
        self.run_module = screening_run

    def ask(self, conf: dict, answer: dict) -> str:
        done = SimpleNamespace(returncode=0, stdout=json.dumps(answer).encode("utf-8"), stderr=b"")
        with mock.patch.object(self.run_module.shutil, "which", return_value="claude"), \
                mock.patch.object(self.run_module.subprocess, "run", return_value=done):
            return self.run_module.ask_claude("本文", conf)

    def test_the_call_is_recorded_where_the_setting_says(self):
        answer = {"result": "{}", **ANSWER, "modelUsage": {"small": {"outputTokens": 1}, "large": {"outputTokens": 39}}}
        with tempfile.TemporaryDirectory() as base:
            path = Path(base, "ai-usage", "screening.jsonl")
            self.assertEqual(self.ask({}, answer), "{}")
            self.assertFalse(path.exists())
            self.ask({"usage_file": str(path)}, answer)
            entry = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual((entry["command"], entry["model"], entry["out"]), ("screening", "large", 40))


if __name__ == "__main__":
    unittest.main()
