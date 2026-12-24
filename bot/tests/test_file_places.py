# -*- coding: utf-8 -*-
"""ファイルの場所の一覧(raw/ファイルの場所.tsv)を、エージェント検索のミラーに入れる試験(2026-12-25)。"""

from __future__ import annotations

import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

from iyakusai_bot import mirror as m  # noqa: E402

ROW = "2026医薬祭/制作物/ポスター.ai\t2026-08-01\thttps://drive.google.com/open?id=1AbC-_0123dEf\n"


class FilePlacesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.root, self.mirror = base / "root", base / "mirror"
        for d in ("discord/digest", "raw"):
            (self.root / d).mkdir(parents=True)
        (self.root / "discord/digest/合成.md").write_text("# 合成\n", encoding="utf-8")
        (self.root / "raw/全ファイル一覧.tsv").write_text("【AI】案.docx\t1\t2026-08-01\n", encoding="utf-8")

    def sync(self) -> str:
        m.sync_mirror(self.root, self.mirror, now=datetime(2026, 12, 25, tzinfo=timezone.utc))
        return (self.mirror / "CLAUDE.md").read_text(encoding="utf-8")

    def test_only_the_narrowed_list_is_mirrored(self):
        (self.root / "raw/ファイルの場所.tsv").write_text("場所\t更新日\tリンク\n" + ROW, encoding="utf-8")
        self.sync()
        self.assertEqual([p.name for p in (self.mirror / "raw").iterdir()], ["ファイルの場所.tsv"])
        self.assertIn(ROW, (self.mirror / "raw/ファイルの場所.tsv").read_text(encoding="utf-8"))

    def test_guide_tells_how_to_look_up_a_place(self):
        guide = self.sync()
        self.assertIn("`raw/ファイルの場所.tsv`", guide)
        self.assertIn(r"`\.ai\t`", guide)
        self.assertIn("`2026医薬祭/` のような現行年度の場所", guide)
        self.assertIn("道順は共有ドライブの直下から", guide)
        self.assertNotIn("{現行年度}", guide)


if __name__ == "__main__":
    unittest.main()
