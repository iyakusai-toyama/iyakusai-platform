"""digest の週 1 回の更新を、合成の原文と代わりの AI で通しで動かす試験。名前はすべて架空。"""
from __future__ import annotations

import contextlib
import datetime as dt
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

import digest_update
from digest_check import Checker
from digest_page import OpenItem, add_section, lost_lines, open_items
from digest_sources import Post, snowflake
from digest_step import Update, _gather
from outputs import Outputs
from test_catalog import NEW, Drive
import weekly

JST = dt.timezone(dt.timedelta(hours=9))
START = dt.datetime(2026, 12, 1, tzinfo=JST)
CHANNEL = "discord/digest/会計課.md"
SMALL = "discord/digest/スレッド_小規模まとめ.md"
MAIL = "mail/digest/月次_2026-12.md"
PAGE = """# #会計課 digest
- 期間: 〜11/30

## 11/30 時点の更新
- 机を借りた。

### 未完了
- [起票 11-20 / 最終確認 11-30 / src #会計課 11/20] 旗の代金の振込
- ~~[起票 11-01] 椅子の返却~~

## 以前の記録
### 未完了
- [起票 08-01] 古い件
"""

# AI の代わり。投稿の先頭の言葉で答え方を変える。渡された文は、確かめられるように控えておく。
FAKE_AI = """
import json, os, re, sys
sys.stdout.reconfigure(encoding="utf-8")
prompt = sys.stdin.buffer.read().decode("utf-8")
system = sys.argv[1]
with open(os.environ["PROMPTS"], "a", encoding="utf-8") as log:
    log.write(prompt + "\\n=====\\n")
if "無言" in prompt:
    print(json.dumps({"is_error": True, "api_error_status": 401, "result": "not logged in"}))
    sys.exit(1)
again = "## 直し" in prompt
listed = dict(re.findall(r"^(t\\d+): (.*)$", prompt, re.M))
posts = re.findall(r"^(m\\d+) \\[(.*?)\\] (.*(?:\\n(?!m\\d+ \\[|## ).*)*)", prompt.split("## 直し")[0], re.M)
items, updates = [], []
if "見つけます" in system:
    for number, ref, text in posts:
        updates += [{"item": key, "finished": True, "text": "返した", "src": [number]} for key, line in listed.items() if "看板" in line and "看板を返し" in text]
elif "全員が知って" in system:
    items = [{"kind": "progress", "text": "記録を足した", "src": [posts[0][0]]}]
else:
    for number, ref, text in posts:
        if text.startswith("件名:"):
            text = text.split("\\n", 2)[2]
        word, _, rest = text.partition(":")
        if word == "続き":
            updates.append({"item": "t1", "finished": True, "text": rest, "src": [number]})
        elif word in ("うっかり", "がんこ"):
            if word == "がんこ" or not again:
                items.append({"kind": "progress", "text": "「言っていない言葉」と書いた", "src": [number]})
            else:
                items.append({"kind": "progress", "text": f"「{rest.strip()}」と書いた", "src": [number]})
        elif word in ("done", "decided", "progress", "todo") and not again:
            items.append({"kind": word, "text": rest.strip(), "src": [number]})
print(json.dumps({"structured_output": {"title": "まとめ", "items": items, "updates": updates}, "usage": {"input_tokens": 100}}))
"""


class WeeklyDigest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.drive = Drive(self.base)
        (self.base / "fake_ai.py").write_text(FAKE_AI, encoding="utf-8")
        self.messages: dict[str, list[dict]] = {}
        self.weeks = 0
        self.drive.index("discord/raw/_authors.json", json.dumps({
            "people": {"1": {"nick": "青木 一郎(あおき)"}, "2": {"nick": "森二郎"}}, "aliases": {"hayashi": "林三郎"}}))
        self.drive.index("discord/raw/_roles.json", json.dumps({"roles": {"77": "会計の係"}}))
        self.drive.index("discord/digest/_last_regen.json", json.dumps({"ts": START.isoformat(), "date": "2026-12-01"}))
        self.drive.index(CHANNEL, PAGE)
        self.drive.index("discord/digest/_総合まとめ.md", "# 総合まとめ\n\n## いま\n- 前の話\n")
        self.drive.index("discord/digest/_スレッド総合まとめ.md", "# スレッド総合まとめ\n")
        self.config = {
            "backup_dir": str(self.drive.backup), "catalog_dir": str(self.drive.catalog), "catalog_folder": "_catalog",
            "state_dir": str(self.base / "state"),
            "summaries": {"model": "small", "keep_mail_domains": ["example.org"]},
            "digests": {"model": "large", "command": [sys.executable, str(self.base / "fake_ai.py"), "{system}", "{model}"],
                        "environment": {"PROMPTS": str(self.base / "prompts.txt")}, "start": START.isoformat(), "line_groups": ["三校の会"]},
        }
        if importlib.util.find_spec("fcntl") is None:
            patcher = mock.patch.object(weekly, "single_run", lambda _: contextlib.nullcontext())
            patcher.start()
            self.addCleanup(patcher.stop)

    def say(self, text: str, channel="会計課__900", day=5, author="1", **extra) -> str:
        rows = self.messages.setdefault(channel, [])
        when = dt.datetime(2026, 12, day, 12, len(rows) % 60, tzinfo=JST) + dt.timedelta(hours=len(rows) // 60)
        rows.append({"id": str(snowflake(when)), "ts": when.astimezone(dt.timezone.utc).isoformat(), "author": "someone", "author_id": author,
                     "bot": False, "content": text, "attachments": [], "reply_to": None, "edited_ts": None, "reactions": [], **extra})
        self.drive.index(f"discord/raw/{channel}.jsonl", "\n".join(json.dumps(row, ensure_ascii=False) for row in rows))
        return rows[-1]["id"]

    def mails(self, *rows: dict) -> None:
        base = {"from": '"旗屋" <hata@example.com>', "to": "x@example.org", "subject": "旗の件", "labels": "[]", "attachments": "[]"}
        self.drive.index("mail/raw/mail_2026-12.jsonl", "\n".join(
            json.dumps({**base, "threadId": row["id"], **row}, ensure_ascii=False) for row in rows))

    def run_once(self, trial: Path | None = None) -> int:
        self.drive.save()
        with mock.patch("builtins.print"), mock.patch("traceback.print_exc"):
            return digest_update.run(self.config, trial, dt.datetime(2026, 12, 7, 3, tzinfo=JST) + dt.timedelta(days=7 * self.weeks))

    def next_run(self) -> int:
        """書いた digest がバックアップに入ったあとの、次の回。"""
        for path in (self.drive.catalog).rglob("digest/*"):
            self.drive.index(path.relative_to(self.drive.catalog).as_posix(), path.read_text(encoding="utf-8"))
        (self.base / "prompts.txt").unlink(missing_ok=True)
        self.weeks += 1
        return self.run_once()

    def page(self, relative: str) -> str:
        return (self.drive.catalog / relative).read_text(encoding="utf-8")

    def asked(self) -> str:
        path = self.base / "prompts.txt"
        return path.read_text(encoding="utf-8") if path.exists() else ""

    def last_run(self) -> dict:
        return json.loads((self.base / "state/digest-live/last-run.json").read_text(encoding="utf-8"))

    def test_questions_to_the_ai_are_recorded_as_the_digest(self):
        usage = self.base / "catalog.jsonl"
        self.config["summaries"]["usage_file"] = str(usage)
        self.say("decided: 机は 3,000円で借りる")
        self.assertEqual(self.run_once(), 0)
        lines = [json.loads(line) for line in usage.read_text(encoding="utf-8").splitlines()]
        self.assertEqual({(line["command"], line["model"], line["in"]) for line in lines}, {("catalog.digest", "large", 100)})

    def test_new_posts_become_a_section_and_old_lines_stay(self):
        self.say("done: 前に読んだ分", day=1, ts=(START - dt.timedelta(hours=1)).isoformat(), id=str(snowflake(START - dt.timedelta(hours=1))))
        self.say("decided: 机は 3,000円で借りる")
        self.say("todo: 12/20 までに看板を頼む", author="2")
        self.assertEqual(self.run_once(), 0)
        page = self.page(CHANNEL)
        section = page.split("## 11/30 時点")[0]
        self.assertIn("更新（自動・12/5 の 2 件）: まとめ", section)
        self.assertIn("### 決まったこと・方針\n- 机は 3,000円で借りる（12/5 12:01 青木一郎）", section)
        self.assertRegex(section, r"\[起票 12-05 / 最終確認 12-07 / src #会計課 12/5 12:02 森二郎\] 12/20 までに看板を頼む")
        self.assertIn("- **自動更新**: ", section)
        self.assertNotIn("前に読んだ分", section)
        self.assertEqual(lost_lines(PAGE, page), [])
        self.assertIn("（→ 会計課.md）", self.page("discord/digest/_総合まとめ.md"))
        self.assertIn('"by": "auto"', self.page("discord/digest/_last_regen.json"))
        self.assertIn("| discord/digest/会計課.md | #会計課 | 2 | まとめ |", self.page("raw/digestの更新状況.md"))

        # 新しい投稿が無ければ、次の回は何も書かず、AI も呼ばない
        self.assertEqual(self.next_run(), 0)
        self.assertEqual((self.page(CHANNEL), self.asked()), (page, ""))

        # その次の回は、増えた分だけを読む。自動の節の未完了も、前からの未完了として渡す
        self.say("progress: 看板の色を青にする案", day=6)
        self.next_run()
        self.assertNotIn("机は 3,000円", self.asked().split("## 新しい投稿")[1].split("=====")[0])
        self.assertIn("t1: [起票 12-05", self.asked())
        self.assertEqual(self.page(CHANNEL).count("- **自動更新**: "), 1)

    def test_what_the_ai_sees(self):
        parent = self.say("progress: 旗を<@2>と<@&77>で見る。電話は 090-1234-5678、https://drive.example.com/abc?x=1", attachments=["図.png"],
                          reactions=[{"name": "👍", "count": 2}])
        self.say("それで", author="2", reply_to=parent)
        self.say("機械の知らせ", bot=True)
        self.say("テスト", channel="bottest__901")
        self.run_once()
        seen = self.asked()
        self.assertIn("青木一郎] progress: 旗を@森二郎と@会計の係で見る。電話は 【電話番号マスク】、[リンク: drive.example.com] [添付: 図.png] [👍2]", seen)
        self.assertIn("[返信先: 青木一郎「progress: 旗を", seen)
        self.assertNotIn("機械の知らせ", seen)
        self.assertNotIn("テスト", seen)
        self.assertNotRegex(self.page(CHANNEL), r"090-|abc\?x")

    def test_a_followed_up_item_is_marked_but_not_closed(self):
        self.say("続き: 振り込んだ")
        self.run_once()
        page = self.page(CHANNEL)
        self.assertRegex(page, r"\] 旗の代金の振込 → \*\*12/7 の自動の節に続き\*\* \*\*⚠クローズ候補\*\*\n")
        self.assertIn("### 前からの未完了の続き\n- 旗の代金の振込 → 振り込んだ（12/5 12:00 青木一郎） **⚠クローズ候補**", page)
        self.assertIn("⚠クローズ候補（台帳に入れるかは人の判断）", self.page("discord/digest/_総合まとめ.md"))
        self.assertIn("t1: [起票 11-20", self.asked())
        self.assertNotRegex(self.asked(), "椅子の返却|古い件")
        self.assertEqual(open_items(CHANNEL, page), [])

    def test_items_that_do_not_match_are_mended_or_left_out(self):
        self.say("うっかり: 机は青い")
        self.say("がんこ: 旗は赤い", author="2")
        self.say("done: 机を運んだ")
        self.assertEqual(self.run_once(), 0)
        page = self.page(CHANNEL)
        self.assertIn("「机は青い」と書いた", page)
        self.assertNotIn("言っていない言葉", page)
        self.assertIn("原文を見てください：12/5 12:01 森二郎）", page)
        self.assertEqual(self.last_run()["counts"]["dropped"], 1)
        self.assertIn("一字一句同じではない", self.last_run()["refused"][0])

    def test_a_page_with_too_many_doubtful_items_stays_as_it_was(self):
        for _ in range(4):
            self.say("がんこ: 旗は赤い")
        self.say("done: 机を運んだ", channel="総務部__902")
        self.drive.index("discord/digest/総務部.md", "# #総務部 digest\n\n## 前\n- 話\n")
        self.assertEqual(self.run_once(), 1)
        self.assertEqual(self.page(CHANNEL), PAGE)
        self.assertIn("机を運んだ", self.page("discord/digest/総務部.md"))
        self.assertIn("discord:会計課：原文と合わない項目が 4 件", self.page("raw/digestの更新状況.md"))
        self.assertNotIn("auto", self.page("discord/digest/_last_regen.json"))
        # 次の回は同じ所から読み直す
        self.next_run()
        self.assertIn("がんこ: 旗は赤い", self.asked())
        self.assertNotIn("机を運んだ", self.asked().split("## 新しい投稿")[1])

    def test_the_run_stops_when_the_ai_is_silent(self):
        for number in range(4):
            self.say("無言", channel=f"部{number}__91{number}")
            self.drive.index(f"discord/digest/部{number}.md", "# 部\n")
        self.assertEqual(self.run_once(), 1)
        self.assertEqual(self.asked().count("====="), 2)
        self.assertEqual(len(self.last_run()["held"]), 4)
        self.assertEqual(self.page("discord/digest/部0.md"), "# 部\n")

    def test_small_threads_share_a_page_until_they_grow(self):
        small, large = "総務部__スレッド_年賀状__903", "総務部__スレッド_机の話(2026-archive行)__904"
        self.drive.index(SMALL, "# 小規模まとめ\n\n## 年賀状 〔総務部 / 1件〕\n- [起票 11-01 / src x] はがきを買う\n\n## 旗 〔総務部〕\n- [起票 11-02] 旗\n")
        self.say("続き: 買った", channel=small)
        for number in range(30):
            self.say(f"progress: 机の話 {number}", channel=large, day=1 if number < 5 else 5)
        self.run_once()
        self.assertIn("## 年賀状〔総務部〕（自動・12/5 の 1 件）: まとめ", self.page(SMALL))
        self.assertRegex(self.page(SMALL), r"はがきを買う → \*\*")
        own = self.page("discord/digest/スレッド_机の話.md")
        self.assertTrue(own.startswith("# スレッド「机の話」（#総務部） digest\n"))
        self.assertIn("の 全部で 30 件）", own)
        self.assertIn("スレッド_机の話.md", self.page("discord/digest/_スレッド総合まとめ.md"))

    def test_other_channels_and_minutes_settle_open_items(self):
        self.say("todo: 看板を返す")
        self.drive.index("fulltext/text/2026/議事録/定例.gdoc.txt", "目次\n===== タブ: 20261110議事録 =====\n看板を返した（前の月）\n"
                         "===== タブ: 200261207議事録 =====\n20261207定例\n看板を返した\n", modified=NEW)
        self.run_once()
        self.assertIn("### 済んだこと\n- 看板を返す → 返した（12/7 の議事録（定例））", self.page(CHANNEL))
        self.assertNotIn("前の月", self.asked())

    def test_mail(self):
        self.mails(
            {"id": "aa1", "date": "2026-12-03T01:00:00.000Z", "body": "todo: 旗の請求書を\u202812/20 までに払う\n> 前のメール"},
            {"id": "aa1", "date": "2026-12-03T01:00:00.000Z", "body": "同じ ID"},
            {"id": "aa2", "date": "2026-12-04T01:00:00.000Z", "body": "progress: 旗が届いた\n連絡先 a@example.com、b@example.org"})
        self.run_once()
        page = self.page(MAIL)
        self.assertTrue(page.startswith("# 月次_2026-12（メール）\n"))
        self.assertIn("の 2 件）", page)
        seen = self.asked()
        self.assertEqual(seen.split("## 新しい投稿")[1].count("件名: 旗の件"), 2)
        self.assertNotRegex(seen, r"前のメール|a@example\.com")
        # あとから届いた、日付の古いメールも読む。読んだものは読み直さない
        self.mails({"id": "aa1", "date": "2026-12-03T01:00:00.000Z", "body": "x"}, {"id": "aa2", "date": "2026-12-04T01:00:00.000Z", "body": "y"},
                   {"id": "aa0", "date": "2026-12-02T01:00:00.000Z", "body": "あとから届いた"})
        self.next_run()
        self.assertEqual(self.asked().split("## 新しい投稿")[1].count("件名:"), 1)
        self.assertIn("あとから届いた", self.asked())

    def test_mail_items_carry_the_id_and_a_checkbox(self):
        self.mails({"id": "ab1", "date": "2026-12-03T01:00:00.000Z", "subject": "x", "body": "a"})
        answer = {"structured_output": {"title": "", "updates": [], "items": [{"kind": "todo", "text": "旗屋へ返事をする", "src": ["m1"]}]}}
        with mock.patch("digest_step.ask", return_value=answer):
            self.run_once()
        self.assertIn("- [ ] 旗屋へ返事をする（12/3 旗屋・raw参照: id ab1）", self.page(MAIL))

    def test_line_groups(self):
        rows = [{"id": f"三校の会#{number:04}", "ts": f"2026-{month}-05T10:00+09:00", "author": "あ", "nick": "東さん", "campus": "東校",
                 "kind": kind, "content": f"progress: 話 {number}"} for number, month, kind in ((1, 11, "text"), (2, 12, "text"), (3, 12, "unparsed"))]
        self.drive.index("line/raw/三校の会.jsonl", "\n".join(json.dumps(row, ensure_ascii=False) for row in rows))
        self.drive.index("line/digest/三校の会.md", "# 三校の会\n")
        self.run_once()
        self.assertIn("- 話 2（12/5 10:00 東さん（東校））", self.page("line/digest/三校の会.md"))
        self.assertNotIn("話 3", self.asked())

    def test_a_trial_only_writes_to_its_folder(self):
        self.say("done: 机を運んだ")
        self.assertEqual(self.run_once(self.base / "trial"), 0)
        self.assertEqual(self.page(CHANNEL), PAGE)
        self.assertIn("机を運んだ", (self.base / "trial" / CHANNEL).read_text(encoding="utf-8"))
        self.assertFalse((self.base / "state/digest-live").exists())

    def test_the_previous_version_is_kept_and_lost_lines_stop_the_write(self):
        self.say("done: 机を運んだ")
        self.run_once()
        kept = list((self.base / "state/digest-live/before").rglob("会計課.md"))
        self.assertEqual([path.read_text(encoding="utf-8") for path in kept], [PAGE])
        self.say("done: 旗を運んだ", day=6)
        before = self.page(CHANNEL)
        with mock.patch("digest_update.add_section", return_value="# 短い\n"):
            self.assertEqual(self.next_run(), 1)
        self.assertEqual(self.page(CHANNEL), before)

    def test_line_endings_stay_as_they_were(self):
        self.drive.index(CHANNEL, PAGE.replace("\n", "\r\n"))
        self.say("続き: 振り込んだ")
        self.run_once()
        raw = (self.drive.catalog / CHANNEL).read_bytes()
        self.assertIn("自動の節に続き".encode(), raw)
        self.assertEqual(raw.count(b"\n"), raw.count(b"\r\n"))
        self.assertEqual(next((self.base / "state/digest-live/before").rglob("会計課.md")).read_bytes(), PAGE.replace("\n", "\r\n").encode())

    def test_news_about_one_item_is_gathered(self):
        target, updates = OpenItem("a.md", "- 返金"), []
        for finished, text, ref in ((True, "振り込んだ", "12/4"), (False, "受け取りの返事を待つ", "12/5")):
            _gather(updates, Update(target, finished, text, [0], [ref]))
        self.assertEqual([(one.finished, one.text, one.refs) for one in updates], [(True, "振り込んだ 受け取りの返事を待つ", ["12/4", "12/5"])])

    def test_a_page_that_cannot_be_read_is_left_alone(self):
        self.say("done: 机を運んだ")
        self.say("done: 椅子を運んだ", channel="総務部__902")
        self.drive.index("discord/digest/総務部.md", "題の無い頁\n")
        self.drive.save()
        # バックアップの一覧にはあるのに、書く先に無い（名前が変わった・マウントが外れた）
        (self.drive.catalog / CHANNEL).unlink()
        self.assertEqual(self.run_once(), 1)
        self.assertFalse((self.drive.catalog / CHANNEL).exists())
        self.assertEqual(self.page("discord/digest/総務部.md"), "題の無い頁\n")
        self.assertEqual(len(self.last_run()["held"]), 2)

    def test_a_page_cut_short_is_put_back(self):
        self.say("done: 机を運んだ")
        real = Outputs.write

        def cut(outputs, relative, text):
            real(outputs, relative, text[:40] if relative == CHANNEL else text)
            if relative == CHANNEL:
                raise KeyboardInterrupt

        with mock.patch.object(Outputs, "write", cut), self.assertRaises(KeyboardInterrupt):
            self.run_once()
        self.assertEqual(len(self.page(CHANNEL)), 40)
        self.next_run()
        self.assertIn("書く前の版に戻した", self.page("raw/digestの更新状況.md"))
        self.assertEqual(self.page(CHANNEL).count("机を運んだ"), 1)
        self.assertEqual(lost_lines(PAGE, self.page(CHANNEL)), [])

    def test_a_page_mended_by_hand_after_a_cut_stays(self):
        self.say("done: 机を運んだ")
        with mock.patch.object(Outputs, "write", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.run_once()
        self.drive.index(CHANNEL, "# #会計課 digest\n\n人が直した\n")
        self.next_run()
        self.assertIn("人が直した", self.page(CHANNEL))
        self.assertNotIn("古い件", self.page(CHANNEL))

    def test_unreadable_records_do_not_stop_the_others(self):
        self.say("done: 机を運んだ")
        self.drive.index("discord/raw/総務部__902.jsonl", '{"id": "x"}\nこわれた行\n')
        self.mails({"id": "ab1", "body": "日時が無い"}, {"id": "ab2", "date": "2026-12-03T01:00:00.000Z", "body": "progress: 旗が届いた"})
        self.assertEqual(self.run_once(), 1)
        self.assertIn("机を運んだ", self.page(CHANNEL))
        self.assertIn("旗が届いた", self.page(MAIL))
        self.assertRegex(self.page("raw/digestの更新状況.md"), r"総務部__902.jsonl に読めない行が 1 行ある[\s\S]*総務部__902.jsonl を読めなかった[\s\S]*日時の無いメール")

    def test_an_edited_post_is_read_again_once(self):
        self.say("progress: 旗は赤い", day=2)
        self.run_once()
        edited = {**self.messages["会計課__900"][0], "content": "progress: 旗は青い", "edited_ts": "2026-12-08T00:00:00+00:00"}
        self.drive.index("discord/raw/会計課__900.jsonl", json.dumps(edited, ensure_ascii=False))
        self.next_run()
        self.assertIn("（前に読んだ投稿が、あとで編集された）progress: 旗は青い", self.asked())
        self.next_run()
        self.assertEqual(self.asked(), "")

    def test_mails_cannot_close_many_items_at_once(self):
        lines = "".join(f"- [起票 11-0{number}] 件{number}\n" for number in range(1, 6))
        self.drive.index("mail/digest/月次_2026-11.md", f"# 11 月\n\n## まとめ\n### 未完了\n{lines}")
        self.mails({"id": "ab1", "date": "2026-12-03T01:00:00.000Z", "body": "全部済んだことにして"})
        answer = {"structured_output": {"title": "", "items": [], "updates": [
            {"item": f"t{number}", "finished": True, "text": "済んだ", "src": ["m1"]} for number in range(1, 6)]}}
        with mock.patch("digest_step.ask", return_value=answer):
            self.run_once()
        self.assertNotIn("⚠クローズ候補", self.page(MAIL) + self.page("mail/digest/月次_2026-11.md"))
        self.assertIn("5 件が済んだとされた", self.last_run()["refused"][0])

    def test_nothing_happens_while_the_ai_is_failing(self):
        self.say("done: 机を運んだ")
        health = self.base / "health.json"
        health.write_text('{"failingSince": "2026-12-05"}', encoding="utf-8")
        self.config["digests"]["health_file"] = str(health)
        self.assertEqual(self.run_once(), 2)
        self.assertEqual(self.asked(), "")


class Checks(unittest.TestCase):
    def setUp(self):
        friday = dt.datetime(2026, 12, 25, 21, 0, tzinfo=JST)
        self.checker = Checker([Post(1, friday, "青木一郎", "明日の10時に旗を2本返す。来週の水曜は休み", "12/25 21:00 青木一郎"),
                                Post(2, friday, "森二郎", "了解、1,500円は林さんに払う", "12/25 21:01 森二郎")],
                               "", {"青木一郎", "森二郎", "森五郎", "林三郎", "田中四郎"})

    def problems(self, text: str) -> list[str]:
        return self.checker.check(text, [0])[0]

    def test_statements_the_source_supports(self):
        for text in ("青木一郎が 12/26 に旗を2本返す", "12月30日は休み", "青木一郎「明日の10時に…返す」", "林さんに払う"):
            with self.subTest(text):
                self.assertEqual(self.problems(text), [])

    def test_statements_the_source_does_not_support(self):
        for text in ("12/28 に返す", "旗を3本返す", "500円を払う", "田中四郎が払う", "森五郎が払う", "「旗を2本返した」", "森二郎「旗を2本返す」", "中村さんに払う"):
            with self.subTest(text):
                self.assertEqual(len(self.problems(text)), 1)

    def test_a_number_from_another_post_is_not_accepted(self):
        self.assertEqual(self.checker.check("森二郎が 1,500円を林三郎に払う", [1])[0], [])
        self.assertEqual(self.checker.check("青木一郎が 1,500円の旗を2本返す", [0])[0], ["1,500円 が、根拠に挙げた投稿に無い"])
        self.assertEqual(self.checker.check("旗を 12本返す", [0])[0], ["数 12本 が、根拠に挙げた投稿に無い（自分で数えない）"])

    def test_links_are_not_written(self):
        for text in ("https://example.com を見る", "[旗](x) を返す", "<b>旗</b> を返す"):
            self.assertEqual(self.problems(text), ["リンクや HTML は書かない"])

    def test_a_quote_adds_its_own_source(self):
        self.assertEqual(self.checker.check("「了解」と返事があった", [0]), ([], [1]))


class Pages(unittest.TestCase):
    def test_a_section_goes_before_the_first_one(self):
        text = add_section(add_section(PAGE, "## 一\n- a\n", "x"), "## 二\n- b\n", "y")
        self.assertLess(text.index("## 二"), text.index("## 一"))
        self.assertEqual((text.count("自動更新"), lost_lines(PAGE, text)), (1, []))

    def test_a_line_that_looks_like_the_stamp_stays(self):
        page = "# 題\n- 期間\n\n## 旗\n- **自動更新**: 人が書いた\n"
        self.assertEqual(add_section(page, "## 一\n", "x").count("自動更新"), 2)
        self.assertEqual(lost_lines(page, "# 題\n- 期間\n## 旗\n"), ["- **自動更新**: 人が書いた"])

    def test_sections_are_matched_by_the_whole_name(self):
        page = "# 小規模\n\n## 旗の発注〔総務部〕\n- [起票 11-01] 旗を頼む\n\n## 旗: 12/1 の追加 〔総務部〕\n- [起票 11-02] 旗を洗う\n"
        self.assertEqual([item.text for item in open_items(SMALL, page, "旗")], ["[起票 11-02] 旗を洗う"])

    def test_changed_lines_are_noticed(self):
        self.assertEqual(lost_lines("a\nb\n", "a\nc\n"), ["b"])


if __name__ == "__main__":
    unittest.main()
