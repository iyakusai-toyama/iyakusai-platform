"""手書きの Google 文書目録に無い文書と、そのあとに中身が変わった文書を、1 つの頁（カタログ/Google文書目録_自動.md）に並べる。

説明は要約の段が作ったものから抜き出し、AI は呼ばない。毎晩、頁を丸ごと作り直す。手書きの頁には触らない。
"""
from __future__ import annotations

import csv
import datetime as dt
import io
import re

from backup_source import BackupSource
from drive_listing import ListingError, parse_time
from google_step import MANIFEST, exported_documents, hold_reason, output_names, unsearchable_ids
from outputs import Outputs
from summary_format import BODY, KIND, mask, sections, without_bullet
from text_step import summary_path

PAGE = "カタログ/Google文書目録_自動.md"
_HAND_WRITTEN = re.compile(r"カタログ/Google文書目録_[^/]+\.md")
_APPS = {"gdoc": "document", "gsheet": "spreadsheets", "gslides": "presentation", "gform": "forms"}
_UNIT = re.compile(r"(.+\.(?:gdoc|gsheet|gslides))__\d{2,}_(.*)")
# Bot の意味検索は、1 つの見出しの下を 1,500 字までしか読まない。長いタブの一覧は見出しを分ける
_HEADING_CHARS = 1300
_TAB_CHARS = 140


def tabs_of(manifest: str) -> dict[str, list[tuple[str, str]]]:
    """文書の名前 → タブ（シート）ごとの、題と要約の単位の名前。分かれていない文書は入らない。"""
    found: dict[str, list[tuple[str, str]]] = {}
    for row in csv.DictReader(io.StringIO(manifest, newline=""), delimiter="\t"):
        if unit := _UNIT.fullmatch(row["rel_path"]):
            found.setdefault(unit[1], []).append((unit[2], unit[0]))
    return found


def described(summary: str) -> tuple[str, list[str]]:
    """要約の種別と、本文の行。"""
    parts = sections(summary)
    return "".join(parts.get(KIND, [])).strip(), [without_bullet(line) for line in parts.get(BODY, [])]


def shortened(lines: list[str], limit: int) -> str:
    text = " ".join(lines)
    return text if len(text) <= limit else text[:limit].rstrip() + "…"


def update_google_page(source: BackupSource, outputs: Outputs, config: dict, zone: dt.tzinfo) -> dict:
    exported = exported_documents(source)
    if exported is None:
        raise ListingError("google_manifest_missing")
    rows, allowed = exported
    written = _hand_written(source)
    until = parse_time(config["google"]["hand_written_until"])
    skip_words = config.get("summaries", {}).get("skip_words", [])
    hidden, listed = unsearchable_ids(source, config), set(config["google"].get("held_ids", []))
    names, tabs = output_names(rows), tabs_of(outputs.read_shared(MANIFEST))
    new, changed = [], []
    for row in sorted(rows, key=lambda row: row["rel_path"]):
        if row["file_id"] in hidden or hold_reason(row, "", allowed, listed) or row["rel_path"].startswith(config["catalog_folder"] + "/"):
            continue
        page = next((name for name, text in written.items() if row["file_id"] in text), "")
        rewritten_by_apps = any(word in row["rel_path"] for word in skip_words)
        if page and (rewritten_by_apps or parse_time(row["modified"]) <= until):
            continue
        name = names[row["file_id"]]
        facts = [f"- 置き場: {row['rel_path'].rpartition('/')[0]}/",
                 f"- リンク: https://docs.google.com/{_APPS[row['type']]}/d/{row['file_id']}/"]
        if not rewritten_by_apps:
            facts.append(f"- 最終更新: {parse_time(row['modified']).astimezone(zone):%Y-%m-%d}")
        if page:
            facts.append(f"- 手書きの説明: {page}（{until.astimezone(zone):%Y-%m-%d} 時点）")
        facts += _contents(outputs, row, name, tabs.get(name, []), rewritten_by_apps)
        (changed if page else new).append(mask_facts(f"### {row['rel_path'].rpartition('/')[2]}({row['type']})", facts, config))
    text = _page(new, changed, until.astimezone(zone))
    if text != outputs.read_shared(PAGE):
        outputs.write(PAGE, text)
    return {"not_in_hand_written": len(new), "changed_since": len(changed)}


def _hand_written(source: BackupSource) -> dict[str, str]:
    pages = {relative.rpartition("/")[2]: source.catalog_text(relative)
             for relative in sorted(source.catalog) if _HAND_WRITTEN.fullmatch(relative) and relative != PAGE}
    # 読めない頁があるまま進めると、そこに載っている文書が全部「載っていない」になる
    if not pages or None in pages.values():
        raise ListingError("hand_written_google_catalog_missing")
    return pages


def _contents(outputs: Outputs, row: dict, name: str, tabs: list[tuple[str, str]], rewritten_by_apps: bool) -> list[str]:
    if row["type"] == "gform":
        return ["- 概要: フォームの中身は取り込んでいない"]
    if rewritten_by_apps:
        return ["- 概要: アプリが書き換え続けるので、要約は作っていない"]
    if not tabs:
        kind, lines = described(outputs.read_shared(summary_path(name)))
        return [f"- 概要（{kind}）:", *(f"  - {line}" for line in lines)] if lines else ["- 概要: 要約はまだ無い"]
    found = [f"- タブ構成: {len(tabs)} タブ", "- 主な内容:"]
    for title, unit in tabs:
        _, lines = described(outputs.read_shared(summary_path(unit)))
        found.append(f"  - 【{title}】{shortened(lines, _TAB_CHARS) or '要約はまだ無い'}")
    return found


def mask_facts(heading: str, facts: list[str], config: dict) -> str:
    """伏せ字を通し、長いものは見出しを分ける。リンクの ID は数字の並びを含みうるので、伏せ字に通さない。"""
    rules = config.get("summaries", {})
    heading = mask(heading, rules)
    lines, size = [heading], len(heading)
    for fact in facts:
        fact = fact if fact.startswith("- リンク: ") else mask(fact, rules)
        if size + len(fact) > _HEADING_CHARS and fact.startswith("  - "):
            lines += ["", f"#{heading}の続き"]
            size = len(heading)
        lines.append(fact)
        size += len(fact) + 1
    return "\n".join(lines)


def _page(new: list[str], changed: list[str], until: dt.datetime) -> str:
    parts = [
        "# Google文書目録 自動の分\n\n"
        "- この頁は毎晩プログラムが作り直す。手で直しても次の晩に消えるので、説明を足すときは手書きの目録（ほかの `Google文書目録_*.md`）に書く。\n"
        f"- 載せるのは、手書きの目録（{until:%Y-%m-%d} 時点）に無い文書と、そのあとに中身が変わった文書。説明は AI が自動で作った要約からの抜き出しで、人は確かめていない。\n"
        "- 検索に載せない設定の文書は、ここにも載せない。"]
    for title, entries in (("手書きの目録に無い文書", new), ("手書きの目録のあとに中身が変わった文書", changed)):
        parts += [f"## {title}：{len(entries)} 件", *entries]
    return "\n\n".join(parts) + "\n"
