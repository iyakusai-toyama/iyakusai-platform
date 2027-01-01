"""エリア別の目録の週 1 回の書き足しを、合成のバックアップと代わりの AI で通しで動かす試験。名前はすべて架空。"""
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

import area_update
from digest_page import lost_lines
from test_catalog import Drive
import weekly

JST = dt.timezone(dt.timedelta(hours=9))
PAGE = "# 2026 目録\n\n- 更新日: 2026-12-01\n\n## トップの構成\n| 資料 | 1 |\n"
WHEN = "2026-12-05T03:00:00.000Z"

# AI の代わり。フォルダごとに、一覧の最初のファイルの行を写して返す。渡された文は控えておく。
FAKE_AI = """
import json, os, re, sys
sys.stdout.reconfigure(encoding="utf-8")
prompt = sys.stdin.buffer.read().decode("utf-8")
with open(os.environ["PROMPTS"], "a", encoding="utf-8") as log:
    log.write(prompt + "\\n=====\\n")
if "無言" in prompt:
    print(json.dumps({"is_error": True, "api_error_status": 401, "result": "not logged in"}))
    sys.exit(1)
items = []
for number, folder, text in re.findall(r"^(m\\d+) \\[(.*?)\\] 増えたファイル.*\\n- (.*)$", prompt, re.M):
    items.append({"text": "机を 9,999円で借りた記録" if "うそ" in text else f"{text}を入れた", "src": [number]})
print(json.dumps({"structured_output": {"title": "増えた資料", "items": items}, "usage": {"input_tokens": 100}}))
"""


class WeeklyAreas(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.drive = Drive(self.base)
        (self.base / "fake_ai.py").write_text(FAKE_AI, encoding="utf-8")
        self.drive.index("カタログ/2026.md", PAGE)
        self.drive.index("gdocs/raw/_manifest.tsv", "file_id\trel_path\ttype\tmodified\tchars\ttabs\tstatus\texported_at\tversion\n")
        self.drive.file("前からの資料.txt", "前から")
        self.weeks = 0
        self.config = {
            "backup_dir": str(self.drive.backup), "catalog_dir": str(self.drive.catalog), "catalog_folder": "_catalog",
            "state_dir": str(self.base / "state"), "text": {"hold_prefixes": ["_work/"], "hold_words": ["【AI】"]}, "google": {"held_ids": ["g-secret"]},
            "areas": {"model": "large", "command": [sys.executable, str(self.base / "fake_ai.py"), "{system}", "{model}"],
                      "environment": {"PROMPTS": str(self.base / "prompts.txt")}},
        }
        if importlib.util.find_spec("fcntl") is None:
            patcher = mock.patch.object(weekly, "single_run", lambda _: contextlib.nullcontext())
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_once(self, trial: Path | None = None) -> int:
        """1 週間ずつ進める。前の回に書いた頁は、バックアップにも入れておく。"""
        self.drive.index("カタログ/2026.md", self.page())
        self.drive.save()
        (self.base / "prompts.txt").unlink(missing_ok=True)
        self.weeks += 1
        with mock.patch("builtins.print"), mock.patch("traceback.print_exc"):
            return area_update.run(self.config, trial, dt.datetime(2026, 12, 1, 4, tzinfo=JST) + dt.timedelta(days=7 * (self.weeks - 1)))

    def page(self, relative="カタログ/2026.md") -> str:
        return (self.drive.catalog / relative).read_text(encoding="utf-8")

    def section(self) -> str:
        return self.page().split("## トップの構成")[0]

    def asked(self) -> str:
        path = self.base / "prompts.txt"
        return path.read_text(encoding="utf-8") if path.exists() else ""

    def move(self, ident: str, name: str, folder: str) -> None:
        self.drive.items[ident].update(name=name, parents=[self.drive.folder(folder)])

    def test_the_first_run_only_remembers_what_is_there(self):
        self.assertEqual(self.run_once(), 0)
        self.assertEqual((self.page(), self.asked()), (PAGE, ""))
        self.assertIn("今の姿を控えた（次の回から書き足す）：2026", self.page("raw/エリア別目録の更新状況.md"))
        self.assertEqual(self.run_once(), 0)
        self.assertEqual((self.page(), self.asked()), (PAGE, ""))

    def test_questions_to_the_ai_are_recorded_as_the_area_catalog(self):
        usage = self.base / "catalog.jsonl"
        self.config["areas"]["usage_file"] = str(usage)
        self.run_once()
        self.drive.file("見積.txt", "机", modified=WHEN)
        self.assertEqual(self.run_once(), 0)
        lines = [json.loads(line) for line in usage.read_text(encoding="utf-8").splitlines()]
        self.assertEqual({(line["command"], line["model"], line["in"]) for line in lines}, {("catalog.area", "large", 100)})

    def test_new_moved_and_missing_files_are_added_as_a_section(self):
        moving = self.drive.file("予算案.txt", "予算")
        self.drive.file("古い案.txt", "古い")
        self.run_once()
        self.drive.file("見積.txt", "机", folder="2026/会計/証憑/12月/机", modified=WHEN)
        self.drive.index("fulltext/summaries/perdoc/2026/会計/証憑/12月/机/見積.txt.md", "# x\n\n【種別】会計\n【要約】\n机の見積は 1,200円。\n【キーワード】机\n")
        for number in range(3):
            self.drive.file(f"IMG_000{number}.jpg", str(number), folder="2026/写真", mime="image/jpeg", modified=WHEN)
        self.move(moving, "予算.txt", "2026/会計")
        del self.drive.items["f:2026/資料/古い案.txt"]
        self.assertEqual(self.run_once(), 0)
        section = self.section()
        self.assertIn("## 2026-12-08 更新（自動・12/1〜12/8 に増えた 4・移った 1・無くなった 1）: 増えた資料", section)
        self.assertIn("### 増えたもの\n- 机/見積.txt（12/05） 会計：机の見積は 1,200円。を入れた（`会計/証憑/12月`）\n"
                      "- 連番の写真・動画・録音 3 件を入れた（`写真`）\n", section)
        self.assertIn("### 移ったもの・名前が変わったもの\n- `2026/資料/予算案.txt` → `2026/会計/予算.txt`\n", section)
        self.assertIn("### 無くなったもの\n- `2026/資料/`（1 件）：古い案.txt\n", section)
        self.assertIn("| フォルダ | 前 | 今 |\n|---|---|---|\n| 会計 | 0 | 1 |\n| 会計/証憑/12月 | 0 | 1 |\n| 写真 | 0 | 3 |\n| 資料 | 3 | 1 |\n", section)
        self.assertEqual(lost_lines(PAGE, self.page()), [])
        self.assertIn("| カタログ/2026.md | 4 | 1 | 1 | 増えた資料 |", self.page("raw/エリア別目録の更新状況.md"))

        written = self.page()
        self.assertEqual(self.run_once(), 0)
        self.assertEqual((self.page(), self.asked()), (written, ""))

    def test_what_is_not_searchable_is_only_counted(self):
        self.run_once()
        self.drive.file("【AI】案.txt", "案", folder="2026/会計/【AI】生成物", modified=WHEN)
        self.drive.file("パスワード.txt", "x", folder="2026/会計", modified=WHEN)
        self.drive.file("名簿 090-1234-5678.txt", "x", folder="2026/会計", modified=WHEN)
        self.drive.file("調査", "x", folder="2026/会計", ident="g-secret", mime="application/vnd.google-apps.document", modified=WHEN)
        self.drive.file("x.txt", "x", folder="_work", modified=WHEN)
        self.drive.file("x.txt", "x", folder="別のフォルダ", modified=WHEN)
        self.assertEqual(self.run_once(), 0)
        section = self.section()
        self.assertIn("- 名簿 【電話番号マスク】.txt（12/05）を入れた（`会計`）", section)
        self.assertIn("| 会計 | 0 | 3 |\n| 会計/【AI】生成物 | 0 | 1 |", section)
        self.assertIn("検索に載せない場所の 3 件は、数だけを表に入れた", section)
        for text in (section, self.asked()):
            self.assertNotRegex(text, "案.txt|パスワード.txt|調査|090-")
        self.assertIn("頁が無いので見ていないフォルダ：別のフォルダ\n", self.page("raw/エリア別目録の更新状況.md"))

    def test_a_description_that_does_not_match_is_left_out(self):
        self.run_once()
        self.drive.file("うそ.txt", "x", folder="2026/会計", modified=WHEN)
        self.assertEqual(self.run_once(), 0)
        self.assertNotIn("9,999円", self.page())
        self.assertIn("- 説明が一覧と合わず、載せなかったフォルダ：`会計`", self.section())

    def test_a_silent_ai_leaves_the_page_and_the_next_run_starts_from_the_same_place(self):
        self.run_once()
        self.drive.file("無言.txt", "x", folder="2026/会計", modified=WHEN)
        self.assertEqual(self.run_once(), 1)
        self.assertEqual(self.page(), PAGE)
        self.move("f:2026/会計/無言.txt", "返事.txt", "2026/会計")
        self.assertEqual(self.run_once(), 0)
        self.assertIn("12/1〜12/15 に増えた 1・", self.section())

    def test_a_long_folder_says_how_many_were_left_out(self):
        self.run_once()
        for number in range(80):
            self.drive.file(f"{number:02} " + "長い名前" * 25 + ".txt", "x", folder="2026/会計", modified=WHEN)
        self.run_once()
        self.assertRegex(self.asked(), r"増えたファイル 80 件（12/5）\n(- .*\n){50,60}- ほか \d+ 件（名前は長いので省いた）")

    def test_a_trial_only_writes_to_its_folder(self):
        trial = self.base / "trial"
        self.run_once(trial)
        self.drive.file("見積.txt", "机", folder="2026/会計", modified=WHEN)
        self.assertEqual(self.run_once(trial), 0)
        self.assertEqual(self.page(), PAGE)
        self.assertIn("見積.txt", (trial / "カタログ/2026.md").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
