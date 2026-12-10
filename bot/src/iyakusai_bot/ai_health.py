# -*- coding: utf-8 -*-
"""Claude の健康(最後に答えた時刻・最後の失敗とその種類)を記録する。2026-12-11

統合アプリの「設定 › 期限と見張り」に出し、認証切れなどで答えられなくなったら #システム課only へ知らせるため
(kiban が POST /v1/bot/watch で渡す。docs/contracts/bot-datasource.md §7)。

- ClaudeCLIProvider._exec を通る呼び出し(/ask・/doc・タスク候補の抽出 など)の結果を、config.toml と同じフォルダの
  ai-health.json に書く(ローカル。共有ドライブには書かない)。議事録の要約(別の処理役)はここを通らない。
- 記録の失敗で AI の呼び出しを止めない(例外は外に出さない)。成功は 60 秒に 1 回だけ書く(失敗の後は必ず書く)。
- 種類: 認証切れ(auth)・利用枠(limit)・時間切れ(timeout)・それ以外(other)。順番待ち(busy)とターン上限
  (max_turns: AI 自体は答えている)は記録しない。認証切れと「それ以外」が続いた回数を数える(アプリは、認証切れなら
  すぐ、それ以外なら 3 回続いたら「答えられない」とする)。
- 認証切れの判定は、CLI の結果の api_error_status が 401・403 か、失敗の文言(英語)が認証の誤りを示すとき。
  文言を見るのは失敗と書かれた結果の result と、CLI の出力が無いときのメッセージ(stderr)だけ。答えの本文や
  stream の途中の発言は見ない(質問や資料の中身で誤って知らせないため)。
- 書くのは Bot の設定ファイル(IYAKUSAI_CONFIG・既定 ~/.iyakusai/config.toml)があるときだけ(試験で本物の場所に書かない)。
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
from datetime import datetime, timezone
from pathlib import Path

log = logging.getLogger("iyakusai.ai_health")

HEALTH_NAME = "ai-health.json"
OK_WRITE_SEC = 60

# CLI・API の認証の誤りの文言(英語)。実物の照合は取れていない(2026-12-11): 401・403 を主に見て、文言は補い。
_AUTH_TEXT_RE = re.compile(
    r"authentication_error|authentication failed|invalid api key|invalid x-api-key|invalid bearer token"
    r"|oauth token|token has expired|please run /login|not logged in|unauthorized",
    re.IGNORECASE,
)

_lock = threading.Lock()
_warned = False


def _config_path() -> Path:
    return Path(os.environ.get("IYAKUSAI_CONFIG") or "~/.iyakusai/config.toml").expanduser()


def health_path() -> Path:
    """記録の場所。config.toml と同じフォルダ(org_departments.snapshot_path と同じ流儀)。"""
    return _config_path().parent / HEALTH_NAME


def _target(path: Path | None) -> Path | None:
    """書く場所。渡されなければ、Bot の設定ファイルがあるときだけ health_path()(試験や別の機械で本物の場所に書かない)。"""
    if path is not None:
        return path
    return health_path() if _config_path().is_file() else None


def _iso(at: datetime) -> str:
    return at.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _parse(value) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        at = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return at if at.tzinfo else at.replace(tzinfo=timezone.utc)


def classify(err) -> str | None:
    """AIError を 'auth' / 'limit' / 'timeout' / 'other' に分ける。記録しないもの(busy・max_turns)は None。"""
    kind = str(getattr(err, "kind", "") or "")
    if kind in ("busy", "max_turns"):
        return None
    raw = str(getattr(err, "raw", "") or "")
    try:
        data = json.loads(raw) if raw.strip() else None
    except (ValueError, TypeError):
        data = None
    status = data.get("api_error_status") if isinstance(data, dict) else None
    # 文言を見るのは失敗の文言だけ: 失敗と書かれた結果の result か、CLI の出力が無いとき(stderr・起動の失敗)の
    # メッセージ。それ以外(結果の本文・stream の途中の発言)は答えや資料の語が混ざるので見ない
    if isinstance(data, dict) and (data.get("is_error") or status):
        text = str(data.get("result") or "")
    elif not raw.strip():
        text = str(err)
    else:
        text = ""
    if str(status) in ("401", "403") or _AUTH_TEXT_RE.search(text[:2000]):
        return "auth"
    if kind == "limit":
        return "limit"
    if "タイムアウト" in str(err):
        return "timeout"
    return "other"


def _load(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _guarded(fn):
    def run(*args, **kwargs):
        global _warned
        try:
            with _lock:
                fn(*args, **kwargs)
        except Exception as e:  # noqa: BLE001  記録の失敗で AI の呼び出しを止めない
            if not _warned:
                log.warning("AI の健康を記録できません(%s)。AI の呼び出しは続けます", type(e).__name__)
                _warned = True
    return run


@_guarded
def record_ok(now: datetime | None = None, path: Path | None = None) -> None:
    """答えられた。失敗が続いていたら数を戻す。"""
    p = _target(path)
    if p is None:
        return
    now = now or datetime.now(timezone.utc)
    data = _load(p)
    last = _parse(data.get("lastOkAt"))
    if not data.get("failures") and last and 0 <= (now - last).total_seconds() < OK_WRITE_SEC:
        return
    data.update(lastOkAt=_iso(now), failingSince=None, failures=0)
    _write(p, data)


@_guarded
def record_failure(err, now: datetime | None = None, path: Path | None = None) -> None:
    """答えられなかった(種類つき)。"""
    kind = classify(err)
    p = _target(path)
    if kind is None or p is None:
        return
    now = now or datetime.now(timezone.utc)
    data = _load(p)
    data["lastFailure"] = {"at": _iso(now), "kind": kind}
    if kind in ("auth", "other"):
        data["failures"] = int(data.get("failures") or 0) + 1 if isinstance(data.get("failures"), int) else 1
        if not _parse(data.get("failingSince")):
            data["failingSince"] = _iso(now)
    _write(p, data)


def report(path: Path | None = None) -> dict | None:
    """アプリに渡す形({lastOkAt, lastFailure, failingSince, failures})。記録が無ければ None。"""
    data = _load(path or health_path())
    if not data:
        return None
    ok = _parse(data.get("lastOkAt"))
    f = data.get("lastFailure")
    failure = None
    if isinstance(f, dict) and _parse(f.get("at")) and f.get("kind") in ("auth", "limit", "timeout", "other"):
        failure = {"at": _iso(_parse(f["at"])), "kind": f["kind"]}
    since = _parse(data.get("failingSince"))
    failures = data.get("failures")
    return {
        "lastOkAt": _iso(ok) if ok else None,
        "lastFailure": failure,
        "failingSince": _iso(since) if since else None,
        "failures": failures if isinstance(failures, int) and 0 <= failures <= 1_000_000 else 0,
    }
