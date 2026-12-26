# -*- coding: utf-8 -*-
"""文書別の要約を検索用ミラーから先に読むこと(KnowledgeBase._read_perdoc・2026-12-26)の試験。"""

from __future__ import annotations

import ast
import sys
import tempfile
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

from iyakusai_bot.knowledge_search import KnowledgeBase  # noqa: E402

DOC = "2026医薬祭/総務部/備品の一覧.xlsx"


def put(base: Path, relative: str, text: str) -> Path:
    path = base / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def perdoc(source: str) -> str:
    return f"fulltext/summaries/perdoc/{source}.md"


class PerdocFromMirrorTests(unittest.TestCase):
    def setUp(self):
        holder = tempfile.TemporaryDirectory(prefix="kb-")
        self.addCleanup(holder.cleanup)
        self.drive = Path(holder.name) / "drive"
        self.mirror = Path(holder.name) / "mirror"
        self.mirror.mkdir()
        self.index(DOC)

    def index(self, *sources: str) -> None:
        rows = "".join(f"備品\tx\t{source}\n" for source in sources)
        put(self.drive, "fulltext/summaries/keyword_index.tsv", "キーワード\t種類\t元パス\n" + rows)

    def search(self, **options) -> list[tuple[str, str]]:
        options.setdefault("mirror_dir", self.mirror)
        kb = KnowledgeBase(self.drive, vector=False, **options)
        return [(e.source, e.text) for e in kb._search_keyword_index(["備品"])]

    def test_the_mirror_is_read_first(self):
        put(self.drive, perdoc(DOC), "ドライブの要約")
        put(self.mirror, perdoc(DOC), "ミラーの要約")
        self.assertEqual(self.search(), [(f"(文書) {DOC}", "ミラーの要約")])

    def test_a_summary_in_the_mirror_does_not_open_the_drive(self):
        put(self.mirror, perdoc(DOC), "ミラーの要約")
        opened = []
        original = Path.read_text

        def read_text(path, *args, **kwargs):
            opened.append(path)
            return original(path, *args, **kwargs)

        Path.read_text = read_text
        try:
            self.search()
        finally:
            Path.read_text = original
        self.assertEqual([p for p in opened if "perdoc" in p.parts], [self.mirror / perdoc(DOC)])

    def test_the_drive_is_used_when_the_mirror_has_none(self):
        put(self.drive, perdoc(DOC), "ドライブの要約")
        expected = [(f"(文書) {DOC}", "ドライブの要約")]
        with self.subTest("ミラーにまだ無い"):
            self.assertEqual(self.search(), expected)
        with self.subTest("同期が書いている最中で空"):
            put(self.mirror, perdoc(DOC), "")
            self.assertEqual(self.search(), expected)
        with self.subTest("ミラーの中身が読めない"):
            (self.mirror / perdoc(DOC)).write_bytes(b"\xff\xfe\xff")
            self.assertEqual(self.search(), expected)
        with self.subTest("ミラーを使わない設定"):
            self.assertEqual(self.search(mirror_dir=None), expected)

    def test_a_document_without_a_summary_is_skipped(self):
        self.assertEqual(self.search(), [])

    def test_the_index_on_the_drive_decides_what_is_shown(self):
        """検索から外した文書の要約がミラーに残っていても出さない。"""
        gone = "2026医薬祭/総務部/外した文書.docx"
        put(self.mirror, perdoc(gone), "備品の古い要約")
        put(self.mirror, perdoc(DOC), "ミラーの要約")
        self.assertEqual([source for source, _ in self.search()], [f"(文書) {DOC}"])

    def test_blocked_documents_stay_blocked(self):
        secret = "2026医薬祭/備品のパスワード一覧.xlsx"
        self.index(secret)
        put(self.mirror, perdoc(secret), "備品の要約")
        self.assertEqual(self.search(), [])

    def test_the_bot_hands_over_the_mirror(self):
        tree = ast.parse((SRC / "iyakusai_bot" / "bot.py").read_text(encoding="utf-8"))
        calls = [node for node in ast.walk(tree)
                 if isinstance(node, ast.Call) and getattr(node.func, "id", "") == "KnowledgeBase"]
        self.assertEqual(len(calls), 1)
        given = {word.arg: ast.unparse(word.value) for word in calls[0].keywords}
        self.assertEqual(given.get("mirror_dir"), "self.cfg.mirror_dir")


if __name__ == "__main__":
    unittest.main()
