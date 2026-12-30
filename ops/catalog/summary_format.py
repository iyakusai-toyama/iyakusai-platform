"""要約の形。AI の答えを決まった形にそろえ、伏せ字にし、金額と日付が原文にあるかを確かめる。"""
from __future__ import annotations

import re
import unicodedata

KIND, BODY, WORDS, TABLE = HEADS = ("種別", "要約", "キーワード", "一覧")
UNSURE = "（要確認）"
# AI への指示だけに頼らず、書き出す直前に必ず通す。委員会で決めた番号の形などは、設定の masks で足す。
_MASKS = [
    (r"(?<!\d)0\d{1,4}[-‐–−ー]\d{1,4}[-‐–−ー]\d{3,4}(?!\d)", "【電話番号マスク】"),
    (r"(?<!\d)0\d{9,10}(?!\d)", "【電話番号マスク】"),
    (r"〒\s*\d{3}[-‐]?\d{4}[^\n【]{0,30}", "〒【住所マスク】"),
    (r"(口座番号|口座|普通預金|当座)([ 　::・]*)\d{4,10}", r"\1\2【口座番号マスク】"),
    # 「◯◯支店 1234567」「2口座（1234567・7654321）」のように、支店の名前やかっこのあとに続く 7 桁
    (r"(座番号|口座|普通|当座|支店)([ 　:：・（(「]*)\d{7}(?:[・、／/][ 　]*\d{7})*(?![\d,，円])", r"\1\2【口座番号マスク】"),
]
_MAIL = re.compile(r"[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})")
_NUMBER = r"([\d０-９](?:[\d０-９,，.．]*[\d０-９])?)"
_AMOUNT = re.compile(rf"[¥￥]\s*{_NUMBER}|{_NUMBER}\s*([万千]?)\s*円")
_DATE = re.compile(r"20\d\d[/.-](\d{1,2})[/.-](\d{1,2})(?!\d)|([\d０-９]{1,2})\s*月\s*([\d０-９]{1,2})\s*日")


def sections(text: str) -> dict[str, list[str]]:
    """見出しごとの行。中身は見出しと同じ行にあっても、次の行からでもよい。"""
    found: dict[str, list[str]] = {}
    current = None
    # 文のすぐ後ろに次の見出しが続く書き方もある
    text = re.sub(rf"(?<=。)(?=【(?:{'|'.join(HEADS)})】)", "\n", text)
    for line in text.splitlines():
        # 「**【要約】**」のような飾りは落とす
        head = re.match(r"[#*\s]*【(" + "|".join(HEADS) + r")】[*:：\s]*", line)
        if head and head[1] not in found:
            current = found.setdefault(head[1], [])
            line = line[head.end():]
        if current is not None and line.strip():
            current.append(line.rstrip())
    return found


def without_bullet(line: str) -> str:
    return re.sub(r"^\s*(?:[-・*•]|\d+[.)])\s+", "", line).strip()


def tidy(answer: str) -> str | None:
    """決まった形に組み直す。要る欄が無ければ None。一覧だけは無くてもよい。"""
    parts = sections(answer)
    if not all(parts.get(head) for head in (KIND, BODY, WORDS)):
        return None
    words = "、".join(without_bullet(line).strip("、, ") for line in parts[WORDS])
    # 「その他（LINE のトーク履歴）」のような補足は、索引の種別が散らばるので落とす
    kind = re.split(r"[（(]", without_bullet(parts[KIND][0]))[0].strip()
    lines = [f"【{KIND}】{kind or 'その他'}", f"【{BODY}】", *_once(parts[BODY]),
             f"【{WORDS}】{words}", f"【{TABLE}】", *(_once(parts.get(TABLE, [])) or ["なし"])]
    return "\n".join(lines)


def _once(lines: list[str]) -> list[str]:
    """同じ行の繰り返し（生成の暴走）を 1 行にする。"""
    return list(dict.fromkeys(lines))


def mask(text: str, rules: dict) -> str:
    for pattern, replacement in _MASKS + [tuple(pair) for pair in rules.get("masks", [])]:
        text = re.sub(pattern, replacement, text)
    keep = {domain.lower() for domain in rules.get("keep_mail_domains", [])}
    return _MAIL.sub(lambda found: found[0] if found[1].lower() in keep else "【メールマスク】", text)


def _plain(text: str) -> str:
    text = unicodedata.normalize("NFKC", text)
    return re.sub(r"(?<=\d),(?=\d{3})", "", text)


class Source:
    """金額と日付が原文にあるかを答える。"""

    def __init__(self, text: str) -> None:
        self._text = _plain(text)
        self._numbers = {number.lstrip("0") for number in re.findall(r"\d+", self._text)}

    def has_amount(self, found: re.Match) -> bool:
        # 「1,500円」しか無い文書の「500円」を通さない
        if re.search(rf"(?<![\d.]){re.escape(_plain(found[0]))}(?!\d)", self._text):
            return True
        try:
            value = float(_plain(found[1] or found[2]).replace(",", ""))
        except ValueError:
            return False
        return str(round(value * {"万": 10_000, "千": 1_000}.get(found[3], 1))) in self._numbers

    def has_date(self, found: re.Match) -> bool:
        m, d = int(_plain(found[1] or found[3])), int(_plain(found[2] or found[4]))
        written = (rf"(?<!\d)0?{m}\s*[月/.\-]\s*0?{d}(?!\d)", rf"(?<!\d)20\d\d{m:02}{d:02}(?!\d)",
                   rf"(?<!\d)0?{m}\s*月[^月]{{0,30}}?(?<!\d)0?{d}(?!\d)")
        return any(re.search(pattern, self._text) for pattern in written)


def unsupported(summary: str, source: Source) -> list[str]:
    """原文に見つからない金額と日付。"""
    amounts = [found[0] for found in _AMOUNT.finditer(summary) if not source.has_amount(found)]
    dates = [found[0] for found in _DATE.finditer(summary) if not source.has_date(found)]
    return list(dict.fromkeys(amounts + dates))


def flag(summary: str, source: Source) -> str:
    """原文に見つからない金額と日付に（要確認）を付ける。"""
    for pattern, supported in ((_AMOUNT, source.has_amount), (_DATE, source.has_date)):
        def mark(found: re.Match, supported=supported) -> str:
            marked = re.match(r"\s*[（(]要確認", found.string[found.end():])
            return found[0] if marked or supported(found) else found[0] + UNSURE

        summary = pattern.sub(mark, summary)
    return summary
