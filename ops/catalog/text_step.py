"""文書の本文（fulltext/text）と、その台帳（fulltext/manifest.tsv）を、増えた分だけ更新する。"""
from __future__ import annotations

from collections import Counter
import csv
from dataclasses import dataclass, field
import io
import json
from pathlib import Path
import subprocess

from backup_source import BackupSource
from drive_listing import MIME_EXT, Entry
from outputs import Outputs

MANIFEST = "fulltext/manifest.tsv"
STATE = "text-sources.json"
COLUMNS = ["rel_path", "ext", "size", "mtime", "method", "pages", "chars", "needs_ocr", "status"]
DOCUMENT_EXTS = {"pdf", "docx", "xlsx", "pptx", "txt", "csv"}
READABLE = {"ok", "ocr_ok"}


def text_path(document: str) -> str:
    return f"fulltext/text/{document}.txt"


def summary_path(document: str) -> str:
    return f"fulltext/summaries/perdoc/{document}.md"


def document_ext(entry: Entry) -> str:
    """文書の種類。名前の末尾が拡張子の形でないとき（「名簿.xlsx のコピー (1)」「案.　改docx」）は、Drive が持つ種類で決める。

    拡張子の形をしていれば名前に従う。デザインの原稿（.ai）や一時ファイル（.tmp）も、Drive は PDF や Word とみなすため。
    """
    name = entry.path.rsplit("/", 1)[-1].lower().removesuffix(" のコピー")
    extension = name.rsplit(".", 1)[-1] if "." in name else ""
    if extension.isascii() and extension.isalnum() and not extension.isdigit():
        return extension
    return MIME_EXT.get(entry.mime, "").removeprefix(".")


def write_table(columns: list[str], rows: list[list]) -> str:
    buffer = io.StringIO()
    writer = csv.writer(buffer, delimiter="\t")
    writer.writerow(columns)
    writer.writerows(rows)
    return buffer.getvalue()


@dataclass
class TextResult:
    counts: Counter = field(default_factory=Counter)
    # 元のパス → 新しいパス（キーワード索引の付け替えに使う）
    moved: dict[str, str] = field(default_factory=dict)
    removed: list[str] = field(default_factory=list)
    # 途中で見送ったこと（人が見るまで直らない）と、開けなかった文書（その文書だけの話）は分けて知らせる
    problems: list[str] = field(default_factory=list)
    unreadable: list[str] = field(default_factory=list)


def is_target(entry: Entry, rules: dict) -> bool:
    if entry.path.startswith(".") or entry.path.rsplit("/", 1)[-1].startswith("._"):
        return False
    if document_ext(entry) not in DOCUMENT_EXTS:
        return False
    return not is_held(entry.path, rules)


def is_held(path: str, rules: dict) -> bool:
    """検索に載せるかどうかが決まっていない場所。"""
    return any(path.startswith(prefix) for prefix in rules.get("hold_prefixes", [])) or any(
        word in path for word in rules.get("hold_words", []))


def adopt_known_names(entries: dict[str, Entry], known: set[str]) -> dict[str, Entry]:
    """大文字・小文字だけが違う名前は、台帳に今ある名前を使い続ける。

    名前に拡張子の無いファイルには種類から拡張子を補うが、.PDF だったか .pdf だったかは台帳から分からない。
    別の文書とみなすと、文字起こし済みの本文を捨てて取り直すことになる。
    """
    by_folded: dict[str, list[str]] = {}
    for name in known - entries.keys():
        by_folded.setdefault(name.casefold(), []).append(name)
    adopted = {}
    for path, entry in entries.items():
        candidates = by_folded.get(path.casefold(), []) if path not in known else []
        adopted[candidates[0] if len(candidates) == 1 else path] = entry
    return adopted


def container_path(source: BackupSource, content: Path, rules: dict) -> str:
    """バックアップの中身のファイルが、取り出し係から見えるパス。"""
    if not rules.get("objects_mount"):
        return str(content)
    return rules["objects_mount"] + "/" + content.relative_to((source.base / "objects").resolve()).as_posix()


def run_extractor(command: list[str], jobs: list[dict], timeout: float) -> dict[int, dict]:
    if not jobs:
        return {}
    lines = "".join(json.dumps(job, ensure_ascii=False) + "\n" for job in jobs)
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        output, _ = process.communicate(lines.encode("utf-8"), timeout=timeout)
    except subprocess.TimeoutExpired:
        # 強制終了だと docker の側のコンテナが残るので、止める合図を送る。そこまでに済んだ結果は使う。
        process.terminate()
        output, _ = process.communicate()
    results = {}
    for line in output.splitlines():
        try:
            result = json.loads(line)
        except ValueError:
            continue  # 止めたときに途中で切れた行
        results[result["key"]] = result
    return results


def update_text(source: BackupSource, outputs: Outputs, state: dict, config: dict) -> TextResult:
    result = TextResult()
    rules = config["text"]
    raw = outputs.read_shared(MANIFEST)
    rows = {row["rel_path"]: row for row in csv.DictReader(io.StringIO(raw, newline=""), delimiter="\t")}
    before = json.dumps(rows, ensure_ascii=False)
    entries = {entry.path: entry for entry in source.documents if is_target(entry, rules)}
    entries = adopt_known_names(entries, set(rows))
    known: dict[str, dict] = state.setdefault(STATE, {})

    _follow_moves(source, outputs, rows, entries, known, result)
    queue = []
    for path, entry in sorted(entries.items()):
        checksum = source.md5(entry)
        if not checksum:
            # 共有ドライブの外を指すショートカット。中身は手元に無いので、今ある本文をそのまま残す。
            result.counts["outside_drive"] += 1
            continue
        row, seen = rows.get(path), known.get(path)
        same = row is not None and (
            seen["md5"] == checksum if seen else row["size"] == str(entry.size))
        if same and not row["status"].startswith("error"):
            known[path] = {"id": entry.file_id, "md5": checksum}
            result.counts["unchanged"] += 1
        elif same and seen:
            result.counts["error_kept"] += 1
        else:
            queue.append((path, entry, checksum))

    limit = rules.get("max_documents", 300)
    if len(queue) > limit:
        result.counts["left_for_next_run"] = len(queue) - limit
        queue = queue[:limit]
    _extract(source, outputs, rows, known, queue, rules, result)
    _drop_missing(source, outputs, rows, entries, known, rules, result)

    if json.dumps(rows, ensure_ascii=False) != before:
        table = [[row[column] for column in COLUMNS] for row in rows.values()]
        outputs.write(MANIFEST, write_table(COLUMNS, table))
    result.counts["needs_ocr"] = sum(row["status"] == "needs_ocr" for row in rows.values())
    return result


def _follow_moves(source, outputs, rows, entries, known, result) -> None:
    """同じファイルが別の場所へ移っただけなら、本文も要約も作り直さずに移す。"""
    new_place = {entry.file_id: path for path, entry in entries.items() if path not in rows}
    for old, seen in list(known.items()):
        new = new_place.get(seen["id"])
        if new is None or old in entries or old not in rows:
            continue
        if source.md5(entries[new]) != seen["md5"] or rows[old]["ext"] != document_ext(entries[new]):
            continue
        text = source.catalog_text(text_path(old))
        if text is None:
            continue
        outputs.write(text_path(new), text.replace(f"# SOURCE: {old}\n", f"# SOURCE: {new}\n", 1))
        outputs.remove(text_path(old))
        move_summary(source, outputs, old, new)
        rows[new] = {**rows.pop(old), "rel_path": new}
        known[new] = known.pop(old)
        result.moved[old] = new
        result.counts["moved"] += 1


def move_summary(source: BackupSource, outputs: Outputs, old: str, new: str) -> None:
    summary = source.catalog_text(summary_path(old))
    if summary is None:
        return
    outputs.write(summary_path(new), summary.replace(f"# {old}\n", f"# {new}\n", 1))
    outputs.remove(summary_path(old))


def _extract(source, outputs, rows, known, queue, rules, result) -> None:
    jobs, waiting, answers = [], {}, {}
    for key, (path, entry, checksum) in enumerate(queue):
        if entry.size == 0:
            # 大きさ 0 のファイルは開けないが、直しようもない。本文なしとして扱い、毎回は知らせない。
            answers[key], waiting[key] = {"text": "", "pages": None, "needs_ocr": False}, (path, entry, checksum)
            continue
        content = source.object_path(entry)
        if content is None:
            result.counts["not_backed_up_yet"] += 1
            continue
        jobs.append({"key": key, "path": container_path(source, content, rules), "ext": document_ext(entry)})
        waiting[key] = (path, entry, checksum)
    answers |= run_extractor(rules["extract_command"], jobs, rules.get("timeout_seconds", 3600))
    for key, (path, entry, checksum) in waiting.items():
        answer = answers.get(key)
        if answer is None:
            # 取り出しの係ごと止まった。台帳に書かないので、次の回でやり直す。
            result.counts["extractor_stopped"] += 1
            continue
        rows[path] = _store(outputs, path, entry, answer, rows.get(path))
        known[path] = {"id": entry.file_id, "md5": checksum}
        status = rows[path]["status"]
        result.counts["extracted" if status == "ok" else status.split(":")[0]] += 1
        if status.startswith("error"):
            result.unreadable.append(f"{path}（{status}）")


def _store(outputs: Outputs, path: str, entry: Entry, answer: dict, previous: dict | None) -> dict:
    extension = document_ext(entry)
    row = {"rel_path": path, "ext": extension, "size": str(entry.size), "mtime": str(int(entry.modified.timestamp())),
           "method": extension, "pages": "", "chars": "", "needs_ocr": "0"}
    if "error" in answer:
        return {**row, "status": "error:" + answer["error"][:60].replace("\t", " ").replace("\n", " ")}
    text = answer["text"]
    chars = len(text.strip())
    outputs.write(text_path(path), f"# SOURCE: {path}\n# EXT: {extension}  CHARS: {chars}  PAGES: {answer['pages']}\n\n{text}")
    status = "needs_ocr" if answer["needs_ocr"] else "ok" if chars else "empty"
    return {**row, "pages": "" if answer["pages"] is None else str(answer["pages"]), "chars": str(chars),
            "needs_ocr": str(int(answer["needs_ocr"])), "status": status}


def _drop_missing(source, outputs, rows, entries, known, rules, result) -> None:
    """もとの文書が無くなった本文と要約を、検索から外す。"""
    missing = [path for path in rows if path not in entries]
    allowed = max(rules.get("max_removed", 100), len(rows) * 5 // 100)
    if len(missing) > allowed:
        # 台帳の異常や大きな引っ越しで一度に消さない。人が見てから進める。
        result.problems.append(f"もとの文書が見つからない本文が {len(missing)} 件（上限 {allowed}）。外さずに残した")
        result.counts["removal_stopped"] = len(missing)
        return
    for path in missing:
        for relative in (text_path(path), summary_path(path)):
            if relative in source.catalog:
                outputs.remove(relative)
        del rows[path]
        known.pop(path, None)
        result.removed.append(path)
        result.counts["removed"] += 1
