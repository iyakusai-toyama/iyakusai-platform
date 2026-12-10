# -*- coding: utf-8 -*-
"""Claude の健康の記録(ai_health・2026-12-11)の試験。合成データのみ・discord 不要。"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from iyakusai_bot import ai_health as H  # noqa: E402
from iyakusai_bot.ai_provider import AIError, AIResult, ClaudeCLIProvider  # noqa: E402

T0 = datetime(2026, 12, 11, 1, 0, tzinfo=timezone.utc)


def err(message: str = "AI実行エラー: x", kind: str = "other", raw: str = "") -> AIError:
    return AIError(message, kind=kind, raw=raw)


def parsed(raw: str, err_txt: str = "", returncode: int = 0) -> AIError:
    """CLI の出力から、Bot が実際に作る AIError(ClaudeCLIProvider._parse_output と同じ経路)。"""
    try:
        ClaudeCLIProvider._parse_output(raw, err_txt, returncode, "sonnet")
    except AIError as e:
        return e
    raise AssertionError("失敗にならなかった")


class ClassifyTests(unittest.TestCase):
    def test_401_and_403_are_auth(self):
        for status in (401, 403):
            raw = json.dumps({"type": "result", "subtype": "success", "is_error": True, "api_error_status": status, "result": "x"})
            self.assertEqual(H.classify(parsed(raw)), "auth")

    def test_auth_words_of_a_failure_are_auth(self):
        raw = json.dumps({"type": "result", "subtype": "success", "is_error": True, "result": "OAuth token has expired. Please obtain a new token."})
        self.assertEqual(H.classify(parsed(raw)), "auth")
        # 出力が無く、stderr だけに理由がある異常終了
        self.assertEqual(H.classify(parsed("", "Invalid API key · Please run /login", returncode=1)), "auth")

    def test_words_in_an_answer_are_not_auth(self):
        # 失敗と書かれていない結果の本文や、stream の途中の発言に認証の語があっても認証切れにしない
        raw = json.dumps({"type": "result", "subtype": "error_during_execution", "is_error": False,
                          "result": "unauthorized access の手順と OAuth token has expired の説明は…"})
        self.assertEqual(H.classify(parsed(raw)), "other")
        tail = "\n".join([json.dumps({"type": "assistant", "text": "資料: Invalid API key · Please run /login の対処"}),
                          json.dumps({"type": "user", "text": "unauthorized"})])
        self.assertEqual(H.classify(parsed(tail, returncode=1)), "other")
        self.assertEqual(H.classify(err("AI実行エラー: 認証コードの説明が長すぎる")), "other")

    def test_other_kinds(self):
        limit = json.dumps({"type": "result", "subtype": "success", "is_error": True, "api_error_status": 429, "result": "usage limit reached"})
        self.assertEqual(H.classify(parsed(limit)), "limit")
        self.assertEqual(H.classify(err("AI応答がタイムアウト(60秒)", kind="unknown")), "timeout")
        self.assertIsNone(H.classify(err(kind="busy")))
        self.assertIsNone(H.classify(err(kind="max_turns")))
        self.assertEqual(H.classify(err("CLI 起動失敗: x", kind="unknown")), "other")


class RecordTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="ai-health-"))
        self.path = self.dir / H.HEALTH_NAME

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_nothing_recorded_is_none(self):
        self.assertIsNone(H.report(self.path))

    def test_counts_failures_since_the_last_answer(self):
        H.record_ok(T0, self.path)
        H.record_failure(err(kind="limit"), T0 + timedelta(minutes=1), self.path)
        self.assertEqual(H.report(self.path)["failures"], 0)   # 枠切れは数えない
        H.record_failure(err(raw=json.dumps({"is_error": True, "api_error_status": 401})), T0 + timedelta(minutes=2), self.path)
        H.record_failure(err(), T0 + timedelta(minutes=3), self.path)
        r = H.report(self.path)
        self.assertEqual(r, {"lastOkAt": "2026-12-11T01:00:00Z", "lastFailure": {"at": "2026-12-11T01:03:00Z", "kind": "other"},
                             "failingSince": "2026-12-11T01:02:00Z", "failures": 2})
        H.record_ok(T0 + timedelta(minutes=4), self.path)   # 失敗の後は 60 秒以内でも書く
        self.assertEqual(H.report(self.path)["failures"], 0)
        self.assertIsNone(H.report(self.path)["failingSince"])
        self.assertEqual(H.report(self.path)["lastOkAt"], "2026-12-11T01:04:00Z")

    def test_writes_an_answer_at_most_once_a_minute(self):
        H.record_ok(T0, self.path)
        H.record_ok(T0 + timedelta(seconds=30), self.path)
        self.assertEqual(H.report(self.path)["lastOkAt"], "2026-12-11T01:00:00Z")
        H.record_ok(T0 + timedelta(seconds=61), self.path)
        self.assertEqual(H.report(self.path)["lastOkAt"], "2026-12-11T01:01:01Z")

    def test_never_raises(self):
        blocked = self.dir / "a-file"
        blocked.write_text("x", encoding="utf-8")
        H.record_ok(T0, blocked / "ai-health.json")   # 親がファイル: 書けない
        H.record_failure(err(), T0, blocked / "ai-health.json")

    def test_lives_beside_the_configuration(self):
        with mock.patch.dict(os.environ, {"IYAKUSAI_CONFIG": str(self.dir / "conf" / "config.toml")}):
            self.assertEqual(H.health_path(), self.dir / "conf" / "ai-health.json")


class ProviderHookTests(unittest.TestCase):
    """ClaudeCLIProvider._exec を通る呼び出しが記録される(CLI は起動しない)。"""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="ai-health-exec-"))
        self.env = mock.patch.dict(os.environ, {"IYAKUSAI_CONFIG": str(self.dir / "config.toml")})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def run_exec(self, outcome):
        provider = ClaudeCLIProvider()

        async def fake_run(*args, **kwargs):
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        with mock.patch.object(provider, "_run", side_effect=fake_run):
            return asyncio.run(provider._exec(["claude"], "q", self.dir, 120, "sonnet"))

    def test_an_answer_and_a_failure_are_recorded(self):
        (self.dir / "config.toml").write_text("", encoding="utf-8")
        self.run_exec(AIResult(text="ok", model="sonnet"))
        self.assertIsNotNone(H.report()["lastOkAt"])
        with self.assertRaises(AIError):
            self.run_exec(err(raw=json.dumps({"is_error": True, "api_error_status": 401, "result": "x"})))
        self.assertEqual(H.report()["lastFailure"]["kind"], "auth")
        self.assertEqual(H.report()["failures"], 1)

    def test_writes_nothing_where_the_bot_has_no_configuration(self):
        # 試験や開発の機械: 設定ファイルが無ければ、本物の場所に書かない
        self.run_exec(AIResult(text="ok", model="sonnet"))
        with self.assertRaises(AIError):
            self.run_exec(err())
        self.assertFalse((self.dir / H.HEALTH_NAME).exists())

    def test_a_missing_or_broken_recorder_never_changes_the_call(self):
        (self.dir / "config.toml").write_text("", encoding="utf-8")
        with mock.patch.object(H, "record_ok", side_effect=RuntimeError("synthetic")), \
                mock.patch.object(H, "record_failure", side_effect=RuntimeError("synthetic")):
            self.assertEqual(self.run_exec(AIResult(text="ok", model="sonnet")).text, "ok")
            with self.assertRaises(AIError):
                self.run_exec(err())


if __name__ == "__main__":
    unittest.main()
