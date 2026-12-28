# -*- coding: utf-8 -*-
"""統合アプリの「事務 › News」を書く部分(news.py・news_cog.py・2026-12-28)の試験。合成データのみ。
cog の試験は discord.py が無ければ飛ばす。"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import http.server
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from iyakusai_bot import kiban as K  # noqa: E402
from iyakusai_bot import news as N  # noqa: E402
from iyakusai_bot.ai_provider import AIError  # noqa: E402

try:
    from iyakusai_bot.news_cog import NewsWriterCog
except ModuleNotFoundError:  # discord.py 未導入
    NewsWriterCog = None

KEY = bytes(range(1, 33))
GUIDE = {"areas": ["印刷", "タスク", "全体"], "links": [{"href": "#/print", "label": "印刷"}, {"href": "#/tasks", "label": "タスク"}],
         "limits": {"items": 4, "title": 60, "body": 500, "paragraphs": 3}}
BATCH = {"day": "2026-12-27", "problem": None, "recent": [{"day": "2026-12-26", "area": "タスク", "title": "前の記事"}],
         "releases": [{"id": "20261227-app", "at": "2026-12-27T05:00:00.000Z", "target": "app", "title": "合成の変更", "detail": "合成の説明",
                       "prs": [{"number": 7, "title": "合成の PR"}, {"number": 8, "title": "二つ目"}]},
                      {"id": "20261227-bot", "at": "2026-12-27T06:00:00.000Z", "target": "bot", "title": "Bot の変更", "detail": None,
                       "prs": [{"number": 7, "title": "合成の PR"}]}]}
ITEM = {"area": "印刷", "kind": "new", "title": "合成の記事", "body": "一つ目\n\n二つ目", "href": "#/print"}


class _Server(http.server.BaseHTTPRequestHandler):
    """アプリ役と GitHub 役。署名はこちらで独立に検算する(kiban の関数は使わない)。"""
    seen: list = []
    status = 200
    body: bytes = b""
    remaining = "50"
    reset = "0"

    def _answer(self, status: int, body: bytes, headers: dict | None = None):
        self.send_response(status)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):  # noqa: N802
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        h = {k.lower(): v for k, v in self.headers.items()}
        canonical = "\n".join(["svc-auth/v1", h.get("x-svc-client", ""), "POST", self.path, h.get("x-svc-timestamp", ""),
                               h.get("x-svc-nonce", ""), "", hashlib.sha256(raw).hexdigest()])
        good = hmac.compare_digest(hmac.new(KEY, canonical.encode(), hashlib.sha256).hexdigest(), h.get("x-svc-signature", ""))
        self.seen.append((self.path, good, json.loads(raw)))
        self._answer(self.status if good else 401, self.body)

    def do_GET(self):  # noqa: N802
        self.seen.append((self.path, dict(self.headers.items())))
        self._answer(self.status, self.body, {"X-RateLimit-Remaining": self.remaining, "X-RateLimit-Reset": self.reset})

    def log_message(self, *args):
        pass


class _HttpTests(unittest.TestCase):
    def setUp(self):
        _Server.seen, _Server.status, _Server.body, _Server.remaining = [], 200, b"", "50"
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Server)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)


class ExchangeTests(_HttpTests):
    def exchange(self, answer=None, key=KEY):
        settings = K.KibanSettings.from_mapping({"enabled": True, "app_url": self.url, "tasks": False,
                                                 "key_file": str(Path(tempfile.gettempdir()) / "synthetic-kiban.key")})
        return N.exchange(settings, key, answer)

    def test_signs_and_reads_the_changes(self):
        _Server.body = json.dumps({"version": 1, "generatedAt": "x", "taken": None, "batch": BATCH, "guide": GUIDE}).encode()
        self.assertEqual(self.exchange(), {"batch": BATCH, "guide": GUIDE, "taken": None})
        self.assertEqual(_Server.seen, [("/v1/bot/news", True, {"answer": None})])
        answer = {"releases": ["a"], "outcome": "written", "items": [ITEM], "reason": None}
        self.exchange(answer)
        self.assertEqual(_Server.seen[-1], ("/v1/bot/news", True, {"answer": answer}))

    def test_an_app_without_the_route_is_not_an_error(self):
        _Server.status = 404
        self.assertIsNone(self.exchange())

    def test_refusals_and_broken_answers_are_errors(self):
        with self.assertRaises(K.KibanFetchError):
            self.exchange(key=bytes(33))
        good = {"version": 1, "taken": None, "batch": None, "guide": GUIDE}
        for bad in (b"", b"<html>", b"[]", json.dumps({**good, "version": 2}).encode(), json.dumps({**good, "guide": {}}).encode(),
                    json.dumps({**good, "batch": {"day": "2026-12-27", "recent": [], "releases": []}}).encode(),
                    json.dumps({**good, "batch": {**BATCH, "releases": [{"id": "a", "title": "t", "prs": [{"number": "7"}]}]}}).encode()):
            _Server.body = bad
            with self.assertRaises(K.KibanFetchError):
                self.exchange()


class PullTests(_HttpTests):
    def reader(self):
        return N.PullReader(base_url=self.url)

    def test_reads_a_body_once_without_any_credentials(self):
        _Server.body = json.dumps({"body": "<!-- 型 -->\r\n本文\r\n\r\n🤖 Generated with [x](y)", "user": {"type": "User"}}).encode()
        reader = self.reader()
        self.assertEqual(reader.body(7), "本文")
        self.assertEqual(reader.body(7), "本文")
        self.assertEqual(len(_Server.seen), 1)
        path, headers = _Server.seen[0]
        self.assertEqual(path, f"/repos/{N.REPOSITORY}/pulls/7")
        self.assertNotIn("authorization", {k.lower() for k in headers})

    def test_leaves_out_the_text_of_an_automatic_update(self):
        _Server.body = json.dumps({"body": "よその配布元の文章", "user": {"type": "Bot"}}).encode()
        self.assertEqual(self.reader().body(7), "")

    def test_a_missing_pull_is_empty_and_a_refusal_is_for_later(self):
        _Server.status = 404
        self.assertEqual(self.reader().body(7), "")
        _Server.status = 403
        with self.assertRaises(N.PullsUnavailable):
            self.reader().body(7)

    def test_stops_before_the_hourly_limit_until_it_is_reset(self):
        _Server.body = json.dumps({"body": "本文", "user": {"type": "User"}}).encode()
        _Server.remaining, _Server.reset = str(N.RATE_RESERVE), str(int(time.time()) + 1800)
        reader = self.reader()
        self.assertEqual(reader.body(1), "本文")
        for _ in range(2):
            with self.assertRaises(N.PullsUnavailable):
                reader.body(2)
        self.assertEqual(reader.body(1), "本文")      # 読んだものは待たずに使える
        self.assertEqual(len(_Server.seen), 1)
        _Server.remaining = "60"
        with mock.patch.object(N.time, "time", return_value=time.time() + 1801):
            self.assertEqual(reader.body(2), "本文")
            self.assertEqual(reader.body(3), "本文")

    def test_a_strange_reset_time_does_not_stop_it_for_good(self):
        _Server.status, _Server.remaining, _Server.reset = 403, "0", "99999999999"
        reader = self.reader()
        with self.assertRaises(N.PullsUnavailable):
            reader.body(1)
        _Server.status, _Server.body, _Server.remaining = 200, json.dumps({"body": "本文", "user": {"type": "User"}}).encode(), "60"
        with mock.patch.object(N.time, "time", return_value=time.time() + 3700):
            self.assertEqual(reader.body(1), "本文")

    def test_shortens_a_long_body(self):
        self.assertLess(len(N.clean_pull_body("あ" * 10_000)), N.PULL_BODY_MAX + 20)


class PromptTests(unittest.TestCase):
    def test_holds_the_choices_the_material_and_what_was_wrong(self):
        text = N.build_prompt({**BATCH, "problem": "URLが入っています。"}, GUIDE, {7: "七の本文", 8: ""})
        for part in ("印刷／タスク／全体", "#/print … 印刷", "60 字まで", "件数に上限は無い", "2026-12-26 [タスク] 前の記事", "URLが入っています。",
                     "## 変更 1(統合アプリ): 合成の変更", "記録の説明: 合成の説明", "## 変更 2(Discord の Bot): Bot の変更", '{"items": [{"area"'):
            self.assertIn(part, text)
        self.assertEqual(text.count("七の本文"), 1)     # 二つの変更に出る PR は 1 回だけ
        self.assertNotIn("20261227-app", text)

    def test_the_material_has_a_limit(self):
        self.assertLess(len(N.material(BATCH, {7: "あ" * 200_000})), N.MATERIAL_MAX + 20)

    def test_a_full_batch_is_given_whole(self):
        prs = [{"number": n, "title": f"合成の PR {n}"} for n in range(1, 31)]
        batch = {**BATCH, "releases": [{"id": f"r{i}", "at": "x", "target": "app", "title": "合成", "detail": "あ" * 2000, "prs": prs[i * 3:i * 3 + 3]} for i in range(10)]}
        text = N.material(batch, {p["number"]: N.clean_pull_body("い" * 9000) for p in prs})
        self.assertIn("合成の PR 30", text)
        self.assertLess(len(text), N.MATERIAL_MAX)

    def test_lists_each_pull_once(self):
        self.assertEqual(N.pull_numbers(BATCH), [7, 8])


class AnswerTests(unittest.TestCase):
    def parse(self, value):
        return N.parse_answer(value if isinstance(value, str) else json.dumps(value, ensure_ascii=False), BATCH, GUIDE)

    def test_reads_items_and_takes_marks_off(self):
        got = self.parse("説明です。\n```json\n" + json.dumps({"items": [{**ITEM, "title": "**合成**の\n記事", "body": "`一つ目`\n\n\n\n二つ目", "href": "https://example.com/", "x": 1}]}, ensure_ascii=False) + "\n```")
        self.assertEqual(got, {"releases": ["20261227-app", "20261227-bot"], "outcome": "written", "reason": None,
                               "items": [{**ITEM, "title": "合成の 記事", "href": None}]})

    def test_leaves_no_item_out_however_many_there_are(self):
        got = self.parse({"items": [{**ITEM, "title": f"合成の記事 {i}"} for i in range(45)]})
        self.assertEqual([i["title"] for i in got["items"]], [f"合成の記事 {i}" for i in range(45)])

    def test_nothing_to_tell(self):
        self.assertEqual(self.parse({"items": []})["outcome"], "none")

    def test_an_unreadable_answer_is_failed_with_the_reason(self):
        for bad in ("すみません", {"other": []}, {"items": ["x"]}, {"items": [{**ITEM, "area": "知らない画面"}]}, {"items": [{**ITEM, "kind": "x"}]}):
            got = self.parse(bad)
            self.assertEqual((got["outcome"], got["items"]), ("failed", []))
            self.assertTrue(got["reason"])


class _Provider:
    def __init__(self, result):
        self.result = result
        self.prompts: list = []

    def choose_model(self, text):
        return "synthetic"

    async def complete(self, prompt, model):
        self.prompts.append((prompt, model))
        if isinstance(self.result, Exception):
            raise self.result
        return SimpleNamespace(text=self.result)


@unittest.skipIf(NewsWriterCog is None, "discord.py が無い")
class CogTests(unittest.TestCase):
    def make(self, result, *, batch=BATCH, taken=None, pulls=None, ai=True):
        self.answers: list = []
        self.records: list = []

        def exchange(settings, key, answer):
            self.answers.append(answer)
            if isinstance(batch, Exception):
                raise batch
            if batch == "old":
                return None
            return {"batch": batch if answer is None else None, "guide": GUIDE, "taken": None if answer is None else (taken or {"ok": True, "problem": None})}

        self.provider = _Provider(result)
        documents = SimpleNamespace(provider=self.provider, usage_log=SimpleNamespace(record=lambda *a: self.records.append(a[:2]))) if ai else None
        bot = SimpleNamespace(get_cog=lambda name: documents if name == "Documents" else None)
        settings = SimpleNamespace(interval_sec=300)
        return NewsWriterCog(bot, settings, KEY, exchange=exchange, pulls=pulls or SimpleNamespace(body=lambda n: f"本文{n}"))

    def run_once(self, cog):
        with self.assertLogs("iyakusai.news", level="DEBUG") as logs:
            N.log.debug("-")
            result = asyncio.run(cog.write_once())
        self.logs = logs.output
        return result

    def test_writes_and_hands_in(self):
        cog = self.make(json.dumps({"items": [ITEM]}, ensure_ascii=False))
        self.assertEqual(self.run_once(cog), "written")
        self.assertEqual(self.answers, [None, {"releases": ["20261227-app", "20261227-bot"], "outcome": "written", "items": [ITEM], "reason": None}])
        self.assertIn("本文7", self.provider.prompts[0][0])
        self.assertEqual(self.records, [("news", "(自動)")])

    def test_uses_no_ai_when_nothing_waits(self):
        for batch in (None, "old", K.KibanFetchError("x")):
            cog = self.make("", batch=batch)
            self.assertEqual(self.run_once(cog), "unreachable" if isinstance(batch, Exception) else "nothing")
            self.assertEqual(self.provider.prompts, [])

    def test_waits_when_the_ai_cannot_answer_and_does_not_count_it(self):
        for kind in ("limit", "busy", "other"):
            cog = self.make(AIError("使えない", kind=kind))
            self.assertEqual(self.run_once(cog), "ai-down")
            self.assertEqual(self.run_once(cog), "paused")
            self.assertEqual(self.answers, [None])

    def test_a_timeout_is_handed_in_as_failed(self):
        cog = self.make(AIError("タイムアウトしました", kind="other"))
        self.run_once(cog)
        self.assertEqual(self.answers[-1]["outcome"], "failed")

    def test_waits_for_github_and_for_the_ai_to_be_there(self):
        def body(number):
            raise N.PullsUnavailable("x")
        self.assertEqual(self.run_once(self.make("", pulls=SimpleNamespace(body=body))), "no-material")
        self.assertEqual(self.run_once(self.make("", ai=False)), "no-ai")
        self.assertEqual(self.answers, [None])

    def test_a_refused_text_is_told_in_the_log(self):
        cog = self.make(json.dumps({"items": [ITEM]}, ensure_ascii=False), taken={"ok": False, "problem": "URLが入っています。"})
        self.assertEqual(self.run_once(cog), "refused")
        self.assertIn("URLが入っています。", "\n".join(self.logs))


if __name__ == "__main__":
    unittest.main()
