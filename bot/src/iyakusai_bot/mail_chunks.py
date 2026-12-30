"""委員会メールの原文(mail/raw)を、意味検索の索引に載せる単位に切り分ける。

索引には本文の抜粋・差出人・件名が残るので、載せる前に次の 2 つをする。
- 認証情報・ワンタイムコード・振込先の番号の兆候があるメールは、1 通を丸ごと載せない。該当する行だけを
  伏せる方法は、見出しの無い番号や区切りの無い番号を取りこぼす(2026-07-13 に Discord の原文で起きた)。
- 残したメールからは、署名・連絡先の行・グループの定型の末尾を落とす。

切り分け方を変えると、変わった分の埋め込みは作り直しになる。
"""
from __future__ import annotations

from collections import Counter
import datetime as dt
import json
from pathlib import Path
import re

JST = dt.timezone(dt.timedelta(hours=9))
CHUNK_CHARS, OVERLAP_CHARS, MIN_CHARS = 1100, 150, 20

_AUTH = re.compile(
    r"パスワード|password|passwd|\bpw\b|初期pw|暗証|ワンタイム|認証コード"
    r"|ログイン(情報|コード|id)|ユーザー ?名|アカウント名"
    r"|verification code|one[- ]?time|otp", re.IGNORECASE)
# 「コードは 123456」のように、ログインの語が無い自動送信
_CODE = re.compile(r"(コード|code|pin|暗証番号)[\s　]*[:：は]?[\s　]*\d{4,8}\b", re.IGNORECASE)
_BANK = re.compile(r"口座|振込|振替|銀行|支店")
_BANK_REACH = 40
# 本文では見ない。取引先の自動返信や引用に「配信停止」などが混じり、要るメールまで落ちる。
_PROMOTION = re.compile(
    r"キャンペーン|メルマガ|ニュースレター|newsletter|オフ！|％オフ|%オフ|今だけ"
    r"|クーポン|セール|大特価|無料プレゼント|お友達紹介|割引|特別価格|ポイント\d*倍|還元", re.IGNORECASE)

_GROUP_FOOTER = re.compile(
    r"(?:^|\n)\s*(?:--\s*\n)?\s*このメールは\s*Google\s*グループ"
    r"|(?:^|\n)[^\n]*groups\.google\.com/a/[^\n]*unsubscribe")
_ADDRESS = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
_PHONE = re.compile(r"0\d{1,3}[-()\s]\d{2,4}[-()\s]\d{3,4}")
_POSTAL = re.compile(r"〒?\s?\d{3}-\d{4}")
_CONTACT_LINES = [
    _ADDRESS, _POSTAL, _PHONE,
    re.compile(r"(?:tel|fax|mobile|phone|mail|meil|電話|携帯)\b", re.IGNORECASE),
    re.compile(r"https?://|www\."),
]
_RULER = re.compile(r"^(?:[\s　]*[-–—ー─＿_＊*=＝#／/｜|■□◆◇▼▲・.。･｡～〜]){3,}[\s　]*$")
_SIGNATURE_MARK = re.compile(r"^\s*--\s*$")
_DISPLAY_NAME = re.compile(r'"?([^"<]+?)"?\s*<')


def has_secret(subject: str, body: str) -> bool:
    """認証情報・ワンタイムコード・振込先の番号の兆候。署名も含めた全文で見る。"""
    text = f"{subject}\n{body}"
    if _AUTH.search(text) or _CODE.search(text):
        return True
    return any(re.search(r"\d", text[max(0, found.start() - _BANK_REACH):found.end() + _BANK_REACH])
               for found in _BANK.finditer(text))


def is_promotion(subject: str) -> bool:
    return bool(_PROMOTION.search(subject))


def prose(body: str) -> str:
    """署名・連絡先の行・飾りの線を落とした本文。"""
    footer = _GROUP_FOOTER.search(body)
    lines = (body[:footer.start()] if footer else body).splitlines()
    signature = next((index for index, line in enumerate(lines) if _SIGNATURE_MARK.match(line)), len(lines))
    kept: list[str] = []
    for line in lines[:signature]:
        if _RULER.match(line) or any(pattern.search(line) for pattern in _CONTACT_LINES):
            continue
        if line.strip():
            kept.append(line.rstrip())
        elif kept and kept[-1]:
            kept.append("")
    return "\n".join(kept).strip()


def searchable_text(subject: str, body: str) -> str:
    text = "\n".join(part for part in (f"件名: {subject.strip()}" if subject.strip() else "", prose(body)) if part)
    for pattern, mark in ((_ADDRESS, "〔メール〕"), (_PHONE, "〔電話〕"), (_POSTAL, "〔〒〕")):
        text = pattern.sub(mark, text)
    return text.strip()


def split(text: str) -> list[str]:
    """長いメールを、少し重ねて分ける。なるべく行の切れ目で切る。"""
    if len(text) <= CHUNK_CHARS:
        return [text] if text else []
    chunks, start = [], 0
    while start < len(text):
        end = min(start + CHUNK_CHARS, len(text))
        if end < len(text):
            newline = text.rfind("\n", start + CHUNK_CHARS // 2, end)
            end = newline if newline != -1 else end
        chunks.append(text[start:end].strip())
        if end >= len(text):
            break
        start = max(end - OVERLAP_CHARS, start + 1)
    return [chunk for chunk in chunks if chunk]


def sender_name(header: str) -> str:
    """差出人の表示名。アドレスしか無いときは @ の前だけ。"""
    found = _DISPLAY_NAME.match(header.strip())
    name = found[1].strip() if found else header.strip()
    return (name.split("@")[0] if re.fullmatch(r"[\w.+-]+@[\w.-]+", name) else name)[:40]


def _day(value: str) -> str:
    """原文の日時は UTC。委員が探すのは日本の日付。"""
    try:
        when = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return value[:10]
    return f"{when.astimezone(JST) if when.tzinfo else when:%Y-%m-%d}"


def read_mail_files(root: Path) -> list[Path]:
    return sorted((root / "mail/raw").glob("mail_*.jsonl"))


def mail_rows(texts: list[str]) -> tuple[list[dict], Counter]:
    """原文のファイルの中身から、索引の行（text つき）と、載せなかった数を作る。"""
    rows: list[dict] = []
    left_out: Counter = Counter()
    seen: set[str] = set()
    for text in texts:
        # 本文に行の区切りに見える文字(U+2028 など)が混じるので、splitlines は使わない
        for line in filter(str.strip, text.split("\n")):
            try:
                mail = json.loads(line)
            except ValueError:
                left_out["unreadable"] += 1
                continue
            # 取り込みのやり直しで、同じメールが 2 行以上あることがある
            if mail["id"] in seen:
                continue
            seen.add(mail["id"])
            subject, body = mail.get("subject") or "", mail.get("body") or ""
            searchable = searchable_text(subject, body)
            reason = ("promotion" if is_promotion(subject) else "secret" if has_secret(subject, body)
                      else "empty" if len(searchable) < MIN_CHARS else None)
            if reason:
                left_out[reason] += 1
                continue
            about = {"src": mail["id"], "date": _day(mail.get("date") or ""), "sender": sender_name(mail.get("from") or ""),
                     "subject": " ".join(subject.split())[:120]}
            rows += [{**about, "chunk_idx": index, "text": chunk} for index, chunk in enumerate(split(searchable))]
    return rows, left_out
