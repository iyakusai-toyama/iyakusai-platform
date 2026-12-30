"""エリア（共有ドライブのいちばん上のフォルダ）ごとに、前の回からの増減を数え、AI に見せる一覧を作る。"""
from __future__ import annotations

from collections import Counter, defaultdict
import dataclasses
import datetime as dt

from digest_page import period
from digest_sources import Post
from drive_listing import Entry
from google_page_step import described, shortened
from places_step import is_serial, is_shown, shown_name

# 表は、エリアの下の 3 段目までのフォルダで分ける（部／課／そのフォルダ）。それより下は 3 段目に含める
DEPTH = 3
_FOLDER_CHARS, _SUMMARY_CHARS = 6000, 160


def folder_of(path: str) -> str:
    """エリアの下のフォルダ。エリアの直下にあるファイルは空。"""
    return "/".join(path.split("/")[1:-1][:DEPTH])


def label(folder: str) -> str:
    return folder or "（直下）"


@dataclasses.dataclass
class Changes:
    before: Counter
    after: Counter
    # フォルダ → 増えたファイル。検索に載せない場所の分は入れず、数だけを before・after に数える
    added: dict[str, list[Entry]] = dataclasses.field(default_factory=lambda: defaultdict(list))
    moved: list[tuple[str, str]] = dataclasses.field(default_factory=list)
    gone: list[str] = dataclasses.field(default_factory=list)
    # 数だけを出す、増減したファイルの数
    unnamed: int = 0

    @property
    def folders(self) -> list[str]:
        return sorted(folder for folder in self.before.keys() | self.after.keys() if self.before[folder] != self.after[folder])

    @property
    def empty(self) -> bool:
        return not (self.added or self.moved or self.gone or self.folders)


def compare(before: dict[str, str], now: dict[str, Entry], everywhere: dict[str, str], hidden: set[str], config: dict) -> Changes:
    """before は前の回のパス → ファイル ID、everywhere は今の共有ドライブ全体のファイル ID → パス。"""
    changes = Changes(Counter(map(folder_of, before)), Counter(map(folder_of, now)))
    known = {ident: path for path, ident in before.items() if ident}

    def named(path: str, *idents: str) -> bool:
        return is_shown(path, config) and not hidden & set(idents)

    for path in sorted(now.keys() - before.keys()):
        entry = now[path]
        old = known.get(entry.file_id)
        if old and old not in now:
            continue  # 移っただけ。下で、もとの場所の側から数える
        if named(path, entry.file_id, entry.content_id):
            changes.added[folder_of(path)].append(entry)
        else:
            changes.unnamed += 1
    for path in sorted(before.keys() - now.keys()):
        new = everywhere.get(before[path], "")
        if not named(path, before[path]) or (new and not named(new)):
            changes.unnamed += 1
        elif new:
            changes.moved.append((path, new))
        else:
            changes.gone.append(path)
    return changes


def folder_posts(changes: Changes, summary_of, config: dict, zone: dt.tzinfo) -> list[Post]:
    """増えたファイルを、フォルダごとに 1 つの記録にする。summary_of はパスから要約の文を返す。"""
    posts = []
    for folder, entries in sorted(changes.added.items()):
        dates = [entry.modified.astimezone(zone) for entry in entries]
        serial = [entry for entry in entries if is_serial(entry.path)]
        lines = [f"増えたファイル {len(entries)} 件（{period(min(dates), max(dates))}）"]
        if serial:
            lines.append(f"- 連番の写真・動画・録音 {len(serial)} 件")
        lines += _file_lines([entry for entry in entries if entry not in serial], folder, summary_of, config, zone)
        posts.append(Post(len(posts), max(dates), "", "\n".join(lines), label(folder)))
    return posts


def _file_lines(entries: list[Entry], folder: str, summary_of, config: dict, zone: dt.tzinfo) -> list[str]:
    lines, size, unlisted = [], 0, 0
    for entry in entries:
        inside = "/".join(entry.path.split("/")[1:]).removeprefix(folder + "/" if folder else "")
        line = f"- {shown_name(inside, config)}（{entry.modified.astimezone(zone):%m/%d}）"
        if size < _FOLDER_CHARS * 2 // 3:
            kind, found = described(summary_of(entry.path))
            line += f" {kind}：{shortened(found, _SUMMARY_CHARS)}" if found else ""
        if size + len(line) > _FOLDER_CHARS:
            unlisted += 1
            continue
        lines.append(line)
        size += len(line)
    return lines + ([f"- ほか {unlisted} 件（名前は長いので省いた）"] if unlisted else [])


def moved_lines(moved: list[tuple[str, str]], config: dict) -> list[str]:
    """同じフォルダから同じフォルダへ移ったものは、1 行にまとめる。"""
    groups: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)
    for old, new in moved:
        groups[old.rpartition("/")[0], new.rpartition("/")[0]].append((old, new))
    lines = []
    for (source, target), pairs in sorted(groups.items()):
        if len(pairs) == 1 or source == target:
            lines += [f"- `{shown_name(old, config)}` → `{shown_name(new, config)}`" for old, new in pairs]
        else:
            lines.append(f"- `{shown_name(source, config)}/` → `{shown_name(target, config)}/`（{len(pairs)} 件）")
    return lines


def gone_lines(gone: list[str], config: dict) -> list[str]:
    groups: dict[str, list[str]] = defaultdict(list)
    for path in gone:
        folder, _, name = path.rpartition("/")
        groups[folder].append(name)
    return [f"- `{shown_name(folder, config)}/`（{len(names)} 件）：{'、'.join(shown_name(name, config) for name in names[:10])}"
            + (f" ほか {len(names) - 10} 件" if len(names) > 10 else "") for folder, names in sorted(groups.items())]
