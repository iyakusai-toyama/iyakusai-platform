"""People the unified app lets read the committee's official LINE (contract D, 2026-12-10).

The app writes their Discord user IDs (app/docs/line-integration.md, contract D). Such a
person may see the forum even without a committee role (an administrator or the server
owner), because the app already shows them the same conversations. A missing, broken or
old file approves nobody: the relay then stops for that person, as before.
"""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import stat

MAX_AGE = timedelta(hours=26)
MAX_CLOCK_SKEW = timedelta(minutes=5)
MAX_IDS = 1000
MAX_BYTES = 128 * 1024
_SNOWFLAKE = re.compile(r"[1-9][0-9]{16,19}")


def _private(item) -> bool:
    """Ours, and nobody else may write it (otherwise anyone could approve themselves)."""
    return item.st_uid == os.getuid() and not item.st_mode & 0o022


def read_line_readers(path: Path | None, *, now: datetime | None = None) -> tuple[frozenset, str]:
    """Return (Discord user IDs, status). The status is one of not_configured, missing,
    invalid, stale and ok; only ok returns IDs. No ID or path goes into the status."""
    if path is None:
        return frozenset(), "not_configured"
    now = now or datetime.now(timezone.utc)
    try:
        item = path.lstat()
    except FileNotFoundError:
        return frozenset(), "missing"
    except OSError:
        return frozenset(), "invalid"
    try:
        folder = path.parent.lstat()
        if (not stat.S_ISREG(item.st_mode) or item.st_size > MAX_BYTES or not _private(item)
                or not stat.S_ISDIR(folder.st_mode) or not _private(folder)):
            raise ValueError
        data = json.loads(path.read_text(encoding="utf-8"))
        if type(data) is not dict or set(data) != {"version", "generatedAt", "discordUserIds"} or data["version"] != 1:
            raise ValueError
        generated = datetime.fromisoformat(str(data["generatedAt"]).replace("Z", "+00:00"))
        if generated.tzinfo is None:
            raise ValueError
        ids = data["discordUserIds"]
        if (type(ids) is not list or len(ids) > MAX_IDS or len(ids) != len(set(ids))
                or any(type(x) is not str or _SNOWFLAKE.fullmatch(x) is None or int(x) >= 2**64 for x in ids)):
            raise ValueError
    except (OSError, ValueError, TypeError):
        return frozenset(), "invalid"
    if generated > now + MAX_CLOCK_SKEW:
        return frozenset(), "invalid"
    if now - generated > MAX_AGE:
        return frozenset(), "stale"
    return frozenset(ids), "ok"
