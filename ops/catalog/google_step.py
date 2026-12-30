"""Google 文書の書き出し（gdocs/raw）を、検索用の本文（fulltext/text）へ合流させる。

書き出しは Apps Script が行い、gdocs/raw/<ID>.txt と台帳 _manifest.tsv を置く。ここではそれを、
1 タブ（シート）= 1 件に分けて元のパスの名前で置き、要約の道具が読む台帳を作る。
"""
from __future__ import annotations

from collections import Counter
import csv
import io
import re

from backup_source import BackupSource
from drive_listing import ListingError
from outputs import Outputs, md5_of
from text_step import COLUMNS, TextResult, move_summary, summary_path, text_path, write_table

RAW = "gdocs/raw/"
SYNCED = "gdocs/_synced.tsv"
MANIFEST = "gdocs/manifest_fulltext.tsv"
ALLOW = "gdocs/hold_allow.tsv"
ID_MAP = "raw/gdrive_id_map.tsv"
MACHINE_KINDS = {"folder", "gdoc", "gsheet", "gslides", "gform"}

# 名前や本文が機微な文書は、検索（＝ Bot の回答）に載せない。解除は hold_allow.tsv に人が書く。
_SENSITIVE_NAME = re.compile(r"【秘】|㊙|パスワード|ログイン情報|認証情報|個人情報")
_SENSITIVE_BODY = re.compile(
    r"(?:パスワード|ﾊﾟｽﾜｰﾄﾞ|password|passwd|pass\s*word|PW|ﾊﾟｽ)\s*[:：=]\s*\S", re.IGNORECASE)
_TAB = re.compile(r"^===== タブ: (.+?) =====$")
_SHEET = re.compile(r"^----- シート: (.+?) \(.*?\) -----$")


def body_of(exported: str) -> str:
    """書き出しの先頭にある「# …」の見出しを落とす。"""
    lines = exported.split("\n")
    index = 0
    while index < len(lines) and (lines[index].startswith("# ") or not lines[index].strip()):
        index += 1
    return "\n".join(lines[index:]).strip()


def split_units(body: str, kind: str) -> list[tuple[str, str]]:
    """タブ・シートごとに分ける。分けられなければ空。"""
    marker = {"gdoc": _TAB, "gsheet": _SHEET}.get(kind)
    if marker is None:
        return []
    units: list[tuple[str, list[str]]] = []
    for line in body.split("\n"):
        match = marker.match(line.strip())
        if match:
            units.append((match.group(1).strip(), []))
        elif units:
            units[-1][1].append(line)
    joined = [(title, "\n".join(lines).strip()) for title, lines in units]
    return [(title, text) for title, text in joined if text]


def file_title(title: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", title).strip().strip(".")
    return (cleaned or "無題")[:60]


def hold_reason(row: dict, body: str, allowed: set[str], held_ids: set[str]) -> str | None:
    if row["file_id"] in allowed:
        return None
    if row["file_id"] in held_ids:
        return "listed"
    if _SENSITIVE_NAME.search(row["rel_path"]):
        return "name"
    return "body" if _SENSITIVE_BODY.search(body) else None


def output_names(rows: list[dict]) -> dict[str, str]:
    """Drive は同じ場所に同じ名前を置けるので、重なったものには ID の先頭を付けて両方残す。"""
    counts = Counter(row["rel_path"] for row in rows)
    return {
        row["file_id"]: row["rel_path"]
        + (f"__{row['file_id'][:8]}" if counts[row["rel_path"]] > 1 else "") + "." + row["type"]
        for row in rows
    }


def document_files(row: dict, name: str, body: str, duplicated: bool) -> tuple[dict[str, str], list[list]]:
    """1 つの文書から、置くファイル（名前→中身）と台帳の行を作る。"""
    kind, ident, modified = row["type"], row["file_id"], row["modified"]
    note = f"# 同名重複のため ID 付きで併存。ドライブ上の実パス: {row['rel_path']}\n" if duplicated else ""
    units = split_units(body, kind)
    files, table = {}, []

    def add(unit: str, text: str, remark: str) -> None:
        files[unit] = (f"# SOURCE: {unit}\n# EXT: {kind}  CHARS: {len(text)}  PAGES: 1\n"
                       f"# GDOC: {ident}  MODIFIED: {modified}  ({remark})\n{note}\n{text}")
        table.append([unit, kind, len(text), modified, "gas_export", 1, len(text), 0, "ok" if text else "empty"])

    if len(units) < 2:
        add(name, body, "collect_gdocs.gs 経由")
        return files, table
    # 通し読みのために全文も置く。検索の単位はタブ別なので、全文は台帳に載せない。
    files[name] = (f"# SOURCE: {name}\n# EXT: {kind}  CHARS: {len(body)}  PAGES: {row['tabs']}\n"
                   f"# GDOC: {ident}  MODIFIED: {modified}  (全文。検索の単位は {name}/ 配下のタブ別ファイル)\n{note}\n{body}")
    for index, (title, text) in enumerate(units, 1):
        lead = f"【文書】{name}(全{len(units)}タブ)  【このタブ】{title}({index}/{len(units)})\n\n"
        add(f"{name}__{index:02d}_{file_title(title)}", lead + text, f"1タブ=1文書。全文は {name}.txt")
    return files, table


def exported_documents(source: BackupSource) -> tuple[list[dict], set[str]] | None:
    """書き出しの台帳の行と、判定に関わらず載せてよいと決めた文書の ID。台帳が無ければ None。"""
    manifest = source.catalog_text(RAW + "_manifest.tsv")
    if not manifest:
        return None
    allowed = {line.split("\t")[0] for line in (source.catalog_text(ALLOW) or "").splitlines()
               if line.strip() and not line.startswith("#")}
    return list(csv.DictReader(io.StringIO(manifest, newline=""), delimiter="\t")), allowed


def unsearchable_ids(source: BackupSource, config: dict) -> set[str]:
    """検索に載せない Google 文書と、本文がまだバックアップに無くて判定できない文書の ID。"""
    listed = set(config["google"].get("held_ids", []))
    exported = exported_documents(source)
    if exported is None:
        raise ListingError("google_manifest_missing")
    found = set(listed)
    for row in exported[0]:
        if row["status"] in ("ok", "truncated"):
            raw = source.catalog_text(f"{RAW}{row['file_id']}.txt")
            if raw is None or hold_reason(row, body_of(raw), exported[1], listed):
                found.add(row["file_id"])
    return found


def merge_google_documents(source: BackupSource, outputs: Outputs, config: dict) -> TextResult:
    result = TextResult()
    exported = exported_documents(source)
    if exported is None:
        result.problems.append("Google 文書の書き出しの台帳が無い")
        return result
    rows, allowed = exported
    previous = dict(line.split("\t")[:2] for line in outputs.read_shared(SYNCED).splitlines() if "\t" in line)
    names = output_names(rows)
    placed: dict[str, str] = {}
    files: dict[str, str] = {}
    table: list[list] = []
    for row in rows:
        ident = row["file_id"]
        kept = {name: owner for name, owner in previous.items() if owner == ident}
        if row["status"] not in ("ok", "truncated"):
            if row["status"].startswith("error") or row["status"] == "pending":
                result.counts["export_failed"] += 1
            continue
        raw = source.catalog_text(f"{RAW}{ident}.txt")
        if raw is None:
            # 書き出しがまだバックアップに入っていない。今ある本文を消さずに、次の回で見る。
            placed.update(kept)
            result.counts["not_backed_up_yet"] += 1
            continue
        body = body_of(raw)
        reason = hold_reason(row, body, allowed, set(config["google"].get("held_ids", [])))
        if reason:
            result.counts["held"] += 1
            continue
        duplicated = names[ident] != f"{row['rel_path']}.{row['type']}"
        made, lines = document_files(row, names[ident], body, duplicated)
        files.update(made)
        table.extend(lines)
        placed.update(dict.fromkeys(made, ident))

    gone = [name for name in previous if name not in placed]
    if len(gone) > max(config["google"].get("max_removed", 200), len(previous) // 5):
        result.problems.append(f"Google 文書の本文 {len(gone)} 件が消える計算になった。何も変えずに残した")
        result.counts["removal_stopped"] = len(gone)
        return result

    _write_changed(source, outputs, files, result)
    _follow_moves(source, outputs, previous, placed, gone, result)
    for name in gone:
        for relative in (text_path(name), summary_path(name)):
            if relative in source.catalog and relative not in outputs.removed:
                outputs.remove(relative)
        if name not in result.moved:
            result.removed.append(name)
            result.counts["removed"] += 1

    # 置けなかった（まだバックアップに無い）文書の行は、前の台帳から引き継ぐ。
    old_table = csv.DictReader(io.StringIO(source.catalog_text(MANIFEST) or "", newline=""), delimiter="\t")
    done = {line[0] for line in table}
    table.extend([row[column] for column in COLUMNS] for row in old_table
                 if row["rel_path"] in placed and row["rel_path"] not in files and row["rel_path"] not in done)
    _write_if_changed(source, outputs, MANIFEST, write_table(COLUMNS, table))
    synced = "".join(f"{name}\t{placed[name]}\n" for name in sorted(placed))
    _write_if_changed(source, outputs, SYNCED, synced)
    _merge_id_map(source, outputs)
    return result


def _same(source: BackupSource, relative: str, text: str) -> bool:
    entry = source.catalog.get(relative)
    return entry is not None and source.md5(entry) == md5_of(text)


def _write_if_changed(source: BackupSource, outputs: Outputs, relative: str, text: str) -> None:
    if not _same(source, relative, text):
        outputs.write(relative, text)


def _write_changed(source, outputs, files, result) -> None:
    for name, text in files.items():
        if _same(source, text_path(name), text):
            result.counts["unchanged"] += 1
        else:
            outputs.write(text_path(name), text)
            result.counts["written"] += 1


def _follow_moves(source, outputs, previous, placed, gone, result) -> None:
    """文書の名前や場所だけが変わったとき、要約を作り直さずに新しい名前へ移す。"""
    old_base: dict[str, str] = {}
    new_base: dict[str, str] = {}
    for bases, names in ((old_base, previous), (new_base, placed)):
        for name, ident in names.items():
            if ident not in bases or len(name) < len(bases[ident]):
                bases[ident] = name
    for old in gone:
        ident = previous[old]
        base = new_base.get(ident)
        if base is None or not old.startswith(old_base[ident]):
            continue
        new = base + old[len(old_base[ident]):]
        if new in placed and new not in previous:
            move_summary(source, outputs, old, new)
            result.moved[old] = new
            result.counts["moved"] += 1


def _merge_id_map(source: BackupSource, outputs: Outputs) -> None:
    """パスと ID の対応表。機械が作れない種類の行（人が足したもの）だけは残す。"""
    generated = source.catalog_text(RAW + "_gdrive_id_map.tsv")
    if not generated:
        return
    lines = [line for line in generated.splitlines() if line.strip()]
    have = {line.split("\t")[0] for line in lines}
    current = (line.split("\t") for line in outputs.read_shared(ID_MAP).splitlines())
    by_hand = ["\t".join(c) for c in current if len(c) >= 3 and c[1] not in MACHINE_KINDS and c[0] not in have]
    _write_if_changed(source, outputs, ID_MAP, "\n".join(sorted(lines) + by_hand) + "\n")
