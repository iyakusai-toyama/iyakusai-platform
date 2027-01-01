# -*- coding: utf-8 -*-
"""AI消費の記帳と集計。

「Bot が消費した分」を data/ai_usage.jsonl に記帳し /usage で集計表示する。

Bot の外で AI を呼ぶ処理(SHARED_SOURCES)は、ai_usage_dir の <名前>.jsonl に同じ形で 1 回 1 行ずつ残す。
usage_snapshot が両方を合わせ、統合アプリの「AI の使用量」に渡す(docs/contracts/bot-front.md §13)。

契約の 1 週間の枠をどれだけ使ったかは、CLI の答えに付いてくる(rate_limit_event)。AI を呼ぶたびに ai_usage_dir の
WEEK_FILE に控え、同じ写しで渡す(2027-01-01。この値のための問い合わせはしない)。
"""

from __future__ import annotations

import json
import logging
import math
import os
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

log = logging.getLogger("iyakusai.usage")

JST = ZoneInfo("Asia/Tokyo")

# Bot の外で AI を呼ぶ処理。タスク候補の抽出(screening_run)・議事録の処理役・目録の更新
SHARED_SOURCES = ("screening", "minutes", "catalog")
SNAPSHOT_DAYS = 90   # アプリが出すいちばん長い期間
WEEK_FILE = "week.json"   # 1 週間の枠の控え。AI を呼ぶ処理がどれも上書きし、最後の値だけが残る


def fmt_tokens(n: int) -> str:
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f}M"
    if n >= 1_000:
        return f"{n / 1_000:.1f}k"
    return str(n)


def record_cli_call(path: Path, use: str, model: str, answer: dict) -> None:
    """`claude -p --output-format json` の答え 1 回分を、ai_usage.jsonl と同じ形で path に足す。

    答えが失敗でも、使った量が書かれていれば残す。書けなくても呼び出し側の処理は止めない。
    """
    usage = answer.get("usage") if isinstance(answer.get("usage"), dict) else {}
    entry = {
        "ts": datetime.now(JST).isoformat(timespec="seconds"), "command": use, "model": model,
        "in": _amount(usage.get("input_tokens")), "cache_w": _amount(usage.get("cache_creation_input_tokens")),
        "cache_r": _amount(usage.get("cache_read_input_tokens")), "out": _amount(usage.get("output_tokens")),
        "cost_usd": round(_amount(answer.get("total_cost_usd")), 6), "dur_ms": _amount(answer.get("duration_ms")),
    }
    if not any(entry[key] for key in ("in", "cache_w", "cache_r", "out", "cost_usd")):
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError as e:
        log.warning("AI の使用量を残せませんでした: %s", type(e).__name__)


def plain_answer(raw: str, week_file: Path | None) -> str:
    """`--output-format json --verbose` の答え(出来事の配列)から result だけを取り出し、--verbose なしと同じ形にする。

    途中にある 1 週間の枠の値は week_file に控える。配列でない答えはそのまま返し、result の無い配列は空にする。
    """
    try:
        events = json.loads(raw)
    except ValueError:
        return raw
    if not isinstance(events, list):
        return raw
    result = ""
    for event in events:
        if isinstance(event, dict):
            keep_week(week_file, event)
            if event.get("type") == "result":
                result = json.dumps(event, ensure_ascii=False)
    return result


def keep_week(week_file: Path | None, event: dict) -> None:
    """CLI の出来事が利用枠の知らせなら、1 週間の枠の使った割合(0〜1)と戻る時刻を控える。控えられなくても何も止めない。"""
    if week_file is None or event.get("type") != "rate_limit_event":
        return
    try:
        week = event["rate_limit_info"]["unifiedWindows"]["seven_day"]
        body = {"at": datetime.now(JST).isoformat(timespec="seconds"), "used": float(week["utilization"]),
                "resetsAt": datetime.fromtimestamp(week["resetsAt"], JST).isoformat()}
    except (KeyError, TypeError, ValueError, OverflowError, OSError):
        return   # 枠の無い契約や、知らない形
    try:
        week_file.parent.mkdir(parents=True, exist_ok=True)
        part = week_file.with_name(f"{week_file.name}.{os.getpid()}.part")
        part.write_text(json.dumps(body), encoding="utf-8")
        os.replace(part, week_file)
    except OSError as e:
        log.warning("AI の利用枠を控えられませんでした: %s", type(e).__name__)


def _read_week(path: Path) -> dict | None:
    try:
        week = json.loads(path.read_text(encoding="utf-8"))
        return {"at": str(week["at"]), "used": _amount(week["used"]), "resetsAt": str(week["resetsAt"])}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _amount(value) -> int | float:
    """0 以上の数だけを通す(手編集や古い行の null・文字列は 0)。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        return 0
    return value


def _read_entries(path: Path) -> list[dict]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return []
    out = []
    for line in lines:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(entry, dict):
            out.append(entry)
    return out


def usage_snapshot(own: "UsageLog", shared_dir: Path, usd_jpy: float, now: datetime | None = None) -> dict:
    """直近 SNAPSHOT_DAYS 日の使用量を、日(JST)・用途・モデルごとにまとめる。利用者の名前は入れない。

    sources は処理ごとの最初の記録の日(記録が無ければ None)。アプリが「その前は数えていない」と示すのに使う。
    共有ドライブが外れて読めないときは OSError(呼び出し側は前の写しを残す)。
    """
    if not own.path.parent.is_dir():
        raise FileNotFoundError("data_dir")
    now = now or datetime.now(JST)
    since = (now.astimezone(JST) - timedelta(days=SNAPSHOT_DAYS - 1)).date().isoformat()
    sources: dict[str, str | None] = {}
    rows: dict[tuple[str, str, str], dict] = {}
    for name, path in (("bot", own.path), *((name, shared_dir / f"{name}.jsonl") for name in SHARED_SOURCES)):
        sources[name] = None
        for entry in _read_entries(path):
            at = UsageLog._ts(entry)
            if at is None:
                continue
            day = at.astimezone(JST).date().isoformat()
            sources[name] = min(sources[name] or day, day)
            if day < since:
                continue
            use, model = str(entry.get("command") or "?"), str(entry.get("model") or "?")
            row = rows.setdefault((day, use, model), {"date": day, "use": use, "model": model, "calls": 0,
                                                      "tokensIn": 0, "tokensOut": 0, "usd": 0.0})
            row["calls"] += 1
            row["tokensIn"] += int(sum(_amount(entry.get(key)) for key in ("in", "cache_w", "cache_r")))
            row["tokensOut"] += int(_amount(entry.get("out")))
            row["usd"] = round(row["usd"] + _amount(entry.get("cost_usd")), 6)
    return {"updatedAt": now.isoformat(timespec="seconds"), "usdJpy": usd_jpy, "sources": sources,
            "week": _read_week(shared_dir / WEEK_FILE), "rows": [rows[key] for key in sorted(rows)]}


class UsageLog:
    def __init__(self, data_dir: Path):
        self.path = Path(data_dir) / "ai_usage.jsonl"

    def record(self, command: str, user: str, result) -> None:
        """result は ai_provider.AIResult。失敗は記帳しない(呼び出し側で成功時のみ)。"""
        u = result.usage or {}
        entry = {
            "ts": datetime.now(JST).isoformat(timespec="seconds"),
            "command": command,
            "user": user,
            "model": result.model,
            "in": u.get("input_tokens", 0),
            "cache_w": u.get("cache_creation_input_tokens", 0),
            "cache_r": u.get("cache_read_input_tokens", 0),
            "out": u.get("output_tokens", 0),
            "cost_usd": round(result.cost_usd, 6),
            "dur_ms": result.duration_ms,
            # 2026-10-09: 深さ(--effort)別に所要時間・トークンを比べられるように記帳する。
            # 空 = --effort を渡していない(CLI/モデルの既定)。
            "effort": getattr(result, "effort", "") or "",
        }
        # 出力のうち thinking の分(CLI が内訳を返す版のみ)。無い版では列ごと出さない。
        think = (u.get("output_tokens_details") or {}).get("thinking_tokens") \
            if isinstance(u.get("output_tokens_details"), dict) else None
        if isinstance(think, (int, float)):
            entry["think"] = int(think)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def _entries(self) -> list[dict]:
        return _read_entries(self.path)

    @staticmethod
    def _ts(e: dict) -> datetime | None:
        """記帳1行の ts を **aware な** datetime に。読めなければ None(2026-08-12)。

        jsonl は追記専用のプレーンテキストで、手編集やスキーマ変更で欠けた/壊れた行が
        混じりうる。1行の欠損で `/usage` 全体が KeyError で落ちるのを防ぐための保護
        (下の集計キーを `.get` に統一したのと同じ理由)。

        tz の無い ts は **JST とみなす**(2026-08-12 第2ラウンドで追加)。
        `fromisoformat` は naive を naive のまま返すので、素通しすると直後の
        `t >= since`(aware)で TypeError になり、この関数が塞いだはずの
        「1行で `/usage` が丸ごと落ちる」が1手ずれて残っていた。
        ※ このドライブには naive を **UTC** とみなす箇所(mirror._parse_ts /
          knowledge_search._parse_ts)もあるが、あちらは Discord・メールの raw という
          **UTC 表記が慣習の外部ソース**。ai_usage.jsonl は record() が
          `datetime.now(JST)` で書く自前のログで、naive 行が生まれるとしたら手編集か
          旧スキーマ=書き手が見ていたのは JST の壁時計。集計の「今日」「今週」も
          JST 境界なので、JST 解釈が表示と一致する。
        """
        try:
            t = datetime.fromisoformat(e["ts"])
        except (KeyError, TypeError, ValueError):
            return None
        return t if t.tzinfo is not None else t.replace(tzinfo=JST)

    def summarize(self, now: datetime | None = None) -> dict:
        """期間別・モデル別の集計を返す。"""
        now = now or datetime.now(JST)
        today0 = now.replace(hour=0, minute=0, second=0, microsecond=0)
        week0 = today0 - timedelta(days=now.weekday())  # 月曜0時
        periods = {
            "直近5時間": now - timedelta(hours=5),
            "今日": today0,
            "今週": week0,
            "累計": None,
        }
        entries = self._entries()
        summary: dict = {"periods": {}, "week_by_model": {}, "total_entries": len(entries)}
        for name, since in periods.items():
            # ts が読めない行は期間の内外を判定できないので「累計(since=None)」だけに含める。
            # 集計キーは `.get` に統一する(2026-08-12: 従来 `e["in"]` 等は直接アクセスで、
            # 隣の cost_usd だけ .get という不統一だった。手編集された行や将来のスキーマ
            # 変更が1行混じるだけで `/usage` が丸ごと KeyError になる)。
            # `or 0` まで付けるのは、欠落だけでなく **値が null の行**も同じ壊れ方をするため
            # (手で金額を消すと `"cost_usd": null` になり `None + 0` で TypeError)。
            sel = [e for e in entries
                   if since is None or ((t := self._ts(e)) is not None and t >= since)]
            summary["periods"][name] = {
                "calls": len(sel),
                "tok_in": sum((e.get("in") or 0) + (e.get("cache_w") or 0)
                              + (e.get("cache_r") or 0) for e in sel),
                "tok_out": sum((e.get("out") or 0) for e in sel),
                "cost_usd": sum((e.get("cost_usd") or 0) for e in sel),
            }
        for e in entries:
            t = self._ts(e)
            if t is not None and t >= week0:
                # model が欠けた/null の行でもキーにできるよう "?" に寄せる
                # (呼び出し側 usage.py:43 が sorted() するので None が混ざると TypeError)。
                m = summary["week_by_model"].setdefault(e.get("model") or "?",
                                                        {"calls": 0, "out": 0})
                m["calls"] += 1
                m["out"] += e.get("out") or 0
        return summary
