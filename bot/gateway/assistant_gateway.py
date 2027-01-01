"""統合アプリ「Bot」タブの連携口(task-web-api の /api/integration/v1/assistant/*・2026-10-14 追加)。

取り決め docs/contracts/bot-front.md §3-2〜§3-4 の形で応答する。
- 書くのはジョブ表へのジョブの受付・取り消しだけ。実行・リマインドの書き込み・候補の書き換えは Bot が行う。
- 読むのは Bot が書いた写し(reminder_snapshot)・capabilities(meta)・生成物・候補台帳(mode=ro)。
- Discord には直接触れない(委員確認は LiveContext の共有キャッシュ経由)。共有ドライブのパスにも触れない。

bot_task_gateway.py はこのモジュールを import しない。ApiServer に入った AssistantGateway の
Error 属性と、handle() の戻り値(dict か BinaryFile 相当)の形だけを使う。
"""

from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
import urllib.parse
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path


PREFIX = "/api/integration/v1/assistant"
PUBLIC_FILES = "/assistant/files"
JST = timezone(timedelta(hours=9))
KINDS = ("ask", "doc", "image", "remind", "screening", "taskdraft")
FILE_KINDS = ("ask", "doc", "image")
# POST /jobs で受け付ける種類。taskdraft(タスクの起票支援・2026-11-09)は本人だけが読む(#bottest に出さない)。
CREATABLE_KINDS = FILE_KINDS + ("taskdraft",)
OWNER_ONLY_KINDS = ("remind", "screening", "taskdraft")
TERMINAL_STATES = ("done", "failed", "canceled")
DOC_TYPES = (
    ("request", "依頼文(対外)"), ("notice", "お知らせ(学内・委員向け)"), ("report", "報告書"),
    ("minutes", "議事録たたき台"), ("mail", "メール文面"), ("free", "自由"),
)
DEFAULT_LIMIT = 20
ONLINE_WINDOW_SEC = 30       # Bot の生存記録がこの秒数より古ければ「応答していません」
WAIT_POLL_SEC = 0.25
WAIT_SLOTS = 4               # 待つルートは同時に 4 本まで(超えたら待たずに 202)
# AI のモデルの切り替え(2026-11-21)。名前と期限は Bot の ai_model.py と同じ。設定ファイルは Bot が書く。
AI_MODEL_REQUEST = "ai_model_request"
AI_MODEL_RESULT = "ai_model_result"
AI_MODEL_TTL_SEC = 120
AI_MODEL_ID = re.compile(r"[a-z0-9][a-z0-9._-]{0,59}")
AI_REQUEST_ID = re.compile(r"[A-Za-z0-9_-]{1,80}")
AI_RESULT_STATUS = {"FORBIDDEN": 403, "UNKNOWN_MODEL": 400}   # ほかの断り(EXPIRED・NOT_GO など)は 409
LEDGER_TIMEOUT_SEC = 2.0     # Bot が候補台帳に書いている間に、連携口の応答を長く止めない
SNOWFLAKE = r"[1-9][0-9]{16,19}"
JOB_ID = r"j_[a-z0-9]{20}"
UNSAFE_NAME_RE = re.compile(r"[\\/\x00-\x1f\x7f]")


class AssistantError(Exception):
    """連携口の応答エラー。bot_task_gateway はこれを {"error":{code,message}} に変換する。"""

    def __init__(self, status: int, code: str, message: str):
        super().__init__(code)
        self.status, self.code, self.message = status, code, message


@dataclass(frozen=True)
class BinaryFile:
    """生成物の本体。bot_task_gateway が Content-Type と Content-Disposition を付けて返す。"""

    content_type: str
    filename: str
    body: bytes


# 経路の表: (メソッド, 経路の正規表現, 処理名)。経路は PREFIX の後ろだけを見る。
ROUTES = (
    ("GET", r"/meta", "meta"),
    ("GET", r"/summary", "summary"),
    ("POST", r"/jobs", "create_job"),
    ("GET", r"/jobs", "list_jobs"),
    ("GET", rf"/jobs/({JOB_ID})", "get_job"),
    ("POST", rf"/jobs/({JOB_ID})/cancel", "cancel_job"),
    ("GET", r"/similar", "similar"),
    ("GET", rf"/files/({JOB_ID})/([^/]+)", "file"),
    ("GET", r"/members", "members"),
    ("GET", r"/reminders", "list_reminders"),
    ("POST", r"/reminders", "create_reminder"),
    ("POST", r"/reminders/([^/]*)/(done|delete)", "reminder_action"),
    ("POST", r"/notices", "create_notice"),
    ("GET", r"/candidates", "candidates"),
    ("POST", r"/candidates/([^/]*)/([^/]*)", "candidate_action"),
    ("POST", r"/screening/run", "screening_run"),
    ("POST", r"/ai-model", "ai_model"),
    ("GET", r"/usage", "usage"),
)


def _invalid(message: str = "入力を確認してください。") -> None:
    raise AssistantError(400, "VALIDATION", message)


def _not_found() -> None:
    raise AssistantError(404, "NOT_FOUND", "見つかりません。")


def _user_int(value) -> int:
    """"discord-<ID>" の ID を整数にする。形式が違えば ValueError(呼び出し側で扱う)。"""
    match = re.fullmatch(r"discord-(" + SNOWFLAKE + ")", value) if isinstance(value, str) else None
    if match is None:
        raise ValueError("user id")
    return int(match[1])


def _parse_iso(value) -> datetime:
    """写し・ジョブの時刻を読む。時刻帯が無ければ JST とみなす(契約 §3-1 は +09:00)。"""
    if not isinstance(value, str):
        raise ValueError("time")
    parsed = datetime.fromisoformat(value)
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=JST)


def _text(value) -> str:
    return "" if value is None else str(value)


class AssistantGateway:
    Error = AssistantError  # bot_task_gateway はこの属性で例外を捕まえる(モジュールを import しない)

    def __init__(self, store, modules, screening_store_path, files_dir, guild_id, *,
                 wait_sec: float = 8.0, waits: threading.BoundedSemaphore | None = None, clock=None,
                 task_statuses=None):
        ledger, files = Path(screening_store_path), Path(files_dir)
        # 共有ドライブ上の相対パスを読むと、ドライブ停止で連携口が止まるため絶対パスだけ受ける。
        if not ledger.is_absolute() or not files.is_absolute():
            raise ValueError("absolute path required")
        if not re.fullmatch(SNOWFLAKE, str(guild_id)):
            raise ValueError("invalid guild id")
        self.store = store
        self.jobs = modules.store        # assistant_store(例外・JOB_ID_RE)
        self.logic = modules.logic       # assistant_logic(入力検査・権限規則)
        self.remind = modules.remind     # remind_logic(表示用の時刻帯)
        self.screening = modules.screening  # screening_store(列の定義と行の形)
        self.ledger_path = ledger
        self.files_dir = files
        self.files_root = files.resolve()
        self.guild_id = str(guild_id)
        self.wait_sec = float(wait_sec)
        self.waits = waits or threading.BoundedSemaphore(WAIT_SLOTS)
        self.clock = clock or (lambda: datetime.now(JST))
        # タスクの番号 → 状態("done" など)を返す呼び出し(2026-12-12)。task-api が同じプロセスで開いている
        # タスクの保存先を読む。None(古い task-api)なら、open の一覧をタスクの状態では絞らない。
        self.task_statuses = task_statuses

    # ---- 入口 ----

    def handle(self, method: str, path: str, payload: dict, context):
        """(status, body) を返す。body は JSON の dict か BinaryFile。失敗は AssistantError。"""
        parsed = urllib.parse.urlsplit(path)
        if parsed.fragment or not (parsed.path == PREFIX or parsed.path.startswith(PREFIX + "/")):
            _not_found()
        route = parsed.path[len(PREFIX):]
        found = []
        for verb, pattern, name in ROUTES:
            match = re.fullmatch(pattern, route)
            if match is not None:
                found.append((verb, name, match.groups()))
        chosen = [item for item in found if item[0] == method]
        if not chosen:
            _not_found()
        _, name, groups = chosen[0]
        # 委員確認は経路が決まった後・入力検査より前。委員でなければ入力の良し悪しを見せない。
        self._require_member(context, write=method != "GET")
        return getattr(self, "_route_" + name)(context, parsed.query, payload, *groups)

    def _require_member(self, context, *, write: bool) -> str:
        """委員(role あり)だけが使える。承認前・一時停止中の委員は読むだけ(契約 §3)。"""
        role = context.committee_role()
        if role is None:
            raise AssistantError(403, "FORBIDDEN", "委員だけが使えます。")
        if write and role == "viewer":
            raise AssistantError(403, "FORBIDDEN", "承認前か一時停止中のため、依頼や操作はできません。")
        return role

    # ---- 入力の共通検査 ----

    @staticmethod
    def _params(raw: str, allowed: set[str]) -> dict:
        """クエリを検査する。未対応の項目・重複・形式違いは 400(契約 §3-3)。"""
        if not raw:
            return {}
        try:
            pairs = urllib.parse.parse_qsl(raw, keep_blank_values=True, max_num_fields=8)
        except ValueError:
            _invalid()
        params = dict(pairs)
        if len(params) != len(pairs) or set(params) - allowed:
            _invalid()
        return params

    @staticmethod
    def _body(payload, allowed: set[str]) -> dict:
        if not isinstance(payload, dict) or set(payload) - allowed:
            _invalid("未対応の項目が含まれています。")
        return payload

    @contextmanager
    def _input_guard(self):
        """assistant_logic の入力検査の失敗(InputError)を 400 の応答に変える。"""
        try:
            yield
        except self.logic.InputError as error:
            raise AssistantError(400, error.code, error.message) from None

    def _client_op(self, value) -> str:
        with self._input_guard():
            return self.logic.client_operation_id(value)

    @staticmethod
    def _number(value: str | None, default: int, low: int, high: int) -> int:
        """件数などの整数。[0-9] だけを受ける(int() の空白・+・全角数字を通さない)。"""
        if value is None:
            return default
        if not re.fullmatch(r"[0-9]{1,3}", value) or not low <= int(value) <= high:
            _invalid("件数の指定が正しくありません。")
        return int(value)

    @staticmethod
    def _positive_id(value: str, message: str) -> int:
        if not re.fullmatch(r"[0-9]{1,10}", value) or not 1 <= int(value) <= 2**31 - 1:
            _invalid(message)
        return int(value)

    # ---- 設定(capabilities)・時刻 ----

    def _capabilities(self) -> dict:
        raw = self.store.get_meta("capabilities")
        if not raw:
            return {}
        try:
            value = json.loads(raw)
        except ValueError:
            return {}  # 読めない写しは「機能なし」と同じに倒す(出さない側に倒す)
        return value if isinstance(value, dict) else {}

    def _ai_status(self) -> dict | None:
        """Bot が 5 分ごとに写す AI の経路と OpenCode Go の残り枠(2026-11-21)。形を確かめて必要な項目だけ渡す。
        写しが無い・読めないときは None(アプリは何も出さない)。"""
        raw = self.store.get_meta("ai_status")
        if not raw:
            return None
        try:
            value = json.loads(raw)
        except ValueError:
            return None
        if not isinstance(value, dict) or value.get("provider") not in ("opencode_go", "claude_subscription"):
            return None

        def text(v, n=60):
            return v[:n] if isinstance(v, str) else None

        windows = []
        for w in value.get("windows") or []:
            if not isinstance(w, dict) or w.get("key") not in ("rolling", "weekly", "monthly"):
                continue
            pct = w.get("percent")
            if not isinstance(pct, (int, float)) or isinstance(pct, bool):
                continue
            windows.append({"key": w["key"], "label": text(w.get("label"), 10) or w["key"],
                            "percent": max(0.0, min(100.0, float(pct))), "status": text(w.get("status"), 20) or "",
                            "resetsAt": text(w.get("resetsAt"), 40)})
        # 切り替えで選べるモデル(Bot が書く。古い Bot では無い = アプリは切り替えを出さない)と、最後の切り替え。
        choices = []
        for c in value.get("choices") or []:
            if isinstance(c, dict) and isinstance(c.get("model"), str) and AI_MODEL_ID.fullmatch(c["model"]):
                choices.append({"model": c["model"], "label": text(c.get("label"), 40) or c["model"]})
        last = value.get("lastChange")
        last_change = None
        if isinstance(last, dict) and isinstance(last.get("model"), str):
            last_change = {"model": text(last.get("model")), "previous": text(last.get("previous")),
                           "at": text(last.get("at"), 40), "byName": text(last.get("byName"), 40)}
        return {"provider": value["provider"], "model": text(value.get("model")), "modelLabel": text(value.get("modelLabel")),
                "ok": value.get("ok") is True, "stale": value.get("stale") is True, "error": text(value.get("error"), 40),
                "fetchedAt": text(value.get("fetchedAt"), 40), "windows": windows, "choices": choices[:12],
                "lastChange": last_change}

    def _ai_usage(self) -> dict | None:
        """Bot が写す、用途ごとの AI の使用量(契約 §13)。形を確かめて必要な項目だけ渡す。写しが無い・読めないときは None。"""
        try:
            value = json.loads(self.store.get_meta("ai_usage") or "null")
        except ValueError:
            return None

        def amount(v) -> bool:
            return isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= v < float("inf")

        if not (isinstance(value, dict) and isinstance(value.get("rows"), list) and isinstance(value.get("sources"), dict)
                and amount(value.get("usdJpy"))):
            return None
        texts, amounts = ("date", "use", "model"), ("calls", "tokensIn", "tokensOut", "usd")
        rows = [{key: row[key] for key in texts + amounts} for row in value["rows"]
                if isinstance(row, dict) and all(isinstance(row.get(key), str) for key in texts)
                and all(amount(row.get(key)) for key in amounts)]
        sources = {str(name): day if isinstance(day, str) else None for name, day in value["sources"].items()}
        week = value.get("week")   # 契約の 1 週間の枠(2027-01-01)。AI をまだ呼んでいない・前の Bot なら None
        week = ({key: week[key] for key in ("at", "used", "resetsAt")}
                if isinstance(week, dict) and amount(week.get("used")) and isinstance(week.get("at"), str)
                and isinstance(week.get("resetsAt"), str) else None)
        return {"updatedAt": _text(value.get("updatedAt")), "usdJpy": value["usdJpy"],
                "sources": sources, "week": week, "rows": rows}

    @staticmethod
    def _features(caps: dict) -> dict:
        raw = caps.get("features")
        raw = raw if isinstance(raw, dict) else {}
        return {kind: raw.get(kind) is True for kind in KINDS}

    def _require_feature(self, caps: dict, kind: str) -> None:
        # Bot が無効と言っている機能の依頼は受け付けない。受け付けると Bot が取らない
        # ジョブが queued のまま残り、利用者は終わらない依頼を待ち続ける。
        # 400 にする(MODEL_UNAVAILABLE と同じく「いまの設定では受け付けない」依頼の形)。
        # 503 にすると Pi の接続失敗と見分けがつかず、アプリが「Bot に届かない」と出してしまう。
        if not self._features(caps)[kind]:
            raise AssistantError(400, "FEATURE_UNAVAILABLE", "この機能はいまの設定では使えません。")

    @staticmethod
    def _named(value) -> dict | None:
        if not isinstance(value, dict):
            return None
        ident, name = value.get("id"), value.get("name")
        if not isinstance(ident, str) or not re.fullmatch(SNOWFLAKE, ident) or not isinstance(name, str):
            return None
        return {"id": ident, "name": name}

    def _reminder_channels(self, caps: dict) -> list | None:
        """通知先の候補。Bot が書いていなければ None(検査できない = Bot の検査に任せる)。"""
        raw = caps.get("reminderChannels")
        if not isinstance(raw, list):
            return None
        return [channel for channel in (self._named(item) for item in raw) if channel is not None]

    def _now(self) -> datetime:
        value = self.clock()
        if value.tzinfo is None:
            value = value.replace(tzinfo=JST)
        return value.astimezone(self.remind.JST)

    def _actor_int(self, context) -> int:
        return _user_int(context.actor_id)

    def _alive(self, seen_text: str | None) -> bool:
        if not seen_text:
            return False
        try:
            seen = _parse_iso(seen_text)
        except ValueError:
            return False
        return abs((self._now() - seen).total_seconds()) <= ONLINE_WINDOW_SEC

    # ---- リマインドの写し(reminder_snapshot)・候補台帳 ----

    def _manages_guild(self, context) -> bool:
        """見ている本人が「サーバー管理」(manage_guild)を持つか。Discord の /remind の役員判定と同じ
        (所有者・管理者・サーバー管理)。2026-10-14: Bot はメンバー一覧の特権インテントを持たないので、
        Bot の写しではなく、委員確認で既に読んだ本人の情報(共有キャッシュ)から計算する。
        読めなければ役員とみなさない(ボタンが出ないだけ。実行時は Bot が改めて判定する)。"""
        try:
            guild = context.load_guild(context.guild_id)
            actor = str(self._actor_int(context))
            member = context.member(context.guild_id, actor)
            if member is None:
                return False
            if actor == guild.get("owner_id"):
                return True
            roles = set(member.get("roles", []))
            permissions = 0
            for role in guild.get("roles", []):
                if role.get("id") == context.guild_id or role.get("id") in roles:
                    permissions |= int(role.get("permissions", 0))
        except Exception:  # noqa: BLE001  権限の表示だけの判定。失敗で一覧を止めない
            return False
        return bool(permissions & ((1 << 3) | (1 << 5)))   # ADMINISTRATOR | MANAGE_GUILD

    def _reminder_row(self, item) -> dict:
        if type(item["id"]) is not int or not isinstance(item["text"], str):
            raise ValueError("reminder")
        repeat = item["repeat"]
        if repeat not in self.logic.REMIND_REPEATS:
            raise ValueError("repeat")
        creator, target = item["creator"], item["target"]
        channel = item.get("channel")
        return {
            "id": item["id"], "text": item["text"], "due": item["due"], "dueAt": _parse_iso(item["due"]),
            "repeat": repeat,
            "creator": {"id": creator["id"], "name": _text(creator["name"])},
            "target": {"id": target["id"], "name": _text(target["name"])},
            "channel": self._named(channel) if channel is not None else None,
            "creatorId": _user_int(creator["id"]), "targetId": _user_int(target["id"]),
        }

    def _snapshot_reminders(self):
        """写し(reminder_snapshot)を読む。写しが無ければ None。壊れていれば 503(件数を 0 と言わない)。"""
        snapshot = self.store.read_snapshot()
        if snapshot is None:
            return None
        taken_at, body = snapshot
        try:
            items = body["reminders"]
            if not isinstance(items, list):
                raise ValueError("reminders")
            rows = [self._reminder_row(item) for item in items]
        except (KeyError, TypeError, ValueError, AttributeError):
            raise AssistantError(503, "LOAD_FAILED", "リマインドの情報を読めませんでした。") from None
        return taken_at, rows

    @staticmethod
    def _reminder_out(row: dict) -> dict:
        return {
            "id": row["id"], "text": row["text"], "due": row["due"], "repeat": row["repeat"],
            "creator": row["creator"], "target": row["target"], "channel": row["channel"],
            # 完了・削除は委員なら誰でもできる。項目は 1 つ前のアプリが読むので残す
            "canComplete": True, "canDelete": True,
        }

    def _ledger(self):
        """候補台帳を読み取り専用で開く。書くのは Bot だけ(契約 §1)。ScreeningStore.open は作る・直すので使わない。"""
        if self.ledger_path.is_symlink():
            raise sqlite3.OperationalError("symbolic link")
        uri = self.ledger_path.resolve().as_uri() + "?mode=ro"
        return sqlite3.connect(uri, uri=True, timeout=LEDGER_TIMEOUT_SEC, isolation_level=None)

    def _ledger_rows(self, state: str, *, run_parts: list | None = None, done_parts: list | None = None,
                     raci_parts: list | None = None) -> list:
        """候補の行。run_parts を渡すと、抽出の前回の記録と依頼(2026-12-07)も同じ接続で読んで足す。

        done_parts を渡すと、「完了済みとして閉じる」(2026-12-12)で閉じた候補の番号の集合も足す。
        raci_parts を渡すと、承認待ちの候補の RACI の案(2026-12-19・{番号: 案})も足す。古い台帳では空。
        """
        columns = self.screening.COLUMNS
        try:
            con = self._ledger()
            try:
                if run_parts is not None:
                    run_parts.append(self._run_parts(con))
                if done_parts is not None:
                    done_parts.append(self._done_ids(con))
                if state == "open":
                    # Discord に投稿しない設定(task_screening.post_to_discord = false・2026-11-20)の候補は
                    # message_id が無いまま posted / created になるので、投稿の有無では絞らない
                    found = con.execute(
                        f"SELECT {columns} FROM candidates WHERE "
                        "state='posted' OR (state='created' AND decision='auto') ORDER BY id"
                    ).fetchall()
                else:
                    # ScreeningStore.recent(7) と同じ条件(created_at の書式も同じ UTC の ISO)
                    since = (self._now().astimezone(timezone.utc) - timedelta(days=7)).isoformat(timespec="seconds")
                    found = con.execute(
                        f"SELECT {columns} FROM candidates WHERE created_at >= ? ORDER BY id", (since,)
                    ).fetchall()
                if raci_parts is not None:
                    read = getattr(getattr(self.screening, "ScreeningStore", None), "raci_rows", None)
                    # 案を出すのは承認待ちだけ(_candidate_out が絞る)。番号は行の先頭の id
                    raci_parts.append(read(con, [row[0] for row in found]) if read is not None else {})
            finally:
                con.close()
        except sqlite3.Error:
            raise AssistantError(503, "LOAD_FAILED", "タスク候補の台帳を読めませんでした。") from None
        rows = [self.screening.CandidateRow(*row) for row in found]
        return self._without_finished_auto(rows) if state == "open" else rows

    def _without_finished_auto(self, rows: list) -> list:
        """open の一覧から、タスクがもう完了した自動起票の候補を除く(2026-12-12)。

        自動起票の候補に出すボタン(差し戻す・誤起票として閉じる)は、タスクが完了したあとは押しても
        タスクは変わらず、候補だけが「差し戻し」「誤起票」になって記録が事実と違ってしまう。
        タスクの状態を読めない・タスクが見つからないときは除かない(今までどおり出す)。
        直近7日の全状態(recent)は絞らない。
        """
        auto = {row.id: row.task_number for row in rows
                if row.state == "created" and row.decision == "auto" and row.task_number is not None}
        if not auto or self.task_statuses is None:
            return rows
        try:
            statuses = self.task_statuses()
        except Exception:  # noqa: BLE001  タスクの保存先を読めなくても、一覧は今までどおり出す
            return rows
        if not isinstance(statuses, dict):
            return rows
        finished = {cid for cid, number in auto.items() if statuses.get(number) == "done"}
        return [row for row in rows if row.id not in finished]

    def _done_ids(self, con) -> set:
        """「完了済みとして閉じる」で閉じた候補の番号。古い screening_store・読めないときは空。"""
        collect = getattr(self.screening, "done_ids_of", None)
        if collect is None:
            return set()
        try:
            return collect(con.execute(
                "SELECT candidate_id, related FROM decisions WHERE action='ng' ORDER BY id").fetchall())
        except sqlite3.Error:
            return set()

    def _candidate_out(self, row, done_ids=frozenset(), raci=None) -> dict:
        # 押せるボタンは状態だけで決める。Discord の投稿が無くても Bot は処理できる
        # (投稿があれば書き換え、無ければ台帳とタスクだけを変える。assistant_cog._do_screening)。
        posted = row.state == "posted"
        auto = row.state == "created" and row.decision == "auto"
        # done(完了済みとして閉じる・2026-12-12)は、Bot のソースが目印を知っている版のときだけ出す
        # (受け口と Bot は同じソースを読む。古い版の Bot に知らない操作を送らないため)。
        closing = ["ng", "done"] if getattr(self.screening, "DONE_MARK", None) else ["ng"]
        actions = ["ok", *closing, "return"] if posted else ["undo", "return"] if auto else []
        sources = []
        for source in row.source_list:
            if isinstance(source, dict):
                sources.append({
                    "label": _text(source.get("source")),
                    "excerpt": f'{_text(source.get("ts"))} {_text(source.get("author"))}'.strip(),
                })
        url = None
        if row.message_id is not None:
            url = f"https://discord.com/channels/{self.guild_id}/{row.channel_id}/{row.message_id}"
        return {
            "id": row.id, "state": row.state, "decision": row.decision,
            "title": row.title, "description": row.description, "deadline": row.deadline,
            "departments": row.tag_list, "assigneeName": row.assignee_name,
            # 担当候補の名前から委員を 1 人に決められたか(2026-12-28)。false なら起票しても主担当は未割当
            "assigneeKnown": row.assignee_id is not None,
            "sources": sources, "taskNumber": row.task_number, "discordUrl": url,
            "createdAt": row.created_at, "actions": actions,
            # 閉じ方。rejected のうち「完了済みとして閉じる」で閉じたものだけ "done"(ほかは null)
            "closedAs": "done" if row.state == "rejected" and row.id in done_ids else None,
            # RACI の案(2026-12-19)。承認待ちで、Bot が［起票する］で入れられるときだけ(無ければ項目ごと出さない)
            **({"raci": raci} if raci is not None and posted else {}),
        }

    @staticmethod
    def _raci_out(stored, picks: bool = False, helpers: bool = False) -> dict | None:
        """台帳の RACI の案 → アプリに渡す形(役ごと・各項目に画面と Bot が同じものを指す鍵)。

        helpers のとき(2026-12-28)は、副担当と、委員に当てはめられなかった差し戻しの指定(missed)も渡す。

        picks のときだけ「ほかの候補」(alternatives・2026-12-27)も渡す。details は根拠の中身(コードが確かめた事実)。
        """
        if not isinstance(stored, dict):
            return None

        def one(role: str, item) -> dict | None:
            if not isinstance(item, dict) or item.get("kind") not in ("user", "dept"):
                return None
            ref = _text(item.get("ref"))
            if not ref:
                return None
            return {"key": f"{role}:{item['kind']}:{ref}", "kind": item["kind"], "id": ref,
                    "name": _text(item.get("name")), "facts": _text(item.get("facts")) or None,
                    "basis": [b for b in item.get("basis") or [] if isinstance(b, str)],
                    **({"details": [d for d in item["details"] if isinstance(d, str)]}
                       if isinstance(item.get("details"), list) else {})}

        out = {"responsible": one("R", stored.get("R")) if stored.get("R") else None}
        for role, field in ((("H", "helpers"),) if helpers else ()) + \
                (("A", "accountable"), ("C", "consulted"), ("I", "informed")):
            items = stored.get(role) if isinstance(stored.get(role), list) else []
            out[field] = [x for x in (one(role, item) for item in items) if x is not None]
        alt = stored.get("alt") if picks and isinstance(stored.get("alt"), dict) else {}
        others = {field: [x for x in (one(role, item) for item in alt.get(role) or []) if x is not None]
                  for role, field in (("R", "responsible"), *((("H", "helpers"),) if helpers else ()),
                                      ("A", "accountable"), ("C", "consulted"), ("I", "informed"))
                  if isinstance(alt.get(role) or [], list)}
        if any(others.values()):
            out["alternatives"] = {field: others.get(field, []) for field in
                                   ("responsible", *(("helpers",) if helpers else ()),
                                    "accountable", "consulted", "informed")}
        missed = [{"role": m["role"], "name": _text(m.get("name")), "why": "many" if m.get("why") == "many" else "none"}
                  for m in (stored.get("missed") if helpers and isinstance(stored.get("missed"), list) else [])
                  if isinstance(m, dict) and m.get("role") in ("R", "H", "A", "C", "I")]
        if missed:
            out["missed"] = missed
        if not (out["responsible"] or missed or "alternatives" in out
                or any(out.get(f) for f in ("helpers", "accountable", "consulted", "informed"))):
            return None
        return out

    # ---- ジョブ ----

    def _job_json(self, job) -> dict:
        result = None
        if job.state == "done" and isinstance(job.result, dict):
            result = dict(job.result)
            files = result.get("files")
            if isinstance(files, list):
                result["files"] = [self._file_out(job.id, entry) for entry in files]
        error = None
        if job.state == "failed":
            error = {"code": job.error_code or "LOAD_FAILED",
                     "message": job.error_message or "処理できませんでした。"}
        return {
            "id": job.id, "kind": job.kind, "op": job.op, "state": job.state,
            "actor": {"id": job.actor_id, "name": job.actor_name},
            "input": job.input,
            "progress": job.progress if job.state == "running" else None,   # 実行中だけ(store が終了時に消す)
            "result": result, "error": error, "discordUrl": job.discord_url,
            "createdAt": job.created_at, "startedAt": job.started_at, "finishedAt": job.finished_at,
        }

    @staticmethod
    def _file_out(job_id: str, entry):
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
            return entry
        return dict(entry, url=f"{PUBLIC_FILES}/{job_id}/{urllib.parse.quote(entry['name'], safe='')}")

    def _enqueue(self, context, client_op: str, kind: str, op, validated: dict):
        name = context.name(self._actor_int(context))
        job, replayed = self.store.enqueue(context.actor_id, name, client_op, kind, op, validated)
        # 同じ依頼番号で中身が違う送信に、前の依頼の結果を黙って返さない(task API の IDEMPOTENCY_CONFLICT と同じ)。
        if replayed and (job.kind, job.op, job.input) != (kind, op, validated):
            raise AssistantError(409, "CONFLICT", "同じ依頼番号で別の内容が送られました。")
        return job

    def _wait(self, job_id: str, job):
        """Bot が終えるまで最大 wait_sec 待つ。時計は実時間(注入した時計を使うと待ちが終わらない)。"""
        if job.state in TERMINAL_STATES or self.wait_sec <= 0:
            return job
        if not self.waits.acquire(blocking=False):
            return job  # 待つ枠が埋まっている。タスク API の応答を待ちで止めない
        try:
            deadline = time.monotonic() + self.wait_sec
            current = job
            while current.state not in TERMINAL_STATES:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(WAIT_POLL_SEC, remaining))
                latest = self.store.get(job_id)
                if latest is not None:
                    current = latest
            return current
        finally:
            self.waits.release()

    def _settle(self, job) -> tuple[int, dict]:
        """待って、終われば 200、終わらなければ 202(契約 §3-3)。"""
        current = self._wait(job.id, job)
        status = 200 if current.state in TERMINAL_STATES else 202
        return status, {"job": self._job_json(current)}

    def _can_read(self, job, context) -> bool:
        """ask/doc/image は委員なら誰でも(#bottest に出ているため)。remind・screening・taskdraft は本人だけ。"""
        return job.kind in FILE_KINDS or job.actor_id == context.actor_id

    @staticmethod
    def _go_models(ai: dict | None) -> tuple:
        """その場で選べる Go のモデル(Bot が写しに書いた choices)。Go でない・古い Bot なら空。"""
        if not ai or ai.get("provider") != "opencode_go":
            return ()
        return tuple(c["model"] for c in ai.get("choices") or [])

    def _validate_file_job(self, kind: str, raw_input: dict, caps: dict) -> dict:
        gemini = caps.get("gemini") is True
        extra = self._go_models(self._ai_status())
        more = {"extra_models": extra} if extra else {}   # 空なら渡さない(古い Bot の assistant_logic でも動く)
        with self._input_guard():
            if kind == "taskdraft":
                check = getattr(self.logic, "taskdraft_input", None)
                if check is None:   # Bot のフォルダが古い(連携口だけ新しい)ときは受け付けない
                    raise AssistantError(400, "FEATURE_UNAVAILABLE", "この機能はいまの設定では使えません。")
                return check(raw_input)
            if kind == "ask":
                return self.logic.ask_input(raw_input, gemini=gemini, **more)
            if kind == "doc":
                return self.logic.doc_input(raw_input, gemini=gemini, **more)
            return self.logic.image_input(raw_input)

    # ---- 経路の処理 ----

    def _route_meta(self, context, raw, payload):
        self._params(raw, set())
        caps = self._capabilities()
        ai = self._ai_status()
        go_models = self._go_models(ai)
        if go_models:
            # OpenCode Go 経由(2026-11-22)：既定(役員が決めたモデル)か、その場で Go のモデルを選ぶ。
            # opus・sonnet は Go ではどちらも既定に読み替わるので出さない(送られてきたら受け付ける＝既定)。
            current = ai.get("modelLabel") or ai.get("model")
            models = [{"id": "auto", "label": f"既定({current})" if current else "既定", "ask": True, "doc": True}]
            models += [{"id": c["model"], "label": c["label"], "ask": True, "doc": True} for c in ai["choices"]]
        else:
            models = [
                {"id": "auto", "label": "自動", "ask": True, "doc": True},
                {"id": "sonnet", "label": "sonnet(標準・速い)", "ask": True, "doc": True},
                {"id": "opus", "label": "opus(高性能・遅め)", "ask": True, "doc": True},
            ]
            if caps.get("gemini") is True:
                models.append({"id": "gemini", "label": "gemini", "ask": True, "doc": True})
        heartbeat = self.store.last_heartbeat()
        return 200, {
            "features": self._features(caps),
            "models": models,
            "docTypes": [{"id": key, "label": label} for key, label in DOC_TYPES],
            "reminderChannels": self._reminder_channels(caps) or [],
            "shareChannel": self._named(caps.get("shareChannel")),
            "isAdmin": self._manages_guild(context),
            "bot": {"alive": self._alive(heartbeat), "lastSeenAt": heartbeat},
            "ai": ai,
        }

    def _route_usage(self, context, raw, payload):
        """用途ごとの AI の使用量(統合アプリの「AI の使用量」・2027-01-01)。"""
        self._params(raw, set())
        return 200, {"usage": self._ai_usage()}

    def _route_ai_model(self, context, raw, payload):
        """AI のモデルの切り替え(2026-11-21・契約 §10)。依頼を写しに書き、Bot が当てるのを最大 wait_sec 待つ。
        役員(サーバー管理)だけ。Bot も当てる前に役員かを確かめ直す。"""
        self._params(raw, set())
        body = self._body(payload, {"clientOperationId", "model"})
        request_id = self._client_op(body.get("clientOperationId"))
        if not AI_REQUEST_ID.fullmatch(request_id):
            _invalid("clientOperationId の形式が正しくありません")
        if not self._manages_guild(context):
            raise AssistantError(403, "FORBIDDEN", "モデルを切り替えられるのは役員(サーバー管理の権限がある人)だけです。")
        done = self._ai_model_result(request_id)
        if done is not None:
            return self._ai_model_answer(done)
        ai = self._ai_status()
        if not ai or ai["provider"] != "opencode_go" or not ai["choices"]:
            raise AssistantError(400, "FEATURE_UNAVAILABLE", "いまの Bot ではモデルを切り替えられません。")
        model = body.get("model")
        if not isinstance(model, str) or model not in {c["model"] for c in ai["choices"]}:
            _invalid("そのモデルは選べません。")
        if not self._alive(self.store.last_heartbeat()):
            raise AssistantError(409, "BOT_OFFLINE", "Bot が応答していないため、いまは切り替えられません。")
        pending = self._ai_model_pending()
        if pending is not None and pending.get("id") != request_id:
            raise AssistantError(409, "BUSY", "ほかの切り替えを処理しています。少し待ってから、もう一度押してください。")
        if pending is None:
            self.store.set_meta(AI_MODEL_REQUEST, json.dumps({
                "id": request_id, "model": model, "by": context.actor_id,
                "at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")}))
        done = self._wait_ai_model(request_id)
        if done is None:
            return 202, {"change": {"id": request_id, "state": "pending", "model": model}}
        return self._ai_model_answer(done)

    def _ai_model_result(self, request_id: str) -> dict | None:
        try:
            value = json.loads(self.store.get_meta(AI_MODEL_RESULT) or "null")
        except ValueError:
            return None
        return value if isinstance(value, dict) and value.get("id") == request_id else None

    def _ai_model_pending(self) -> dict | None:
        """Bot がまだ当てていない、期限内の依頼。"""
        try:
            value = json.loads(self.store.get_meta(AI_MODEL_REQUEST) or "null")
        except ValueError:
            return None
        if not isinstance(value, dict) or not isinstance(value.get("id"), str):
            return None
        if self._ai_model_result(value["id"]) is not None:
            return None
        try:
            at = datetime.fromisoformat(str(value.get("at")).replace("Z", "+00:00"))
        except ValueError:
            return None
        if at.tzinfo is None or abs((datetime.now(timezone.utc) - at).total_seconds()) > AI_MODEL_TTL_SEC:
            return None
        return value

    def _wait_ai_model(self, request_id: str) -> dict | None:
        """Bot が結果を書くまで最大 wait_sec 待つ(待てる本数を超えたら待たない)。"""
        done = self._ai_model_result(request_id)
        if done is not None or self.wait_sec <= 0 or not self.waits.acquire(blocking=False):
            return done
        try:
            deadline = time.monotonic() + self.wait_sec
            while done is None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(WAIT_POLL_SEC, remaining))
                done = self._ai_model_result(request_id)
        finally:
            self.waits.release()
        return done

    @staticmethod
    def _ai_model_answer(done: dict):
        if done.get("ok") is not True:
            code = done.get("error") if isinstance(done.get("error"), str) else "FAILED"
            message = done.get("message") if isinstance(done.get("message"), str) else "切り替えられませんでした。"
            raise AssistantError(AI_RESULT_STATUS.get(code, 409), code[:40], message[:200])
        return 200, {"change": {"id": done.get("id"), "state": "done", "model": _text(done.get("model"))[:60],
                                "previous": (_text(done.get("previous"))[:60] or None)}}

    def _route_summary(self, context, raw, payload):
        self._params(raw, set())
        loaded = self._snapshot_reminders()
        if loaded is None:
            raise AssistantError(503, "LOAD_FAILED", "リマインドの情報をまだ取得できていません。")
        _, rows = loaded
        # 人の判断を待っているもの(承認待ち)だけを数える(2026-12-24)。自動で起票したものはもうタスクになっていて、
        # 差し戻す・誤起票として閉じるはできるが、しなくてよい。数えるとタスクが完了するまで件数が残り続ける
        pending = sum(1 for row in self._ledger_rows("open") if row.state == "posted")
        now = self._now()
        day_start, day_end = self.logic.jst_day_bounds(now)
        horizon = now + timedelta(days=7)
        actor = self._actor_int(context)
        counts = {"overdue": 0, "today": 0, "upcoming7d": 0}
        for row in rows:
            if actor not in (row["creatorId"], row["targetId"]):
                continue
            due = row["dueAt"]
            if due < now:
                counts["overdue"] += 1
            elif day_start <= due < day_end:
                counts["today"] += 1
            elif day_end <= due <= horizon:
                counts["upcoming7d"] += 1
        return 200, {"pendingCandidates": pending, "reminders": counts}

    def _route_create_job(self, context, raw, payload):
        self._params(raw, set())
        body = self._body(payload, {"clientOperationId", "kind", "input"})
        client_op = self._client_op(body.get("clientOperationId"))
        kind = body.get("kind")
        if kind not in CREATABLE_KINDS:
            _invalid("依頼の種類が正しくありません。")
        raw_input = body.get("input")
        if not isinstance(raw_input, dict):
            _invalid()
        caps = self._capabilities()
        self._require_feature(caps, kind)
        validated = self._validate_file_job(kind, raw_input, caps)
        job = self._enqueue(context, client_op, kind, None, validated)
        return 202, {"job": self._job_json(job)}

    def _route_get_job(self, context, raw, payload, job_id: str):
        self._params(raw, set())
        job = self.store.get(job_id)
        if job is None or not self._can_read(job, context):
            _not_found()  # 本人以外の remind・screening は存在も見せない
        return 200, {"job": self._job_json(job)}

    def _route_list_jobs(self, context, raw, payload):
        params = self._params(raw, {"kind", "mine", "limit", "before"})
        kind = params.get("kind")
        if kind is not None and kind not in KINDS:
            _invalid("種類の指定が正しくありません。")
        mine = params.get("mine", "0")
        if mine not in ("0", "1"):
            _invalid()
        limit = self._number(params.get("limit"), DEFAULT_LIMIT, 1, 50)
        before = params.get("before")
        if before is not None and not self.jobs.JOB_ID_RE.fullmatch(before):
            _invalid()
        actor = context.actor_id
        if kind in OWNER_ONLY_KINDS:
            kinds, owner = (kind,), actor
        elif kind is not None:
            kinds, owner = (kind,), (actor if mine == "1" else None)
        elif mine == "1":
            kinds, owner = None, actor
        else:
            kinds, owner = FILE_KINDS, None
        try:
            jobs, next_cursor = self.store.list_jobs(kinds=kinds, actor_id=owner, before=before, limit=limit)
        except self.jobs.JobNotFound:
            _invalid("続きの起点が見つかりません。")
        return 200, {"jobs": [self._job_json(job) for job in jobs], "next": next_cursor}

    def _route_similar(self, context, raw, payload):
        params = self._params(raw, {"q"})
        with self._input_guard():
            question = self.logic.clean_text(params.get("q"), field="質問", max_len=1000, min_len=1)
        matches = self.store.similar(question)
        return 200, {"jobs": [{"job": self._job_json(job), "score": score} for job, score in matches]}

    def _route_cancel_job(self, context, raw, payload, job_id: str):
        self._params(raw, set())
        body = self._body(payload, {"clientOperationId"})
        self._client_op(body.get("clientOperationId"))
        try:
            job = self.store.cancel(job_id, context.actor_id)
        except (self.jobs.JobNotFound, self.jobs.JobForbidden):
            _not_found()  # 他人のジョブも存在を見せない
        except self.jobs.JobConflict:
            current = self.store.get(job_id)
            if current is not None and current.state == "canceled" and current.actor_id == context.actor_id:
                return 200, {"job": self._job_json(current)}  # 取り消し済みの再送は同じ結果
            raise AssistantError(409, "CONFLICT", "実行が始まったか終わった依頼は取り消せません。") from None
        return 200, {"job": self._job_json(job)}

    def _route_file(self, context, raw, payload, job_id: str, name_raw: str):
        self._params(raw, set())
        # %2F や %5C で区切りを作って登録外の場所を指すものは、デコード後の検査で 404 にする。
        name = urllib.parse.unquote(name_raw)
        if not name or len(name) > 200 or UNSAFE_NAME_RE.search(name):
            _not_found()
        job = self.store.get(job_id)
        if job is None or job.kind not in FILE_KINDS:
            _not_found()
        entry = self.store.get_file(job_id, name)
        if entry is None:
            _not_found()
        mime, size = entry["mime"], entry["size"]
        if (not self.logic.is_downloadable(mime) or type(size) is not int
                or not 0 <= size <= self.logic.MAX_DOWNLOAD_BYTES):
            _not_found()
        body = self._read_registered(entry["relpath"], size)
        base = mime.split(";")[0].strip().lower()
        if base.startswith("image/") and self.logic.sniff_image_mime(body) != base:
            _not_found()  # 登録された画像の型と中身が違う
        return 200, BinaryFile(content_type=mime, filename=name, body=body)

    def _read_registered(self, relpath, size: int) -> bytes:
        """登録された相対パスの中身を読む。files_dir の外へ出るもの・登録と大きさが違うものは 404。"""
        if not isinstance(relpath, str) or not relpath:
            _not_found()
        try:
            path = (self.files_dir / relpath).resolve()
        except (OSError, RuntimeError, ValueError):
            _not_found()
        # 両側を resolve してから比べる(8.3 形式の短い名前や、シンボリックリンクの経由で外に出ないように)。
        if path == self.files_root or not path.is_relative_to(self.files_root) or not path.is_file():
            _not_found()
        try:
            with open(path, "rb") as stream:
                body = stream.read(self.logic.MAX_DOWNLOAD_BYTES + 1)
        except OSError:
            _not_found()
        if len(body) != size:
            _not_found()
        return body

    def _route_members(self, context, raw, payload):
        self._params(raw, set())
        listed = context.load_member_list(self.guild_id)
        members = []
        for mid, member in sorted(listed.items(), key=lambda item: int(item[0])):
            context.members[(self.guild_id, mid)] = member  # context.name() がこの記録を読む
            if context.committee_role(mid) is None:
                continue
            members.append({"id": "discord-" + mid, "name": context.name(mid)})
        return 200, {"members": members}

    def _route_list_reminders(self, context, raw, payload):
        params = self._params(raw, {"scope"})
        scope = params.get("scope", "mine")
        if scope not in ("mine", "all"):
            _invalid("範囲の指定が正しくありません。")
        loaded = self._snapshot_reminders()
        if loaded is None:
            return 200, {"reminders": [], "snapshotAt": None}  # 写しが無いのは未取得であって、0 件ではない
        taken_at, rows = loaded
        actor = self._actor_int(context)
        picked = [row for row in rows if scope == "all" or actor in (row["creatorId"], row["targetId"])]
        picked.sort(key=lambda row: row["dueAt"])
        return 200, {"reminders": [self._reminder_out(row) for row in picked],
                     "snapshotAt": taken_at}

    def _route_create_reminder(self, context, raw, payload):
        self._params(raw, set())
        body = self._body(payload, {"clientOperationId", "text", "due", "targetId", "repeat", "channelId"})
        client_op = self._client_op(body.get("clientOperationId"))
        fields = {key: body[key] for key in ("text", "due", "targetId", "repeat", "channelId") if key in body}
        caps = self._capabilities()
        self._require_feature(caps, "remind")
        with self._input_guard():
            validated = self.logic.remind_create_input(fields, now=self._now())
        target = validated["targetId"]
        if target is not None and context.committee_role(target) is None:
            _invalid("対象は委員から選んでください")
        channel = validated["channelId"]
        known = self._reminder_channels(caps)
        if channel is not None and known is not None and channel not in {item["id"] for item in known}:
            _invalid("通知先は一覧から選んでください")
        job = self._enqueue(context, client_op, "remind", "create", validated)
        return self._settle(job)

    def _route_reminder_action(self, context, raw, payload, number_raw: str, action: str):
        self._params(raw, set())
        body = self._body(payload, {"clientOperationId"})
        client_op = self._client_op(body.get("clientOperationId"))
        reminder_id = self._positive_id(number_raw, "リマインドの番号が正しくありません")
        with self._input_guard():
            reminder_id = self.logic.reminder_id(reminder_id)
        self._require_feature(self._capabilities(), "remind")
        job = self._enqueue(context, client_op, "remind", action, {"reminderId": reminder_id})
        return self._settle(job)

    def _route_create_notice(self, context, raw, payload):
        """統合アプリからの個人あての知らせ(2026-11-11)。Bot が DM で届ける。ジョブは remind の op=notice。

        ジョブ表の kind を増やさない(表の作り直しが要らない)。知らせを扱える Bot は capabilities.notice を
        true と書くので、古い Bot には積まない(積むと「リマインドの操作が正しくありません」で失敗するだけ)。
        """
        self._params(raw, set())
        body = self._body(payload, {"clientOperationId", "targetIds", "text"})
        client_op = self._client_op(body.get("clientOperationId"))
        caps = self._capabilities()
        self._require_feature(caps, "remind")
        if caps.get("notice") is not True:
            raise AssistantError(400, "FEATURE_UNAVAILABLE", "この機能はいまの設定では使えません。")
        with self._input_guard():
            validated = self.logic.notice_input({key: body[key] for key in ("targetIds", "text") if key in body})
        if len(validated["targetIds"]) > 5:
            context.load_member_list(self.guild_id)   # 1 人ずつ Discord に聞かず、名簿を 1 回読んで確かめる
        # サーバーを抜けた人が 1 人混じっても、残りの人への知らせは止めない(全員だめなら 400)。
        validated["targetIds"] = [target for target in validated["targetIds"]
                                  if context.committee_role(target) is not None]
        if not validated["targetIds"]:
            _invalid("対象は委員から選んでください")
        job = self._enqueue(context, client_op, "remind", "notice", validated)
        return self._settle(job)

    def _route_candidates(self, context, raw, payload):
        params = self._params(raw, {"state"})
        state = params.get("state", "open")
        if state not in ("open", "recent"):
            _invalid("状態の指定が正しくありません。")
        parts: list = []
        done: list = []
        caps = self._capabilities()
        # RACI の案は、Bot が［起票する］で入れられるときだけ出す(出したのに入らない、を作らない)
        raci_on = caps.get("screeningRaci") is True
        racis: list | None = [] if raci_on else None
        rows = self._ledger_rows(state, run_parts=parts, done_parts=done, raci_parts=racis)
        done_ids = done[0] if done else frozenset()
        found = racis[0] if racis else {}
        picks = caps.get("screeningRaciPick") is True   # ほかの候補を選んで入れられる Bot か(2026-12-27)
        helpers = caps.get("screeningRaciReturn") is True   # 副担当も起票で入れられる Bot か(2026-12-28)
        return 200, {"candidates": [self._candidate_out(row, done_ids, self._raci_out(found.get(row.id), picks, helpers))
                                    for row in rows],
                     "screening": self._screening_status(caps, parts[0] if parts else None)}

    def _run_parts(self, con):
        """抽出の前回の記録(runs の最新の行)と、依頼・続きの meta。古い screening_store・読めないときは None。"""
        if getattr(self.screening, "run_status", None) is None:
            return None
        try:
            latest = con.execute(f"SELECT {self.screening.RUN_COLUMNS} FROM runs ORDER BY id DESC LIMIT 1").fetchone()
            meta = dict(con.execute("SELECT key, value FROM meta WHERE key IN (?, ?)",
                                    (self.screening.RUN_REQUEST_META, self.screening.BACKLOG_META)).fetchall())
        except sqlite3.Error:
            return None   # 候補の一覧は返す(抽出の欄だけ出さない)
        return latest, meta

    def _screening_status(self, caps: dict, parts) -> dict | None:
        """抽出の今の状態と前回の結果(2026-12-07)。規則は Bot と同じ screening_store.run_status。

        古い screening_store(run_status が無い)・台帳のその部分を読めないときは None(アプリは抽出の欄を出さない)。
        """
        if parts is None:
            return None
        latest, meta = parts

        def loaded(key):
            try:
                return json.loads(meta[key]) if key in meta else None
            except ValueError:
                return None

        status = self.screening.run_status(self.screening.run_dict(latest), loaded(self.screening.RUN_REQUEST_META),
                                           loaded(self.screening.BACKLOG_META), self._now().astimezone(timezone.utc))
        status["canRun"] = self._features(caps)["screening"] and caps.get("screeningRun") is True
        # ［今すぐ抽出する］に RACI の案の名簿を添えてよいか(2026-12-19)
        status["acceptsRoster"] = status["canRun"] and caps.get("screeningRaci") is True
        # 名簿に役職(posts)を足してよいか(2026-12-27)。形を確かめるのはこの連携口なので、名簿を受けるなら足してよい
        status["acceptsPosts"] = status["acceptsRoster"]
        # 差し戻しにも名簿を添えてよいか(2026-12-28)
        status["acceptsReturnRoster"] = self._features(caps)["screening"] and caps.get("screeningRaciReturn") is True
        return status

    def _route_screening_run(self, context, raw, payload):
        """タスク候補の抽出を手で始める(2026-12-07)。ジョブは screening の op=run(表の kind は増やさない)。

        受け付けるのは capabilities.screeningRun が true の Bot だけ(古い Bot に積むと「候補の操作が正しくありません」
        で失敗するだけ)。抽出中・依頼済みの判定は Bot が行う(書くのは Bot だけ)。
        """
        self._params(raw, set())
        body = self._body(payload, {"clientOperationId", "roster"})
        client_op = self._client_op(body.get("clientOperationId"))
        caps = self._capabilities()
        self._require_feature(caps, "screening")
        if caps.get("screeningRun") is not True:
            raise AssistantError(400, "FEATURE_UNAVAILABLE", "この機能はいまの設定では使えません。")
        # RACI の案の名簿(2026-12-19)。起票支援と同じ形に、承認・相談・報告に入った部局を足したもの
        fields: dict = {}
        if "roster" in body:
            if caps.get("screeningRaci") is not True:
                raise AssistantError(400, "FEATURE_UNAVAILABLE", "この機能はいまの設定では使えません。")
            with self._input_guard():
                fields = {"roster": self.logic.screening_roster_input(body["roster"])}
        job = self._enqueue(context, client_op, "screening", "run", fields)
        return self._settle(job)

    def _route_candidate_action(self, context, raw, payload, number_raw: str, action: str):
        self._params(raw, set())
        body = self._body(payload, {"clientOperationId", "comment", "raci"} | ({"roster"} if action == "return" else set()))
        client_op = self._client_op(body.get("clientOperationId"))
        candidate_id = self._positive_id(number_raw, "候補の番号が正しくありません")
        caps = self._capabilities()
        # RACI の案を入れられない Bot には、案の選択を受けない(入力の検査より先に断る・2026-12-19)
        if "raci" in body and caps.get("screeningRaci") is not True:
            raise AssistantError(400, "FEATURE_UNAVAILABLE", "この機能はいまの設定では使えません。")
        if "roster" in body and caps.get("screeningRaciReturn") is not True:
            raise AssistantError(400, "FEATURE_UNAVAILABLE", "この機能はいまの設定では使えません。")
        if isinstance(body.get("raci"), dict) and "pick" in body["raci"] and caps.get("screeningRaciPick") is not True:
            raise AssistantError(400, "FEATURE_UNAVAILABLE", "この機能はいまの設定では使えません。")
        with self._input_guard():
            fields = self.logic.screening_input(action, {"comment": body["comment"]} if "comment" in body else {})
            # ［起票する］で選んだ RACI の案(2026-12-19)。外した項目と、ほかの候補から選んだ項目の鍵だけを受ける
            # (案に無い人は足せない)
            choice = self.logic.screening_raci_choice(action, body["raci"]) if "raci" in body else None
            # 差し戻しの RACI の指定を委員に当てはめるための名簿(2026-12-28。形は抽出に添えるものと同じ)
            roster = self.logic.screening_roster_input(body["roster"]) if "roster" in body else None
        self._require_feature(caps, "screening")
        job = self._enqueue(context, client_op, "screening", action,
                            {"candidateId": candidate_id, "comment": fields["comment"],
                             **({"raci": choice} if choice is not None else {}),
                             **({"roster": roster} if roster is not None else {})})
        return self._settle(job)
