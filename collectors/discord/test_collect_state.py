# -*- coding: utf-8 -*-
"""Discord の収集の状態ファイル(_state.json)の読み書きの試験(2026-12-07)。

12/4 03:34 に _state.json が 0 バイトになり、読めずに収集が 3 日余り止まった。空・壊れた・無い状態ファイルは
raw の最後の発言から作り直し、書くときは一時ファイルから置き換える。合成データだけを使い、Discord には触れない。
"""

import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

import collect_discord_v2 as C


def line(mid: str, text: str = "合成の発言") -> str:
    return json.dumps({"id": mid, "ts": "2026-12-03T15:52:58+00:00", "author": "委員A", "content": text},
                      ensure_ascii=False) + "\n"


class StateTests(unittest.TestCase):
    def setUp(self):
        self.raw = Path(tempfile.mkdtemp(prefix="discord-raw-"))
        self.addCleanup(shutil.rmtree, self.raw, ignore_errors=True)
        self.state = self.raw / "_state.json"
        (self.raw / "企画課__1000000000000000011.jsonl").write_text(
            line("1500000000000000001") + line("1500000000000000009"), encoding="utf-8")
        (self.raw / "企画課__スレッド_看板__1000000000000000022.jsonl").write_text(
            line("1500000000000000005"), encoding="utf-8")
        # 改名で同じ ID のファイルが 2 つ: 新しい(大きい)ほうを取る
        (self.raw / "旧企画課__1000000000000000011.jsonl").write_text(line("1500000000000000003"), encoding="utf-8")
        # 状態の対象にしないもの
        (self.raw / "_edits.jsonl").write_text(line("1599999999999999999"), encoding="utf-8")
        (self.raw / "メモ.jsonl").write_text(line("1599999999999999998"), encoding="utf-8")

    def expected(self):
        return {"1000000000000000011": "1500000000000000009", "1000000000000000022": "1500000000000000005"}

    def test_valid_state_is_used_as_is(self):
        self.state.write_text(json.dumps({"1000000000000000011": "1400000000000000000"}), encoding="utf-8")
        self.assertEqual(C.load_state(self.state, self.raw), {"1000000000000000011": "1400000000000000000"})

    def test_empty_state_is_rebuilt_from_raw(self):
        self.state.write_text("", encoding="utf-8")
        self.assertEqual(C.load_state(self.state, self.raw), self.expected())

    def test_broken_state_is_rebuilt_from_raw(self):
        self.state.write_text('{"1000000000000000011": "15', encoding="utf-8")
        self.assertEqual(C.load_state(self.state, self.raw), self.expected())
        self.state.write_text("[]", encoding="utf-8")   # 形の違う中身も同じ
        self.assertEqual(C.load_state(self.state, self.raw), self.expected())

    def test_missing_state_with_raw_continues_from_raw(self):
        self.assertEqual(C.load_state(self.state, self.raw), self.expected())

    def test_missing_state_without_raw_starts_empty(self):
        empty = Path(tempfile.mkdtemp(prefix="discord-raw-empty-"))
        self.addCleanup(shutil.rmtree, empty, ignore_errors=True)
        self.assertEqual(C.load_state(empty / "_state.json", empty), {})

    def test_last_id_skips_a_cut_or_broken_last_line(self):
        path = self.raw / "総務部__1000000000000000033.jsonl"
        path.write_text(line("1500000000000000007") + '{"id": "15000000', encoding="utf-8")
        self.assertEqual(C.state_from_raw(self.raw)["1000000000000000033"], "1500000000000000007")

    def test_last_id_reads_only_the_tail_of_a_long_file(self):
        path = self.raw / "雑談__1000000000000000044.jsonl"
        with open(path, "w", encoding="utf-8") as f:
            for i in range(2000):
                f.write(line(str(1500000000000100000 + i), "あ" * 40))
        self.assertGreater(path.stat().st_size, C.TAIL_BYTES)
        self.assertEqual(C.state_from_raw(self.raw)["1000000000000000044"], str(1500000000000100000 + 1999))

    def test_save_state_replaces_the_file_and_leaves_no_temporary_file(self):
        self.state.write_text("", encoding="utf-8")
        C.save_state({"1000000000000000011": "1500000000000000010"}, self.state)
        self.assertEqual(json.loads(self.state.read_text(encoding="utf-8")),
                         {"1000000000000000011": "1500000000000000010"})
        self.assertFalse((self.raw / "_state.json.tmp").exists())
        self.assertEqual(C.load_state(self.state, self.raw)["1000000000000000011"], "1500000000000000010")


if __name__ == "__main__":
    unittest.main()
