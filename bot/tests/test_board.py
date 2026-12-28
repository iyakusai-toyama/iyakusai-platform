# -*- coding: utf-8 -*-
"""統合アプリの「お知らせの候補」を作る部分(board.py・board_cog.py・2026-12-28)の試験。合成データのみ。
cog の試験は discord.py が無ければ飛ばす。"""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from iyakusai_bot import board as B  # noqa: E402
from iyakusai_bot import kiban as K  # noqa: E402
from iyakusai_bot.ai_provider import AIError  # noqa: E402

try:
    from iyakusai_bot.board_cog import BoardCandidatesCog
except ModuleNotFoundError:  # discord.py 未導入
    BoardCandidatesCog = None

NOW = datetime(2026, 12, 28, 3, 0, tzinfo=timezone.utc)
SEARCH = {"id": 1, "cursor": {}, "known": [], "departments": ["総務部", "会計課"]}
LIMITS = {"items": 12, "title": 80, "body": 1500, "reason": 120}
CHANNEL = "123456789012345678"


def _write(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")


def _post(n: int, days: float, text: str, author_id: str = "1") -> dict:
    return {"id": str(n), "ts": (NOW - timedelta(days=days)).isoformat(), "author": "合成の委員", "author_id": author_id, "content": text}


class BoardTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def discord(self, rows, cursor=None, own_id=""):
        _write(self.root / f"全体連絡__{CHANNEL}.jsonl", rows)
        return B.read_discord(self.root, cursor or {}, NOW, 9, own_id)

    def test_reads_from_the_cursor_with_a_little_context(self):
        rows = [_post(i, 10 - i, f"発言{i}") for i in range(8)]
        got = self.discord(rows, {CHANNEL: rows[5]["ts"]})
        self.assertEqual([(m.text, m.context) for m in got],
                         [("発言3", True), ("発言4", True), ("発言5", True), ("発言6", False), ("発言7", False)])
        self.assertEqual(got[-1].link, f"https://discord.com/channels/9/{CHANNEL}/7")

    def test_leaves_out_old_posts_and_its_own(self):
        got = self.discord([_post(1, 40, "古い"), _post(2, 1, "新しい"), _post(3, 0.5, "Bot の投稿", "77")], own_id="77")
        self.assertEqual([m.text for m in got if not m.context], ["新しい"])

    def test_a_forwarded_mail_keeps_what_it_forwards(self):
        base = {"from": "窓口 <a@example.com>", "date": (NOW - timedelta(days=1)).isoformat(), "attachments": []}
        _write(self.root / "mail_2026-12.jsonl", [
            {**base, "id": "m1", "subject": "Fwd: 立入禁止のお知らせ", "body": "> 講義棟は1月15日から立入禁止です。"},
            {**base, "id": "m2", "subject": "Re: 相談", "body": "承知しました。\n> 前の本文"}])
        got = {m.text.split("\n")[0]: m for m in B.read_mail(self.root, {}, NOW)}
        self.assertIn("1月15日から立入禁止", got["件名: Fwd: 立入禁止のお知らせ"].text)
        self.assertNotIn("前の本文", got["件名: Re: 相談"].text)
        self.assertNotIn("example.com", got["件名: Re: 相談"].author)

    def items(self, *raw, known=()):
        batches, left = B.rounds(self.discord([_post(1, 2, "総会は1月14日です https://example.com/a")]))
        self.assertEqual((len(batches), left), (1, 0))
        self.batch = batches[0]
        return B.parse_items(json.dumps({"items": list(raw)}, ensure_ascii=False), self.batch, SEARCH, LIMITS, list(known), NOW)

    def test_keeps_only_items_with_a_basis(self):
        good = {"title": "総会は1月14日です", "body": "詳しくは https://example.com/a と https://example.org/made-up", "departments": ["会計課", "無い課"],
                "endsOn": "2027-01-14", "important": True, "refs": ["D1", "D9"], "reason": "全員に関わる"}
        got = self.items(good, {**good, "title": "根拠なし", "refs": ["D9"]}, {**good, "title": "過ぎた", "endsOn": "2026-12-01"}, good, "x")
        self.assertEqual(len(got), 1)
        self.assertEqual((got[0]["departments"], got[0]["endsOn"], got[0]["important"]), (["会計課"], "2027-01-14", True))
        self.assertIn("https://example.com/a", got[0]["body"])
        self.assertNotIn("example.org", got[0]["body"])
        self.assertEqual(got[0]["sources"][0]["label"], "#全体連絡")
        self.assertEqual(self.items(good, known=[{"title": good["title"], "state": "掲載中"}]), [])

    def test_a_newer_version_takes_the_place_of_a_candidate_only(self):
        raw = {"title": "総会は1月14日です", "body": "場所も決まりました", "refs": ["D1"], "replaces": "K1"}
        candidate, notice = {"id": "bc_1", "title": raw["title"], "state": "候補"}, {"id": None, "title": "別", "state": "掲載中"}
        self.assertEqual([x["replaces"] for x in self.items(raw, known=[candidate])], ["bc_1"])
        self.assertEqual([x["replaces"] for x in self.items(raw, known=[notice])], [None])
        self.assertEqual(self.items({**raw, "replaces": None}, known=[candidate]), [])

    def test_a_later_round_replaces_what_an_earlier_round_found(self):
        def item(title, replaces=None):
            return {"title": title, "replaces": replaces}
        items, known = B.add_found([], [], [item("一", "bc_1"), item("二")], 5)
        items, known = B.add_found(items, known, [item("一の続き", known[0]["id"]), item("重ねて", known[0]["id"]), item("三")], 5)
        self.assertEqual([(x["title"], x["replaces"]) for x in items], [("二", None), ("一の続き", "bc_1"), ("三", None)])
        self.assertEqual([k["title"] for k in known], ["二", "一の続き", "三"])
        self.assertNotIn("_id", B.answer({"id": 1, "cursor": {}}, "done", items=items)["items"][0])
        self.assertEqual(len(B.add_found(items, known, [item("四"), item("五"), item("六")], 5)[0]), 5)

    def test_the_cursor_moves_to_the_newest_read(self):
        self.items()
        self.assertEqual(B.advance({}, self.batch), {CHANNEL: (NOW - timedelta(days=2)).isoformat()})

    def test_the_prompt_can_be_built(self):
        self.items()
        text = B.build_prompt(self.batch, SEARCH, LIMITS, [{"title": "前のお知らせ", "state": "掲載中"}], NOW)
        for part in ("前のお知らせ(掲載中)", "総務部、会計課", "[D1]", '{"items": [{"title"'):
            self.assertIn(part, text)


class ExchangeTests(unittest.TestCase):
    """署名と通信は post_signed(test_news.py)。ここは受け取った形の確かめだけ。"""

    def exchange(self, data):
        with mock.patch.object(B, "post_signed", return_value=data) as sent:
            got = B.exchange(None, b"", None)
        self.assertEqual(sent.call_args.args[2:], ("/v1/bot/board", {"answer": None}))
        return got

    def test_reads_the_search_and_refuses_other_shapes(self):
        good = {"version": 1, "taken": None, "search": SEARCH, "limits": LIMITS}
        self.assertEqual(self.exchange(good), {"search": SEARCH, "limits": LIMITS, "taken": None})
        self.assertIsNone(self.exchange(None))
        self.assertIsNone(self.exchange({**good, "search": None})["search"])
        for bad in ([], {**good, "version": 2}, {**good, "limits": {}}, {**good, "limits": {**LIMITS, "items": True}},
                    {**good, "search": {**SEARCH, "id": "1"}}, {**good, "search": {**SEARCH, "cursor": {"mail": 1}}},
                    {**good, "search": {**SEARCH, "known": [{"id": 3, "title": "t", "state": "s"}]}}):
            with self.assertRaises(K.KibanFetchError):
                self.exchange(bad)


@unittest.skipIf(BoardCandidatesCog is None, "discord.py が無い")
class CogTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.now = datetime.now(timezone.utc)

    def post(self, text: str, cid: str = CHANNEL, hours: float = 1.0) -> None:
        ts = (self.now - timedelta(hours=hours)).isoformat()
        _write(self.root / "discord" / "raw" / f"合成__{cid}.jsonl", [{"id": "5", "ts": ts, "author": "合成の委員", "author_id": "1", "content": text}])

    def run_once(self, results, *, search=SEARCH, ai=True):
        """results: AI の答え(文字列か例外)を呼ばれた順に。"""
        self.answers, self.prompts, self.records = [], [], []
        queue = list(results)

        def exchange(settings, key, answer):
            self.answers.append(answer)
            if isinstance(search, Exception):
                raise search
            if search == "old":
                return None
            return {"search": search if answer is None else None, "limits": LIMITS,
                    "taken": None if answer is None else {"ok": True, "problem": None}}

        async def complete(prompt, model):
            self.prompts.append(prompt)
            result = queue.pop(0)
            if isinstance(result, Exception):
                raise result
            return SimpleNamespace(text=result)

        provider = SimpleNamespace(choose_model=lambda text: "synthetic", complete=complete)
        documents = SimpleNamespace(provider=provider, usage_log=SimpleNamespace(record=lambda *a: self.records.append(a[:2]))) if ai else None
        bot = SimpleNamespace(get_cog=lambda name: documents, user=SimpleNamespace(id=77))
        cog = BoardCandidatesCog(bot, None, b"", mirror=self.root, knowledge_dir=self.root, guild_id=9, exchange=exchange)
        with self.assertLogs("iyakusai.board", level="DEBUG"):
            B.log.debug("-")
            outcome = asyncio.run(cog.search_once())
        return outcome, cog

    def test_hands_in_what_it_found_and_how_far_it_read(self):
        self.post("総会は来月です")
        item = {"title": "総会は来月です", "body": "本文", "refs": ["D1"], "reason": "r"}
        outcome, _ = self.run_once([json.dumps({"items": [item]}, ensure_ascii=False)])
        self.assertEqual((outcome, self.records), ("done", [("board", "(お知らせの候補)")]))
        got = self.answers[1]
        self.assertEqual((got["search"], got["messages"], got["backlog"], [x["title"] for x in got["items"]]), (1, 1, 0, ["総会は来月です"]))
        self.assertEqual(list(got["cursor"]), [CHANNEL])
        self.assertEqual(set(got["items"][0]), {"title", "body", "important", "departments", "endsOn", "reason", "replaces", "sources"})

    def test_uses_no_ai_without_a_search_or_anything_new(self):
        for search, expected in ((None, "nothing"), ("old", "old-app"), (K.KibanFetchError("x"), "unreachable"), (SEARCH, "done")):
            outcome, _ = self.run_once([], search=search)
            self.assertEqual((outcome, self.prompts), (expected, []))
        self.assertEqual(self.answers[1]["messages"], 0)

    def test_says_why_it_failed_and_does_not_move_on(self):
        self.post("総会は来月です")
        for results, ai, words in (([AIError("使えない", kind="limit")], True, "いま答えられません"), ([AIError("タイムアウトしました", kind="other")], True, "時間内"),
                                   (["すみません"], True, "読み取れません"), ([], False, "使えません")):
            outcome, _ = self.run_once(results, ai=ai)
            self.assertEqual((outcome, self.answers[1]["cursor"], self.answers[1]["items"]), ("failed", {}, []))
            self.assertIn(words, self.answers[1]["reason"])

    def test_keeps_the_rounds_before_a_failure(self):
        self.post("一つ目", CHANNEL, 2)
        self.post("二つ目", "223456789012345678", 1)
        with mock.patch.object(B, "ROUND_CHARS", 10):
            outcome, _ = self.run_once(['{"items": []}', AIError("使えない", kind="limit")])
        self.assertEqual((outcome, self.answers[1]["messages"], self.answers[1]["backlog"]), ("done", 1, 1))
        self.assertEqual(list(self.answers[1]["cursor"]), [CHANNEL])


if __name__ == "__main__":
    unittest.main()
