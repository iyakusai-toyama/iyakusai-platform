# -*- coding: utf-8 -*-
"""統合アプリの「掲示板 › 候補」を作る部分(board.py・2026-12-28)の試験。合成データのみ。"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from iyakusai_bot import board as B  # noqa: E402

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


if __name__ == "__main__":
    unittest.main()
