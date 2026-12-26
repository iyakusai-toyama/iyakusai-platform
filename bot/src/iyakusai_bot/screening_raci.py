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

2026-12-27 委員長「もうちょっと詳しく RACI 候補を挙げるように」。第 1 版の案は A が部局だけ・I が役員会だけで、
人の名前がほとんど出なかった。次を足した(案の形は v2。v1 の案も読める):
- 材料: 役職(アプリの「部署の割り振り」)と、すでにあるタスクの担当・承認・相談・報告に入った人(タスクの DB)。
- 根拠の印 post(役職)と task(似たタスクに入っていた。AI がタスクの番号を書き、コードがその人を確かめる)。
- 根拠の中身(details)。コードが確かめた事実を短い文にしたもの(どの発言・どのタスク・何件)。AI の文は出さない。
- ほかの候補(alt)。画面ではチェックを付けずに出す。C・I のうち、所属や歴だけで選ばれた人もここに置く
  (相談・報告に入った人には DM が届くため、弱い根拠の人は人が選んだときだけ入れる)。
"""

from __future__ import annotations

import json
import os
import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .screening_logic import JST, Message, channel_label, normalize, parse_ts, similarity
from .task_domain import ALL_DEPARTMENTS, DEPARTMENTS
from .taskdraft_logic import person_facts, relevance

ROLES = ("R", "A", "C", "I")
ROLE_FIELDS = {"A": "accountable", "C": "consulted", "I": "informed"}
ROLE_MAX = {"R": 1, "A": 1, "C": 3, "I": 5}
ALT_MAX = {"R": 2, "A": 2, "C": 3, "I": 3}      # ほかの候補(チェックを付けずに出す)
# 根拠の印。人に付けるものと、部局に付けるもの(scope)。画面の言葉はアプリが持つ(印のまま渡す)。
# 並びは画面に出す順(その仕事に近い事実が先)。
PERSON_BASES = ("post", "named", "talk", "task", "history", "raci", "active", "dept")
DEPT_BASES = ("scope", "talk")
BASE_WORDS = {
    "dept": "所属がこの部局（部と課の関係を含む）",
    "history": "この部局のタスクの担当をしたことがある",
    "raci": "この部局のタスクで承認・相談・報告に入ったことがある",
    "talk": "この仕事の根拠の発言をした(部局のとき: その部局の人が発言した)",
    "named": "根拠の原文に名前がある",
    "active": "直近 30 日にこの部局の部屋でよく発言している",
    "scope": "この部局の担当範囲の仕事",
    "post": "この部局の長などの役職にある",
    "task": "似たタスクに担当・承認・相談・報告で入っていた",
}
# その仕事に結び付いた根拠。C・I は、これが 1 つも無い人(所属・歴・最近の発言だけの人)を「ほかの候補」に回す。
STRONG_BASES = frozenset({"post", "named", "talk", "task"})
ACTIVITY_DAYS = 30
ACTIVE_MIN = 3            # 「よく発言している」とみなす、その部局の部屋での直近の発言数
ACTIVITY_TOP = 3          # 指示文に出す、1 人あたりの発言の多い部屋
ROSTER_MAX_AGE = timedelta(hours=6)   # 名簿のファイルがこれより古ければ使わない(押した時の名簿だけを使う)
ROSTER_FILE = "run.roster.json"
DETAIL_MAX = 120          # 根拠の中身 1 つの長さ
DETAILS_SHOWN = 3         # 1 人に出す根拠の中身の数(並びは PERSON_BASES の順。所属は facts にも出る)
TASK_TITLE_MAX = 24       # 根拠の中身に出すタスク名の長さ(番号で引ける)
TASKS_CITED = 2           # 1 人の根拠に出す似たタスクの数
TASK_ALIKE = 0.2          # 部局が重ならないタスクを「似ている」とみなす、タイトルの近さ
TASK_LINES_MAX = 60       # 差し戻しの修正で見せる、部局の近いタスクの数
_REF = re.compile(r"P([0-9]{1,3})\Z")
_TASK_REF = re.compile(r"[T#]?([0-9]{1,6})\Z")
_HONORIFIC = r"(?:さん|くん|君|様|先輩|氏|ちゃん|課長|部長|局長|委員長|副委員長)"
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


# ---------------------------------------------------------------- すでにあるタスクに入っている人

FIELD_WORDS = {"accountable": "承認", "consulted": "相談", "informed": "報告"}


@dataclass(frozen=True)
class TaskPeople:
    """すでにあるタスク 1 件と、そこに入っている人(Discord の ID)。タスクの DB から読んだ事実。"""
    number: int
    title: str
    tags: tuple[str, ...] = ()
    lead: str | None = None
    helpers: tuple[str, ...] = ()
    raci: dict[str, tuple[str, ...]] = field(default_factory=dict)   # {accountable: (ID, …), …}

    def part_of(self, uid: str) -> str | None:
        """その人の役(主担当・副担当・承認・相談・報告)。入っていなければ None。"""
        if uid and uid == self.lead:
            return "主担当"
        if uid in self.helpers:
            return "副担当"
        for name, word in FIELD_WORDS.items():
            if uid in self.raci.get(name, ()):
                return word
        return None


def held_counts(tasks: list[TaskPeople], uid: str) -> tuple[Counter, dict[str, Counter]]:
    """その人がこれまでに入ったタスクの数を部局ごとに数える: (担当・副担当, {承認・相談・報告の欄: 数})。"""
    held: Counter = Counter()
    raci: dict[str, Counter] = {name: Counter() for name in FIELD_WORDS}
    for task in tasks:
        if uid == task.lead or uid in task.helpers:
            held.update(task.tags)
        for name in FIELD_WORDS:
            if uid in task.raci.get(name, ()):
                raci[name].update(task.tags)
    return held, raci


def people_note(task: TaskPeople, refs: dict[str, str]) -> str:
    """指示文の「すでにあるタスク」に添える、入っている人の番号(例「主担当 P3・相談 P1 P4」)。名簿の外の人は出さない。"""
    parts = []
    for word, ids in (("主担当", (task.lead,) if task.lead else ()), ("副担当", task.helpers),
                      *((word, task.raci.get(name, ())) for name, word in FIELD_WORDS.items())):
        known = [refs[uid] for uid in ids if uid in refs]
        if known:
            parts.append(f"{word} {' '.join(known)}")
    return "・".join(parts)


def person_refs(roster: list[dict]) -> dict[str, str]:
    """{Discord の ID: "P3"}。指示文と照合で同じ番号を使う。"""
    return {discord_id(p["id"]) or "": f"P{i}" for i, p in enumerate(roster, 1)}


def task_lines(tasks: list[TaskPeople], roster: list[dict], tags) -> str:
    """差し戻しの修正の指示文に足す、部局の重なるタスクの一覧(新しい順。人が入っているものだけ)。"""
    refs = person_refs(roster)
    wanted = {t for t in tags if t in ALL_DEPARTMENTS}
    lines = []
    for task in sorted(tasks, key=lambda x: -x.number):
        note = people_note(task, refs)
        if note and wanted & set(task.tags):
            lines.append(f"- T{task.number} [{_labels(task.tags)}] {task.title}（{note}）")
            if len(lines) >= TASK_LINES_MAX:
                break
    return "\n".join(lines)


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

def _counts(counter: Counter, top: int = 5) -> str:
    return "・".join(f"{ALL_DEPARTMENTS[k][0]} {n}" for k, n in counter.most_common(top) if k in ALL_DEPARTMENTS)


def _posts(person: dict) -> list[dict]:
    """その人の役職({"name": "会計課長", "department": "kaikei" か None})。古いアプリの名簿には無い。"""
    return [p for p in person.get("posts") or () if isinstance(p, dict) and isinstance(p.get("name"), str)]


def prompt_block(roster: list[dict], activity: dict[str, Counter], batch: list[Message],
                 tasks: list[TaskPeople] | None = None, known: str = "") -> str:
    """指示文に足す「委員の名簿」と「RACI の案の書き方」。名簿が空なら空文字(案を作らない)。

    tasks は、すでにあるタスクに入っている人(タスクの DB)。無ければ名簿の歴(部局だけ)を使う。
    known は、すでにあるタスクの一覧を別に見せるとき(差し戻しの修正)の行。
    """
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
        posts = _posts(p)
        if posts:
            line += f"｜役職: {'・'.join(x['name'] for x in posts)}"
        held, counted = held_counts(tasks or [], uid)
        if held:
            line += f"｜担当したタスクの数: {_counts(held)}"
        elif p.get("history"):
            line += f"｜担当したことのある部局: {_labels(p['history'])}"
        raci = p.get("raciHistory") or {}
        for name, word in FIELD_WORDS.items():
            if counted[name]:
                line += f"｜{word}に入ったタスクの数: {_counts(counted[name])}"
            elif raci.get(name):
                line += f"｜{word}に入ったことのある部局: {_labels(raci[name])}"
        rooms = activity.get(uid)
        if rooms:
            top = "・".join(f"{room} {n}" for room, n in rooms.most_common(ACTIVITY_TOP))
            line += f"｜直近 {ACTIVITY_DAYS} 日の発言: {top}"
        if spoke.get(uid):
            line += f"｜今回の資料での発言: {', '.join(spoke[uid][:8])}"
        lines.append(line + "）")
    people = "\n".join(lines)
    listed = f"""
【部局の近いタスク】(T はタスクの番号。括弧の中は、そのタスクに入っている人)
{known}
""" if known else ""
    return f"""
【委員の名簿】(RACI の案に使ってよい人。番号 P で指す。括弧の中はコードが数えた事実)
{people}
{listed}
【RACI の案】(各候補に "raci" を付ける。委員が画面で根拠を見て、要らない人を外してから入れる。だから遠慮して空にせず、印で裏の取れる人を名前で挙げる)
- 上の「すでにあるタスク」に入っている人は参考にする。似た仕事を実際に担当した人(主担当・副担当)は強い手がかり。承認・相談・報告は、まとめて割り振った値が多いので、それだけを理由に選ばない。
- R(主担当・実行する人)は合う順に 3 人まで。1 人目が案で、2 人目からは代わりの候補になる。
- A(承認する人か部局)は合う順に 3 つまで。1 つ目が案。その仕事を決める立場の人を、できるだけ**人で**書く: その部局の長(役職のある人)、長がいない課ならその部の部長、部をまたぐ仕事や役員会の仕事なら委員長・副委員長。人が決められないときだけ部局を書く。その部局そのものは 2 つ目以降に添えてよい。
- C(進める前に相談する相手)は合う順に 6 つまで: 似たタスクに入っていた人、根拠でその話をしている人、前提やお金・場所・相手先を握っている別の部局の人。
- I(終わったら知らせる相手)は合う順に 6 つまで: 頼んだ人、結果を使う・待っている部局、その仕事の部局。役員会(yakuin)は、役員会が決める・待っている仕事のときだけにし、習慣で入れない。
- C と I の sure は、入れたほうがよい相手なら true、入れるかどうか人に選んでもらいたい相手なら false。false の人は画面でチェックを外して「ほかの候補」に出すので、迷う相手は捨てずに false で挙げる。まったく関係の無い人は挙げない。
- C は、部局の名前だけで済ませず、その部局で実際に動いている人を名前で挙げる。I は部局ごと知らせれば足りることが多いので、部局を先に考え、個人に知らせたいときだけ人を書く。
- who には名簿の番号("P3")か部局のキー("kaikei")を書く。名簿に無い人は書かない。部局は A・C・I にだけ書ける。
- basis には、その人・部局を選んだ根拠を次の印から全部選ぶ(文は書かない。人柄や能力の評価をしない):
  post=その部局の長などの役職 / talk=今回の資料で根拠の発言をした(部局のときはその部局の人が発言した) / named=根拠の原文に名前がある / task=似たタスクに入っていた(tasks にその番号を書く) / history=その部局の担当歴 / raci=その部局で承認・相談・報告に入った歴 / dept=所属がその部局 / active=直近にその部局の部屋でよく発言 / scope=(部局のとき)その部局の担当範囲
- tasks には、中身の似たすでにあるタスクの番号を書く(例 ["T12"]。その人が入っているものだけ。無ければ [])。
- R は、原文で担当が明示されていれば [](明示の担当が先)。明示が無いときは、やり取り・似たタスクの経験・役職・所属・持ちの少なさから選ぶ。
- 同じ人・部局を 2 つの役に入れない。R の 1 人目を A・C・I に入れない。
- 形: "raci": {{"R": [{{"who": "P3", "basis": ["dept", "task"], "tasks": ["T12"]}}, {{"who": "P8", "basis": ["dept"], "tasks": []}}], "A": [{{"who": "P1", "basis": ["post"], "tasks": []}}, {{"who": "kaikei", "basis": ["scope"], "tasks": []}}], "C": [{{"who": "P5", "basis": ["talk"], "tasks": [], "sure": true}}], "I": [{{"who": "kikaku", "basis": ["scope"], "tasks": [], "sure": false}}]}}
- 下の出力の形の各候補に、この "raci" を足す(名簿があるときだけ)。
"""


# ---------------------------------------------------------------- 出力の照合

def _top(key: str) -> str:
    """その部局の部(部ならそれ自身)。"""
    return ALL_DEPARTMENTS.get(key, (None, None))[1] or key


def _near(key: str | None, tags) -> bool:
    """部局が候補の部局そのもの・その部・その課か。"""
    return key in tags or any(ALL_DEPARTMENTS.get(t, (None, None))[1] == key
                              or ALL_DEPARTMENTS.get(key, (None, None))[1] == t for t in tags)


def _posts_for(person: dict, tags) -> list[str]:
    """この仕事に関係する役職の名前。部局を持たない役職(委員長など)は、役員会の仕事か、部をまたぐ仕事のときだけ。"""
    across = "yakuin" in tags or len({_top(t) for t in tags}) > 1
    return [p["name"][:30] for p in _posts(person)
            if (_near(p["department"], tags) if p.get("department") else across)]


def _where(m: Message) -> str:
    return f"{m.source} {m.ts.astimezone(JST):%m/%d %H:%M}" if m.ts else m.source


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _cited(raw_tasks, tasks: dict[int, TaskPeople], uid: str, tags, title: str) -> list[tuple[TaskPeople, str]]:
    """AI が書いた似たタスクのうち、その人が本当に入っていて、部局かタイトルの近いもの。"""
    out: list[tuple[TaskPeople, str]] = []
    for item in (raw_tasks if isinstance(raw_tasks, list) else [])[:8]:
        m = _TASK_REF.match(item.strip()) if isinstance(item, str) else None
        number = int(m.group(1)) if m else item if type(item) is int else None
        task = tasks.get(number) if number is not None else None
        part = task.part_of(uid) if task else None
        if task is None or part is None or any(task is x for x, _ in out):
            continue
        if set(task.tags) & set(tags) or similarity(task.title, title) >= TASK_ALIKE:
            out.append((task, part))
    return out[:TASKS_CITED]


def _short_names(roster: list[dict]) -> dict[str, str]:
    """{名簿の ID: 姓とみなす頭の 2 文字}。原文は「山田さん」のように姓で書くことが多い。名簿の中で 1 人に決まるときだけ。"""
    heads = {p["id"]: normalize(p.get("name") or "")[:2] for p in roster}
    counts = Counter(heads.values())
    return {pid: head for pid, head in heads.items() if len(head) == 2 and counts[head] == 1}


def _is_named(name: str, short: str | None, text: str) -> bool:
    """原文に名前があるか。姓だけのときは、敬称や役職が続くものだけ(地名などと取り違えない)。"""
    text = normalize(text)
    return (len(name) >= 2 and name in text) or bool(short and re.search(re.escape(short) + _HONORIFIC, text))


def _person_evidence(person: dict, tags, refs: list[Message], activity: dict[str, Counter], explicit_id: str | None,
                     tasks: list[TaskPeople], cited: list[tuple[TaskPeople, str]],
                     short: str | None = None) -> dict[str, str]:
    """その人について、コードで裏の取れる根拠({印: 中身の短い文})。AI の文は使わない。"""
    uid = discord_id(person["id"]) or ""
    real: dict[str, str] = {}
    posts = _posts_for(person, tags)
    if posts:
        real["post"] = "・".join(posts[:3])
    name = normalize(person.get("name") or "")
    named = [m for m in refs if _is_named(name, short, m.text)]
    if named:
        real["named"] = f"根拠に名前（{_where(named[0])}）"
    elif explicit_id and explicit_id == uid:
        real["named"] = "根拠に名前"
    said = [m for m in refs if m.author_id and m.author_id == uid]
    if said:
        real["talk"] = f"根拠で発言（{_where(said[0])}{f' ほか {len(said) - 1} 件' if len(said) > 1 else ''}）"
    if cited:
        real["task"] = "似たタスク " + "、".join(
            f"#{task.number}「{_clip(task.title, TASK_TITLE_MAX)}」の{part}" for task, part in cited)
    held, _ = held_counts(tasks, uid)
    near_held = Counter({k: n for k, n in held.items() if k in tags})
    if near_held:
        real["history"] = f"担当したタスク {_counts(near_held, 3)}"
    elif set(person.get("history") or ()) & set(tags):
        real["history"] = f"{_labels(k for k in tags if k in person['history'])}のタスクを担当した"
    # 2 つの部局にまたがるタスクを二重に数えない(部局ごとの数の合計ではなく、タスクの数)
    was = [f"{FIELD_WORDS[name]} {n}" for name in FIELD_WORDS
           if (n := sum(uid in x.raci.get(name, ()) and bool(set(x.tags) & set(tags)) for x in tasks))]
    listed = {k for name in FIELD_WORDS for k in ((person.get("raciHistory") or {}).get(name) or ())} & set(tags)
    if was:
        real["raci"] = f"この部局のタスクで{'・'.join(was)}"
    elif listed:
        real["raci"] = f"{_labels(k for k in tags if k in listed)}のタスクで承認・相談・報告に入った"
    if relevance({"departments": person.get("departments")}, tags) >= 2:
        real["dept"] = f"所属 {_labels(k for k in person.get('departments') or () if _near(k, tags))}"
    rooms = activity.get(uid) or Counter()
    names = _rooms_of(tags)
    spoken = sum(n for room, n in rooms.items() if any(x in room for x in names))
    if spoken >= ACTIVE_MIN:
        real["active"] = f"この部局の部屋で直近 {ACTIVITY_DAYS} 日に {spoken} 回発言"
    return {k: _clip(v, DETAIL_MAX) for k, v in real.items()}


def _dept_ok(key: str, tags) -> bool:
    """部局の案: 候補の部局・その部・その課、か役員会。"""
    if key not in DEPARTMENTS:
        return False
    return key == "yakuin" or _near(key, tags)


def _as_list(value) -> list:
    """AI は 1 つだけのとき配列にしないことがある。10 個より先は読まない。"""
    return value[:10] if isinstance(value, list) else [value] if isinstance(value, dict) else []


def parse_raci(raw, roster: list[dict], tags, refs: list[Message], activity: dict[str, Counter],
               explicit_id: str | None, explicit_named: bool = False, tasks: list[TaskPeople] | None = None,
               title: str = "") -> dict | None:
    """AI の "raci" を照合して、台帳に残す形にする。残るものが無ければ None。

    形: {"v": 2, "R": 項目 | None, "A": [項目], "C": [...], "I": [...], "alt": {"R": [項目], "A": …}}。項目は
    {"kind": "user", "ref": "discord-…", "name": 名前, "facts": 事実, "basis": [印], "details": [中身]} か
    {"kind": "dept", "ref": "kaikei", "name": "会計課", "basis": ["scope"], "details": [中身]}。
    alt は「ほかの候補」(画面ではチェックを付けない)。R・A の 2 人目からと、C・I の上限を超えた人・弱い根拠だけの人。
    explicit_named は、原文に担当の名前があったこと(ID に引けなくても)。そのときは R の案を作らない
    (委員長の決定は「原文に担当名が無いとき」だけ R を推測する)。
    AI が選んだ印が 1 つも裏の取れない人は外す。残った人には、コードが確かめた印を(AI が書かなかったものも)全部付ける。
    """
    if not isinstance(raw, dict) or not roster:
        return None
    people = {f"P{i}": p for i, p in enumerate(roster, 1)}
    tags = [t for t in tags if t in ALL_DEPARTMENTS]
    tasks = tasks or []
    by_number = {x.number: x for x in tasks}
    short_names = _short_names(roster)
    # 根拠の資料で発言した人の所属(部局の talk。部局を相談・報告に入れる手がかり)
    authors = {m.author_id for m in refs if m.author_id}
    spoke_depts = {d for p in roster if discord_id(p["id"]) in authors for d in (p.get("departments") or ())}

    def tied(item: dict, got: dict) -> bool:
        """仕事に結び付いた根拠があるか。似たタスクは、主担当・副担当だったときだけ数える。

        承認・相談・報告の欄は、AI がまとめて割り振った値が多い(2026-12-14 の一括)。それを強い根拠にすると、
        AI の割り振りを AI がなぞって強めることになる。
        """
        if got["kind"] == "dept" or (STRONG_BASES - {"task"}) & set(got["basis"]):
            return True
        uid = discord_id(got["ref"]) or ""
        return any(uid == task.lead or uid in task.helpers
                   for task, _ in _cited(item.get("tasks"), by_number, uid, tags, title))

    def entry(item, role: str) -> dict | None:
        if not isinstance(item, dict) or not isinstance(item.get("who"), str):
            return None
        who = item["who"].strip()
        basis = item.get("basis")
        asked = {b for b in basis[:10] if isinstance(b, str)} if isinstance(basis, list) else set()
        if _REF.match(who) and who in people:
            person = people[who]
            uid = discord_id(person["id"]) or ""
            if explicit_id and uid == explicit_id:
                return None   # 原文で明示された担当は主担当に入る。ほかの役に重ねない
            cited = _cited(item.get("tasks"), by_number, uid, tags, title)
            real = _person_evidence(person, tags, refs, activity, explicit_id, tasks, cited,
                                    short_names.get(person["id"]))
            if not asked & set(real):
                return None
            marks = [b for b in PERSON_BASES if b in real]
            return {"kind": "user", "ref": person["id"], "name": person["name"][:40],
                    "facts": person_facts(person)[:120], "basis": marks,
                    # 所属は facts にも出るので、ほかに根拠の無いときだけ中身にも書く
                    "details": [real[b] for b in marks if b != "dept" or len(marks) == 1][:DETAILS_SHOWN]}
        if role != "R" and who in DEPARTMENTS:
            bases, details = [], []
            if "scope" in asked and _dept_ok(who, tags):
                bases.append("scope")
                details.append("担当範囲")
            if "talk" in asked and who in spoke_depts:
                bases.append("talk")
                details.append("この部局の人が根拠で発言")
            return {"kind": "dept", "ref": who, "name": DEPARTMENTS[who][0], "basis": bases,
                    "details": details} if bases else None
        return None

    def ident(item: dict) -> tuple[str, str]:
        return item["kind"], item["ref"]

    out: dict = {"v": 2, "R": None, "A": [], "C": [], "I": []}
    alt: dict[str, list[dict]] = {role: [] for role in ROLES}
    used: set[tuple[str, str]] = set()          # 案(チェック済み)に入れた人・部局。1 つの役にだけ
    for role in ROLES:
        if role == "R" and (explicit_id is not None or explicit_named):
            continue
        for item in _as_list(raw.get(role)):
            got = entry(item, role)
            if got is None or ident(got) in used or any(ident(got) == ident(x) for x in alt[role]):
                continue
            # C・I は、AI が「入れたほうがよい」とし(sure)、かつ仕事に結び付いた根拠のある人だけをチェック済みにする
            strong = role in ("R", "A") or (item.get("sure") is not False and tied(item, got))
            full = out["R"] is not None if role == "R" else len(out[role]) >= ROLE_MAX[role]
            if strong and not full:
                used.add(ident(got))
                if role == "R":
                    out["R"] = got
                else:
                    out[role].append(got)
            else:
                alt[role].append(got)
    # ほかの候補: 案に入った人は出さない。主担当の代わりだけは、ほかの役の案にいる人でもよい(選ぶと役が替わる)
    seen: set[tuple[str, str]] = set()
    for role in ROLES:
        kept = []
        for item in alt[role]:
            if (role != "R" and (ident(item) in used or ident(item) in seen)) or len(kept) >= ALT_MAX[role]:
                continue
            if role != "R":
                seen.add(ident(item))
            kept.append(item)
        alt[role] = kept
    if any(alt.values()):
        out["alt"] = {role: items for role, items in alt.items() if items}
    if out["R"] is None and not any(out[r] for r in ("A", "C", "I")) and not any(alt.values()):
        return None
    return out


def inherit_raci(stored: dict | None, old_tags, new_tags, explicit_id: str | None, explicit_named: bool) -> dict | None:
    """差し戻しの修正版に、元の候補の案を引き継ぐ(名簿が無く、作り直せないとき)。

    部局が替わったら引き継がない。修正で担当が明示されたら R の案を外し、その人をほかの役からも外す。
    """
    if not isinstance(stored, dict) or not set(old_tags) & set(new_tags):
        return None
    ref = f"discord-{explicit_id}" if explicit_id else None

    def keep(items) -> list[dict]:
        return [x for x in items or [] if isinstance(x, dict) and not (ref and x.get("ref") == ref)]

    named = explicit_named or explicit_id is not None
    out: dict = {"v": stored.get("v", 1), "R": None if named else stored.get("R"),
                 **{role: keep(stored.get(role)) for role in ("A", "C", "I")}}
    alt = stored.get("alt") if isinstance(stored.get("alt"), dict) else {}
    alt = {role: keep(alt.get(role)) for role in ROLES if not (role == "R" and named)}
    if any(alt.values()):
        out["alt"] = {role: items for role, items in alt.items() if items}
    return out if out["R"] or any(out[r] for r in ("A", "C", "I")) or "alt" in out else None


# ---------------------------------------------------------------- 起票のときの選び方

def entry_key(role: str, item: dict) -> str:
    """画面と Bot が同じ項目を指す鍵(例 "A:user:discord-123"・"C:dept:kaikei")。"""
    return f"{role}:{item['kind']}:{item['ref']}"


def _picked(suggestion: dict, pick) -> dict[str, list[dict]]:
    """「ほかの候補」のうち、画面で選ばれたもの。案に無い鍵は無視する。"""
    wanted = {s for s in (pick or []) if isinstance(s, str)}
    alt = suggestion.get("alt") if isinstance(suggestion.get("alt"), dict) else {}
    return {role: [x for x in alt.get(role) or [] if isinstance(x, dict) and entry_key(role, x) in wanted]
            for role in ROLES}


def chosen(suggestion: dict | None, skip, pick=None
           ) -> tuple[int | None, dict[str, list[tuple[str, int | str]]], list[str]]:
    """起票に入れるもの: (主担当の Discord ID, {accountable: [(kind, ref)], …}, 入れた項目の鍵)。

    skip は画面で外した項目の鍵、pick は「ほかの候補」から選んだ項目の鍵。知らない鍵は無視する(案に無い人を
    足す道は無い)。主担当と承認は 1 つだけなので、選んだものがあればそれを先に取る。同じ人・部局は 1 つの役にだけ。
    """
    if not isinstance(suggestion, dict):
        return None, {}, []
    skip = {s for s in (skip or []) if isinstance(s, str)}
    picked = _picked(suggestion, pick)
    keys: list[str] = []
    assignee = None
    used: set[tuple[str, int | str]] = set()
    for r in [*picked["R"], suggestion.get("R")]:
        if not isinstance(r, dict) or r.get("kind") != "user" or entry_key("R", r) in skip:
            continue
        uid = discord_id(r.get("ref") or "")
        if uid:
            assignee = int(uid)
            used.add(("user", assignee))
            keys.append(entry_key("R", r))
            break
    raci: dict[str, list[tuple[str, int | str]]] = {}
    for role, name in ROLE_FIELDS.items():
        kept = [x for x in suggestion.get(role) or [] if isinstance(x, dict) and entry_key(role, x) not in skip]
        for item in [*picked["A"], *kept] if role == "A" else [*kept, *picked[role]]:
            if role == "A" and raci.get(name):
                break
            if item.get("kind") == "user":
                uid = discord_id(item.get("ref") or "")
                who = ("user", int(uid)) if uid else None
            else:
                who = ("dept", item["ref"]) if item.get("kind") == "dept" and item.get("ref") in DEPARTMENTS else None
            if who is None or who in used:
                continue
            used.add(who)
            raci.setdefault(name, []).append(who)
            keys.append(entry_key(role, item))
    return assignee, raci, keys
