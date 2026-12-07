# -*- coding: utf-8 -*-
"""Discord 以前のチャット(Google Chat)の要約 gchat/digest を検索源に足した試験(2026-12-08)。

- /ask の digest の層が gchat/digest の節を返す
- エージェント検索のミラーに gchat/digest の要約が入り、原文(gchat/raw)は入らない
- 意味検索の索引の材料に gchat/digest が入る。無い環境(試験・デモ)では止まらない
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

from iyakusai_bot import mirror as m  # noqa: E402
from iyakusai_bot import semantic_index as si  # noqa: E402
from iyakusai_bot.knowledge_search import DEFAULT_DIGEST_ROOTS, KnowledgeBase  # noqa: E402

GCHAT_DIGEST = "# 合成スペース digest\n\n## 決定事項\n- 2026-02-17: 定例ミーティングの曜日は月曜(投票)\n"
GCHAT_RAW = '{"id": "合成#0001", "ts": "2026-02-17T09:49:38+09:00", "author": "合成", "content": "原文"}\n'


class GchatDigestTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root = base / "root"
        self.mirror = base / "mirror"
        for d in ("discord/digest", "mail/digest", "line/digest", "カタログ", "fulltext/summaries"):
            (self.root / d).mkdir(parents=True)
        (self.root / "discord/digest/合成.md").write_text("# 合成\n\n## 要点\n- 本文\n", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def _add_gchat(self):
        (self.root / "gchat/digest").mkdir(parents=True)
        (self.root / "gchat/raw").mkdir(parents=True)
        (self.root / "gchat/digest/合成スペース.md").write_text(GCHAT_DIGEST, encoding="utf-8")
        (self.root / "gchat/raw/合成スペース.jsonl").write_text(GCHAT_RAW, encoding="utf-8")

    def test_default_roots_include_gchat(self):
        self.assertIn("gchat/digest", DEFAULT_DIGEST_ROOTS)
        self.assertIn("gchat/digest", si.DIGEST_ROOTS)
        self.assertIn("gchat/digest/*.md", m.PLAIN_GLOBS)

    def test_ask_digest_tier_returns_gchat_section(self):
        self._add_gchat()
        kb = KnowledgeBase(self.root, discord_raw=False, vector=False)
        hits = kb._search_digests(["定例", "曜日"])
        self.assertTrue(any(Path(e.source).as_posix() == "gchat/digest/合成スペース.md" for e in hits), hits)

    def test_mirror_copies_digest_but_not_raw(self):
        self._add_gchat()
        m.sync_mirror(self.root, self.mirror)
        self.assertTrue((self.mirror / "gchat/digest/合成スペース.md").is_file())
        self.assertFalse((self.mirror / "gchat/raw").exists())

    def test_semantic_sources_with_and_without_gchat(self):
        # 取り込んでいない環境では空として扱い、止まらない
        names = si.source_paths(self.root, "digest")
        self.assertFalse(any(n.startswith("gchat/") for n in names))
        self._add_gchat()
        names = si.source_paths(self.root, "digest")
        self.assertIn("gchat/digest/合成スペース.md", names)
        self.assertFalse(any(n.startswith("gchat/raw") for n in names))

    def test_required_roots_still_required(self):
        # 必須のフォルダが無いとき(マウントが外れたとき)は従来どおり止まる
        (self.root / "discord/digest/合成.md").unlink()
        (self.root / "discord/digest").rmdir()
        with self.assertRaises(si.IndexErrorBase):
            si.source_paths(self.root, "digest")


if __name__ == "__main__":
    unittest.main()
