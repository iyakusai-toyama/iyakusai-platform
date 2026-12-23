"""別拠点バックアップを、読むだけの材料として使う。

一覧（台帳）も中身（objects/）も手元のディスクにあるので、Drive を歩かず、問い合わせも増やさない。
"""
from __future__ import annotations

import datetime as dt
import json
from pathlib import Path
import sqlite3

import drive_listing
from drive_listing import Entry, ListingError


class BackupSource:
    def __init__(self, base: Path, catalog_folder: str, max_age_hours: float = 3) -> None:
        self.base = base
        settings = json.loads((base / "settings.json").read_text(encoding="utf-8"))
        self._require_fresh(max_age_hours)
        database = base / "state" / "catalog.sqlite"
        self._items = {item["id"]: item for item in drive_listing.read_catalog(database)}
        self._database = sqlite3.connect(f"file:{database}?mode=ro", uri=True, timeout=30)
        entries = drive_listing.build_entries(list(self._items.values()), settings["drive_id"], set())
        prefix = catalog_folder + "/"
        # 目録のフォルダの外＝委員会の資料、中＝これまでに作った索引（鍵は目録のフォルダからの相対パス）。
        self.documents = [entry for entry in entries if not entry.path.startswith(prefix)]
        self.catalog = {entry.path[len(prefix):]: entry for entry in entries if entry.path.startswith(prefix)}

    def close(self) -> None:
        self._database.close()

    def _require_fresh(self, max_age_hours: float) -> None:
        status = json.loads((self.base / "state" / "status.json").read_text(encoding="utf-8"))
        age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(status["updated"])
        if age > dt.timedelta(hours=max_age_hours):
            raise ListingError("backup_stale")
        if not status.get("supported_content_complete"):
            raise ListingError("backup_incomplete")

    def md5(self, entry: Entry) -> str:
        return self._items.get(entry.content_id, {}).get("md5Checksum") or ""

    def object_path(self, entry: Entry) -> Path | None:
        """今の版の中身。共有ドライブの外を指すショートカットなどは None。"""
        checksum = self.md5(entry)
        rows = self._database.execute(
            "SELECT record FROM versions WHERE id=? ORDER BY created DESC", (entry.content_id,))
        for (raw,) in rows:
            record = json.loads(raw)
            if checksum and record.get("md5") != checksum:
                continue
            path = (self.base / record["object"]).resolve()
            if path.is_relative_to((self.base / "objects").resolve()) and path.is_file():
                return path
        return None

    def catalog_text(self, relative: str) -> str | None:
        entry = self.catalog.get(relative)
        path = self.object_path(entry) if entry else None
        return path.read_text(encoding="utf-8", errors="replace") if path else None
