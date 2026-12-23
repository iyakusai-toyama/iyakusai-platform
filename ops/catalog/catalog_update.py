"""目録の毎日の更新。AI は使わない。

  python3 catalog_update.py --config catalog.json                 本物の目録を更新する
  python3 catalog_update.py --config catalog.json --trial DIR     DIR に書くだけ（今の目録は読むだけ）

順番：全ファイルの一覧 → 文書の本文 → 画像だけの PDF の文字起こし → Google 文書の合流 → キーワード索引 → 更新の状況。
段ごとに独立していて、1 つが失敗しても残りは進む。失敗した段は前の内容のまま残る。
終了コード：0＝すべて済んだ、1＝前の内容のまま残した段がある、2＝材料が使えず何もしていない。
"""
from __future__ import annotations

import argparse
from collections.abc import Callable
import contextlib
import csv
import datetime as dt
import io
import json
from pathlib import Path
import sys
import traceback

import drive_listing
from backup_source import BackupSource
from drive_listing import ListingError
from google_step import MANIFEST as GOOGLE_MANIFEST, merge_google_documents
from keyword_step import rebuild_index
from ocr_step import transcribe
from outputs import Outputs
from text_step import (
    DOCUMENT_EXTS, MANIFEST, READABLE, document_ext, is_held, summary_path, text_path, update_text,
)

STATUS_PAGE = "raw/目録の更新状況.md"
# これより短い本文は要約の対象にしない（要約の道具と同じ）。
MIN_SUMMARY_CHARS = 30
# フォルダの移動に合わせて本文と要約を続けて移すと、本文の時刻が少し後になることがある。古い要約とはみなさない。
WRITTEN_TOGETHER = dt.timedelta(minutes=5)


@contextlib.contextmanager
def single_run(state_dir: Path):
    """同時に 2 つ動かさない。"""
    import fcntl

    with open(state_dir / "lock", "w", encoding="utf-8") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise SystemExit("ほかの更新が動いています") from error
        yield


def update_listing(source: BackupSource, outputs: Outputs, zone: dt.tzinfo) -> dict:
    rows = drive_listing.listing_rows(source.documents, zone)
    previous = outputs.read_shared("raw/全ファイル一覧.tsv").count("\n")
    if len(rows) < previous * 0.8:
        raise ListingError("listing_shrank")
    tables = {
        "raw/全ファイル一覧.tsv": rows,
        "raw/フォルダ統計.tsv": drive_listing.folder_counts(source.documents),
        "raw/拡張子統計.tsv": drive_listing.extension_counts(source.documents),
        "raw/重複候補.tsv": drive_listing.duplicate_candidates(rows),
    }
    for relative, lines in tables.items():
        # Windows の PowerShell 版と同じ CRLF。grep の行末の合わせ方が変わらないようにする。
        outputs.write(relative, "".join(line + "\r\n" for line in lines))
    return {"files": len(rows), "before": previous}


def waiting_for_summary(source: BackupSource, outputs: Outputs, moved: dict[str, str]) -> list[str]:
    """本文はあるのに、要約が無いか本文より古い文書。"""
    came_from = {new: old for old, new in moved.items()}
    waiting = []
    for manifest in (MANIFEST, GOOGLE_MANIFEST):
        table = csv.DictReader(io.StringIO(outputs.read_shared(manifest), newline=""), delimiter="\t")
        for row in table:
            if row["status"] not in READABLE or int(row["chars"] or 0) < MIN_SUMMARY_CHARS:
                continue
            path = came_from.get(row["rel_path"], row["rel_path"])
            summary, text = source.catalog.get(summary_path(path)), source.catalog.get(text_path(path))
            rewritten = text_path(row["rel_path"]) in outputs.written and row["rel_path"] not in came_from
            if summary is None or rewritten or (text and text.modified - summary.modified > WRITTEN_TOGETHER):
                waiting.append(row["rel_path"])
    return waiting


def status_page(report: dict, now: dt.datetime) -> str:
    lines = [
        "# 目録の更新状況（自動）", "",
        f"- 最後の更新：{now:%Y-%m-%d %H:%M}（毎日の機械の更新。AI は使っていない）",
        f"- 見送ったこと：{len(report['problems'])} 件", "",
        "| 段 | 結果 |", "|---|---|",
    ]
    lines += [f"| {name} | {_describe(counts)} |" for name, counts in report["steps"].items()]
    lines += ["", f"## 要約を待っている文書：{len(report['waiting'])} 件", ""]
    lines += [f"- {path}" for path in report["waiting"][:200]]
    if len(report["waiting"]) > 200:
        lines.append(f"- ほか {len(report['waiting']) - 200} 件")
    for title, found in (("見送ったこと（人が見るまで直らない）", report["problems"]), ("今回開けなかった文書", report["unreadable"])):
        if found:
            lines += ["", f"## {title}", ""] + [f"- {line}" for line in found]
    return "\n".join(lines) + "\n"


_LABELS = {
    "files": "全ファイル", "before": "前回", "unchanged": "変わりなし", "extracted": "取り出した", "written": "書いた",
    "moved": "場所の移動", "removed": "外した", "needs_ocr": "画像だけ", "transcribed": "文字起こしした", "outside_drive": "共有ドライブの外",
    "held": "検索に載せない", "undecided": "載せるか未決定", "error": "読めない", "error_kept": "読めないまま", "empty": "本文なし",
    "documents": "要約", "rows": "行", "left_for_next_run": "次の回へ", "not_backed_up_yet": "バックアップ待ち",
    "export_failed": "書き出しの失敗", "removal_stopped": "外すのを見送り", "extractor_stopped": "取り出しの中断",
}


def _describe(counts: dict) -> str:
    return "・".join(f"{_LABELS.get(key, key)} {value}" for key, value in counts.items()) or "変わりなし"


def run(config: dict, trial: Path | None) -> int:
    zone = dt.timezone(dt.timedelta(hours=config.get("utc_offset_hours", 9)))
    root = Path(config["catalog_dir"])
    if not (root / config.get("marker", "INDEX.md")).exists():
        # マウントが外れていると空のフォルダに見える。そこへ書かない。
        print("目録のフォルダが見えません", file=sys.stderr)
        return 2
    state_dir = Path(config["state_dir"]) / ("trial" if trial else "live")
    state_dir.mkdir(parents=True, exist_ok=True)
    with single_run(state_dir):
        return _run_steps(config, zone, Outputs(root, trial or root), state_dir)


def _run_steps(config: dict, zone: dt.tzinfo, outputs: Outputs, state_dir: Path) -> int:
    state_file = state_dir / "state.json"
    state = json.loads(state_file.read_text(encoding="utf-8")) if state_file.exists() else {}
    try:
        source = BackupSource(Path(config["backup_dir"]), config["catalog_folder"], config.get("max_backup_age_hours", 3))
    except (ListingError, OSError, KeyError, ValueError) as error:
        print(f"バックアップが材料に使えません: {error}", file=sys.stderr)
        return 2
    with contextlib.closing(source):
        return _update_all(source, outputs, config, zone, state, state_dir)


def _update_all(source: BackupSource, outputs: Outputs, config: dict, zone: dt.tzinfo, state: dict, state_dir: Path) -> int:
    report: dict = {"steps": {}, "problems": [], "unreadable": [], "waiting": []}
    moved: dict[str, str] = {}
    removed: list[str] = []

    def step(name: str, action: Callable[[], dict]) -> None:
        try:
            report["steps"][name] = action()
        except Exception as error:  # noqa: BLE001 1 つの段の失敗で、ほかの段を止めない
            traceback.print_exc()
            report["steps"][name] = {}
            report["problems"].append(f"「{name}」が失敗した（{type(error).__name__}: {error}）。前の内容のまま")

    def documents(update: Callable) -> Callable[[], dict]:
        def action() -> dict:
            result = update()
            moved.update(result.moved)
            removed.extend(result.removed)
            report["problems"].extend(result.problems)
            report["unreadable"].extend(result.unreadable)
            return dict(result.counts)
        return action

    step("全ファイルの一覧", lambda: update_listing(source, outputs, zone))
    step("文書の本文", documents(lambda: update_text(source, outputs, state, config)))
    step("文字起こし", documents(lambda: transcribe(source, outputs, config)))
    step("Google 文書", documents(lambda: merge_google_documents(source, outputs, config)))
    if "文書の本文" in report["steps"]:
        report["steps"]["文書の本文"]["undecided"] = sum(
            document_ext(entry.path) in DOCUMENT_EXTS and is_held(entry.path, config["text"]) for entry in source.documents)

    def keyword_step() -> dict:
        counts = rebuild_index(source, outputs, moved, removed)
        problem = counts.pop("problem", None)
        if problem:
            report["problems"].append(problem)
        return counts

    step("キーワード索引", keyword_step)
    step("要約待ち", lambda: report["waiting"].extend(waiting_for_summary(source, outputs, moved)) or {})
    del report["steps"]["要約待ち"]
    now = dt.datetime.now(zone)
    step("更新の状況", lambda: outputs.write(STATUS_PAGE, status_page(report, now)) or {})

    summary = {
        "finished_at": now.isoformat(timespec="seconds"), "trial": outputs.trial, "steps": report["steps"],
        "problems": report["problems"], "unreadable": report["unreadable"], "waiting_for_summary": len(report["waiting"]),
        "written": len(outputs.written), "removed": len(outputs.removed), "moved": len(moved),
    }
    (state_dir / "state.json").write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    (state_dir / "last-run.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    if outputs.trial:
        (state_dir / "would-remove.txt").write_text("\n".join(outputs.removed) + "\n", encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    return 1 if report["problems"] else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="目録の毎日の更新（AI は使わない）")
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--trial", type=Path, help="ここに書くだけにする。今の目録は読むだけ")
    args = parser.parse_args(argv)
    return run(json.loads(args.config.read_text(encoding="utf-8")), args.trial)


if __name__ == "__main__":
    raise SystemExit(main())
