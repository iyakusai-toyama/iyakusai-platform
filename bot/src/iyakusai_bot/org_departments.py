# -*- coding: utf-8 -*-
"""部局の表(タスクの部局タグ)を、統合アプリの「部署の割り振り」から受け取る(2026-12-10)。

- Bot の kiban の同期が、アプリの `GET /v1/bot/org` の応答を検査して写しに置く(kiban.py)。
- Bot 本体・タスク API・タスク候補の抽出は、起動のときに写しを読む(task_domain.py が読み込む)。
- 写しが無い・通常のファイルでない・大きすぎる・JSON でない・検査に通らないときは、
  組み込みの表(今までコードに持っていた 10 件)で動く。例外は外に出さない。
- 表が変わったのが効くのは、それぞれの次の起動から(コマンドの選択肢は起動のときに作られるため)。

写しの場所は config.toml と同じフォルダ(Bot・タスク API・抽出のどれからも読める場所)。
設定のキーは足さない([kiban] は知らないキーがあると起動を止めるため)。
タスク API は Bot のフォルダから数ファイルだけを読み込むので、標準ライブラリだけを使う。
"""

from __future__ import annotations

import json
import os
import re
import stat
import tempfile
import unicodedata
from pathlib import Path

Table = dict[str, tuple[str, "str | None"]]

# 組み込みの表。キー -> (表示名, 親の部のキー)。辞書の順が並び。写しが使えないときはこれで動く。
BUILTIN_DEPARTMENTS: Table = {
    "yakuin": ("役員会", None),
    "soumu": ("総務部", None),
    "kaikei": ("会計課", "soumu"),
    "system": ("システム課", "soumu"),
    "naimu": ("内務部", None),
    "kikaku": ("企画課", "naimu"),
    "kaijo": ("会場課", "naimu"),
    "gaimu": ("外務部", None),
    "koho": ("広報課", "gaimu"),
    "shogai": ("渉外課", "gaimu"),
}

SNAPSHOT_NAME = "org-departments.json"
SNAPSHOT_MAX_BYTES = 64 * 1024
MAX_DEPARTMENTS = 60
NAME_MAX = 30
# 役員会。コードに決め打ちが残っている(迷ったときの部局など)ので、必ず使っている部署にある
ROOT_KEY = "yakuin"

_KEY = re.compile(r"[a-z]{2,16}")
# 制御文字・書式文字(見えない文字・向きの上書き)・行と段落の区切り・サロゲート
_BAD_CATEGORIES = {"Cc", "Cf", "Zl", "Zp", "Cs"}


class OrgError(ValueError):
    """部局の表を受け取れない。message はログに出してよい短い理由だけ(名前は入れない)。"""


def snapshot_path() -> Path:
    """写しの場所。書く側(kiban)と読む側(task_domain)は必ずこれで場所を得る。"""
    return Path(os.environ.get("IYAKUSAI_CONFIG") or "~/.iyakusai/config.toml").expanduser().parent / SNAPSHOT_NAME


def _name(value, key: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise OrgError(f"名前が空: {key}")
    name = value.strip()
    if len(name) > NAME_MAX:
        raise OrgError(f"名前が {NAME_MAX} 文字を超える: {key}")
    if any(unicodedata.category(ch) in _BAD_CATEGORIES for ch in name):
        raise OrgError(f"名前に制御文字がある: {key}")
    return name


def parse(data) -> tuple[Table, Table]:
    """アプリの応答(または写し)を検査して (使っている部署, 廃止した部署) を返す。

    どちらもキー -> (名前, 親のキー) の順序つき辞書(並びは order の順)。断るときは OrgError。
    名前に「・」があっても断らない(タグはキーで指定できるため)。
    """
    if not isinstance(data, dict):
        raise OrgError("形が違う(オブジェクトでない)")
    if type(data.get("version")) is not int or data["version"] != 1:
        raise OrgError("version が 1 でない")
    rows = data.get("departments")
    if not isinstance(rows, list) or not rows:
        raise OrgError("departments が無いか空")
    if len(rows) > MAX_DEPARTMENTS:
        raise OrgError(f"部局が {MAX_DEPARTMENTS} 件を超える")
    entries: list[tuple[int, str, str, "str | None", bool]] = []
    keys: set[str] = set()
    orders: set[int] = set()
    for row in rows:
        if not isinstance(row, dict):
            raise OrgError("部局の行がオブジェクトでない")
        key = row.get("key")
        if not isinstance(key, str) or not _KEY.fullmatch(key):
            raise OrgError("キーの形が違う(英小文字 2〜16 文字)")
        if key in keys:
            raise OrgError(f"キーが重複: {key}")
        keys.add(key)
        name = _name(row.get("name"), key)
        parent = row.get("parent")
        if parent is not None and not isinstance(parent, str):
            raise OrgError(f"親の形が違う: {key}")
        order = row.get("order")
        if type(order) is not int:
            raise OrgError(f"order が整数でない: {key}")
        if order in orders:
            raise OrgError(f"order が重複: {key}")
        orders.add(order)
        retired = row.get("retired")
        if type(retired) is not bool:
            raise OrgError(f"retired が真偽値でない: {key}")
        entries.append((order, key, name, parent, retired))
    entries.sort(key=lambda e: e[0])
    table = {key: (name, parent, retired) for _order, key, name, parent, retired in entries}
    for key, (_name_, parent, retired) in table.items():
        if parent is None:
            continue
        if parent not in table:
            raise OrgError(f"親が表に無い: {key}")
        if table[parent][1] is not None:
            raise OrgError(f"親の親がある(2 段まで): {key}")
        if not retired and table[parent][2]:
            raise OrgError(f"使っている部署の親が廃止: {key}")
    root = table.get(ROOT_KEY)
    if root is None:
        raise OrgError(f"役員会({ROOT_KEY})が無い")
    if root[2]:
        raise OrgError(f"役員会({ROOT_KEY})が廃止になっている")
    if root[1] is not None:
        raise OrgError(f"役員会({ROOT_KEY})に親がある")
    active: Table = {}
    retired_table: Table = {}
    seen_names: set[str] = set()
    for key, (name, parent, retired) in table.items():
        if retired:
            retired_table[key] = (name, parent)
            continue
        if name in seen_names:
            raise OrgError(f"使っている部署の名前が重複: {key}")
        seen_names.add(name)
        active[key] = (name, parent)
    return active, retired_table


def missing_keys(active: Table, retired: Table, known) -> list[str]:
    """前の表にあったのに、新しい表に(使用中にも廃止にも)無いキー。

    アプリは部署を消さず(廃止にするだけ)、一度付けたキーも変えない。だから前にあったキーが無い表は、
    空の割り振り・作り直した台帳・別の台帳など取り違えた表とみなし、受け取らない(既存のタスクのタグが
    一度に表から消えるのを防ぐ)。
    """
    have = set(active) | set(retired)
    return sorted(k for k in set(known) if k not in have)


def load_departments(path: "Path | str | None" = None) -> tuple[Table, Table, str]:
    """写しを読んで (使っている部署, 廃止した部署, 出どころ) を返す。

    写しが無い・使えないときは組み込みの表に倒す(例外は外に出さない)。出どころはログ用の短い文字列。
    """
    try:
        target = Path(path) if path is not None else snapshot_path()
        st = os.lstat(target)
    except FileNotFoundError:
        return dict(BUILTIN_DEPARTMENTS), {}, "組み込み(写しなし)"
    except Exception as e:  # noqa: BLE001  HOME が引けない・フォルダでないなど
        return dict(BUILTIN_DEPARTMENTS), {}, f"組み込み(写しの場所を確かめられない: {type(e).__name__})"
    try:
        if not stat.S_ISREG(st.st_mode):
            raise OrgError("通常のファイルでない")
        if st.st_size > SNAPSHOT_MAX_BYTES:
            raise OrgError("大きすぎる")
        with open(target, "rb") as f:
            raw = f.read(SNAPSHOT_MAX_BYTES + 1)
        if len(raw) > SNAPSHOT_MAX_BYTES:
            raise OrgError("大きすぎる")
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise OrgError("JSON でない") from None
        active, retired = parse(data)
    except OrgError as e:
        return dict(BUILTIN_DEPARTMENTS), {}, f"組み込み(写しを使えない: {e})"
    except Exception as e:  # noqa: BLE001  読めない・入れ子が深すぎる(RecursionError)など
        return dict(BUILTIN_DEPARTMENTS), {}, f"組み込み(写しを読めない: {type(e).__name__})"
    return active, retired, f"写し({SNAPSHOT_NAME})"


def snapshot_bytes(active: Table, retired: Table) -> bytes:
    """写しに書く形。検査を通した表だけを書く(generatedAt などは入れない=中身が同じなら同じバイト列)。"""
    rows = [{"key": key, "name": name, "parent": parent, "order": i, "retired": is_retired}
            for i, (key, (name, parent), is_retired) in enumerate(
                [(k, v, False) for k, v in active.items()] + [(k, v, True) for k, v in retired.items()])]
    return (json.dumps({"version": 1, "departments": rows}, ensure_ascii=False, indent=1) + "\n").encode("utf-8")


def write_snapshot(path: "Path | str", data) -> bool:
    """検査を通した表を写しに書く。中身が同じなら書かない。書いたら True。

    同じフォルダの一時ファイルに書いてから置き換える(読む側が書きかけを読まない)。権限は 0600。
    検査に通らなければ OrgError(写しは変えない)。
    """
    active, retired = parse(data)
    body = snapshot_bytes(active, retired)
    target = Path(path)
    try:
        if stat.S_ISREG(os.lstat(target).st_mode) and target.read_bytes() == body:
            return False
    except OSError:
        pass
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="." + target.name + ".", suffix=".tmp", dir=target.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return True
