# -*- coding: utf-8 -*-
"""タスク候補の RACI の案(2026-12-19)の純ロジック。Discord・SQLite・AI に依存しない。

委員長「出力時に RACI も各委員の特性や状況、やり取りを基に推測できるようにしましょう」(2026-12-19)。
委員長の決定: 案は画面で確かめて［起票する］と一緒に入れる(外したい人は外せる)・自動起票には入れない・
R(主担当)の推測は案として出すだけで、自動起票の条件(原文で名前が明示された担当)は変えない。

- 材料: アプリが［今すぐ抽出する］のときに渡す名簿(起票支援と同じ: 所属・持ち件数・期限超過・担当した部局
  に、承認・相談・報告に入ったことのある部局を足したもの)と、コードが数えるやり取り(今回の資料での発言、
  直近 30 日に発言した場所)。名簿が無いとき(古いアプリ・名簿を取れなかったとき)は案を作らない。
- AI には人を P1・P2… の番号で、部局をキーで書かせ、根拠は決まった印(BASES)だけを選ばせる。人物評の文は
  書かせない(画面に出す理由は、コードが確かめた事実から作る)。名簿の外の番号・知らない印は捨てる。
- コードが印を事実と照らし、裏の取れない印は捨てる。印が 1 つも残らない人は案から外す。
- 原文で名前が明示された担当がいる候補では、R の案は作らない(明示が先)。
- 上限: A は 1 つ(タスクの決まり)、C は 3、I は 5。同じ人・部局は 1 つの役にだけ。R の人は A・C・I に入れない。
"""

from __future__ import annotations

import json
import os
import re
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .screening_logic import Message, channel_label, normalize, parse_ts
from .task_domain import ALL_DEPARTMENTS, DEPARTMENTS
from .taskdraft_logic import person_facts, relevance

ROLES = ("R", "A", "C", "I")
ROLE_FIELDS = {"A": "accountable", "C": "consulted", "I": "informed"}
ROLE_MAX = {"R": 1, "A": 1, "C": 3, "I": 5}
# 根拠の印。人に付けるものと、部局に付けるもの(scope)。画面の言葉はアプリが持つ(印のまま渡す)。
PERSON_BASES = ("dept", "history", "raci", "talk", "named", "active")
DEPT_BASES = ("scope", "talk")
BASE_WORDS = {
    "dept": "所属がこの部局（部と課の関係を含む）",
    "history": "この部局のタスクの担当をしたことがある",
    "raci": "この部局のタスクで承認・相談・報告に入ったことがある",
    "talk": "この仕事の根拠の発言をした(部局のとき: その部局の人が発言した)",
    "named": "根拠の原文に名前がある",
    "active": "直近 30 日にこの部局の部屋でよく発言している",
    "scope": "この部局の担当範囲の仕事",
}
ACTIVITY_DAYS = 30
ACTIVE_MIN = 3            # 「よく発言している」とみなす、その部局の部屋での直近の発言数
ACTIVITY_TOP = 3          # 指示文に出す、1 人あたりの発言の多い部屋
ROSTER_MAX_AGE = timedelta(hours=6)   # 名簿のファイルがこれより古ければ使わない(押した時の名簿だけを使う)
ROSTER_FILE = "run.roster.json"
_REF = re.compile(r"P([0-9]{1,3})\Z")
_USER_ID = re.compile(r"discord-([0-9]{1,25})\Z")


# ---------------------------------------------------------------- 名簿

def discord_id(person_id: str) -> str | None:
    """名簿の ID(タスクの利用者 discord-<ID>)→ Discord の ID。形が違えば None。"""
    m = _USER_ID.match(person_id or "")
    return m.group(1) if m else None


def roster_path(store_path: Path) -> Path:
    return Path(store_path).parent / ROSTER_FILE


def write_roster(path: Path, roster: list[dict], now: datetime) -> None:
    """名簿をファイルに置く(Bot が［今すぐ抽出する］を受けたとき)。書きかけを読ませないよう置き換えで書く。"""
    tmp = path.with_name(path.name + ".tmp")
    data = json.dumps({"at": now.astimezone(timezone.utc).isoformat(timespec="seconds"), "roster": roster},
                      ensure_ascii=False)
    fd = os.open(tmp, os.O_CREAT | os.O_TRUNC | os.O_WRONLY | getattr(os, "O_BINARY", 0), 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(data)
    os.replace(tmp, path)


def read_roster(path: Path, now: datetime) -> list[dict]:
    """置かれた名簿を読む。無い・壊れている・古いときは空(案を作らない)。"""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    at = parse_ts(data.get("at")) if isinstance(data, dict) else None
    if at is None or now - at > ROSTER_MAX_AGE or at - now > timedelta(minutes=5):
        return []
    out = []
    for person in data.get("roster") or []:
        if isinstance(person, dict) and isinstance(person.get("id"), str) and discord_id(person["id"]) \
                and isinstance(person.get("name"), str) and person["name"].strip():
            out.append(person)
    return out


# ---------------------------------------------------------------- やり取り

def recent_activity(raw_dir: Path, now: datetime, ids: set[str], days: int = ACTIVITY_DAYS) -> dict[str, Counter]:
    """直近 days 日に、名簿の人が Discord のどの部屋で何回発言したか({Discord ID: Counter(部屋の名前)})。

    スレッドは親の部屋に数える。読めないファイルは飛ばす(数えられないだけで、抽出は止めない)。
    """
    since = now - timedelta(days=days)
    out: dict[str, Counter] = {}
    try:
        files = sorted(Path(raw_dir).glob("*.jsonl"))
    except OSError:
        return out
    for path in files:
        label = channel_label(path.stem)
        if label is None:
            continue
        room = label[0].split(" > ")[0]
        try:
            if datetime.fromtimestamp(path.stat().st_mtime, timezone.utc) < since:
                continue
            with path.open(encoding="utf-8") as fh:
                for line in fh:
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    author = str(rec.get("author_id") or "")
                    if author not in ids or rec.get("bot"):
                        continue
                    ts = parse_ts(rec.get("ts"))
                    if ts is None or ts < since:
                        continue
                    out.setdefault(author, Counter())[room] += 1
        except OSError:
            continue
    return out


def _labels(keys) -> str:
    return "・".join(ALL_DEPARTMENTS[k][0] for k in keys if k in ALL_DEPARTMENTS)


def _rooms_of(tags) -> list[str]:
    """部局の名前(企画課・内務部)。部屋の名前にこれが入っていれば、その部局の部屋とみなす。"""
    names = []
    for tag in tags:
        if tag in ALL_DEPARTMENTS:
            names.append(ALL_DEPARTMENTS[tag][0])
            parent = ALL_DEPARTMENTS[tag][1]
            if parent and parent in ALL_DEPARTMENTS:
                names.append(ALL_DEPARTMENTS[parent][0])
    return names


# ---------------------------------------------------------------- 指示文

def prompt_block(roster: list[dict], activity: dict[str, Counter], batch: list[Message]) -> str:
    """指示文に足す「委員の名簿」と「RACI の案の書き方」。名簿が空なら空文字(案を作らない)。"""
    if not roster:
        return ""
    spoke: dict[str, list[str]] = {}
    for m in batch:
        if m.author_id:
            spoke.setdefault(m.author_id, []).append(m.ref)
    lines = []
    for i, p in enumerate(roster, 1):
        uid = discord_id(p["id"]) or ""
        line = f"- P{i} {p['name']}（{person_facts(p)}"
        if p.get("history"):
            line += f"｜担当したことのある部局: {_labels(p['history'])}"
        raci = p.get("raciHistory") or {}
        for field, word in (("accountable", "承認"), ("consulted", "相談"), ("informed", "報告")):
            if raci.get(field):
                line += f"｜{word}に入ったことのある部局: {_labels(raci[field])}"
        rooms = activity.get(uid)
        if rooms:
            top = "・".join(f"{room} {n}" for room, n in rooms.most_common(ACTIVITY_TOP))
            line += f"｜直近 {ACTIVITY_DAYS} 日の発言: {top}"
        if spoke.get(uid):
            line += f"｜今回の資料での発言: {', '.join(spoke[uid][:8])}"
        lines.append(line + "）")
    people = "\n".join(lines)
    return f"""
【委員の名簿】(RACI の案に使ってよい人。番号 P で指す。括弧の中はコードが数えた事実)
{people}

【RACI の案】(各候補に "raci" を付ける。委員が画面で確かめてから入れるので、迷うものは入れない)
- R(主担当・実行する人 1 人)・A(承認する人か部局 1 つ)・C(事前に相談する相手 3 つまで)・I(終わったら知らせる相手 5 つまで)。
- who には名簿の番号("P3")か部局のキー("kaikei")を書く。名簿に無い人は書かない。部局は A・C・I にだけ書ける。
- basis には、その人・部局を選んだ根拠を次の印から選ぶ(文は書かない。人柄や能力の評価をしない):
  dept=所属がその部局 / history=その部局の担当歴 / raci=その部局で承認・相談・報告に入った歴 / talk=今回の資料で根拠の発言をした(部局のときはその部局の人が発言した) / named=根拠の原文に名前がある / active=直近にその部局の部屋でよく発言 / scope=(部局のとき)その部局の担当範囲
- R は、原文で担当が明示されていれば null(明示の担当が先)。明示が無いとき、所属・担当歴・持ちの少なさ・やり取りから 1 人を選ぶか、決められなければ null。
- A は、その仕事を決める立場(部局そのもの、役員会 yakuin など)。C・I は、仕事に関係する部局や、やり取りに出てきた人。
- 同じ人・部局を 2 つの役に入れない。R の人を A・C・I に入れない。何も入れないなら "raci": null。
- 形: "raci": {{"R": {{"who": "P3", "basis": ["dept", "talk"]}}, "A": [{{"who": "kaikei", "basis": ["scope"]}}], "C": [], "I": []}}
- 下の出力の形の各候補に、この "raci" を足す(名簿があるときだけ)。
"""


# ---------------------------------------------------------------- 出力の照合

def _verified_bases(person: dict, tags, refs: list[Message], activity: dict[str, Counter],
                    asked: list[str], explicit_id: str | None) -> set[str]:
    """その人について、コードで裏の取れる印(AI が選んだもののうち)。"""
    uid = discord_id(person["id"]) or ""
    real: set[str] = set()
    if "dept" in asked and relevance({"departments": person.get("departments")}, tags) >= 2:
        real.add("dept")
    if "history" in asked and set(person.get("history") or ()) & set(tags):
        real.add("history")
    if "raci" in asked:
        held = {k for field in ("accountable", "consulted", "informed")
                for k in ((person.get("raciHistory") or {}).get(field) or ())}
        if held & set(tags):
            real.add("raci")
    if "talk" in asked and any(m.author_id == uid for m in refs):
        real.add("talk")
    if "named" in asked:
        name = normalize(person.get("name") or "")
        if (explicit_id and explicit_id == uid) or (len(name) >= 2 and any(name in normalize(m.text) for m in refs)):
            real.add("named")
    if "active" in asked:
        rooms = activity.get(uid) or Counter()
        names = _rooms_of(tags)
        if sum(n for room, n in rooms.items() if any(name in room for name in names)) >= ACTIVE_MIN:
            real.add("active")
    return real


def _dept_ok(key: str, tags) -> bool:
    """部局の案: 候補の部局・その部・その課、か役員会。"""
    if key not in DEPARTMENTS:
        return False
    if key == "yakuin" or key in tags:
        return True
    return any(ALL_DEPARTMENTS.get(t, (None, None))[1] == key or ALL_DEPARTMENTS.get(key, (None, None))[1] == t
               for t in tags)


def parse_raci(raw, roster: list[dict], tags, refs: list[Message], activity: dict[str, Counter],
               explicit_id: str | None, explicit_named: bool = False) -> dict | None:
    """AI の "raci" を照合して、台帳に残す形にする。残るものが無ければ None。

    形: {"v": 1, "R": 項目 | None, "A": [項目], "C": [...], "I": [...]}。項目は
    {"kind": "user", "ref": "discord-…", "name": 名前, "facts": 事実, "basis": [印]} か
    {"kind": "dept", "ref": "kaikei", "name": "会計課", "basis": ["scope"]}。
    explicit_named は、原文に担当の名前があったこと(ID に引けなくても)。そのときは R の案を作らない
    (委員長の決定は「原文に担当名が無いとき」だけ R を推測する)。
    """
    if not isinstance(raw, dict) or not roster:
        return None
    people = {f"P{i}": p for i, p in enumerate(roster, 1)}
    tags = [t for t in tags if t in ALL_DEPARTMENTS]
    # 根拠の資料で発言した人の所属(部局の talk。部局を相談・報告に入れる手がかり)
    authors = {m.author_id for m in refs if m.author_id}
    spoke_depts = {d for p in roster if discord_id(p["id"]) in authors for d in (p.get("departments") or ())}
    used: set[tuple[str, str]] = set()

    def entry(item, role: str) -> dict | None:
        if not isinstance(item, dict) or not isinstance(item.get("who"), str):
            return None
        who = item["who"].strip()
        basis = item.get("basis")
        asked = [b for b in basis if isinstance(b, str)][:8] if isinstance(basis, list) else []
        if _REF.match(who) and who in people:
            person = people[who]
            if explicit_id and discord_id(person["id"]) == explicit_id:
                return None   # 原文で明示された担当は主担当に入る。ほかの役に重ねない
            bases = _verified_bases(person, tags, refs, activity, asked, explicit_id)
            if not bases:
                return None
            key = ("user", person["id"])
            if key in used:
                return None
            used.add(key)
            return {"kind": "user", "ref": person["id"], "name": person["name"][:40],
                    "facts": person_facts(person)[:120], "basis": [b for b in PERSON_BASES if b in bases]}
        if role != "R" and who in DEPARTMENTS:
            bases = []
            if "scope" in asked and _dept_ok(who, tags):
                bases.append("scope")
            if "talk" in asked and who in spoke_depts:
                bases.append("talk")
            key = ("dept", who)
            if not bases or key in used:
                return None
            used.add(key)
            return {"kind": "dept", "ref": who, "name": DEPARTMENTS[who][0], "basis": bases}
        return None

    out: dict = {"v": 1, "R": None, "A": [], "C": [], "I": []}
    if explicit_id is None and not explicit_named:
        out["R"] = entry(raw.get("R"), "R")
    for role in ("A", "C", "I"):
        items = raw.get(role)
        if isinstance(items, dict):
            items = [items]
        for item in (items if isinstance(items, list) else [])[:10]:
            if len(out[role]) >= ROLE_MAX[role]:
                break
            got = entry(item, role)
            if got is not None:
                out[role].append(got)
    if out["R"] is None and not any(out[r] for r in ("A", "C", "I")):
        return None
    return out


# ---------------------------------------------------------------- 起票のときの選び方

def entry_key(role: str, item: dict) -> str:
    """画面と Bot が同じ項目を指す鍵(例 "A:user:discord-123"・"C:dept:kaikei")。"""
    return f"{role}:{item['kind']}:{item['ref']}"


def chosen(suggestion: dict | None, skip) -> tuple[int | None, dict[str, list[tuple[str, int | str]]], list[str]]:
    """起票に入れるもの: (主担当の Discord ID, {accountable: [(kind, ref)], …}, 入れた項目の鍵)。

    skip は画面で外した項目の鍵。知らない鍵は無視する(案に無い人を足す道は無い)。
    """
    if not isinstance(suggestion, dict):
        return None, {}, []
    skip = {s for s in (skip or []) if isinstance(s, str)}
    keys: list[str] = []
    assignee = None
    r = suggestion.get("R")
    if isinstance(r, dict) and r.get("kind") == "user" and entry_key("R", r) not in skip:
        uid = discord_id(r.get("ref") or "")
        if uid:
            assignee = int(uid)
            keys.append(entry_key("R", r))
    raci: dict[str, list[tuple[str, int | str]]] = {}
    for role, field in ROLE_FIELDS.items():
        for item in suggestion.get(role) or []:
            if not isinstance(item, dict) or entry_key(role, item) in skip:
                continue
            if item.get("kind") == "user":
                uid = discord_id(item.get("ref") or "")
                if not uid or (assignee is not None and int(uid) == assignee):
                    continue
                raci.setdefault(field, []).append(("user", int(uid)))
            elif item.get("kind") == "dept" and item.get("ref") in DEPARTMENTS:
                raci.setdefault(field, []).append(("dept", item["ref"]))
            else:
                continue
            keys.append(entry_key(role, item))
    return assignee, raci, keys
