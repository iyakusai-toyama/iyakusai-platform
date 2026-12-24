"""AI が書いた 1 項目が、根拠にした原文と合っているかを確かめる。"""
from __future__ import annotations

import datetime as dt
import re

from digest_sources import Post
from summary_format import Source, unsupported

_QUOTE = re.compile(r"「([^「」]+(?:「[^「」]*」[^「」]*)*)」")
_SHORT_DATE = re.compile(r"(?<![\d/.])(\d{1,2})/(\d{1,2})(?![\d/])")
_LONG_DATE = re.compile(r"(?:20\d\d[年/.-])?(?<!\d)(\d{1,2})[月/.-](\d{1,2})日")
_HONORIFIC = re.compile(r"([一-龥々ァ-ヴー]{2,8}?)(?:さん|様|先生|教授|氏)")
_COUNT = re.compile(r"(\d[\d,.]*)\s*(名|人|件|個|枚|食|通|本|台|部|箱|回|団体|企画|社|票|%|％)")
# 頁に書かせないもの。記録の中のリンクは、読ませる前に相手のサイトの名前だけにしてある
_MARKUP = re.compile(r"https?://|\]\(|<[a-zA-Z!/]")
_WEEKDAYS = "月火水木金土日"
_WEEKDAY = re.compile(r"(?<![一-龥])([月火水木金土日])曜|[(（]([月火水木金土日])[)）]|(今週|来週|再来週|今度)の?([月火水木金土日])(?![一-龥])")
# 「さん」などの前に来ても人の名前ではない語
_NOT_NAMES = {"皆", "委員", "学生", "業者", "担当", "顧問", "皆様", "お客", "関係者", "企業", "各位", "団体", "研究室", "准", "助"}


def plain(text: str) -> str:
    import unicodedata
    return re.sub(r"[\s*_`~>]+", "", unicodedata.normalize("NFKC", text))


class Checker:
    """1 回に AI へ渡した原文の全部を持つ。"""

    def __init__(self, posts: list[Post], background: str, names: set[str]) -> None:
        self._posts = posts
        self._texts = [plain(post.text) for post in posts]
        self._background = background
        everything = "\n".join([background, *(f"{post.ref}\n{post.text}" for post in posts)])
        self._source, self._everything = Source(everything), plain(everything)
        self._names = names
        self._dates = set().union(*(dates_said(post) for post in posts)) if posts else set()

    def check(self, text: str, cited: list[int]) -> tuple[list[str], list[int]]:
        """合わない点と、足りていなかった根拠（引用がほかの投稿にあったとき）。"""
        # 金額と数は、根拠に挙げた投稿と、前からの記録だけを見る。別の投稿の数との取り違えを通さない
        own = "\n".join([self._background, *(self._posts[index].text for index in cited)])
        numbers = plain(own).replace(",", "")
        wrong = [f"{value} が原文に無い" for value in unsupported(text, self._source) if not self._long_date_said(value)]
        wrong += [f"{value} が、根拠に挙げた投稿に無い" for value in unsupported(text, Source(own))
                  if not _LONG_DATE.search(value) and not re.search(r"20\d\d[/.-]\d", value) and f"{value} が原文に無い" not in wrong]
        wrong += [f"日付 {found[0]} が原文に無い" for found in _SHORT_DATE.finditer(text)
                  if not self._date_ok(int(found[1]), int(found[2]))]
        wrong += [f"数 {found[0]} が、根拠に挙げた投稿に無い（自分で数えない）" for found in _COUNT.finditer(text)
                  if not re.search(rf"(?<![\d.]){re.escape(found[1].replace(',', ''))}(?!\d)", numbers)]
        if _MARKUP.search(text):
            wrong.append("リンクや HTML は書かない")
        added: list[int] = []
        for found in _QUOTE.finditer(text):
            problem, where = self._quote(found, text, cited + added)
            if problem:
                wrong.append(problem)
            if where is not None:
                added.append(where)
        joined = plain(text)
        wrong += [f"人名 {name} が原文に無い" for name in sorted(self._names) if name in joined and not self._mentions(name)]
        wrong += [f"人名 {found[1]} が原文に無い" for found in _HONORIFIC.finditer(text)
                  if found[1] not in _NOT_NAMES and plain(found[1]) not in self._everything]
        return list(dict.fromkeys(wrong)), added

    def _quote(self, found: re.Match, text: str, cited: list[int]) -> tuple[str, int | None]:
        parts = [part for part in re.split(r"…+|\.{3,}|・{3,}|\(略\)|（略）", found[1]) if plain(part)]
        parts = [plain(part).strip("。、,.") for part in parts]
        holders = [index for index, body in enumerate(self._texts) if all(part in body for part in parts)]
        if not holders:
            # 前からの未完了の行や、メンションの相手などの言葉
            return ("" if all(part in self._everything for part in parts) else f"「{found[1]}」は原文と一字一句同じではない"), None
        speaker = re.search(r"([^\s、。「」（）()・→:：]+?)(?:が|は|も|さんが|さんは)?$", text[:found.start()].rstrip())
        said_by = plain(speaker[1]) if speaker else ""
        if said_by in self._names:
            own = [index for index in holders if plain(self._posts[index].who).startswith(said_by)]
            if not own:
                return f"「{found[1]}」を書いたのは {said_by} ではなく {self._posts[holders[0]].who}", None
            holders = own
        return "", None if set(holders) & set(cited) else holders[0]

    def _mentions(self, name: str) -> bool:
        """名前がそのまま出るか、同じ姓の人がほかにいなくて姓だけが出る。"""
        if name in self._everything:
            return True
        for family, pattern in ((name[:2], re.escape(name[:2])), (name[:1], rf"(?<![一-龥]){re.escape(name[:1])}(?:さん|様|先生|君|くん|ちゃん)")):
            if re.search(pattern, self._everything):
                return sum(other.startswith(family) for other in self._names) == 1
        return False

    def _date_ok(self, month: int, day: int) -> bool:
        if not (1 <= month <= 12 and 1 <= day <= 31):
            return True
        found = _LONG_DATE.search(f"{month}月{day}日")
        return (month, day) in self._dates or bool(found and not unsupported(found[0], self._source))

    def _long_date_said(self, value: str) -> bool:
        found = _LONG_DATE.search(value) or re.search(r"20\d\d[/.-](\d{1,2})[/.-](\d{1,2})", value)
        return bool(found) and (int(found[1]), int(found[2])) in self._dates


def dates_said(post: Post) -> set[tuple[int, int]]:
    """投稿の日と、「明日」「来週の水曜」「13日」のような書き方が指しうる日。"""
    day, text = post.when.date(), post.text
    days = {day}
    for word, shift in (("明日", 1), ("明後日", 2), ("あさって", 2), ("あした", 1), ("昨日", -1), ("きのう", -1), ("一昨日", -2),
                        ("おととい", -2), ("前日", -1), ("翌日", 1), ("昨夜", -1), ("昨晩", -1), ("来週", 7), ("先週", -7), ("再来週", 14)):
        if word in text:
            days.add(day + dt.timedelta(days=shift))
    weekdays = {next(filter(None, (found[1], found[2], found[4]))) for found in _WEEKDAY.finditer(text)}
    if "週末" in text:
        weekdays |= {"土", "日"}
    days |= {day + dt.timedelta(days=shift) for shift in range(-7, 22) if _WEEKDAYS[(day + dt.timedelta(days=shift)).weekday()] in weekdays}
    said = {(one.month, one.day) for one in days}
    next_month = (day.replace(day=1) + dt.timedelta(days=32)).replace(day=1)
    if re.search(r"月末|今月中|月内", text):
        last = next_month - dt.timedelta(days=1)
        said.add((last.month, last.day))
    if re.search(r"年末|年内|大晦日|大みそか", text):
        said.add((12, 31))
    months = {day.month, next_month.month, (day.replace(day=1) - dt.timedelta(days=1)).month}
    for number in re.findall(r"(?<![\d月/])(\d{1,2})日(?!間)", text):
        said |= {(month, int(number)) for month in months}
    return said
