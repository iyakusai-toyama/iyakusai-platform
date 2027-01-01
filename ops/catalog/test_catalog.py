"""合成のバックアップを材料に、毎日の更新を通しで動かす試験。名前はすべて架空。"""
from __future__ import annotations

import contextlib
import csv
import datetime as dt
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

import catalog_update
import drive_listing
from drive_listing import FOLDER, GOOGLE, SHORTCUT
from google_page_step import mask_facts
from keyword_step import keywords
from summary_format import Source, flag, mask, unsupported
from text_step import COLUMNS

HERE = Path(__file__).resolve().parent
PDF = "application/pdf"
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
OLD = "2026-08-01T00:00:00.000Z"
NEW = "2026-12-01T00:00:00.000Z"


# 文字起こしの係の代わり。読んだファイルごとに 1 行を返し、「こわれた」を含むものは失敗にする。
FAKE_OCR = """
import json, sys, time
sys.stdout.reconfigure(encoding="utf-8")
for line in sys.stdin.buffer:
    job = json.loads(line)
    data = open(job["path"], encoding="utf-8").read()
    if "長い" in data:
        time.sleep(60)
    broken = "こわれた" in data
    print(json.dumps({"key": job["key"], **({"error": "crashed"} if broken else
          {"text": "[p1 OCR]\\n読み取り：" + data * 10, "pages": 1, "needs_ocr": False})}, ensure_ascii=False), flush=True)
"""


# 要約の AI の代わり。本文の言葉で、答え方の崩れ方を変える。
FAKE_AI = """
import json, sys
sys.stdout.reconfigure(encoding="utf-8")
prompt = sys.stdin.buffer.read().decode("utf-8")
body = prompt.split("ここから ---")[1].split("--- ここまで")[0]
again = "前の答えの直し" in prompt
if "無言" in body:
    print(json.dumps({"is_error": True, "api_error_status": 401, "result": "not logged in"}))
    sys.exit(1)
amount = "9,999円" if "がんこ" in body or ("うっかり" in body and not again) else "1,200円"
answer = f"**【種別】**\\n会計（見積書）\\n\\n【要約】\\n机を借りる。費用は{amount}。\\n連絡先は 090-1234-5678 と a@example.com、office@example.org。\\n" \
         f"【キーワード】\\n- 青木\\n- 机\\n- {amount}\\n【一覧】\\n机: {amount}\\n机: {amount}"
answer = {"type": "result", "result": "要約できません" if "だんまり" in body else answer, "usage": {"input_tokens": 100, "output_tokens": 20}}
limits = {"type": "rate_limit_event", "rate_limit_info": {"unifiedWindows": {"seven_day": {"utilization": 0.25, "resetsAt": 1799337600}}}}
print(json.dumps([{"type": "system"}, limits, answer] if "--verbose" in sys.argv else answer))
"""


class Drive:
    """共有ドライブとその別拠点バックアップの代わり。"""

    def __init__(self, base: Path) -> None:
        self.backup, self.catalog = base / "backup", base / "catalog"
        (self.backup / "state").mkdir(parents=True)
        self.catalog.mkdir()
        self.items: dict[str, dict] = {}
        self.contents: dict[str, bytes] = {}
        self.updated = dt.datetime.now(dt.timezone.utc)
        self.file("INDEX.md", "目録", folder="_catalog")

    def folder(self, path: str) -> str:
        parent = "root"
        for index, name in enumerate(part for part in path.split("/") if part):
            ident = "d:" + "/".join(path.split("/")[: index + 1])
            self.items.setdefault(ident, self._item(ident, name, FOLDER, parent, OLD))
            parent = ident
        return parent

    @staticmethod
    def _item(ident, name, mime, parent, modified, **extra) -> dict:
        return {"id": ident, "name": name, "mimeType": mime, "parents": [parent], "modifiedTime": modified,
                "createdTime": OLD, **extra}

    def file(self, name, text="", folder="2026/資料", ident=None, mime="text/plain", modified=OLD, saved=True, **extra):
        data = text if isinstance(text, bytes) else text.encode("utf-8")
        ident = ident or f"f:{folder}/{name}"
        self.items[ident] = self._item(ident, name, mime, self.folder(folder), modified, size=str(len(data)),
                                       md5Checksum=hashlib.md5(data).hexdigest(), **extra)
        if saved:
            self.contents[ident] = data
        if folder.startswith("_catalog"):
            place = self.catalog / folder.removeprefix("_catalog").lstrip("/") / name
            place.parent.mkdir(parents=True, exist_ok=True)
            place.write_bytes(data)
        return ident

    def index(self, relative: str, text: str, modified=OLD) -> None:
        folder, _, name = ("_catalog/" + relative).rpartition("/")
        self.file(name, text, folder=folder, modified=modified)

    def manifest(self, *rows: dict) -> None:
        base = dict.fromkeys(COLUMNS, "")
        self.index("fulltext/manifest.tsv", table(COLUMNS, [{**base, "needs_ocr": "0", "status": "ok", **row} for row in rows]))

    def save(self) -> None:
        (self.backup / "settings.json").write_text(json.dumps({"drive_id": "root"}), encoding="utf-8")
        (self.backup / "state" / "status.json").write_text(json.dumps(
            {"updated": self.updated.isoformat(), "supported_content_complete": True}), encoding="utf-8")
        database = self.backup / "state" / "catalog.sqlite"
        database.unlink(missing_ok=True)
        with contextlib.closing(sqlite3.connect(database)) as connection, connection:
            connection.execute("CREATE TABLE items(id TEXT PRIMARY KEY, meta TEXT, active INTEGER)")
            connection.execute("CREATE TABLE versions(id TEXT, fingerprint TEXT, record TEXT, created TEXT, bytes INTEGER)")
            for number, (ident, item) in enumerate(self.items.items()):
                connection.execute("INSERT INTO items VALUES(?,?,1)", (ident, json.dumps(item, ensure_ascii=False)))
                if ident in self.contents:
                    data = self.contents[ident]
                    path = self.backup / "objects" / str(number) / "content"
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(data)
                    record = {"object": f"objects/{number}/content", "md5": hashlib.md5(data).hexdigest()}
                    connection.execute("INSERT INTO versions VALUES(?,?,?,?,?)", (ident, "v", json.dumps(record), OLD, len(data)))


def table(columns: list[str], rows: list[dict]) -> str:
    buffer = io.StringIO()
    writer = csv.DictWriter(buffer, columns, delimiter="\t")
    writer.writeheader()
    writer.writerows(rows)
    return buffer.getvalue()


class ListingNames(unittest.TestCase):
    def paths(self, *items: dict) -> list[str]:
        full = [{"id": str(n), "parents": ["root"], "mimeType": "image/jpeg", "createdTime": f"2026-01-0{n + 1}",
                 "modifiedTime": OLD, "size": "1", **item} for n, item in enumerate(items)]
        return [entry.path for entry in drive_listing.build_entries(full, "root", set())]

    def test_forbidden_characters_and_decomposed_kana(self):
        self.assertEqual(self.paths({"name": "10/13 か\u3099: \"案\".pdf "}), ["10 13 が   案 .pdf"])

    def test_extension_is_supplied_only_where_the_desktop_app_does(self):
        self.assertEqual(sorted(self.paths(
            {"name": "お願い", "mimeType": DOCX}, {"name": "写真"}, {"name": "控え.pdf のコピー", "mimeType": PDF},
            {"name": "控え.docx のコピー", "mimeType": DOCX}, {"name": "議事録", "mimeType": GOOGLE + "document"})),
            sorted(["お願い.docx", "写真", "控え.pdf のコピー.pdf", "控え.docx のコピー", "議事録.gdoc"]))

    def test_same_names_are_numbered_in_creation_order(self):
        self.assertEqual(self.paths({"name": "a.MP.jpg"}, {"name": "a.MP.jpg"}, {"name": "b.docx のコピー"}, {"name": "b.docx のコピー"}),
                         ["a (1).MP.jpg", "a.MP.jpg", "b.docx のコピー", "b.docx のコピー (1)"])

    def test_same_folder_names_do_not_mix_their_files(self):
        self.assertEqual(self.paths(
            {"id": "x", "name": "写真", "mimeType": FOLDER}, {"id": "y", "name": "写真", "mimeType": FOLDER},
            {"name": "1.jpg", "parents": ["x"]}, {"name": "1.jpg", "parents": ["y"]}), ["写真 (1)/1.jpg", "写真/1.jpg"])

    def test_broken_parents_stop_the_listing(self):
        with self.assertRaises(drive_listing.ListingError):
            self.paths(*[{"name": f"{n}.jpg", "parents": ["missing"], "createdTime": OLD} for n in range(30)])


class DailyUpdate(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.drive = Drive(self.base)
        self.google()
        self.config = {
            "backup_dir": str(self.drive.backup), "catalog_dir": str(self.drive.catalog), "catalog_folder": "_catalog",
            "state_dir": str(self.base / "state"),
            "text": {"hold_prefixes": ["_work/"], "hold_words": ["【AI】"], "max_removed": 3,
                     "extract_command": [sys.executable, str(HERE / "extract_worker.py")]},
            "google": {"held_ids": ["g-secret"], "max_removed": 3},
        }
        # 錠は Linux の仕組み。ほかの試験は Windows でも動くようにしておく。
        if importlib.util.find_spec("fcntl") is None:
            patcher = mock.patch.object(catalog_update, "single_run", lambda _: contextlib.nullcontext())
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_update(self, trial: Path | None = None) -> tuple[int, dict]:
        self.drive.save()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            code = catalog_update.run(self.config, trial)
        report = self.base / "state" / ("trial" if trial else "live") / "last-run.json"
        return code, json.loads(report.read_text(encoding="utf-8")) if report.exists() else {}

    def read(self, relative: str) -> str:
        return (self.drive.catalog / relative).read_text(encoding="utf-8")

    def exists(self, relative: str) -> bool:
        return (self.drive.catalog / relative).exists()

    def rows(self, relative="fulltext/manifest.tsv") -> dict[str, dict]:
        return {row["rel_path"]: row for row in csv.DictReader(io.StringIO(self.read(relative)), delimiter="\t")}

    def scanned(self, name="見本不動産.PDF") -> str:
        """文字起こし済みのスキャンが、本文と要約つきで台帳に載っている状態。"""
        path = f"2026/資料/{name}"
        self.drive.index(f"fulltext/text/{path}.txt", f"# SOURCE: {path}\n\n文字起こしした本文")
        self.drive.index(f"fulltext/summaries/perdoc/{path}.md", f"# {path}\n\n【種別】申請書\n【キーワード】見本不動産、広告\n", NEW)
        self.drive.manifest({"rel_path": path, "ext": "pdf", "size": "4", "mtime": "1", "chars": "900", "status": "ocr_ok"})
        return path

    def test_new_document_is_extracted_and_waits_for_a_summary(self):
        self.drive.manifest()
        self.drive.file("お知らせ.txt", "集合は九時です。" * 10)
        self.drive.file("【AI】案.txt", "未確認")
        self.drive.file("【AI】図.png", "画像", mime="image/png")
        code, report = self.run_update()
        self.assertEqual((code, report["steps"]["文書の本文"]["extracted"]), (0, 1))
        self.assertIn("集合は九時です。", self.read("fulltext/text/2026/資料/お知らせ.txt.txt"))
        self.assertEqual(list(self.rows()), ["2026/資料/お知らせ.txt"])
        self.assertIn("- 2026/資料/お知らせ.txt", self.read("raw/目録の更新状況.md"))
        self.assertIn("2026/資料/【AI】案.txt\t", self.read("raw/全ファイル一覧.tsv"))
        self.assertEqual(report["steps"]["文書の本文"]["undecided"], 1)

    def test_kind_known_to_drive_is_used_when_the_name_does_not_tell(self):
        """名前の末尾が崩れていても文書は載せる。中身が PDF 形式のデザインの原稿と一時ファイルは載せない。"""
        self.drive.manifest()
        csv_kind = "text/csv"
        documents = ["名簿.csv のコピー", "名簿.csv のコピー (1)", "企画書.　火・（油）csv のコピー", "申請 10.13", "案.csv　改"]
        for name in documents:
            self.drive.file(name, f"{name}の中身", mime=csv_kind)
        for name in ("ポスター.ai", "~下書き.tmp", "途中.csv.partial"):
            self.drive.file(name, "原稿", mime=csv_kind)
        self.drive.file("写真.　改", "画像", mime="image/jpeg")
        _, report = self.run_update()
        rows = self.rows()
        self.assertEqual(sorted(rows), sorted(f"2026/資料/{name}" for name in documents))
        self.assertEqual({row["ext"] for row in rows.values()}, {"csv"})
        self.assertIn("（油）csv のコピーの中身", self.read("fulltext/text/2026/資料/企画書.　火・（油）csv のコピー.txt"))
        _, report = self.run_update()
        self.assertEqual(report["steps"]["文書の本文"]["unchanged"], len(documents))

    def places(self) -> dict[str, list[str]]:
        lines = self.read("raw/ファイルの場所.tsv").splitlines()
        self.assertEqual(lines[0], "場所\t更新日\tリンク")
        return {line.split("\t")[0]: line.split("\t")[1:] for line in lines[1:]}

    def test_places_list_files_whose_contents_cannot_be_read(self):
        self.drive.manifest()
        self.drive.file("ポスター.ai", "原稿", ident="poster", mime=PDF)
        self.drive.file("体育館 1.jpg", "写真", mime="image/jpeg")
        for name in ("IMG_0001.jpg", "PXL_20261017_052517173 (1).jpg", "0002.MOV"):
            self.drive.file(name, "写真", folder="2026/写真", mime="image/jpeg", modified=NEW)
        self.run_update()
        self.assertEqual(self.places(), {
            "2026/資料/ポスター.ai": ["2026-08-01", "https://drive.google.com/open?id=poster"],
            "2026/資料/体育館 1.jpg": ["2026-08-01", "https://drive.google.com/open?id=f:2026/資料/体育館 1.jpg"],
            "2026/写真/（連番の写真・動画・録音 3 件）": ["2026-12-01", "https://drive.google.com/drive/folders/d:2026/写真"]})

    def test_places_leave_out_what_the_search_does_not_show(self):
        self.drive.manifest()
        self.drive.file("サーバーのパスワード.xlsx", "x")
        self.drive.file("【AI】案.txt", "未確認")
        self.drive.file("下書き.txt", "x", folder="_work")
        self.drive.file("設定.json", "{}")
        self.drive.file("メモ.txt", "x", folder=".tool")
        self.drive.file("LICENSE", "x", folder="2026/計算/vendor/lib")
        self.drive.file("調査", mime=GOOGLE + "document", ident="g-secret")
        self.drive.file("設定", mime=GOOGLE + "document", ident="g2")
        self.google(("g2", "2026/資料/設定", "パスワード: abc"))
        self.drive.file("設定.csv", "パスワード,abc")
        self.drive.file("青木 090-1234-5678 a@example.com.pdf", "x", mime=PDF)
        self.drive.file("見本銀行1234567.pdf", "x", mime=PDF)
        self.drive.file("提出 1234567.pdf", "x", mime=PDF)
        self.run_update()
        self.assertEqual(list(self.places()), [
            "2026/資料/提出 1234567.pdf", "2026/資料/見本銀行【番号】.pdf", "2026/資料/青木 【電話番号マスク】 【メールマスク】"])

    def test_places_wait_until_google_documents_can_be_judged(self):
        self.drive.manifest()
        self.drive.file("新しい文書", mime=GOOGLE + "document", ident="g3")
        self.google(("g3", "2026/資料/新しい文書", ""))
        self.run_update()
        self.assertEqual(self.places(), {})

    def test_places_are_kept_when_they_would_shrink(self):
        self.drive.manifest()
        self.drive.file("ポスター.ai", "原稿")
        before = "場所\t更新日\tリンク\n" + "".join(f"2026/{n}.ai\t2026-01-01\tx\n" for n in range(10))
        self.drive.index("raw/ファイルの場所.tsv", before)
        code, report = self.run_update()
        self.assertEqual((code, self.read("raw/ファイルの場所.tsv")), (1, before))
        self.assertIn("ファイルの場所の一覧が 2 割以上減る", report["problems"][0])

    def test_second_run_changes_nothing(self):
        self.drive.manifest()
        self.drive.file("お知らせ.txt", "本文")
        self.run_update()
        before = self.read("fulltext/manifest.tsv")
        _, report = self.run_update()
        self.assertEqual(report["steps"]["文書の本文"]["unchanged"], 1)
        self.assertEqual(self.read("fulltext/manifest.tsv"), before)

    def test_letter_case_of_a_supplied_extension_keeps_the_transcription(self):
        path = self.scanned()
        self.drive.file("見本不動産", b"scan", mime=PDF)
        _, report = self.run_update()
        self.assertEqual(self.rows()[path]["status"], "ocr_ok")
        self.assertIn("文字起こしした本文", self.read(f"fulltext/text/{path}.txt"))
        self.assertTrue(self.exists(f"fulltext/summaries/perdoc/{path}.md"))
        self.assertNotIn("removed", report["steps"]["文書の本文"])

    def test_moved_document_keeps_its_transcription_and_summary(self):
        old = self.scanned("申込書.pdf")
        ident = self.drive.file("申込書.pdf", b"scan", mime=PDF, ident="scan")
        self.run_update()
        self.drive.file("申込書.pdf", b"scan", mime=PDF, ident=ident, folder="2026/保管")
        code, report = self.run_update()
        new = "2026/保管/申込書.pdf"
        self.assertEqual((code, report["steps"]["文書の本文"]["moved"], self.rows()[new]["status"]), (0, 1, "ocr_ok"))
        self.assertIn("文字起こしした本文", self.read(f"fulltext/text/{new}.txt"))
        self.assertTrue(self.read(f"fulltext/summaries/perdoc/{new}.md").startswith(f"# {new}\n"))
        self.assertFalse(self.exists(f"fulltext/text/{old}.txt"))
        self.assertIn(f"見本不動産\t申請書\t{new}", self.read("fulltext/summaries/keyword_index.tsv"))

    def test_summary_older_than_the_text_waits_to_be_rewritten(self):
        path = self.scanned("申込書.pdf")
        self.drive.file("申込書.pdf", b"scan", mime=PDF)
        for modified, waiting in (("2026-12-01T00:00:40.000Z", 0), ("2026-12-02T00:00:00.000Z", 1)):
            self.drive.index(f"fulltext/text/{path}.txt", f"# SOURCE: {path}\n\n文字起こしした本文", modified=modified)
            _, report = self.run_update()
            self.assertEqual(report["waiting_for_summary"], waiting)

    def waiting_scans(self, **pages: int) -> None:
        """画像だけの PDF が、文字起こしを待っている状態。pages は 名前＝ページ数。"""
        for name in pages:
            self.drive.file(f"{name}.pdf", f"{name}の中身", mime=PDF)
        self.drive.manifest(*[{"rel_path": f"2026/資料/{name}.pdf", "ext": "pdf", "chars": "0", "needs_ocr": "1", "pages": str(count),
                               "size": str(len(f"{name}の中身".encode())), "status": "needs_ocr"} for name, count in pages.items()])
        self.config["ocr"] = {"extract_command": [sys.executable, "-c", FAKE_OCR], "max_pages": 10}

    def test_scanned_documents_are_transcribed_within_the_nightly_limit(self):
        self.waiting_scans(封筒=2, 名簿=7, 冊子=30)
        code, report = self.run_update()
        status = {path.rsplit("/", 1)[-1]: row["status"] for path, row in self.rows().items()}
        self.assertEqual((code, status), (0, {"封筒.pdf": "ocr_ok", "名簿.pdf": "ocr_ok", "冊子.pdf": "needs_ocr"}))
        self.assertIn("読み取り：封筒の中身", self.read("fulltext/text/2026/資料/封筒.pdf.txt"))
        self.assertIn("- 2026/資料/封筒.pdf", self.read("raw/目録の更新状況.md"))
        # 上限より長い文書も、ほかに待ちが無ければ 1 冊で進む。
        self.run_update()
        self.assertEqual(self.rows()["2026/資料/冊子.pdf"]["status"], "ocr_ok")

    def test_scan_that_cannot_be_read_is_not_retried_every_night(self):
        self.waiting_scans(こわれた=1)
        _, first = self.run_update()
        self.assertEqual(first["unreadable"], ["2026/資料/こわれた.pdf（ocr_err:crashed）"])
        code, second = self.run_update()
        self.assertEqual((code, second["unreadable"]), (0, []))

    def test_running_out_of_time_keeps_what_was_finished(self):
        self.waiting_scans(封筒=1, 長い=2)
        self.config["ocr"]["timeout_seconds"] = 2
        _, report = self.run_update()
        self.assertEqual(self.rows()["2026/資料/封筒.pdf"]["status"], "ocr_ok")
        self.assertEqual(self.rows()["2026/資料/長い.pdf"]["status"], "needs_ocr")
        self.assertEqual(report["steps"]["文字起こし"]["extractor_stopped"], 1)

    def to_summarize(self, **bodies: str) -> None:
        """要約の無い新しい文書がある状態。bodies は 名前＝本文に足す言葉。"""
        self.drive.manifest()
        for name, words in bodies.items():
            self.drive.file(f"{name}.txt", f"机を 1200 円で借りる。担当は青木。集合は 11/3 の九時に会議室。{words}")
        self.config["summaries"] = {"command": [sys.executable, "-c", FAKE_AI, "{system}", "{model}"], "model": "fake-1",
                                    "keep_mail_domains": ["example.org"], "skip_words": ["自動の一覧"]}

    def summary(self, name: str) -> str:
        return self.read(f"fulltext/summaries/perdoc/2026/資料/{name}.txt.md")

    def test_new_document_is_summarized_masked_and_searchable_the_same_night(self):
        self.to_summarize(見積="", 自動の一覧="")
        code, report = self.run_update()
        self.assertEqual((code, report["waiting_for_summary"], report["steps"]["要約"]), (0, 0, {"tokens": 120, "summarized": 1}))
        self.assertEqual(self.summary("見積"), "# 2026/資料/見積.txt\n\n【種別】会計\n【要約】\n机を借りる。費用は1,200円。\n"
                         "連絡先は 【電話番号マスク】 と 【メールマスク】、office@example.org。\n【キーワード】青木、机、1,200円\n【一覧】\n机: 1,200円\n")
        index = self.read("fulltext/summaries/keyword_index.tsv")
        self.assertIn("青木\t会計\t2026/資料/見積.txt", index)
        self.assertIn("\n1,200円\t", index)
        self.assertEqual(self.rows("fulltext/summaries/perdoc_由来.tsv")["2026/資料/見積.txt"]["model"], "fake-1")
        self.assertFalse(self.exists("fulltext/summaries/perdoc/2026/資料/自動の一覧.txt.md"))

    def test_each_question_to_the_ai_is_recorded_for_the_usage_screen(self):
        self.to_summarize(見積="", 一度目="うっかり", 無言="無言")
        usage = self.base / "ai-usage" / "catalog.jsonl"
        self.config["summaries"]["usage_file"] = str(usage)
        self.run_update()
        lines = [json.loads(line) for line in usage.read_text(encoding="utf-8").splitlines()]
        self.assertEqual([(line["command"], line["model"], line["in"], line["out"]) for line in lines], [("catalog.summary", "fake-1", 100, 20)] * 3)
        self.assertRegex(lines[0]["ts"], r"\+09:00$")
        week = json.loads(usage.with_name("week.json").read_text(encoding="utf-8"))
        self.assertEqual((week["used"], week["resetsAt"]), (0.25, "2027-01-08T01:00:00+09:00"))

    def test_usage_that_cannot_be_recorded_does_not_stop_the_summaries(self):
        self.to_summarize(見積="")
        self.config["summaries"]["usage_file"] = str(self.base / "backup" / "state" / "status.json" / "catalog.jsonl")
        self.assertEqual(self.run_update()[1]["steps"]["要約"]["summarized"], 1)

    def test_amount_that_is_not_in_the_document_is_corrected_or_flagged(self):
        self.to_summarize(一度目="うっかり", 二度目も="がんこ")
        _, report = self.run_update()
        self.assertEqual((report["steps"]["要約"]["asked_again"], report["steps"]["要約"]["flagged"]), (2, 1))
        self.assertIn("費用は1,200円。", self.summary("一度目"))
        self.assertIn("費用は9,999円（要確認）。", self.summary("二度目も"))
        self.assertNotIn("9,999円", self.read("fulltext/summaries/keyword_index.tsv"))

    def test_answer_without_the_agreed_shape_is_not_written_or_repeated(self):
        self.to_summarize(白紙="だんまり")
        code, first = self.run_update()
        self.assertEqual((code, first["waiting_for_summary"], len(first["unreadable"])), (0, 1, 1))
        self.assertFalse(self.exists("fulltext/summaries/perdoc/2026/資料/白紙.txt.md"))
        self.assertNotIn("tokens", self.run_update()[1]["steps"]["要約"])
        self.drive.file("白紙.txt", "机を 1200 円で借りる。担当は青木。集合は九時に会議室。書き直した。")
        self.assertEqual(self.run_update()[1]["steps"]["要約"]["summarized"], 1)

    def test_silent_ai_stops_the_night_and_does_not_block_the_next(self):
        self.to_summarize(あ="無言", い="無言", う="")
        code, report = self.run_update()
        self.assertEqual((code, report["steps"]["要約"]["no_answer"], report["waiting_for_summary"]), (1, 2, 3))
        self.assertIn("401", report["problems"][0])
        _, report = self.run_update()
        self.assertEqual(report["steps"]["要約"]["summarized"], 1)

    def test_nightly_limit_and_a_failing_ai_put_summaries_off(self):
        self.to_summarize(あ="", い="")
        health = self.base / "ai-health.json"
        health.write_text(json.dumps({"failingSince": NEW}), encoding="utf-8")
        self.config["summaries"].update(health_file=str(health), max_documents=1)
        code, report = self.run_update()
        self.assertEqual((code, report["steps"]["要約"]), (1, {"put_off": 2}))
        health.write_text(json.dumps({"failingSince": None}), encoding="utf-8")
        code, report = self.run_update()
        self.assertEqual((code, report["steps"]["要約"]["summarized"], report["steps"]["要約"]["left_for_next_run"]), (0, 1, 1))

    def test_shortcut_to_another_drive_keeps_what_is_known(self):
        path = self.scanned("請求書.docx")
        self.drive.items["s"] = Drive._item("s", "請求書.docx", SHORTCUT, self.drive.folder("2026/資料"), OLD,
                                            shortcutDetails={"targetId": "elsewhere", "targetMimeType": DOCX})
        _, report = self.run_update()
        self.assertEqual(report["steps"]["文書の本文"]["outside_drive"], 1)
        self.assertIn(path, self.rows())

    def test_deleted_document_leaves_the_search(self):
        path = self.scanned()
        code, report = self.run_update()
        self.assertEqual((code, report["steps"]["文書の本文"]["removed"], self.rows()), (0, 1, {}))
        self.assertFalse(self.exists(f"fulltext/text/{path}.txt"))
        self.assertFalse(self.exists(f"fulltext/summaries/perdoc/{path}.md"))

    def test_many_missing_documents_are_not_removed_at_once(self):
        self.drive.manifest(*[{"rel_path": f"2026/{n}.txt", "ext": "txt", "size": "1", "chars": "9"} for n in range(5)])
        code, report = self.run_update()
        self.assertEqual((code, len(self.rows())), (1, 5))
        self.assertIn("外さずに残した", report["problems"][0])

    def test_unreadable_document_is_reported_and_others_continue(self):
        self.drive.manifest()
        self.drive.file("壊れた.xlsx", b"not a workbook")
        self.drive.file("お知らせ.txt", "本文")
        code, _ = self.run_update()
        rows = self.rows()
        self.assertEqual((code, rows["2026/資料/お知らせ.txt"]["status"]), (0, "ok"))
        self.assertIn("- 2026/資料/壊れた.xlsx（error:", self.read("raw/目録の更新状況.md"))
        self.assertTrue(rows["2026/資料/壊れた.xlsx"]["status"].startswith("error:"))
        self.assertEqual(self.run_update()[0], 0)

    def test_empty_document_is_not_a_problem(self):
        self.drive.manifest()
        self.drive.file("空.pdf", b"", mime=PDF)
        code, _ = self.run_update()
        self.assertEqual((code, self.rows()["2026/資料/空.pdf"]["status"]), (0, "empty"))

    def test_trial_leaves_the_catalog_untouched(self):
        self.scanned()
        self.drive.file("お知らせ.txt", "本文")
        before = {p: p.read_bytes() for p in self.drive.catalog.rglob("*") if p.is_file()}
        self.run_update(self.base / "trial")
        self.assertEqual({p: p.read_bytes() for p in self.drive.catalog.rglob("*") if p.is_file()}, before)
        self.assertTrue((self.base / "trial/fulltext/text/2026/資料/お知らせ.txt.txt").exists())

    def test_stale_backup_or_missing_mount_writes_nothing(self):
        self.drive.manifest()
        self.drive.file("お知らせ.txt", "本文")
        self.drive.updated -= dt.timedelta(hours=9)
        self.assertEqual(self.run_update()[0], 2)
        self.assertFalse(self.exists("raw/全ファイル一覧.tsv"))
        (self.drive.catalog / "INDEX.md").unlink()
        self.assertEqual(self.run_update()[0], 2)

    def test_file_changed_by_someone_else_is_not_overwritten(self):
        self.drive.manifest()
        self.drive.file("お知らせ.txt", "本文")
        extractor = catalog_update.update_text

        def meddle(source, outputs, state, config):
            original = outputs.write

            def write(relative, text):
                if relative == "fulltext/manifest.tsv":
                    (self.drive.catalog / relative).write_text("ほかの人の版\n", encoding="utf-8")
                original(relative, text)

            with mock.patch.object(outputs, "write", write):
                return extractor(source, outputs, state, config)

        with mock.patch.object(catalog_update, "update_text", meddle):
            code, _ = self.run_update()
        self.assertEqual((code, self.read("fulltext/manifest.tsv")), (1, "ほかの人の版\n"))

    def google(self, *rows: tuple[str, str, str]) -> None:
        columns = ["file_id", "rel_path", "type", "modified", "chars", "tabs", "status", "exported_at", "version"]
        self.drive.index("gdocs/raw/_manifest.tsv", table(columns, [
            {"file_id": i, "rel_path": p, "type": "gdoc", "modified": NEW, "tabs": "2", "status": "ok"} for i, p, _ in rows]))
        for ident, _, body in rows:
            if body:
                self.drive.index(f"gdocs/raw/{ident}.txt", f"# SOURCE: x\n\n{body}")

    TABS = "===== タブ: 一回目 =====\n会場を決めた\n===== タブ: 二回目 =====\n予算を決めた"

    def test_google_document_is_split_by_tab_and_sensitive_ones_are_left_out(self):
        self.google(("g1", "2026/議事録", self.TABS), ("g-secret", "2026/調査", "非公開"), ("g2", "2026/設定", "パスワード: abc"))
        code, report = self.run_update()
        self.assertEqual((code, report["steps"]["Google 文書"]["held"]), (0, 2))
        self.assertEqual(list(self.rows("gdocs/manifest_fulltext.tsv")), ["2026/議事録.gdoc__01_一回目", "2026/議事録.gdoc__02_二回目"])
        self.assertIn("予算を決めた", self.read("fulltext/text/2026/議事録.gdoc__02_二回目.txt"))
        self.assertFalse(self.exists("fulltext/text/2026/設定.gdoc.txt"))

    def test_renamed_google_document_keeps_its_summary(self):
        self.google(("g1", "2026/会議", self.TABS))
        self.drive.index("gdocs/_synced.tsv", "".join(f"2026/議事録.gdoc{s}\tg1\n" for s in ("", "__01_一回目", "__02_二回目")))
        self.drive.index("fulltext/text/2026/議事録.gdoc__01_一回目.txt", "前の本文")
        self.drive.index("fulltext/summaries/perdoc/2026/議事録.gdoc__01_一回目.md", "# 2026/議事録.gdoc__01_一回目\n\n要約")
        _, report = self.run_update()
        self.assertEqual(report["steps"]["Google 文書"]["moved"], 3)
        self.assertEqual(self.read("fulltext/summaries/perdoc/2026/会議.gdoc__01_一回目.md"), "# 2026/会議.gdoc__01_一回目\n\n要約")
        self.assertFalse(self.exists("fulltext/text/2026/議事録.gdoc__01_一回目.txt"))

    def test_export_that_is_not_backed_up_yet_keeps_the_old_text(self):
        self.google(("g1", "2026/会議", ""))
        self.drive.index("gdocs/_synced.tsv", "2026/会議.gdoc\tg1\n")
        self.drive.index("gdocs/manifest_fulltext.tsv", table(COLUMNS, [{**dict.fromkeys(COLUMNS, "1"), "rel_path": "2026/会議.gdoc", "status": "ok"}]))
        self.drive.index("fulltext/text/2026/会議.gdoc.txt", "前の本文")
        self.run_update()
        self.assertEqual(self.read("fulltext/text/2026/会議.gdoc.txt"), "前の本文")
        self.assertEqual(list(self.rows("gdocs/manifest_fulltext.tsv")), ["2026/会議.gdoc"])

    PAGE = "カタログ/Google文書目録_自動.md"

    def test_google_documents_missing_from_the_hand_written_pages_are_listed(self):
        self.google(("g1", "2026/議事録", self.TABS), ("g2", "2026/連絡 090-1234-5678", "集合は九時"), ("g3", "2026/前からの文書", "本文"),
                    ("g-secret", "2026/調査", "非公開"), ("g4", "2026/【秘】名簿", "本文"), ("g5", "_catalog/作業", "本文"))
        self.drive.index("カタログ/Google文書目録_2026.md", "# 目録\n\n### 議事録(gdoc)\n- リンク: https://docs.google.com/document/d/g1/\n"
                         "### 前からの文書(gdoc)\n- リンク: https://docs.google.com/document/d/g3/\n")
        self.drive.index("fulltext/summaries/perdoc/2026/議事録.gdoc__01_一回目.md", "# x\n\n【種別】議事録\n【要約】\n会場を決めた。\n【キーワード】会場\n", "2026-12-02T00:00:00.000Z")
        self.config["google"]["hand_written_until"] = "2026-11-01T00:00:00+09:00"
        code, report = self.run_update()
        self.assertEqual((code, report["steps"]["Google 文書の頁"]), (0, {"not_in_hand_written": 1, "changed_since": 2}))
        new, changed = self.read(self.PAGE).split("## 手書きの目録のあとに中身が変わった文書")
        self.assertIn("### 連絡 【電話番号マスク】(gdoc)\n- 置き場: 2026/\n- リンク: https://docs.google.com/document/d/g2/\n- 最終更新: 2026-12-01\n"
                      "- 概要: 要約はまだ無い", new)
        self.assertIn("- 手書きの説明: Google文書目録_2026.md（2026-11-01 時点）\n- タブ構成: 2 タブ\n- 主な内容:\n"
                      "  - 【一回目】会場を決めた。\n  - 【二回目】要約はまだ無い", changed)
        self.assertNotRegex(new + changed, "調査|名簿|作業|090-")

        # 手書きの目録より前から変わっていない文書は載らない。中身が同じなら書き直さない
        self.config["google"]["hand_written_until"] = "2026-12-02T00:00:00+09:00"
        self.assertEqual(self.run_update()[1]["steps"]["Google 文書の頁"], {"not_in_hand_written": 1, "changed_since": 0})
        before = (self.drive.catalog / self.PAGE).stat().st_mtime_ns
        self.run_update()
        self.assertEqual((self.drive.catalog / self.PAGE).stat().st_mtime_ns, before)

    def test_google_page_is_kept_when_a_hand_written_page_cannot_be_read(self):
        self.google(("g1", "2026/議事録", "本文"))
        self.drive.index(self.PAGE, "前の頁")
        self.config["google"]["hand_written_until"] = "2026-11-01T00:00:00+09:00"
        for saved in (None, False):
            if saved is False:
                self.drive.file("Google文書目録_2026.md", "g1", folder="_catalog/カタログ", saved=False)
            code, report = self.run_update()
            self.assertEqual((code, self.read(self.PAGE)), (1, "前の頁"))
            self.assertIn("hand_written_google_catalog_missing", report["problems"][0])

    def test_long_list_of_tabs_is_divided_under_more_headings(self):
        facts = ["- タブ構成: 30 タブ", *(f"  - 【{number} 回目】" + "あ" * 100 for number in range(30))]
        sections = mask_facts("### 会議(gdoc)", facts, {}).split("\n\n")
        self.assertEqual([part.split("\n")[0] for part in sections], ["### 会議(gdoc)", *["#### 会議(gdoc)の続き"] * 2])
        self.assertTrue(all(len(part) < 1500 for part in sections))
        self.assertEqual(sum(part.count("回目】") for part in sections), 30)

    def test_old_versions_of_the_semantic_index_are_removed_and_reported(self):
        self.drive.manifest()
        for number in range(1, 5):
            folder = f"fulltext/vector_raw/generations/{number:044x}"
            for name in ("vectors.npy", "rows.jsonl"):
                self.drive.index(f"{folder}/{name}", "x")
            self.drive.index(f"{folder}/manifest.json", json.dumps({"kind": "raw", "built_at": number}))
        self.drive.index("fulltext/vector_raw/current.json", json.dumps({"generation": f"{4:044x}"}))
        self.assertNotIn("意味検索の索引の古い版", self.run_update()[1]["steps"])
        self.config["index_versions"] = {"keep": 3}
        self.assertEqual(self.run_update()[0], 0)
        self.assertFalse(self.exists(f"fulltext/vector_raw/generations/{1:044x}"))
        self.assertTrue(self.exists(f"fulltext/vector_raw/generations/{2:044x}/manifest.json"))
        self.assertIn("| 意味検索の索引の古い版 | 残した版 3・消した版 1・空けた MB 0 |", self.read("raw/目録の更新状況.md"))

    def test_index_that_would_shrink_is_kept(self):
        self.drive.index("fulltext/summaries/keyword_index.tsv", "keyword\t種別\t元パス\r\n" + "語\t他\tx\r\n" * 20)
        code, report = self.run_update()
        self.assertEqual((code, self.read("fulltext/summaries/keyword_index.tsv").count("語")), (1, 20))
        self.assertIn("2 割以上減る", report["problems"][0])


class KeywordsOfASummary(unittest.TestCase):
    def test_ways_of_writing_the_heading(self):
        for text in ("【キーワード】長机、1,200円", "【キーワード】\n- 長机\n- 1,200円\n【一覧】\nなし", "【要約】借りる。【キーワード】長机,1,200円"):
            self.assertEqual([word for word, *_ in keywords(f"# a.txt\n\n【種別】会計\n{text}", "")], ["長机", "1,200円"], text)


class AmountsAndDates(unittest.TestCase):
    def test_other_ways_of_writing_the_same_value_are_accepted(self):
        source = Source("合計 84,000\t2026-08-05\n9/1 締切、10月3・4日に開催、参加費は1万2000円")
        for text in ("84000円", "8.4万円", "８４，０００円", "8月5日", "9月1日", "10月4日", "1万2000円", "¥84,000", "2026/8/5"):
            self.assertEqual(unsupported(f"費用は{text}。", source), [], text)
        for text in ("8,400円", "84万円", "¥4,000", "8月6日", "1月9日", "2026/08/06"):
            self.assertEqual(unsupported(f"費用は{text}。", source), [text])

    def test_a_value_already_marked_is_not_marked_twice(self):
        self.assertEqual(flag("500円(要確認)と600円", Source("")), "500円(要確認)と600円（要確認）")


@unittest.skipIf(importlib.util.find_spec("fitz") is None or importlib.util.find_spec("docx") is None, "取り出しの部品が無い")
class Masks(unittest.TestCase):
    def test_account_numbers_after_a_branch_or_a_bracket_are_masked(self):
        for text, expected in (
                ("普通預金: 1234567", "普通預金: 【口座番号マスク】"),
                ("見本銀行の青葉支店2口座（1234567・7654321）など", "見本銀行の青葉支店2口座（【口座番号マスク】）など"),
                ("見本銀行 青葉支店 1234567 への振込", "見本銀行 青葉支店 【口座番号マスク】 への振込"),
                ("振込先: 普通 1234567", "振込先: 普通 【口座番号マスク】"),
                ("青葉支店 2026年の売上 1234567円", "青葉支店 2026年の売上 1234567円"),
                ("現金・普通 1234567円、残高 1,234,567", "現金・普通 1234567円、残高 1,234,567"),
                ("青葉支店 12345678", "青葉支店 12345678")):
            self.assertEqual(mask(text, {}), expected)


class Extraction(unittest.TestCase):
    def extract(self, data: bytes, extension: str) -> dict:
        import extract_worker

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            path = Path(folder) / "content"
            path.write_bytes(data)
            return extract_worker.extract(str(path), extension)

    def test_pdf_with_text_and_without(self):
        import fitz

        with fitz.open() as document:
            document.new_page().insert_text((50, 50), "This page has a text layer that is long enough.")
            written = self.extract(document.tobytes(), "pdf")
        with fitz.open() as document:
            document.new_page()
            blank = self.extract(document.tobytes(), "pdf")
        self.assertEqual((written["pages"], written["needs_ocr"], blank["needs_ocr"]), (1, False, True))
        self.assertIn("text layer", written["text"])

    def test_docx_paragraphs_and_tables(self):
        import docx

        document = docx.Document()
        document.add_paragraph("本文です")
        cells = document.add_table(rows=1, cols=2).rows[0].cells
        cells[0].text, cells[1].text = "品名", "机"
        buffer = io.BytesIO()
        document.save(buffer)
        self.assertEqual(self.extract(buffer.getvalue(), "docx")["text"], "本文です\n品名\t机")

    def test_cp932_text(self):
        self.assertEqual(self.extract("会計".encode("cp932"), "csv")["text"], "会計")

    def test_utf16_text(self):
        # Meta の画面から書き出した CSV がこの形
        self.assertEqual(self.extract("日付,リーチ".encode("utf-16"), "csv")["text"], "日付,リーチ")


if __name__ == "__main__":
    unittest.main()
