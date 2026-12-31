# -*- coding: utf-8 -*-
"""/ask の「文書の原文」の年と、案内の「現行は◯年度」をコードに書かない(2026-12-11)の試験。

決まり: 年度(4 月始まり)と前年度の `fulltext/text/<年>医薬祭/` のうち実在するものを載せる。
次の年のフォルダは先にできても年度が替わるまで載せない。案内の年は年度。
- 今日(2026-12)は、対象のフォルダも案内の文も年を直書きしていた版と同じであること
- 年度をまたぐ日(3/31・4/1・新しい年のフォルダが無い/ほぼ空/ある)に、前の年の文書を失わないこと
- 年度で外れた年(前年度より古い)の文書は、大量削除の歯止めで保留せずに消えること
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

from iyakusai_bot import ai_provider as P  # noqa: E402
from iyakusai_bot import mirror as m  # noqa: E402
from iyakusai_bot import org  # noqa: E402

JST = timezone(timedelta(hours=9))
TODAY = datetime(2026, 12, 11, 12, 0, tzinfo=JST)
LAST_DAY = datetime(2027, 3, 31, 23, 59, tzinfo=JST)
NEW_YEAR = datetime(2027, 4, 1, 0, 0, tzinfo=JST)

ROSTER = "fulltext/text/2026医薬祭/総務部/新歓/新入委員オリエンテーション2026.pptx.txt"
# 年を直書きしていた版(main d72ecf8)の対象と案内の文
OLD_DOC_GLOBS = ["fulltext/text/2026医薬祭/**/*.txt", "fulltext/text/委員会運営/**/*.txt"]
OLD_ROSTER_LINE = f"  例: 部長・課長の一覧は `{ROSTER}`\n"


def old_claude_md() -> str:
    """年を直書きしていた版の CLAUDE.md(年の入る所に当時の文字を戻したもの)。"""
    return org.fill(m.CLAUDE_MD.replace("{現行年度}", "2026")
                    .replace("\n{前年度の資料}\n", "\n\n")
                    .replace("{原文の範囲}", "現行年度+委員会運営")
                    .replace("{名簿の例}", OLD_ROSTER_LINE))


class DriveCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root = base / "root"
        self.mirror = base / "mirror"
        self.root.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def put(self, rel: str, body: str = "本文\n"):
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(body, encoding="utf-8")

    def docs(self) -> set[str]:
        base = self.mirror / "fulltext" / "text"
        if not base.exists():
            return set()
        return {p.relative_to(self.mirror).as_posix() for p in base.rglob("*.txt")}

    def claude_md(self) -> str:
        return (self.mirror / "CLAUDE.md").read_text(encoding="utf-8")

    def make_today_drive(self):
        """今の共有ドライブの形: 2026 と、先にできた 2027(23 件)、委員会運営、再編前のアーカイブ。"""
        self.put(ROSTER)
        self.put("fulltext/text/2026医薬祭/外務部/渉外課/協賛.docx.txt")
        self.put("fulltext/text/2027医薬祭/03_内務部/01-会場・設備課/台帳.gsheet.txt")
        self.put("fulltext/text/委員会運営/マニュアル.docx.txt")
        self.put("fulltext/text/委員会再編前ファイル/2023/旧組織.docx.txt")


class DocYearsTests(DriveCase):
    def make_years(self, *years):
        for y in years:
            (self.root / "fulltext" / "text" / f"{y}医薬祭").mkdir(parents=True, exist_ok=True)

    def test_today_is_2026_only_even_though_2027_exists(self):
        self.make_years(2026, 2027)
        self.assertEqual(m.doc_years(self.root, TODAY), [2026])
        self.assertEqual(m.doc_globs(m.doc_years(self.root, TODAY)), OLD_DOC_GLOBS)

    def test_march_31_is_still_2026(self):
        self.make_years(2026, 2027)
        self.assertEqual(m.doc_years(self.root, LAST_DAY), [2026])

    def test_april_1_adds_new_year_and_keeps_previous(self):
        self.make_years(2026, 2027)
        self.assertEqual(m.doc_years(self.root, NEW_YEAR), [2027, 2026])

    def test_april_1_without_new_folder_keeps_previous(self):
        self.make_years(2026)
        self.assertEqual(m.doc_years(self.root, NEW_YEAR), [2026])

    def test_two_years_later_drops_the_oldest(self):
        self.make_years(2026, 2027, 2028)
        self.assertEqual(m.doc_years(self.root, datetime(2028, 4, 1, tzinfo=JST)), [2028, 2027])

    def test_no_text_folder(self):
        self.assertEqual(m.doc_years(self.root, TODAY), [])
        self.assertEqual(m.doc_globs([]), ["fulltext/text/委員会運営/**/*.txt"])


class SyncScopeTests(DriveCase):
    def test_today_matches_the_hard_coded_version(self):
        self.make_today_drive()
        m.sync_mirror(self.root, self.mirror, now=TODAY)
        self.assertEqual(self.docs(), {
            ROSTER,
            "fulltext/text/2026医薬祭/外務部/渉外課/協賛.docx.txt",
            "fulltext/text/委員会運営/マニュアル.docx.txt",
        })
        text = self.claude_md()
        self.assertEqual(text, old_claude_md())
        self.assertIn("現行は **2026年度**。", text)
        self.assertIn(OLD_ROSTER_LINE, text)
        self.assertNotIn("前年度(", text)
        for slot in ("{現行年度}", "{前年度の資料}", "{原文の範囲}", "{名簿の例}"):
            self.assertNotIn(slot, text)

    def test_march_31_is_the_same_as_today(self):
        self.make_today_drive()
        m.sync_mirror(self.root, self.mirror, now=LAST_DAY)
        self.assertNotIn("fulltext/text/2027医薬祭/03_内務部/01-会場・設備課/台帳.gsheet.txt", self.docs())
        self.assertEqual(self.claude_md(), old_claude_md())

    def test_april_1_with_a_nearly_empty_new_folder_keeps_2026(self):
        self.make_today_drive()
        m.sync_mirror(self.root, self.mirror, now=LAST_DAY)
        st = m.sync_mirror(self.root, self.mirror, now=NEW_YEAR)
        self.assertEqual(st["removed"], 0)
        self.assertEqual(self.docs(), {
            ROSTER,
            "fulltext/text/2026医薬祭/外務部/渉外課/協賛.docx.txt",
            "fulltext/text/2027医薬祭/03_内務部/01-会場・設備課/台帳.gsheet.txt",
            "fulltext/text/委員会運営/マニュアル.docx.txt",
        })
        text = self.claude_md()
        self.assertIn("現行は **2027年度**。", text)
        self.assertIn("| **文書の原文**(現行年度+前年度+委員会運営) |", text)
        self.assertIn("`fulltext/text/2026医薬祭/` は前年度(2026年度)の資料。", text)
        # 去年の名簿を「部長・課長の一覧」の例にしない
        self.assertNotIn("例: 部長・課長の一覧は", text)

    def test_april_1_without_a_new_folder_keeps_2026(self):
        self.make_today_drive()
        (self.root / "fulltext/text/2027医薬祭/03_内務部/01-会場・設備課/台帳.gsheet.txt").unlink()
        for d in ("fulltext/text/2027医薬祭/03_内務部/01-会場・設備課", "fulltext/text/2027医薬祭/03_内務部",
                  "fulltext/text/2027医薬祭"):
            (self.root / d).rmdir()
        m.sync_mirror(self.root, self.mirror, now=NEW_YEAR)
        self.assertIn(ROSTER, self.docs())
        text = self.claude_md()
        self.assertIn("現行は **2027年度**。", text)
        self.assertIn("| **文書の原文**(前年度+委員会運営) |", text)
        self.assertIn("`fulltext/text/2026医薬祭/` は前年度(2026年度)の資料。", text)

    def test_new_year_roster_becomes_the_example(self):
        self.make_today_drive()
        self.put("fulltext/text/2027医薬祭/00_全体・引き継ぎ/新入委員オリエンテーション2027.pptx.txt")
        m.sync_mirror(self.root, self.mirror, now=NEW_YEAR)
        self.assertIn("  例: 部長・課長の一覧は "
                      "`fulltext/text/2027医薬祭/00_全体・引き継ぎ/新入委員オリエンテーション2027.pptx.txt`\n",
                      self.claude_md())

    def test_year_that_falls_out_is_removed_without_the_mass_remove_hold(self):
        self.make_today_drive()
        for i in range(80):   # 歯止め(50 件かつ 2 割)を超える数
            self.put(f"fulltext/text/2026医薬祭/会計/{i:03d}.txt")
        for i in range(10):
            self.put(f"fulltext/text/2027医薬祭/会計/{i:03d}.txt")
        m.sync_mirror(self.root, self.mirror, now=datetime(2027, 6, 1, tzinfo=JST))
        self.assertEqual(len([d for d in self.docs() if d.startswith("fulltext/text/2026医薬祭/")]), 82)
        self.put("fulltext/text/2028医薬祭/00_全体/引き継ぎ.txt")
        st = m.sync_mirror(self.root, self.mirror, now=datetime(2028, 4, 1, tzinfo=JST))
        self.assertIsNone(st["hold_reason"])
        self.assertEqual(st["removal_held"], 0)
        self.assertEqual(st["removed"], 82)
        docs = self.docs()
        self.assertFalse([d for d in docs if d.startswith("fulltext/text/2026医薬祭/")])
        self.assertIn("fulltext/text/2028医薬祭/00_全体/引き継ぎ.txt", docs)
        self.assertIn("fulltext/text/2027医薬祭/会計/000.txt", docs)
        self.assertIn("現行は **2028年度**。", self.claude_md())

    def test_vanished_files_of_a_current_year_are_still_held(self):
        """年度で外れた年だけを歯止めから外す。対象の年の文書が大量に消えたら従来どおり保留する。"""
        self.make_today_drive()
        for i in range(80):
            self.put(f"fulltext/text/2026医薬祭/会計/{i:03d}.txt")
        m.sync_mirror(self.root, self.mirror, now=TODAY)
        for i in range(80):
            (self.root / f"fulltext/text/2026医薬祭/会計/{i:03d}.txt").unlink()
        st = m.sync_mirror(self.root, self.mirror, now=TODAY)
        self.assertEqual(st["hold_reason"], "too_many")
        self.assertEqual(st["removal_held"], 80)
        self.assertEqual(st["removed"], 0)


class OneShotPromptTests(unittest.TestCase):
    def test_today_says_2026(self):
        prompt = P.build_prompt("q", "ctx", now=TODAY)
        self.assertIn("現行(2026年度)の体制・方針・担当の根拠にしない", prompt)
        self.assertNotIn("{現行年度}", prompt)
        old = org.fill(P.SYSTEM_INSTRUCTIONS).replace("{現行年度}", "2026").replace("{長さ}", P._LENGTH_DISCORD)
        self.assertTrue(prompt.startswith(old + "\n"))

    def test_switches_on_april_1(self):
        self.assertIn("現行(2026年度)", P.build_prompt("q", "ctx", now=LAST_DAY))
        self.assertIn("現行(2027年度)", P.build_prompt("q", "ctx", now=NEW_YEAR))


if __name__ == "__main__":
    unittest.main()
