# -*- coding: utf-8 -*-
"""kiban の期限と見張り(POST /v1/bot/watch・2026-12-11)の試験。合成データのみ。cog の試験は discord.py が無ければ飛ばす。"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import http.server
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from iyakusai_bot import kiban as K  # noqa: E402

try:
    from iyakusai_bot.kiban_cog import KibanSyncCog
except ModuleNotFoundError:  # discord.py 未導入
    KibanSyncCog = None

KEY = bytes(range(1, 33))
BASE = {"enabled": True, "app_url": "http://127.0.0.1:1", "key_file": str(Path(tempfile.gettempdir()) / "synthetic-kiban.key"), "tasks": False}


class SettingsTests(unittest.TestCase):
    def test_the_channel_is_optional_and_off_by_default(self):
        self.assertIsNone(K.KibanSettings.from_mapping(BASE).watch_channel_id)
        self.assertEqual(K.KibanSettings.from_mapping({**BASE, "watch_channel_id": 1000000000000000003}).watch_channel_id,
                         1000000000000000003)

    def test_a_wrong_channel_stops_only_kiban(self):
        for bad in ("1000000000000000003", 0, -1, 2**63, True):
            with self.assertRaises(K.KibanConfigError):
                K.KibanSettings.from_mapping({**BASE, "watch_channel_id": bad})


class _WatchHandler(http.server.BaseHTTPRequestHandler):
    """アプリ役。署名をこちらで独立に検算する(kiban の関数は使わない)。"""
    seen: list = []
    mode = "ok"
    notices: list = []

    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        h = {k.lower(): v for k, v in self.headers.items()}
        canonical = "\n".join(["svc-auth/v1", h.get("x-svc-client", ""), "POST", self.path, h.get("x-svc-timestamp", ""),
                               h.get("x-svc-nonce", ""), "", hashlib.sha256(body).hexdigest()])
        good = hmac.compare_digest(hmac.new(KEY, canonical.encode(), hashlib.sha256).hexdigest(), h.get("x-svc-signature", ""))
        self.seen.append((self.path, good, json.loads(body)))
        if self.mode == "404" or not good:
            self.send_response(404 if self.mode == "404" else 401)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        out = json.dumps({"version": 1, "generatedAt": "2026-12-11T00:00:00.000Z", "notices": self.notices}, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *args):
        pass


class FetchTests(unittest.TestCase):
    def setUp(self):
        _WatchHandler.seen = []
        _WatchHandler.mode = "ok"
        _WatchHandler.notices = []
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _WatchHandler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.settings = K.KibanSettings.from_mapping({**BASE, "app_url": f"http://127.0.0.1:{self.server.server_address[1]}"})
        self.dir = Path(tempfile.mkdtemp(prefix="kiban-watch-"))
        self.env = mock.patch.dict(os.environ, {"IYAKUSAI_CONFIG": str(self.dir / "config.toml")})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.server.shutdown()
        self.server.server_close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def sync(self, key=KEY):
        return K.KibanSync(self.settings, self.dir / "mirror", list_tasks=None, names=dict, key=key)

    def test_reports_signed_and_keeps_only_well_formed_notices(self):
        _WatchHandler.notices = [
            {"id": "dl:ext:d-000000000001:2027-01-10:30", "level": "warn", "text": "【期限まで 30 日以内】合成ドメイン"},
            {"id": "bad id", "level": "warn", "text": "x"},
            {"id": "ai:x:down", "level": "alert", "text": ""},
            "not a notice",
            {"id": "upd:0123456789abcdef0123456789abcdef:done", "level": "ok", "text": "【アプリの更新】合成", "silent": True},
            {"id": "upd:t1:refused", "level": "warn", "text": "【アプリの更新】合成", "silent": "yes"},
        ]
        (self.dir / "ai-health.json").write_text(json.dumps({"lastOkAt": "2026-12-11T00:00:00Z", "failures": 0}), encoding="utf-8")
        notices = self.sync().watch(["dl:old:1"], posting=True)
        self.assertEqual([n["id"] for n in notices],
                         ["dl:ext:d-000000000001:2027-01-10:30", "upd:0123456789abcdef0123456789abcdef:done", "upd:t1:refused"])
        # 音なしはアプリが true と書いたものだけ(無い・true 以外は普通の投稿)
        self.assertEqual([n["silent"] for n in notices], [False, True, False])
        path, good, body = _WatchHandler.seen[-1]
        self.assertEqual(path, "/v1/bot/watch")
        self.assertTrue(good)
        self.assertEqual(body, {"ai": {"lastOkAt": "2026-12-11T00:00:00Z", "lastFailure": None, "failingSince": None, "failures": 0},
                                "posting": True, "delivered": ["dl:old:1"]})

    def test_reports_no_health_before_any_call_and_nothing_from_an_old_app(self):
        _WatchHandler.mode = "404"
        self.assertIsNone(self.sync().watch([], posting=False))
        self.assertEqual(_WatchHandler.seen[-1][2], {"ai": None, "posting": False, "delivered": []})

    def test_a_refused_signature_is_an_error(self):
        with self.assertRaises(K.KibanFetchError):
            self.sync(key=bytes(32) + b"x").watch([], posting=False)

    def test_does_nothing_without_the_app(self):
        sync = K.KibanSync(K.KibanSettings.from_mapping({"enabled": True, "tasks": True}), self.dir / "mirror", list_tasks=None, names=dict)
        self.assertIsNone(sync.watch([], posting=True))


class _Channel:
    def __init__(self, fail_after: int | None = None):
        self.sent: list = []
        self.fail_after = fail_after

    async def send(self, text, **kwargs):
        if self.fail_after is not None and len(self.sent) >= self.fail_after:
            raise RuntimeError("synthetic")
        self.sent.append((text, kwargs))


class _Sync:
    """KibanSync の代わり。報告を覚え、決めた知らせを返す。"""

    def __init__(self, channel_id):
        self.settings = SimpleNamespace(watch_channel_id=channel_id)
        self.calls: list = []
        self.notices = [{"id": "a", "level": "warn", "text": "A"}, {"id": "b", "level": "alert", "text": "B"}]

    def watch(self, delivered, posting):
        self.calls.append((list(delivered), posting))
        done = {i for d, _ in self.calls for i in d}
        return [n for n in self.notices if n["id"] not in done]


@unittest.skipIf(KibanSyncCog is None, "discord.py が無い")
class CogTests(unittest.TestCase):
    def make(self, channel_id, channel):
        sync = _Sync(channel_id)
        bot = SimpleNamespace(get_channel=lambda cid: channel if cid == channel_id else None)
        return KibanSyncCog(bot, sync, 300), sync   # ループは動かさない(cog_load を呼ばない)

    def test_posts_each_notice_once_and_reports_it(self):
        channel = _Channel()
        cog, sync = self.make(1000000000000000003, channel)
        asyncio.run(cog.watch_once())
        self.assertEqual([t for t, _ in channel.sent], ["A", "B"])
        self.assertEqual(sync.calls, [([], True), (["a", "b"], True)])
        mentions = channel.sent[0][1]["allowed_mentions"]
        self.assertFalse(mentions.everyone)
        self.assertFalse(mentions.users)
        self.assertFalse(mentions.roles)
        asyncio.run(cog.watch_once())
        self.assertEqual(len(channel.sent), 2)
        # 印の無い知らせ(期限・AI)は普通の投稿(音と通知が出る)
        self.assertEqual([k["silent"] for _, k in channel.sent], [False, False])

    def test_posts_a_silent_notice_without_a_sound(self):
        channel = _Channel()
        cog, sync = self.make(1000000000000000003, channel)
        sync.notices = [{"id": "upd:x:done", "level": "ok", "text": "U", "silent": True}, {"id": "a", "level": "warn", "text": "A", "silent": False}]
        asyncio.run(cog.watch_once())
        self.assertEqual([(t, k["silent"]) for t, k in channel.sent], [("U", True), ("A", False)])

    def test_posts_nothing_without_a_channel(self):
        channel = _Channel()
        cog, sync = self.make(None, channel)
        asyncio.run(cog.watch_once())
        self.assertEqual(channel.sent, [])
        self.assertEqual(sync.calls, [([], False)])

    def test_keeps_what_was_not_posted_for_the_next_time(self):
        channel = _Channel(fail_after=1)
        cog, sync = self.make(1000000000000000003, channel)
        asyncio.run(cog.watch_once())
        self.assertEqual([t for t, _ in channel.sent], ["A"])
        self.assertEqual(sync.calls[-1], (["a"], True))
        channel.fail_after = None
        asyncio.run(cog.watch_once())
        self.assertEqual([t for t, _ in channel.sent], ["A", "B"])


if __name__ == "__main__":
    unittest.main()
