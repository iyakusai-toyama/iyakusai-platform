"""共有ドライブの全ファイル一覧を、別拠点バックアップの台帳（catalog.sqlite）から作る。

Drive を歩き直さない。台帳は毎時のバックアップが全ファイルの名前・親・大きさ・更新日時・ID を書いている。
パスは「パソコン版 Google ドライブ（Windows）で見える名前」にそろえる。本文の取り出し（fulltext/text）や
要約の置き場が、そのパスを鍵にしているため。そろえ方は実物と突き合わせて決めた（README の「名前のそろえ方」）。
"""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass
import datetime as dt
import json
from pathlib import Path
import re
import sqlite3
import unicodedata

GOOGLE = "application/vnd.google-apps."
FOLDER = GOOGLE + "folder"
SHORTCUT = GOOGLE + "shortcut"
NATIVE_EXT = {
    GOOGLE + "document": ".gdoc",
    GOOGLE + "spreadsheet": ".gsheet",
    GOOGLE + "presentation": ".gslides",
    GOOGLE + "form": ".gform",
}
# パソコン版 Drive が置く Google 文書のポインタの大きさ。中身ではないので固定値でよい。
POINTER_SIZE = 214
# 名前に拡張子が無いとき、パソコン版 Drive が種類から補うもの（画像・動画には補わない）。
MIME_EXT = {
    "application/pdf": ".pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "text/markdown": ".md",
    "text/csv": ".csv",
    "text/html": ".html",
}
_FORBIDDEN = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
# 同じ名前が並んだときの番号は、末尾に続く拡張子の並び全体の前に入る（a.MP.jpg → a (1).MP.jpg）。
_EXT_CHAIN = re.compile(r"(?:\.[A-Za-z0-9]{1,10})+$")
_COPY_NAME = re.compile(r"のコピー|\(\d+\)")


class ListingError(RuntimeError):
    """台帳が使えない・途中で切れている。古い一覧を残して止まる。"""


@dataclass(frozen=True)
class Entry:
    path: str
    size: int
    modified: dt.datetime
    file_id: str
    mime: str
    # ショートカットは、指す先の ID（中身はそちらにある）。ふつうのファイルは自分の ID。
    content_id: str
    folder_id: str


def windows_name(name: str) -> str:
    """Drive の名前を、Windows のパソコン版 Drive で見える名前にする。"""
    name = _FORBIDDEN.sub(" ", unicodedata.normalize("NFC", name))
    return name.rstrip(" .") or "_"


def parse_time(value: str) -> dt.datetime:
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))


def read_catalog(database: Path) -> list[dict]:
    """今あるファイルとフォルダの台帳を読む（読み取り専用）。"""
    if not database.is_file():
        raise ListingError("catalog_missing")
    connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True, timeout=30)
    try:
        items = [json.loads(row[0]) for row in connection.execute("SELECT meta FROM items WHERE active=1")]
    except sqlite3.Error as error:
        raise ListingError("catalog_unreadable") from error
    finally:
        connection.close()
    if not items:
        raise ListingError("catalog_empty")
    return items


def build_entries(items: list[dict], root_id: str, exclude_top: set[str]) -> list[Entry]:
    by_id = {item["id"]: item for item in items}
    folders: dict[str, str | None] = {root_id: ""}
    folder_names = _numbered_folder_names(items)

    def folder_path(ident: str, seen: frozenset[str] = frozenset()) -> str | None:
        if ident in folders:
            return folders[ident]
        item = by_id.get(ident)
        parents = (item or {}).get("parents") or []
        parent = None if not parents or ident in seen else folder_path(parents[0], seen | {ident})
        if parent is None:
            folders[ident] = None
        else:
            name = folder_names[ident]
            folders[ident] = f"{parent}/{name}" if parent else name
        return folders[ident]

    grouped: dict[tuple[str, str], list[tuple[dict, dict]]] = defaultdict(list)
    lost = 0
    for item in items:
        if item["mimeType"] == FOLDER:
            continue
        parents = item.get("parents") or []
        parent = folder_path(parents[0]) if parents else None
        if parent is None:
            lost += 1
            continue
        if (parent or windows_name(item["name"])).split("/", 1)[0] in exclude_top:
            continue
        target = item
        if item["mimeType"] == SHORTCUT:
            details = item.get("shortcutDetails") or {}
            target = by_id.get(details.get("targetId", "")) or {"mimeType": details.get("targetMimeType", "")}
        grouped[(parent, _local_name(item, target))].append((item, target))
    # 親がたどれないものが多いときは、台帳が途中の状態。間違った一覧で上書きしない。
    if lost > max(20, len(items) // 100):
        raise ListingError("catalog_incomplete")

    entries = []
    for (parent, name), members in grouped.items():
        members.sort(key=lambda pair: _creation_order(pair[0]))
        for index, (item, target) in enumerate(members):
            local = name if index == 0 else _numbered(name, index)
            native = target["mimeType"].startswith(GOOGLE)
            is_file = "id" in target
            # 共有ドライブの外を指すショートカットは大きさが分からない（0 と書く）。
            size = POINTER_SIZE if native else int(target.get("size") or 0)
            stamp = (target if is_file else item)["modifiedTime"]
            entries.append(Entry(
                path=f"{parent}/{local}" if parent else local,
                size=size,
                modified=parse_time(stamp),
                file_id=item["id"],
                mime=target["mimeType"],
                content_id=target.get("id", item["id"]),
                folder_id=item["parents"][0],
            ))
    entries.sort(key=lambda entry: entry.path)
    return entries


def _creation_order(item: dict) -> tuple[str, str]:
    return (item.get("createdTime") or "", item["id"])


def _numbered_folder_names(items: list[dict]) -> dict[str, str]:
    """同じ親に同じ名前のフォルダが並ぶときは、作られた順に 2 つ目から (1)、(2) … を付ける。"""
    groups: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for item in items:
        if item["mimeType"] == FOLDER and item.get("parents"):
            groups[(item["parents"][0], windows_name(item["name"]))].append(item)
    names = {}
    for (_, name), members in groups.items():
        for index, item in enumerate(sorted(members, key=_creation_order)):
            names[item["id"]] = f"{name} ({index})" if index else name
    return names


def _local_name(item: dict, target: dict) -> str:
    raw = unicodedata.normalize("NFC", item["name"])
    mime = target["mimeType"]
    if mime in NATIVE_EXT:
        # 拡張子が後ろに付くので、末尾の空白は残る。
        return _FORBIDDEN.sub(" ", raw) + NATIVE_EXT[mime]
    if mime == FOLDER or (mime.startswith(GOOGLE) and mime not in NATIVE_EXT):
        return _FORBIDDEN.sub(" ", raw) + ".lnk"
    name = windows_name(raw)
    # PDF だけは「○○.pdf のコピー」にも補われる（Word・Excel の「のコピー」には補われない）。
    if item["mimeType"] != SHORTCUT and ("." not in name or (mime == "application/pdf" and name.endswith(" のコピー"))):
        name += MIME_EXT.get(mime, "")
    return name


def _numbered(name: str, index: int) -> str:
    match = _EXT_CHAIN.search(name)
    if match:
        return f"{name[:match.start()]} ({index}){match.group(0)}"
    return f"{name} ({index})"


def listing_rows(entries: list[Entry], zone: dt.tzinfo) -> list[str]:
    return [f"{e.path}\t{e.size}\t{e.modified.astimezone(zone):%Y-%m-%d}" for e in entries]


def folder_counts(entries: list[Entry], depth: int = 3) -> list[str]:
    counts: Counter[str] = Counter()
    for entry in entries:
        parts = entry.path.split("/")[:-1][:depth]
        for index in range(len(parts)):
            counts["/".join(parts[: index + 1])] += 1
    return [f"{name}\t{count}" for name, count in sorted(counts.items())]


def extension_counts(entries: list[Entry]) -> list[str]:
    counts: Counter[str] = Counter()
    for entry in entries:
        name = entry.path.rsplit("/", 1)[-1]
        counts[name.rsplit(".", 1)[-1].lower() if "." in name else "(拡張子なし)"] += 1
    return [f"{name}\t{count}" for name, count in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))]


def duplicate_candidates(rows: list[str]) -> list[str]:
    return [row for row in rows if _COPY_NAME.search(row)]
