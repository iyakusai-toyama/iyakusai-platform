"""digest の頁の読み書き。前からある文は消さず、節を足し、未完了の行の末尾に印を付けるだけにする。"""
from __future__ import annotations

import dataclasses
import datetime as dt
import re

AUTO = "（自動・"
MAYBE_DONE = "⚠クローズ候補"
_STAMP = "- **自動更新**: "
_OPEN_HEADING = re.compile(r"未完了|宿題|未決|残る確認|残って|要対応")
_BULLET = re.compile(r"\s*[-*] ")
_FINISHED = re.compile(r"~~|\[x\]|" + MAYBE_DONE)


@dataclasses.dataclass
class OpenItem:
    page: str
    line: str

    @property
    def text(self) -> str:
        return re.sub(r"^\s*[-*] (?:\[ \] )?", "", self.line)


def open_items(page: str, text: str, only: str = "", limit: int = 40) -> list[OpenItem]:
    """まだ終わっていないこと。自動の節の全部と、人が書いた節のうち、未完了が書いてあるいちばん上の節から拾う。

    古い節の未完了は、そのあとの節で書き直されているので見ない。
    """
    found: list[OpenItem] = []
    for heading, lines in _sections(text):
        if only and not re.search(rf"(?<!\w){re.escape(only)}(?!\w)", heading):
            continue
        sub, here, seen = heading, [], False
        for line in lines:
            if line.startswith("#"):
                sub = line
            elif _BULLET.match(line) and (re.search(r"\[起票|\[[ x]\]", line) or (_OPEN_HEADING.search(sub) and not line.startswith(" "))):
                seen = True
                if not _FINISHED.search(line):
                    here.append(OpenItem(page, line))
        found += here
        if seen and AUTO not in heading:
            break
    return found[:limit]


def _sections(text: str) -> list[tuple[str, list[str]]]:
    parts: list[tuple[str, list[str]]] = []
    for line in text.splitlines():
        if line.startswith("## "):
            parts.append((line, []))
        elif parts:
            parts[-1][1].append(line)
    return parts


def add_section(text: str, section: str, stamp: str) -> str:
    """題のすぐ下の「自動更新」の行を今回のものにし、最初の節の前に新しい節を置く。"""
    lines = text.rstrip("\n").split("\n")
    place = _below_title(lines)
    if place is None:
        raise ValueError("頁の題（# で始まる 1 行目）が見つからない")
    if lines[place:] and lines[place].startswith(_STAMP):
        del lines[place]
    lines.insert(place, _STAMP + stamp)
    first = next((index for index, line in enumerate(lines) if line.startswith("## ")), len(lines))
    before = "\n".join(lines[:first]).rstrip("\n")
    return "\n".join([before, "", section.rstrip("\n"), "", *lines[first:]]).rstrip("\n") + "\n"


def _below_title(lines: list[str]) -> int | None:
    """題の次の、空でない行の番号。頁が題で始まっていなければ None。"""
    filled = (index for index, line in enumerate(lines) if line.strip())
    title = next(filled, None)
    if title is None or not lines[title].startswith("# "):
        return None
    return next(filled, len(lines))


def note_on(text: str, item: OpenItem, note: str) -> str:
    """未完了の行の末尾に、続きがあることを書く。行が変わっていたら何もしない。"""
    lines = text.split("\n")
    if lines.count(item.line) != 1:
        return text
    lines[lines.index(item.line)] = item.line + note
    return "\n".join(lines)


def lost_lines(before: str, after: str) -> list[str]:
    """前の版にあって、新しい版に無い行。末尾に書き足した行と、題の下の「自動更新」の行は残っているとみなす。"""
    lines, kept = before.rstrip("\n").split("\n"), after.split("\n")
    exact, place = set(kept), _below_title(lines)
    return [line for index, line in enumerate(lines)
            if line.strip() and line not in exact and not (index == place and line.startswith(_STAMP))
            and not any(other.startswith(line) for other in kept)]


def period(first: dt.datetime, last: dt.datetime) -> str:
    start, end = f"{first.month}/{first.day}", f"{last.month}/{last.day}"
    return start if start == end else f"{start}〜{end}"
