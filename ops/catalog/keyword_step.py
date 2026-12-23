"""要約の【キーワード】から逆引き索引（keyword_index.tsv）を作る。

材料の要約は手元のバックアップから読むので、毎回すべて作り直しても数秒で済む。
この回で移した・外した文書の分だけ、バックアップがまだ知らないので結果を直す。
"""
from __future__ import annotations

import re
import unicodedata

from backup_source import BackupSource
from outputs import Outputs
from text_step import write_table

INDEX = "fulltext/summaries/keyword_index.tsv"
FOLDER = "fulltext/summaries/perdoc/"
_SPLIT = re.compile(r"[,、，\s/・|｜]+")
_NOISE = {"要確認", "該当なし", "明示なし", "不明", "なし", "記載なし"}


def _clean(line: str) -> str:
    return line.replace("【種別】", "").replace("【キーワード】", "").strip(" 　:：")


def _meaningful(word: str) -> bool:
    word = word.strip("()（）[]「」【】")
    if not word or word in _NOISE or "要確認" in word:
        return False
    return bool(re.search(r"[ぁ-んァ-ヶ一-龠]", word)) or len(re.findall(r"[A-Za-z]", word)) >= 2


def keywords(summary: str, fallback: str) -> list[tuple[str, str, str]]:
    lines = summary.splitlines()
    document = lines[0][2:].strip() if lines and lines[0].startswith("# ") else fallback
    kind = words = ""
    for line in lines:
        if "【種別】" in line:
            kind = _clean(line)
        if "【キーワード】" in line:
            words = _clean(line)
    found = dict.fromkeys(
        unicodedata.normalize("NFKC", word).strip(" 　.。,、") for word in _SPLIT.split(words))
    return [(word, kind, document) for word in found if len(word) >= 2 and _meaningful(word)]


def rebuild_index(source: BackupSource, outputs: Outputs, moved: dict[str, str], removed: list[str]) -> dict:
    gone = set(removed)
    rows, documents = [], 0
    for relative in source.catalog:
        if not relative.startswith(FOLDER) or not relative.endswith(".md"):
            continue
        summary = source.catalog_text(relative)
        if summary is None:
            continue
        documents += 1
        for word, kind, document in keywords(summary, relative[len(FOLDER):-3]):
            if document not in gone:
                rows.append((word, kind, moved.get(document, document)))
    rows.sort(key=lambda row: (row[0], row[2]))
    text = write_table(["keyword", "種別", "元パス"], [list(row) for row in rows])
    # 要約が読めなかった回に、索引を空に近いもので上書きしない。
    current = outputs.read_shared(INDEX)
    before = max(current.count("\n") - 1, 0)  # 見出しの行を除く
    if len(rows) < before * 0.8:
        return {"documents": documents, "rows": len(rows), "problem": "索引が 2 割以上減る計算になった。前のまま残した"}
    if text.replace("\r\n", "\n") != current:
        outputs.write(INDEX, text)
    return {"documents": documents, "rows": len(rows)}
