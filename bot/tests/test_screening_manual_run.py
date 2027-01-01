# -*- coding: utf-8 -*-
"""タスク候補の抽出を手で始める(2026-12-07 委員長「トリガーを自動ではなく手動に」)の試験。

- screening_store.run_status: 依頼・抽出中・始まらない・途中で止まった・続きの数の判定(Bot と連携口が共有する規則)
- ScreeningStore.skip_run / latest_run
- screening_run: 次の回に回る新着の数(backlog)と、ロックが空かないときの見送りの記録(fcntl を使うので Linux だけ)
"""

from __future__ import annotations

import json
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

from iyakusai_bot import screening_store as S  # noqa: E402
from iyakusai_bot.screening_logic import Message  # noqa: E402

try:
    import fcntl  # noqa: F401
    from iyakusai_bot import screening_run as R  # noqa: E402
except ImportError:   # Windows(本番と CI は Linux)
    R = None

NOW = datetime(2026, 12, 7, 10, 0, tzinfo=timezone.utc)


def iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def run_row(started: datetime, status: str = "ok", finished: datetime | None = None, **counts) -> dict:
    base = {"id": 1, "startedAt": iso(started), "finishedAt": iso(finished) if finished else None, "status": status,
            "messages": 0, "candidates": 0, "auto": 0, "review": 0}
    base.update(counts)
    return base


class RunStatusTests(unittest.TestCase):
    def test_nothing_yet_is_idle(self):
        self.assertEqual(S.run_status(None, None, None, NOW),
                         {"state": "idle", "requestedAt": None, "requestedBy": None, "lastRun": None, "backlog": 0})

    def test_finished_run_is_idle_with_counts_and_backlog(self):
        latest = run_row(NOW - timedelta(hours=1), finished=NOW - timedelta(minutes=58), messages=12, candidates=3,
                         auto=1, review=1)
        status = S.run_status(latest, None, {"messages": 40, "at": iso(NOW)}, NOW)
        self.assertEqual(status["state"], "idle")
        self.assertEqual(status["lastRun"]["status"], "ok")
        self.assertEqual((status["lastRun"]["messages"], status["lastRun"]["candidates"],
                          status["lastRun"]["auto"], status["lastRun"]["review"]), (12, 3, 1, 1))
        self.assertEqual(status["backlog"], 40)

    def test_fresh_running_row_is_running(self):
        status = S.run_status(run_row(NOW - timedelta(minutes=5), "running"), None, None, NOW)
        self.assertEqual((status["state"], status["lastRun"]["status"]), ("running", "running"))

    def test_old_running_row_is_abandoned_and_idle(self):
        status = S.run_status(run_row(NOW - timedelta(minutes=S.RUNNING_STALE_MIN + 1), "running"), None, None, NOW)
        self.assertEqual((status["state"], status["lastRun"]["status"]), ("idle", "abandoned"))

    def test_request_newer_than_the_last_run_waits_then_stalls(self):
        latest = run_row(NOW - timedelta(hours=2), finished=NOW - timedelta(hours=2))
        request = {"at": iso(NOW - timedelta(minutes=3)), "byName": "テスト委員"}
        status = S.run_status(latest, request, None, NOW)
        self.assertEqual((status["state"], status["requestedBy"], status["requestedAt"]),
                         ("requested", "テスト委員", request["at"]))
        late = {"at": iso(NOW - timedelta(minutes=S.REQUEST_START_MIN + 1)), "byName": "テスト委員"}
        self.assertEqual(S.run_status(latest, late, None, NOW)["state"], "stalled")
        # まだ一度も走っていなくても同じ
        self.assertEqual(S.run_status(None, request, None, NOW)["state"], "requested")

    def test_run_that_started_after_the_request_answers_it(self):
        request = {"at": iso(NOW - timedelta(minutes=10)), "byName": "テスト委員"}
        latest = run_row(NOW - timedelta(minutes=9), finished=NOW - timedelta(minutes=8), messages=2)
        self.assertEqual(S.run_status(latest, request, None, NOW)["state"], "idle")
        skipped = run_row(NOW - timedelta(minutes=4), "skipped", finished=NOW - timedelta(minutes=4))
        status = S.run_status(skipped, request, None, NOW)
        self.assertEqual((status["state"], status["lastRun"]["status"]), ("idle", "skipped"))

    def test_running_wins_over_a_newer_request(self):
        latest = run_row(NOW - timedelta(minutes=2), "running")
        request = {"at": iso(NOW - timedelta(minutes=1)), "byName": "テスト委員"}
        self.assertEqual(S.run_status(latest, request, None, NOW)["state"], "running")

    def test_odd_values_are_read_safely(self):
        status = S.run_status(run_row(NOW, messages=-3, candidates="2"), {"at": "あした", "byName": 7},
                              {"messages": True}, NOW)
        self.assertEqual((status["lastRun"]["messages"], status["lastRun"]["candidates"]), (0, 0))
        self.assertEqual((status["state"], status["requestedAt"], status["requestedBy"], status["backlog"]),
                         ("idle", None, None, 0))
        long_name = S.run_status(None, {"at": iso(NOW), "byName": "あ" * 80}, None, NOW)["requestedBy"]
        self.assertEqual(len(long_name), 40)


class StoreRunTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="screening-run-"))
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.store = S.ScreeningStore.open(self.dir / "candidates.sqlite3")

    def test_latest_run_and_skip(self):
        self.assertIsNone(self.store.latest_run())
        run = self.store.start_run()
        self.store.finish_run(run, "ok", messages=4, candidates=1, review=1)
        latest = self.store.latest_run()
        self.assertEqual((latest["status"], latest["messages"], latest["review"]), ("ok", 4, 1))
        self.store.skip_run("前の処理が続いていたため見送り")
        skipped = self.store.latest_run()
        self.assertEqual(skipped["status"], "skipped")
        self.assertEqual(skipped["startedAt"], skipped["finishedAt"])

    def test_run_status_reads_the_meta(self):
        self.store.set_meta(S.RUN_REQUEST_META, {"at": iso(datetime.now(timezone.utc)), "byName": "テスト委員"})
        self.store.set_meta(S.BACKLOG_META, {"messages": 5, "at": iso(datetime.now(timezone.utc))})
        status = self.store.run_status()
        self.assertEqual((status["state"], status["requestedBy"], status["backlog"]), ("requested", "テスト委員", 5))


def message(i: int, *, context: bool = False) -> Message:
    return Message(ref="", kind="discord", source="#企画課", trusted=True,
                   ts=NOW - timedelta(minutes=60 - i), author="委員", text="あ" * 100,
                   link=f"https://discord.com/channels/1/2/{i}", file_key="企画課.jsonl", context=context)


@unittest.skipIf(R is None, "fcntl が無い(Windows)。本番と CI は Linux")
class ScreeningRunTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="screening-run-"))
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        (self.dir / "raw").mkdir()
        self.cfg = {
            "guild_id": "1000000000000000000", "discord_raw_dir": str(self.dir / "raw"),
            "task_db": str(self.dir / "tasks.sqlite3"), "store_path": str(self.dir / "state" / "candidates.sqlite3"),
            "routes": [{"key": "naimu", "label": "内務部", "channel_id": "1000000000000000010"}],
            # 1 件で上限になる大きさ(1 件は必ず入り、2 件目から次の回に回る)
            "limits": {"max_prompt_chars": 200},
        }
        self.config_path = self.dir / "config.json"
        self.config_path.write_text(json.dumps(self.cfg, ensure_ascii=False), encoding="utf-8")

    def store(self):
        return S.ScreeningStore.open(Path(self.cfg["store_path"]))

    def run_once(self, messages, answer='{"candidates": []}'):
        with mock.patch.object(R, "read_discord", return_value=messages), \
                mock.patch.object(R, "existing_tasks", return_value=[]), \
                mock.patch.object(R, "ask_claude", return_value=answer):
            return R.run(self.cfg, dry_run=False, lookback_hours=None, print_prompt=False)

    def test_backlog_counts_new_messages_left_for_the_next_run(self):
        self.assertEqual(self.run_once([message(1), message(2), message(3)]), 0)
        store = self.store()
        self.assertEqual(store.get_meta(S.BACKLOG_META)["messages"], 2)
        latest = store.latest_run()
        self.assertEqual((latest["status"], latest["messages"]), ("ok", 1))
        self.assertEqual(store.run_status()["backlog"], 2)

    def test_every_candidate_of_a_run_waits_for_approval_whatever_the_old_settings_say(self):
        self.cfg["limits"] = {"max_prompt_chars": 200, "max_candidates_per_run": 15}
        answer = json.dumps({"candidates": [
            {"title": f"合成の仕事その{n}をする", "tags": ["naimu"], "refs": ["D1"], "confidence": "high", "quote": "あ" * 20}
            for n in range(20)]}, ensure_ascii=False)
        with mock.patch("iyakusai_bot.screening_logic.DUP_THRESHOLD", 1.1):   # ここで見るのは数だけ(題の近さは別の試験)
            self.assertEqual(self.run_once([message(1)], answer), 0)
        latest = self.store().latest_run()
        self.assertEqual((latest["candidates"], latest["review"]), (20, 20))

    def test_no_new_messages_clears_the_backlog(self):
        self.run_once([message(1), message(2)])
        self.assertEqual(self.store().get_meta(S.BACKLOG_META)["messages"], 1)
        self.run_once([])
        self.assertEqual(self.store().get_meta(S.BACKLOG_META)["messages"], 0)

    def test_ai_failure_keeps_every_new_message_in_the_backlog(self):
        with mock.patch.object(R, "read_discord", return_value=[message(1), message(2)]), \
                mock.patch.object(R, "existing_tasks", return_value=[]), \
                mock.patch.object(R, "ask_claude", side_effect=RuntimeError("AI が止まった")):
            self.assertEqual(R.run(self.cfg, dry_run=False, lookback_hours=None, print_prompt=False), 2)
        store = self.store()
        self.assertEqual(store.latest_run()["status"], "error")
        self.assertEqual(store.get_meta(S.BACKLOG_META)["messages"], 2)

    def test_a_returned_candidate_is_corrected_by_looking_things_up(self):
        mirror = self.dir / "mirror"
        mirror.mkdir()
        calls = []

        def ask(prompt, conf, **options):
            calls.append((prompt, options))
            if options.get("mirror") and fail:
                raise RuntimeError("ターン上限")
            return '{"revisions": []}'

        with mock.patch.object(R, "ask_claude", side_effect=ask):
            fail = False
            R.ask_about_returns("直して", self.cfg)                                         # 設定に無ければ、これまでどおり
            R.ask_about_returns("直して", {**self.cfg, "mirror_dir": str(mirror)})            # まだ写しが無い
            (mirror / "CLAUDE.md").write_text("掟", encoding="utf-8")
            R.ask_about_returns("直して", {**self.cfg, "mirror_dir": str(mirror)})
            fail = True
            with self.assertLogs("iyakusai.screening", level="WARNING"):
                R.ask_about_returns("直して", {**self.cfg, "mirror_dir": str(mirror)})
        self.assertEqual([p == "直して" for p, _ in calls], [True, True, False, False, True])
        self.assertEqual([o.get("mirror") for _, o in calls], [None, None, mirror, mirror, None])
        self.assertTrue(calls[2][0].endswith("直して"))
        self.assertIn("# 調べるとよいこと", calls[2][0])
        self.assertLessEqual(calls[2][1]["timeout"] + R.ONESHOT_RESERVE_SEC, 900)

    def test_busy_lock_is_recorded_as_skipped(self):
        lock_path = Path(self.cfg["store_path"]).with_suffix(".lock")
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        with open(lock_path, "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with mock.patch.object(R, "RUN_LOCK_WAIT_SEC", 0):
                self.assertEqual(R.main(["--config", str(self.config_path)]), 0)
        self.assertEqual(self.store().latest_run()["status"], "skipped")

    def test_busy_lock_for_dry_run_leaves_no_record(self):
        lock_path = Path(self.cfg["store_path"]).with_suffix(".lock")
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        with open(lock_path, "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with mock.patch.object(R, "RUN_LOCK_WAIT_SEC", 0):
                self.assertEqual(R.main(["--config", str(self.config_path), "--dry-run"]), 0)
        self.assertIsNone(self.store().latest_run())


if __name__ == "__main__":
    unittest.main()
