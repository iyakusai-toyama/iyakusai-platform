"""「どこにあるか」を引くための、ファイルの場所の一覧（raw/ファイルの場所.tsv）を作る。

全ファイルの一覧と違い、Bot の検索に渡す。中身を読めないファイル（.ai・写真・動画・音声など）も、名前と場所だけは答えられる。
"""
from __future__ import annotations

import datetime as dt
import re

from backup_source import BackupSource
from drive_listing import Entry
from google_step import unsearchable_ids
from outputs import Outputs
from summary_format import mask
from text_step import is_held

PLACES = "raw/ファイルの場所.tsv"
_COLUMNS = "場所\t更新日\tリンク"
_FILE_LINK = "https://drive.google.com/open?id="
_FOLDER_LINK = "https://drive.google.com/drive/folders/"
_SECRET = re.compile(r"【秘】|㊙|部外秘|パスワード|ログイン|認証情報|個人情報|password", re.IGNORECASE)
# 委員が探すことのない、プログラムの部品と一時ファイル
_PARTS = {"php", "json", "dll", "h", "c", "cpp", "py", "js", "ts", "css", "map", "rst", "ps1", "sh", "bat", "bin", "exe", "xml", "yml", "yaml",
          "toml", "lock", "geojson", "conf", "ini", "log", "tmp", "partial", "crdownload"}
_PART_FOLDERS = {"vendor", "node_modules", "site-packages", "__pycache__", "__MACOSX"}
_MEDIA = {"jpg", "jpeg", "png", "heic", "webp", "gif", "nef", "raw", "mp4", "mov", "avi", "wav", "mp3", "m4a"}
# カメラやアプリが付けた連番の名前。名前から探すことはなく、1 枚ずつ並べるとほかの行が埋もれる。
_SERIAL = re.compile(
    r"(?:_?DSC[NF]?_?|IMG[_-]?|PXL_|VID_|MVI_|S__|line_)?[\d_\- ]+(?: ?\(\d+\))?(?:\.[A-Z.]+)?|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\S*",
    re.IGNORECASE)
_BANK = re.compile(r"銀行|通帳|口座")
_ACCOUNT = re.compile(r"(?<!\d)\d{7}(?!\d)")


def has_private_name(path: str) -> bool:
    """隠しファイル、プログラムの部品のフォルダ、機微な語のある名前。"""
    return any(part.startswith((".", "~")) or part in _PART_FOLDERS for part in path.split("/")) or bool(_SECRET.search(path))


def is_shown(path: str, config: dict) -> bool:
    """名前と場所を、検索や目録の頁に出してよいファイルか。"""
    return not has_private_name(path) and not is_held(path, config["text"]) and _ending(path) not in _PARTS


def _ending(path: str) -> str:
    return path.rsplit("/", 1)[-1].rpartition(".")[2].lower()


def _without_ending(path: str) -> str:
    folder, slash, name = path.rpartition("/")
    return folder + slash + (name.rpartition(".")[0] or name)


def is_serial(path: str) -> bool:
    name = path.rsplit("/", 1)[-1]
    return _ending(path) in _MEDIA and bool(_SERIAL.fullmatch(_without_ending(name)))


def shown_name(path: str, config: dict) -> str:
    if _BANK.search(path):
        path = _ACCOUNT.sub("【番号】", path)
    return mask(path, config.get("summaries", {})).replace("\t", " ")


def place_rows(entries: list[Entry], zone: dt.tzinfo, config: dict, unsearchable: set[str]) -> list[str]:
    rows: list[tuple[str, str, str]] = []
    serial: dict[str, list[Entry]] = {}
    # 検索に載せない文書を、同じ場所に同じ名前の別の形式（CSV など）で書き出したものも載せない
    hidden = {_without_ending(entry.path) for entry in entries if {entry.file_id, entry.content_id} & unsearchable}
    for entry in entries:
        if _without_ending(entry.path) in hidden or not is_shown(entry.path, config):
            continue
        if is_serial(entry.path) and "/" in entry.path:
            serial.setdefault(entry.path.rsplit("/", 1)[0], []).append(entry)
        else:
            rows.append((shown_name(entry.path, config), f"{entry.modified.astimezone(zone):%Y-%m-%d}", _FILE_LINK + entry.content_id))
    for folder, members in serial.items():
        latest = max(entry.modified for entry in members).astimezone(zone)
        rows.append((f"{shown_name(folder, config)}/（連番の写真・動画・録音 {len(members)} 件）", f"{latest:%Y-%m-%d}",
                     _FOLDER_LINK + members[0].folder_id))
    return ["\t".join(row) for row in sorted(rows)]


def update_places(source: BackupSource, outputs: Outputs, zone: dt.tzinfo, config: dict) -> dict:
    rows = place_rows(source.documents, zone, config, unsearchable_ids(source, config))
    current = outputs.read_shared(PLACES)
    before = max(current.count("\n") - 1, 0)  # 見出しの行を除く
    if len(rows) < before * 0.8:
        return {"rows": len(rows), "problem": "ファイルの場所の一覧が 2 割以上減る計算になった。前のまま残した"}
    text = "\n".join([_COLUMNS, *rows]) + "\n"
    if text != current:
        outputs.write(PLACES, text)
    return {"rows": len(rows)}
