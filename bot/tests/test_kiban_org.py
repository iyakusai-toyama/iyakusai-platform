# -*- coding: utf-8 -*-
"""kiban が統合アプリから部局の表を取る(GET /v1/bot/org・2026-12-10)ことの試験。合成データのみ・discord 不要。"""

from __future__ import annotations

import hashlib
import hmac
import http.server
import json
import logging
import os
import shutil
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from iyakusai_bot import kiban as K  # noqa: E402
from iyakusai_bot import org_departments as O  # noqa: E402
from test_org_departments import BUILTIN_ITEMS, RETIRED_ROWS, response  # noqa: E402

KEY = bytes(range(1, 33))
NOW = datetime(2026, 12, 10, 1, 0, tzinfo=timezone.utc)


class SigningTests(unittest.TestCase):
    def test_get_with_an_empty_body(self):
        h = K.signed_headers(KEY, b"", path="/v1/bot/org", now_ms=1765000000000, nonce="n" * 24, method="GET")
        canonical = "\n".join(["svc-auth/v1", "iyakusai-bot-datasource", "GET", "/v1/bot/org", "1765000000000",
                               "n" * 24, "", hashlib.sha256(b"").hexdigest()])
        self.assertEqual(h["X-Svc-Signature"], hmac.new(KEY, canonical.encode(), hashlib.sha256).hexdigest())

    def test_matches_the_contract_vector(self):
        # docs/contracts/bot-datasource.md §6 の照合用の固定値(アプリの試験 app/tests/api/bot-org.test.ts と同じ)
        h = K.signed_headers(bytes(range(1, 33)), b"", path=K.ORG_PATH, now_ms=1760000000000, nonce="n" * 24,
                             method="GET")
        self.assertEqual(h["X-Svc-Signature"], "41735d8124d62a4e5987f170ca714be34f2c77ff2c3b4f136e9ab98c66870f0a")

    def test_the_default_is_still_post(self):
        body = b'{"sources":["rental"]}'
        self.assertEqual(K.signed_headers(KEY, body, now_ms=1, nonce="n" * 24),
                         K.signed_headers(KEY, body, now_ms=1, nonce="n" * 24, method="POST"))


class _OrgHandler(http.server.BaseHTTPRequestHandler):
    """アプリ役。署名をこちらで独立に検算する(kiban の関数は使わない)。"""
    seen: list = []
    mode = "ok"

    def do_GET(self):  # noqa: N802
        h = {k.lower(): v for k, v in self.headers.items()}
        canonical = "\n".join(["svc-auth/v1", h.get("x-svc-client", ""), "GET", self.path, h.get("x-svc-timestamp", ""),
                               h.get("x-svc-nonce", ""), "", hashlib.sha256(b"").hexdigest()])
        good = hmac.compare_digest(hmac.new(KEY, canonical.encode(), hashlib.sha256).hexdigest(),
                                   h.get("x-svc-signature", ""))
        self.seen.append((self.path, good, h.get("content-length"), h.get("content-type")))
        if self.mode == "redirect":
            self.send_response(308)
            self.send_header("Location", "http://127.0.0.1:1/elsewhere")
            self.end_headers()
            return
        if self.mode == "404" or not good:
            self.send_response(404 if self.mode == "404" else 401)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        out = json.dumps(response(retired=RETIRED_ROWS), ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *args):
        pass


class FetchOrgTests(unittest.TestCase):
    def setUp(self):
        _OrgHandler.seen, _OrgHandler.mode = [], "ok"
        self.server = http.server.HTTPServer(("127.0.0.1", 0), _OrgHandler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        port = self.server.server_address[1]
        self.settings = K.KibanSettings(enabled=True, app_url=f"http://127.0.0.1:{port}",
                                        key_file=Path("/unused"), sources=("rental", "mailbox"), timeout_sec=5)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_signed_get_without_a_body(self):
        data = K.fetch_org(self.settings, KEY)
        self.assertEqual(O.parse(data)[0], dict(BUILTIN_ITEMS))
        self.assertEqual(_OrgHandler.seen, [("/v1/bot/org", True, None, None)])

    def test_404_means_the_app_does_not_offer_it(self):
        _OrgHandler.mode = "404"
        self.assertIsNone(K.fetch_org(self.settings, KEY))

    def test_wrong_key_and_redirect_are_errors(self):
        with self.assertRaisesRegex(K.KibanFetchError, "署名が拒否"):
            K.fetch_org(self.settings, bytes(range(2, 34)))
        _OrgHandler.mode = "redirect"
        with self.assertRaises(K.KibanFetchError):
            K.fetch_org(self.settings, KEY)


class SyncOrgTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="kiban-org-test-"))
        self.org = self.dir / "conf" / O.SNAPSHOT_NAME
        self.settings = K.KibanSettings(enabled=True, tasks=True, app_url="https://app.example.invalid",
                                        key_file=Path("/unused"), sources=K.APP_SOURCES)
        self.org_answer = response()
        self.org_calls = 0
        # 「今動いている表」は組み込みの 10 件に固定する(試験を流す機械に写しがあっても結果を変えない)
        for name, value in (("DEPARTMENTS", dict(BUILTIN_ITEMS)), ("RETIRED_DEPARTMENTS", {})):
            patcher = mock.patch.object(K, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def fetch(self, settings, key):
        return {"version": 1, "generatedAt": "2026-12-10T00:59:30.000Z", "rental": None, "mailbox": None}

    def fetch_org(self, settings, key):
        self.assertEqual(key, KEY)
        self.org_calls += 1
        if isinstance(self.org_answer, Exception):
            raise self.org_answer
        return self.org_answer

    def sync(self, **over):
        args = dict(list_tasks=lambda: [], names=lambda: {}, key=KEY, fetch=self.fetch,
                    org_path=self.org, fetch_org=self.fetch_org)
        args.update(over)
        return K.KibanSync(self.settings, self.dir / "mirror", **args)

    def test_writes_the_snapshot_and_logs_only_on_change(self):
        s = self.sync()
        self.org_answer = response(retired=RETIRED_ROWS)
        with self.assertLogs("iyakusai.kiban", logging.INFO) as logs:
            self.assertEqual(s.run_once(NOW), {"tasks": "成功", "rental": "未設定", "mailbox": "未設定"})
        self.assertEqual(s.org_status, "成功")
        self.assertEqual(O.load_departments(self.org)[1], {k: (n, p) for k, n, p in RETIRED_ROWS})
        changed = [r.getMessage() for r in logs.records if "部局の表" in r.getMessage()]
        self.assertEqual(len(changed), 1)
        self.assertIn("部局の表が変わりました(使用中 10 件・廃止 6 件)", changed[0])
        self.assertIn("次の起動から効きます", changed[0])
        if os.name != "nt":
            self.assertEqual(self.org.stat().st_mode & 0o777, 0o600)
        # 同じ表(generatedAt だけ違う)なら書かず、ログも出さない
        self.org_answer = response(retired=RETIRED_ROWS, generated="2026-12-10T02:00:00Z")
        before = self.org.stat().st_mtime_ns
        with self.assertNoLogs("iyakusai.kiban", logging.INFO):
            s.run_once(NOW)
        self.assertEqual(self.org.stat().st_mtime_ns, before)
        # 廃止だった制作部を使い直した(前に受け取ったほかの廃止の部署も残っている)
        self.org_answer = response(active=BUILTIN_ITEMS + [("seisaku", ("制作部", None))],
                                   retired=[r for r in RETIRED_ROWS if r[0] != "seisaku"])
        with self.assertLogs("iyakusai.kiban", logging.INFO) as logs:
            s.run_once(NOW)
        self.assertIn("使用中に加わった: 制作部", logs.output[-1])

    def test_same_as_the_running_table(self):
        with self.assertLogs("iyakusai.kiban", logging.INFO) as logs:
            self.sync().run_once(NOW)
        self.assertIn("今動いている表と同じ", logs.output[-1])

    def test_404_does_nothing_quietly(self):
        self.org_answer = None
        s = self.sync()
        with self.assertNoLogs("iyakusai.kiban", logging.INFO):
            s.run_once(NOW)
        self.assertEqual(s.org_status, "未対応")
        self.assertFalse(self.org.exists())

    def test_a_rejected_table_keeps_the_snapshot_and_warns_once(self):
        s = self.sync()
        s.run_once(NOW)
        before = self.org.read_bytes()
        self.org_answer = {"version": 1, "departments": [{"key": "soumu", "name": "総務部", "parent": None,
                                                           "order": 0, "retired": False}]}
        with self.assertLogs("iyakusai.kiban", logging.WARNING) as logs:
            s.run_once(NOW)
        self.assertEqual(s.org_status, "断った")
        self.assertIn("部局の表を受け取れません(役員会(yakuin)が無い)。写しは変えません", logs.output[0])
        with self.assertNoLogs("iyakusai.kiban", logging.WARNING):
            s.run_once(NOW)                                    # 同じ理由は毎回は出さない
        self.assertEqual(self.org.read_bytes(), before)

    def test_a_table_that_drops_a_known_key_is_refused(self):
        # 空の割り振りだとアプリは役員会だけを返す。受け取ると既存のタグが一度に表から消えるので断る。
        s = self.sync()
        s.run_once(NOW)
        before = self.org.read_bytes()
        self.org_answer = {"version": 1, "departments": [{"key": "yakuin", "name": "役員会", "parent": None,
                                                           "order": 0, "retired": False}]}
        with self.assertLogs("iyakusai.kiban", logging.WARNING) as logs:
            s.run_once(NOW)
        self.assertEqual(s.org_status, "断った")
        self.assertIn("前の表にあった部局が無い: gaimu・kaijo・kaikei", logs.output[0])
        self.assertEqual(self.org.read_bytes(), before)
        # 廃止に回すのは受け取る(キーは残っている)
        self.org_answer = response(active=BUILTIN_ITEMS[:4], retired=[(k, n, p) for k, (n, p) in BUILTIN_ITEMS[4:]])
        s.run_once(NOW)
        self.assertEqual(s.org_status, "成功")
        # 一度受け取ったキー(前の写しにあるもの)も、あとで消えたら断る
        self.org_answer = response(active=BUILTIN_ITEMS + [("seisaku", ("制作部", None))])
        s.run_once(NOW)
        self.org_answer = response()
        s.run_once(NOW)
        self.assertEqual(s.org_status, "断った")

    def test_failures_do_not_stop_the_other_mirrors(self):
        for error in (K.KibanFetchError("接続できない(URLError)"), RuntimeError("synthetic")):
            with self.subTest(type(error).__name__):
                self.org_answer = error
                s = self.sync()
                with self.assertLogs("iyakusai.kiban", logging.WARNING):
                    self.assertEqual(s.run_once(NOW)["tasks"], "成功")
                self.assertEqual(s.org_status, "失敗")
                self.assertTrue((self.dir / "mirror" / "kiban" / "_status.md").is_file())

    def test_not_fetched_without_a_path_or_app_link(self):
        K.KibanSync(self.settings, self.dir / "mirror", list_tasks=lambda: [], names=lambda: {}, key=KEY,
                    fetch=self.fetch, fetch_org=self.fetch_org).run_once(NOW)          # org_path なし(既定)
        self.sync(key=None).run_once(NOW)                                               # 鍵なし
        tasks_only = K.KibanSettings(enabled=True, tasks=True)
        K.KibanSync(tasks_only, self.dir / "mirror", list_tasks=lambda: [], names=lambda: {}, key=KEY,
                    fetch=self.fetch, org_path=self.org, fetch_org=self.fetch_org).run_once(NOW)   # app_url なし
        self.assertEqual(self.org_calls, 0)
        self.assertFalse(self.org.exists())


if __name__ == "__main__":
    unittest.main()
