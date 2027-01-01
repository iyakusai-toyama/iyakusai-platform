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
from iyakusai_bot.ai_provider import AIError, AIResult  # noqa: E402
from iyakusai_bot.research import Found, Trail  # noqa: E402

try:
    from iyakusai_bot.board_cog import BoardCandidatesCog
except ModuleNotFoundError:  # discord.py 未導入
    BoardCandidatesCog = None

NOW = datetime(2026, 12, 28, 3, 0, tzinfo=timezone.utc)
SEARCH = {"id": 1, "cursor": {}, "known": [], "departments": ["総務部", "会計課"]}
OLD_LIMITS = {"items": 12, "title": 80, "body": 1500, "reason": 120}   # 1 つ前の版のアプリが送ってくる形
LIMITS = {"items": 1000, "title": 80, "body": 4000, "reason": 120, "sources": 100, "excerpt": 4000, "note": 4000}
CHANNEL = "123456789012345678"
DRAFT = {"title": "総会は1月14日です", "body": "総会は1月14日です。", "important": False, "departments": [], "endsOn": "2027-01-14", "reason": "全員に関わる",
         "sources": [{"kind": "discord", "label": "#全体連絡", "author": "合成の委員", "at": (NOW - timedelta(days=2)).isoformat(),
                      "excerpt": "総会は1月14日です(抜粋)", "url": f"https://discord.com/channels/9/{CHANNEL}/4"}]}
REVISE = {"id": 5, "comment": "場所も入れて", "by": "合成 花子", "earlier": ["短くして"], "draft": DRAFT, "departments": ["総務部", "会計課"]}
GUIDE = "2026医薬祭/総務部/使い方.pdf"
GUIDE_LINK = "https://drive.google.com/open?id=synthetic"
GUIDE_TEXT = "登録のしかた\n1\n「設定」の「2段階認証」を開く\nまだのときは「まだ登録していません。」と出ます。\n2\nパスワードを入力して「次へ」\n届いたコードを入力して「確\nかめる」。"
FILE_LIMITS = {**LIMITS, "files": True}
GUIDE_SOURCE = {"kind": "file", "label": GUIDE, "author": "", "at": "2026-12-19T00:00:00+09:00", "url": GUIDE_LINK}


def _write(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")


def _post(n: int, days: float, text: str, author_id: str = "1") -> dict:
    return {"id": str(n), "ts": (NOW - timedelta(days=days)).isoformat(), "author": "合成の委員", "author_id": author_id, "content": text}


def _looked_up(root: Path, answer: dict, *opened: str) -> Found:
    """資料を調べながら書いた AI の答え。opened は開いた資料。"""
    for rel, text in ((f"fulltext/text/{GUIDE}.txt", GUIDE_TEXT), ("raw/ファイルの場所.tsv", f"{GUIDE}\t2026-12-19\t{GUIDE_LINK}\n")):
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(text, encoding="utf-8")
    trail = Trail(root)
    trail.feed({"message": {"content": [{"type": "tool_use", "input": {"file_path": path}} for path in opened]}})
    return Found(AIResult(text=json.dumps(answer, ensure_ascii=False), model="synthetic"), trail)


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
        items, known = B.add_found([], [], [item("一", "bc_1"), item("二")])
        items, known = B.add_found(items, known, [item("一の続き", known[0]["id"]), item("重ねて", known[0]["id"]), item("三")])
        self.assertEqual([(x["title"], x["replaces"]) for x in items], [("二", None), ("一の続き", "bc_1"), ("三", None)])
        self.assertEqual([k["title"] for k in known], ["二", "一の続き", "三"])
        self.assertNotIn("_id", B.answer({"id": 1, "cursor": {}}, "done", items=items)["items"][0])
        self.assertEqual(len(B.add_found(items, known, [item(f"続き{n}") for n in range(40)])[0]), 43)

    def test_what_came_in_the_same_moment_is_not_divided_between_searches(self):
        base = {"from": "窓口 <a@example.com>", "date": (NOW - timedelta(days=1)).isoformat(), "attachments": [], "body": "い" * 200}
        _write(self.root / "mail_2026-12.jsonl", [{**base, "id": f"m{n}", "subject": f"件名{n}"} for n in range(4)])
        with mock.patch.multiple(B, ROUND_CHARS=300, MAX_ROUNDS=1):
            batches, left = B.rounds(B.read_mail(self.root, {}, NOW))
        self.assertEqual(([len(b) for b in batches], left), ([4], 0))

    def test_the_cursor_moves_to_the_newest_read(self):
        self.items()
        self.assertEqual(B.advance({}, self.batch), {CHANNEL: (NOW - timedelta(days=2)).isoformat()})

    def test_the_prompt_can_be_built(self):
        self.items()
        text = B.build_prompt(self.batch, SEARCH, LIMITS, [{"title": "前のお知らせ", "state": "掲載中"}], NOW)
        for part in ("前のお知らせ(掲載中)", "総務部、会計課", "[D1]", '{"items": [{"title"'):
            self.assertIn(part, text)


class ReviseTests(unittest.TestCase):
    """差し戻し: 元の記録の読み直しと、書き直した下書きの確かめ。"""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def origin(self, sources):
        return B.read_origin(self.root / "d", self.root / "m", sources, NOW, 9, "77")

    def test_reads_the_whole_post_again_with_what_came_before_and_after(self):
        long = "総会は1月14日です。" + "あ" * 3000 + "場所は集会室"
        rows = [_post(i, 6 - i, long if i == 4 else f"発言{i}") for i in range(6)] + [_post(9, 0.1, "Bot の投稿", "77")]
        _write(self.root / "d" / f"全体連絡__{CHANNEL}.jsonl", rows)
        _write(self.root / "d" / "全体連絡__スレッド_総会__4.jsonl", [_post(20, 1, "スレッドの返事")])
        _write(self.root / "d" / "ほか__223456789012345678.jsonl", [_post(21, 1, "関係のない発言")])
        got = self.origin(DRAFT["sources"])
        self.assertEqual([(m.text[:5], m.context) for m in got],
                         [("発言1", True), ("発言2", True), ("発言3", True), ("総会は1月", False), ("発言5", True), ("スレッドの", True)])
        self.assertTrue(next(m for m in got if not m.context).text.endswith("場所は集会室"))
        self.assertEqual([m.ref for m in got], [f"D{i}" for i in range(1, 7)])

    def test_a_mail_brings_the_later_mails_of_its_subject(self):
        base = {"from": "窓口 <a@example.com>", "attachments": []}
        at = NOW - timedelta(days=3)
        _write(self.root / "m" / "mail_2026-12.jsonl", [
            {**base, "id": "m1", "date": at.isoformat(), "subject": "立入禁止のお知らせ", "body": "1月15日からです。"},
            {**base, "id": "m2", "date": (at + timedelta(days=1)).isoformat(), "subject": "Re: 立入禁止のお知らせ", "body": "1月16日からに変わりました。"},
            {**base, "id": "m3", "date": (at + timedelta(days=1)).isoformat(), "subject": "別の件", "body": "別です。"}])
        got = self.origin([{"kind": "mail", "label": "委員会メール", "author": "窓口", "at": at.isoformat(), "excerpt": "抜粋", "url": None}])
        self.assertEqual([(m.ref, m.context) for m in got], [("M1", False), ("M2", True)])
        self.assertIn("1月16日", got[1].text)

    def test_uses_the_excerpt_when_the_record_is_gone(self):
        got = self.origin(DRAFT["sources"])
        self.assertEqual([(m.text, m.ref, m.link) for m in got], [("総会は1月14日です(抜粋)", "D1", DRAFT["sources"][0]["url"])])

    def revision(self, raw, **order):
        self.batch = self.origin(DRAFT["sources"])
        return B.parse_revision(json.dumps(raw, ensure_ascii=False), self.batch, {**REVISE, **order}, LIMITS, NOW)

    def test_keeps_what_the_ai_left_out_and_the_reason(self):
        items, note = self.revision({"items": [{"body": "場所は集会室です。", "departments": ["会計課", "無い課"], "refs": ["D1"], "reason": "別の理由"}], "note": "場所を入れました。"})
        self.assertEqual(note, "場所を入れました。")
        self.assertEqual({k: items[0][k] for k in ("title", "body", "departments", "endsOn", "reason", "replaces")},
                         {"title": DRAFT["title"], "body": "場所は集会室です。", "departments": ["会計課"], "endsOn": "2027-01-14", "reason": "全員に関わる", "replaces": None})
        self.assertEqual(items[0]["sources"], DRAFT["sources"])

    def test_takes_links_from_the_comment_and_no_others(self):
        items, _ = self.revision({"items": [{"body": "https://example.com/form と https://example.org/made-up", "refs": []}], "note": ""},
                                 comment="申込先 https://example.com/form を入れて")
        self.assertEqual(items[0]["body"], "https://example.com/form と (リンクは元の投稿を確認)")
        self.assertEqual(items[0]["sources"], DRAFT["sources"])

    def test_may_divide_a_draft_or_leave_it(self):
        items, _ = self.revision({"items": [{"title": "一つ目"}, {"title": "二つ目", "reason": "別の用件"}, {"body": "件名なし"}], "note": "分けました。"})
        self.assertEqual([(x["title"], x["body"], x["reason"]) for x in items], [("一つ目", DRAFT["body"], "全員に関わる"), ("二つ目", "", "別の用件")])
        with mock.patch.dict(LIMITS, items=1):
            items, note = self.revision({"items": [{"title": "一つ目"}, {"title": "二つ目"}], "note": "分けました。"})
        self.assertEqual((len(items), note), (1, "分けた下書きのうち、入りきらない 1 件は入れていません。分けました。"))
        self.assertEqual(self.revision({"items": [], "note": "記録に見つかりませんでした。"}), ([], "記録に見つかりませんでした。"))
        for bad in ({"note": "x"}, {"items": ["x"]}):
            with self.assertRaises(ValueError):
                self.revision(bad)

    def test_the_prompt_has_the_draft_the_comments_and_the_records(self):
        text = B.build_revise_prompt(self.origin(DRAFT["sources"]), {**REVISE, "comment": "{場所}も入れて"}, LIMITS, NOW)
        for part in (DRAFT["title"], "(合成 花子さん)\n{場所}も入れて", "- 短くして", "総務部、会計課", "[D1]", '{"items": [{"title"'):
            self.assertIn(part, text)


    def test_the_prompt_lets_the_ai_look_things_up(self):
        order = {**REVISE, "draft": {**DRAFT, "sources": [*DRAFT["sources"], {**GUIDE_SOURCE, "excerpt": "設定を開く"}]},
                 "earlier": ["短くして", "手順も"], "earlierNotes": ["短くしました。", None]}
        batch = self.origin(order["draft"]["sources"])
        self.assertEqual([m.ref for m in batch], ["D1"])
        look, plain = (B.build_revise_prompt(batch, order, LIMITS, NOW, look=x) for x in (True, False))
        for part in ("- 短くして\n  (あなたの返事: 短くしました。)\n- 手順も", f"[F1] {GUIDE}: 設定を開く"):
            self.assertIn(part, look)
            self.assertIn(part, plain)
        for part in ('"files": [{"path"', "このフォルダの資料を調べて書く"):
            self.assertIn(part, look)
            self.assertNotIn(part, plain)


class LookUpTests(unittest.TestCase):
    """調べながら書いた下書き: 画面に出す資料は、AI の言葉ではなく資料そのものから作る。"""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        _write(self.root / "discord" / "raw" / f"全体連絡__{CHANNEL}.jsonl", [_post(3, 3, "総会の場所は集会室に決まりました"), _post(4, 2, "総会は1月14日です(抜粋)")])
        _write(self.root / "mail" / "raw" / "mail_2026-12.jsonl", [{
            "id": "m1", "from": "窓口 <a@example.com>", "date": (NOW - timedelta(days=1)).isoformat(), "subject": "鍵の受け取り", "body": "鍵は事務室で受け取ってください。", "attachments": []}])

    def confirmed(self, *files, opened=(), limits=FILE_LIMITS):
        found = _looked_up(self.root, {}, *opened)
        return B.confirmed(list(files), found, self.root / "mail" / "raw", 9, NOW, limits)

    def test_finds_what_the_ai_copied_even_when_it_skipped_lines(self):
        for quote, excerpt in (
            ("「設定」の「2段階認証」を開く", "「設定」の「2段階認証」を開く"),
            ("「設定」の「2段階認証」を開く パスワードを入力して「次へ」 届いたコードを入力して「確かめる」（21 頁）",
             "「設定」の「2段階認証」を開く…パスワードを入力して「次へ」\n届いたコードを入力して「確\nかめる」"),
            ("**登録のしかた** 「設定」の", ""), ("無い文をそれらしく書いたもの", ""), ("設定", ""), (None, ""),
        ):
            self.assertEqual(B._quoted(GUIDE_TEXT, quote)[0], excerpt, quote)
        self.assertEqual(B._quoted("鍵は事務室で受け取ってください", "鍵は事務室で受け取ってください")[1], True)
        self.assertEqual(B._quoted("よろしくお願いします。", "1月14日の総会は集会室で行います。委員は全員来てください。よろしくお願いします。")[1], False)

    def test_shows_the_document_with_its_own_words_and_link(self):
        got = self.confirmed({"path": GUIDE, "quote": "「設定」の「2段階認証」を開く"}, {"path": "raw/ファイルの場所.tsv", "quote": GUIDE_LINK}, {"path": "../外.txt"}, "x")
        self.assertEqual(got, [{**GUIDE_SOURCE, "excerpt": "「設定」の「2段階認証」を開く"}])
        # 写しが見つからないときは、実際に開いていれば抜粋なしで残し、開いてもいなければ落とす
        made_up = {"path": GUIDE, "quote": "資料に無いことを書いた文です"}
        self.assertEqual(self.confirmed(made_up), [])
        self.assertEqual(self.confirmed(made_up, opened=[GUIDE]), [{**GUIDE_SOURCE, "excerpt": ""}])
        self.assertEqual(self.confirmed({"path": GUIDE, "quote": "「設定」の「2段階認証」を開く"}, limits=LIMITS), [])     # 前の版のアプリ

    def test_a_post_or_a_mail_it_read_becomes_an_ordinary_source(self):
        got = self.confirmed({"path": f"discord/raw/全体連絡__{CHANNEL}.jsonl", "quote": "総会の場所は集会室に決まりました"},
                             {"path": "mail/raw/mail_2026-12.jsonl", "quote": "鍵は事務室で受け取ってください。"}, limits=LIMITS)
        self.assertEqual([(s["kind"], s["label"], s["url"]) for s in got],
                         [("discord", "#全体連絡", f"https://discord.com/channels/9/{CHANNEL}/3"), ("mail", "委員会メール", None)])
        self.assertNotIn("example.com", json.dumps(got))

    def revision(self, answer, *opened, **order):
        batch = B.read_origin(self.root / "discord" / "raw", self.root / "mail" / "raw", DRAFT["sources"], NOW, 9, "77")
        found = _looked_up(self.root, answer, *opened)
        return B.parse_revision(found.res.text, batch, {**REVISE, **order}, FILE_LIMITS, NOW, found, self.root / "mail" / "raw", 9)[0]

    def test_a_revision_shows_what_was_looked_up_and_may_use_its_links(self):
        items = self.revision({"items": [{
            "title": "総会と登録", "body": f"{GUIDE_LINK} と https://example.org/made-up", "refs": ["D2"],
            "files": [{"path": f"discord/raw/全体連絡__{CHANNEL}.jsonl", "quote": "総会は1月14日です(抜粋)"}, {"path": GUIDE, "quote": "「設定」の「2段階認証」を開く"},
                      {"path": GUIDE, "quote": "パスワードを入力して「次へ」"}]}], "note": ""})
        self.assertEqual(items[0]["body"], f"{GUIDE_LINK} と (リンクは元の投稿を確認)")
        self.assertEqual([(s["kind"], s["excerpt"]) for s in items[0]["sources"]],
                         [("discord", "総会は1月14日です(抜粋)"), ("file", "「設定」の「2段階認証」を開く…パスワードを入力して「次へ」")])

    def test_what_an_earlier_revision_looked_up_stays(self):
        earlier = {**GUIDE_SOURCE, "excerpt": "前に読んだ所"}
        draft = {**DRAFT, "sources": [*DRAFT["sources"], earlier], "body": f"手順は {GUIDE_LINK}"}
        for raw in ({"body": f"短く {GUIDE_LINK}", "refs": ["D2", "F1"]}, {"body": f"短く {GUIDE_LINK}"}):
            items = self.revision({"items": [raw], "note": ""}, draft=draft)
            self.assertEqual(items[0]["body"], f"短く {GUIDE_LINK}")
            self.assertEqual(items[0]["sources"][-1], earlier)

    def test_fills_a_draft_only_with_what_it_can_show(self):
        drafts = [{"title": t, "body": "本文", "sources": list(DRAFT["sources"])} for t in ("登録してください", "総会です", "推測で足したもの")]
        answer = {"items": [{"n": 1, "body": f"本文\n1. 設定を開く {GUIDE_LINK}", "files": [{"path": GUIDE, "quote": "「設定」の「2段階認証」を開く"}]},
                            {"n": 3, "body": "推測", "files": []}, {"n": 9, "body": "x"}, "x"]}
        for limits, kinds in ((FILE_LIMITS, ["discord", "file"]), (LIMITS, ["discord"])):
            got = B.parse_fill(drafts, _looked_up(self.root, answer), self.root / "mail" / "raw", 9, NOW, limits)
            self.assertEqual(got[0]["body"], f"本文\n1. 設定を開く {GUIDE_LINK}")
            self.assertEqual([s["kind"] for s in got[0]["sources"]], kinds)
            self.assertEqual(got[1:], drafts[1:])
        prompt = B.build_fill_prompt(drafts, LIMITS, NOW)
        self.assertIn("### 1. 登録してください\n本文\n\n届いた文:\n- #全体連絡 合成の委員: 総会は1月14日です(抜粋)", prompt)


class ExchangeTests(unittest.TestCase):
    """署名と通信は post_signed(test_news.py)。ここは受け取った形の確かめだけ。"""

    def exchange(self, data):
        with mock.patch.object(B, "post_signed", return_value=data) as sent:
            got = B.exchange(None, b"", None)
        self.assertEqual(sent.call_args.args[2:], ("/v1/bot/board", {"answer": None}))
        return got

    def test_reads_the_search_and_refuses_other_shapes(self):
        good = {"version": 1, "taken": None, "search": SEARCH, "limits": LIMITS}
        self.assertEqual(self.exchange(good), {"revise": None, "search": SEARCH, "limits": LIMITS, "taken": None})
        # 前の版のアプリは、元の記録の数・抜粋・説明の長さを送ってこない。受け取れる大きさのまま渡す
        self.assertEqual(self.exchange({**good, "limits": OLD_LIMITS})["limits"],
                         {**OLD_LIMITS, "sources": 4, "excerpt": 600, "note": 400})
        self.assertEqual(self.exchange({**good, "search": None, "revise": REVISE})["revise"], REVISE)
        # 調べた資料を受け取れる版は、そう知らせてくる。日時の無い資料もある
        self.assertEqual(self.exchange({**good, "sourceKinds": ["discord", "mail", "file"]})["limits"], FILE_LIMITS)
        again = {**REVISE, "earlierNotes": ["短くしました。"], "draft": {**DRAFT, "sources": [{**GUIDE_SOURCE, "at": None, "excerpt": ""}]}}
        self.assertEqual(self.exchange({**good, "search": None, "revise": again})["revise"], again)
        self.assertIsNone(self.exchange(None))
        self.assertIsNone(self.exchange({**good, "search": None})["search"])
        for bad in ([], {**good, "version": 2}, {**good, "limits": {}}, {**good, "limits": {**LIMITS, "items": True}},
                    {**good, "search": {**SEARCH, "id": "1"}}, {**good, "search": {**SEARCH, "cursor": {"mail": 1}}},
                    {**good, "search": {**SEARCH, "known": [{"id": 3, "title": "t", "state": "s"}]}},
                    {**good, "revise": {**REVISE, "comment": None}}, {**good, "revise": {**REVISE, "draft": {**DRAFT, "sources": [{"kind": "line"}]}}},
                    {**good, "revise": {**REVISE, "draft": {**DRAFT, "sources": [{**DRAFT["sources"][0], "at": None}]}}}, {**good, "revise": {**REVISE, "earlierNotes": [1]}}):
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

    def run_once(self, results, *, search=SEARCH, revise=None, ai=True, limits=LIMITS, look=None):
        """results: AI の答え(文字列か例外)を呼ばれた順に。look: 資料を調べながら書いた答え(Found か例外)。無ければ、調べられない設定。"""
        self.answers, self.prompts, self.records, self.looked = [], [], [], []
        queue = list(results)

        def exchange(settings, key, answer):
            self.answers.append(answer)
            if isinstance(search, Exception):
                raise search
            if search == "old":
                return None
            return {"revise": revise if answer is None else None, "search": search if answer is None else None, "limits": limits,
                    "taken": None if answer is None else {"ok": True, "problem": None}}

        async def complete(prompt, model):
            self.prompts.append(prompt)
            result = queue.pop(0)
            if isinstance(result, Exception):
                raise result
            return SimpleNamespace(text=result)

        async def run(prompt, query, *, deadline):
            self.looked.append(prompt)
            if isinstance(look, Exception):
                raise look
            return look

        provider = SimpleNamespace(choose_model=lambda text: "synthetic", complete=complete)
        research = SimpleNamespace(ready=lambda query: look is not None, run=run)
        documents = SimpleNamespace(provider=provider, research=research,
                                    usage_log=SimpleNamespace(record=lambda *a: self.records.append(a[:2]))) if ai else None
        bot = SimpleNamespace(get_cog=lambda name: documents, user=SimpleNamespace(id=77))
        cog = BoardCandidatesCog(bot, None, b"", mirror=self.root, knowledge_dir=self.root, guild_id=9, exchange=exchange)
        with self.assertLogs("iyakusai.board", level="DEBUG"):
            B.log.debug("-")
            outcome = asyncio.run(cog.run_once())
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

    def test_corrects_a_draft_given_back_before_it_searches(self):
        self.post("総会は来月です")
        outcome, _ = self.run_once(['{"items": [{"title": "直した件名", "refs": ["D1"]}], "note": "直しました。"}'], revise=REVISE)
        self.assertEqual((outcome, self.records), ("revised", [("board", "(お知らせの候補の差し戻し)")]))
        got = self.answers[1]
        self.assertEqual((got["revise"], got["outcome"], got["note"], got["reason"], got["items"][0]["title"]), (5, "done", "直しました。", None, "直した件名"))
        self.assertEqual(set(got["items"][0]), {"title", "body", "important", "departments", "endsOn", "reason", "replaces", "sources"})
        self.assertIn("場所も入れて", self.prompts[0])

    def test_looks_things_up_before_it_corrects_a_draft(self):
        found = _looked_up(self.root, {"items": [{"body": "手順", "refs": ["D1"], "files": [{"path": GUIDE, "quote": "「設定」の「2段階認証」を開く"}]}], "note": "足しました。"})
        outcome, _ = self.run_once([], revise=REVISE, limits=FILE_LIMITS, look=found)
        self.assertEqual((outcome, self.prompts, self.records), ("revised", [], [("board", "(お知らせの候補の差し戻し)")]))
        got = self.answers[1]
        self.assertEqual((got["note"], [s["kind"] for s in got["items"][0]["sources"]]), ("足しました。", ["discord", "file"]))
        self.assertIn("このフォルダの資料を調べて書く", self.looked[0])

    def test_corrects_from_the_records_when_it_cannot_look_things_up(self):
        outcome, _ = self.run_once(['{"items": [{"title": "直した件名"}], "note": "直しました。"}'], revise=REVISE, look=AIError("混雑", kind="busy"))
        self.assertEqual((outcome, self.answers[1]["note"]), ("revised", f"{B.NOT_LOOKED_UP}直しました。"))
        self.assertNotIn("このフォルダの資料を調べて書く", self.prompts[0])

    def test_fills_what_the_chosen_drafts_lack(self):
        self.post("登録してください")
        chosen = json.dumps({"items": [{"title": "登録してください", "body": "本文", "refs": ["D1"]}]}, ensure_ascii=False)
        fill = {"items": [{"n": 1, "body": "本文\n1. 設定を開く", "files": [{"path": GUIDE, "quote": "「設定」の「2段階認証」を開く"}]}]}
        self.run_once([chosen], limits=FILE_LIMITS, look=_looked_up(self.root, fill))
        self.assertEqual(self.answers[1]["items"][0]["body"], "本文\n1. 設定を開く")
        self.assertEqual(self.records, [("board", "(お知らせの候補)"), ("board", "(お知らせの候補の下調べ)")])
        # 調べられない・読み取れないときは、選んだ下書きをそのまま渡す。選ばなければ調べない
        for look in (AIError("混雑", kind="busy"), Found(AIResult(text="すみません", model="synthetic"), Trail(self.root))):
            self.run_once([chosen], limits=FILE_LIMITS, look=look)
            self.assertEqual((self.answers[1]["outcome"], self.answers[1]["items"][0]["body"]), ("done", "本文"))
        self.run_once(['{"items": []}'], look=AIError("x", kind="busy"))
        self.assertEqual(self.looked, [])

    def test_says_why_a_draft_was_not_corrected(self):
        for results, ai, words in (([AIError("使えない", kind="limit")], True, "いま答えられません"), (["すみません"], True, "読み取れません"), ([], False, "使えません")):
            outcome, _ = self.run_once(results, revise=REVISE, ai=ai)
            self.assertEqual((outcome, self.answers[1]["outcome"], self.answers[1]["items"]), ("revised", "failed", []))
            self.assertIn(words, self.answers[1]["reason"])

    def test_what_the_app_cannot_take_at_once_is_left_for_the_next_search(self):
        self.post("一つ目", CHANNEL, 2)
        self.post("二つ目", "223456789012345678", 1)
        answers = [json.dumps({"items": [{"title": f"{name}の{n}", "refs": ["D1"]} for n in range(8)]}, ensure_ascii=False)
                   for name in ("一つ目", "二つ目")]
        with mock.patch.object(B, "ROUND_CHARS", 10):
            outcome, _ = self.run_once(answers, limits={**LIMITS, "items": 12})
        self.assertEqual((outcome, self.answers[1]["messages"], self.answers[1]["backlog"]), ("done", 1, 1))
        self.assertEqual(len(self.answers[1]["items"]), 8)
        self.assertEqual(list(self.answers[1]["cursor"]), [CHANNEL])
        with mock.patch.object(B, "ROUND_CHARS", 10):
            self.run_once(answers)
        self.assertEqual((len(self.answers[1]["items"]), self.answers[1]["backlog"]), (16, 0))

    def test_a_first_round_too_big_for_the_app_hands_in_what_fits_and_is_read_again(self):
        self.post("用件がたくさん")
        answer = json.dumps({"items": [{"title": f"用件{n}", "refs": ["D1"]} for n in range(15)]}, ensure_ascii=False)
        outcome, _ = self.run_once([answer], limits={**LIMITS, "items": 12})
        got = self.answers[1]
        self.assertEqual((outcome, len(got["items"]), got["messages"], got["backlog"], got["cursor"]), ("done", 12, 0, 1, {}))
        known = [{"id": f"bc_{n}", "title": x["title"], "state": "候補"} for n, x in enumerate(got["items"])]
        self.run_once([answer], search={**SEARCH, "known": known}, limits={**LIMITS, "items": 12})
        got = self.answers[1]
        self.assertEqual(([x["title"] for x in got["items"]], got["backlog"], list(got["cursor"])), (["用件12", "用件13", "用件14"], 0, [CHANNEL]))

    def test_keeps_the_rounds_before_a_failure(self):
        self.post("一つ目", CHANNEL, 2)
        self.post("二つ目", "223456789012345678", 1)
        with mock.patch.object(B, "ROUND_CHARS", 10):
            outcome, _ = self.run_once(['{"items": []}', AIError("使えない", kind="limit")])
        self.assertEqual((outcome, self.answers[1]["messages"], self.answers[1]["backlog"]), ("done", 1, 1))
        self.assertEqual(list(self.answers[1]["cursor"]), [CHANNEL])


if __name__ == "__main__":
    unittest.main()
