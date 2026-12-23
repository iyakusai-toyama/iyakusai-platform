"""画像だけの PDF（台帳の needs_ocr）を文字起こしして、本文を置き換える。

1 ページに数秒かかるので、1 晩のページ数に上限を置き、残りは次の晩に回す。
"""
from __future__ import annotations

import csv
import io

from backup_source import BackupSource
from outputs import Outputs
from text_step import (
    COLUMNS, MANIFEST, TextResult, adopt_known_names, container_path, run_extractor, text_path, write_table,
)

METHOD = "rapidocr PP-OCR japan"
SECONDS_PER_PAGE = 20


def transcribe(source: BackupSource, outputs: Outputs, config: dict) -> TextResult:
    result = TextResult()
    rules = config.get("ocr")
    if not rules:
        return result
    table = list(csv.DictReader(io.StringIO(outputs.read_shared(MANIFEST), newline=""), delimiter="\t"))
    waiting = {row["rel_path"]: row for row in table if row["status"] == "needs_ocr"}
    entries = adopt_known_names({entry.path: entry for entry in source.documents}, set(waiting))
    # 同じ中身の写しは 1 回だけ読む。
    copies: dict[str, list[str]] = {}
    for path in waiting:
        if path in entries and source.md5(entries[path]):
            copies.setdefault(source.md5(entries[path]), []).append(path)

    jobs, chosen, budget = [], {}, rules.get("max_pages", 300)
    for paths in sorted(copies.values(), key=lambda paths: _pages(waiting[paths[0]])):
        pages, content = _pages(waiting[paths[0]]), source.object_path(entries[paths[0]])
        if content is None or (jobs and pages > budget):
            result.counts["left_for_next_run"] += len(paths)
            continue
        budget -= pages
        chosen[len(jobs)] = paths
        jobs.append({"key": len(jobs), "path": container_path(source, content, rules), "ext": "pdf-ocr",
                     "timeout": 120 + pages * SECONDS_PER_PAGE})
    answers = run_extractor(rules["extract_command"], jobs, rules.get("timeout_seconds", 5400))
    for key, paths in chosen.items():
        answer = answers.get(key)
        if answer is None:
            result.counts["extractor_stopped"] += len(paths)
            continue
        for path in paths:
            _store(outputs, waiting[path], answer, result)
    if result.counts["transcribed"] or result.unreadable:
        outputs.write(MANIFEST, write_table(COLUMNS, [[row[column] for column in COLUMNS] for row in table]))
    return result


def _pages(row: dict) -> int:
    return int(row["pages"] or 1)


def _store(outputs: Outputs, row: dict, answer: dict, result: TextResult) -> None:
    path = row["rel_path"]
    if "error" in answer:
        # error: で始めない。中身が変わるまで、毎晩やり直さないため。
        row["status"] = "ocr_err:" + answer["error"][:50].replace("\t", " ").replace("\n", " ")
        result.unreadable.append(f"{path}（{row['status']}）")
        return
    text = answer["text"]
    chars = len(text.strip())
    outputs.write(text_path(path), f"# SOURCE: {path}\n# EXT: pdf  METHOD: ocr({METHOD})  CHARS: {chars}  "
                                   f"PAGES: {answer['pages']}\n\n{text}")
    row.update(method="ocr", pages=str(answer["pages"]), chars=str(chars), status="ocr_ok" if chars else "ocr_empty")
    result.counts["transcribed"] += 1
