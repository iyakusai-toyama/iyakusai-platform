"""意味検索の索引の古い版を片付ける。

索引は、作り直すたびに全部入りの版が 1 つ増える（bot の semantic_index.py）。使うのは current.json が指す 1 つだけなので、
その版と、新しい順に config["index_versions"]["keep"] 版を残して、ほかを消す。

  python3 index_versions_step.py --config catalog.json    残す版と消す版を並べるだけ。何も消さない
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
from pathlib import Path
import re
import time
from typing import NamedTuple

from outputs import Outputs

# semantic_index.INDEX_DIRS と同じ
FOLDERS = {"digest": "fulltext/vector", "raw": "fulltext/vector_raw", "mail": "mail/vector"}
# 消す順。目印の manifest.json を最後にして、途中で止まっても次の回に続きから消せるようにする
FILES = ("vectors.npy", "rows.jsonl", "manifest.json")
_NAME = re.compile(r"[a-f0-9]{20,80}")
_UNFINISHED_SECONDS = 24 * 3600


class Version(NamedTuple):
    relative: str
    built_at: float
    size: int


class Plan(NamedTuple):
    keep: list[Version]
    remove: list[Version]
    emptied: list[str]  # 前の回にファイルだけ消えて残ったフォルダ
    unknown: list[str]  # 版の形をしていないもの。触らない


def plan_folder(root: Path, kind: str, keep: int) -> Plan:
    folder = FOLDERS[kind]
    pointer = root / folder / "current.json"
    if not pointer.exists():
        return Plan([], [], [], [])
    current = json.loads(pointer.read_text(encoding="utf-8"))["generation"]
    versions, emptied, unknown = [], [], []
    for path in sorted((root / folder / "generations").iterdir()):
        relative = f"{folder}/generations/{path.name}"
        files = {item.name: item for item in path.iterdir()} if path.is_dir() else {}
        built_at = _built_at(files.get("manifest.json"), kind)
        if not _NAME.fullmatch(path.name) or not path.is_dir() or set(files) - set(FILES):
            unknown.append(relative)
        elif built_at is not None:
            versions.append(Version(relative, built_at, sum(item.stat().st_size for item in files.values())))
        elif not files and time.time() - path.stat().st_mtime > _UNFINISHED_SECONDS:
            emptied.append(relative)
        else:
            unknown.append(relative)  # 作っている途中の版もここに入る
    in_use = f"{folder}/generations/{current}"
    if in_use not in [version.relative for version in versions]:
        raise ValueError(f"使っている版が見つからない: {folder}")
    versions.sort(key=lambda version: version.built_at, reverse=True)
    kept = [version for number, version in enumerate(versions) if number < keep or version.relative == in_use]
    return Plan(kept, [version for version in versions if version not in kept], emptied, unknown)


def _built_at(manifest: Path | None, kind: str) -> float | None:
    if manifest is None:
        return None
    try:
        found = json.loads(manifest.read_text(encoding="utf-8"))
        return float(found["built_at"]) if found["kind"] == kind else None
    except (ValueError, KeyError, TypeError):
        return None


def _keep(config: dict) -> int:
    keep = config["index_versions"]["keep"]
    if keep < 2:
        # 1 つ前の版は、作り直しの直前に読み始めた検索がまだ読んでいることがある
        raise ValueError("index_versions.keep は 2 以上にする")
    return keep


def remove_old_versions(outputs: Outputs, config: dict) -> dict:
    counts = {"versions_kept": 0, "versions_removed": 0, "freed_mb": 0}
    unknown, freed = [], 0
    # 先に全部の計画を立てる。1 つでもおかしければ、どれも消さない
    for plan in [plan_folder(outputs.root, kind, _keep(config)) for kind in FOLDERS]:
        for version in plan.remove:
            for name in FILES:
                outputs.remove(f"{version.relative}/{name}")
            outputs.remove_folder(version.relative)
            print(f"索引の古い版を消した: {version.relative}（{version.size:,} バイト）")
            freed += version.size
        for relative in plan.emptied:
            outputs.remove_folder(relative)
        counts["versions_kept"] += len(plan.keep)
        counts["versions_removed"] += len(plan.remove)
        unknown += plan.unknown
    counts["freed_mb"] = round(freed / 1e6)
    if unknown:
        counts["versions_unknown"] = len(unknown)
        print("版の形をしていないので触らなかった:", *unknown)
    return counts


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="意味検索の索引の、残す版と消す版を並べる（何も消さない）")
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--keep", type=int, help="設定の代わりに使う、残す版の数")
    args = parser.parse_args(argv)
    config = json.loads(args.config.read_text(encoding="utf-8"))
    if args.keep is not None:
        config["index_versions"] = {"keep": args.keep}
    zone = dt.timezone(dt.timedelta(hours=config.get("utc_offset_hours", 9)))
    freed = 0
    for kind in FOLDERS:
        plan = plan_folder(Path(config["catalog_dir"]), kind, _keep(config))
        print(f"\n{FOLDERS[kind]}：残す {len(plan.keep)} 版・消す {len(plan.remove)} 版")
        for title, versions in (("残す", plan.keep), ("消す", plan.remove)):
            for version in versions:
                built = dt.datetime.fromtimestamp(version.built_at, zone)
                print(f"  {title}  {built:%Y-%m-%d %H:%M}  {version.size / 1e6:6.1f} MB  {version.relative.rpartition('/')[2]}")
        for relative in plan.emptied + plan.unknown:
            print(f"  {'消す（空）' if relative in plan.emptied else '触らない'}  {relative}")
        freed += sum(version.size for version in plan.remove)
    print(f"\n消すと空く大きさ：{freed / 1e6:,.0f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
