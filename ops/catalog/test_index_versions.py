"""意味検索の索引の古い版の片付けの試験。"""
from __future__ import annotations

import ast
import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import time
import unittest

import index_versions_step
from index_versions_step import FILES, FOLDERS, remove_old_versions
from outputs import Outputs

HERE = Path(__file__).resolve().parent


class OldIndexVersions(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.config = {"catalog_dir": str(self.root), "index_versions": {"keep": 3}}

    def version(self, kind: str, number: int, **manifest) -> Path:
        folder = self.root / FOLDERS[kind] / "generations" / f"{number:044x}"
        folder.mkdir(parents=True)
        (folder / "vectors.npy").write_bytes(b"v" * 1_000_000)
        (folder / "rows.jsonl").write_text("{}\n", encoding="utf-8")
        (folder / "manifest.json").write_text(json.dumps({"kind": kind, "built_at": 1000.0 + number, **manifest}), encoding="utf-8")
        return folder

    def versions(self, kind: str, count: int) -> list[Path]:
        made = [self.version(kind, number) for number in range(1, count + 1)]
        self.use(made[-1])
        return made

    @staticmethod
    def use(folder: Path) -> None:
        (folder.parents[1] / "current.json").write_text(json.dumps({"schema": 1, "generation": folder.name}), encoding="utf-8")

    def left(self, kind: str) -> list[int]:
        return sorted(int(path.name, 16) for path in (self.root / FOLDERS[kind] / "generations").iterdir())

    def clean(self, trial: Path | None = None) -> dict:
        with contextlib.redirect_stdout(io.StringIO()):
            return remove_old_versions(Outputs(self.root, trial or self.root), self.config)

    def test_newest_versions_and_the_one_in_use_are_kept(self):
        raw = self.versions("raw", 6)
        self.use(raw[0])  # 前の版に戻して使っている
        self.versions("mail", 2)
        old_shape = self.root / FOLDERS["raw"] / "vectors.npy"
        old_shape.write_bytes(b"old")
        self.assertEqual(self.clean(), {"versions_kept": 6, "versions_removed": 2, "freed_mb": 2})
        self.assertEqual((self.left("raw"), self.left("mail")), ([1, 4, 5, 6], [1, 2]))
        self.assertTrue(old_shape.exists())
        self.assertEqual(self.clean()["versions_removed"], 0)

    def test_order_follows_the_time_it_was_built(self):
        for number, built_at in ((1, 9.0), (2, 1.0), (3, 8.0), (4, 7.0)):
            last = self.version("digest", number, built_at=built_at)
        self.use(last)
        self.clean()
        self.assertEqual(self.left("digest"), [1, 3, 4])

    def test_unfinished_or_unfamiliar_folders_are_not_touched(self):
        folders = self.versions("raw", 8)
        (folders[0] / "manifest.json").unlink()
        (folders[1] / "人が置いたメモ.txt").write_text("残す", encoding="utf-8")
        (folders[2] / "manifest.json").write_text("{", encoding="utf-8")
        counts = self.clean()
        self.assertEqual(self.left("raw"), [1, 2, 3, 6, 7, 8])
        self.assertEqual((counts["versions_removed"], counts["versions_unknown"]), (2, 3))

    def test_removal_that_stopped_halfway_is_finished_the_next_night(self):
        folders = self.versions("raw", 6)
        (folders[0] / "vectors.npy").unlink()
        for name in FILES:
            (folders[1] / name).unlink()
            (folders[2] / name).unlink()
        two_days_ago = time.time() - 2 * 24 * 3600
        os.utime(folders[1], (two_days_ago, two_days_ago))
        self.clean()
        self.assertEqual(self.left("raw"), [3, 4, 5, 6])  # 3 は、いま作り始めたばかりかもしれない

    def test_nothing_is_removed_when_the_version_in_use_is_missing(self):
        self.versions("digest", 5)
        (self.versions("raw", 5)[-1] / "manifest.json").unlink()
        with self.assertRaisesRegex(ValueError, "使っている版が見つからない"):
            self.clean()
        self.assertEqual((self.left("digest"), self.left("raw")), ([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]))

    def test_trial_and_the_listing_remove_nothing(self):
        self.versions("raw", 5)
        self.assertEqual(self.clean(self.root / "trial")["versions_removed"], 2)
        settings = self.root / "config.json"
        settings.write_text(json.dumps(self.config), encoding="utf-8")
        with contextlib.redirect_stdout(io.StringIO()) as shown:
            index_versions_step.main(["--config", str(settings), "--keep", "2"])
        self.assertIn("残す 2 版・消す 3 版", shown.getvalue())
        self.assertEqual(self.left("raw"), [1, 2, 3, 4, 5])

    def test_keeping_only_one_version_is_refused(self):
        self.versions("raw", 2)
        self.config["index_versions"]["keep"] = 1
        with self.assertRaisesRegex(ValueError, "2 以上"):
            self.clean()
        self.assertEqual(self.left("raw"), [1, 2])

    def test_folders_and_files_are_the_ones_the_index_builder_writes(self):
        source = (HERE.parents[1] / "bot/src/iyakusai_bot/semantic_index.py").read_text(encoding="utf-8")
        found = next(ast.literal_eval(node.value) for node in ast.parse(source).body
                     if isinstance(node, ast.Assign) and node.targets[0].id == "INDEX_DIRS")
        self.assertEqual(found, FOLDERS)
        for name in FILES:
            self.assertIn(f"staging/'{name}'", source)


if __name__ == "__main__":
    unittest.main()
