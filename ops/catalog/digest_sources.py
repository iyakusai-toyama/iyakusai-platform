"""digest の材料。バックアップにある原文（Discord・LINE・メール）から、まだ digest に書いていない分を取り出す。"""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable
import contextlib
import dataclasses
import datetime as dt
import json
import re

from backup_source import BackupSource
from summary_format import mask

DISCORD, LINE, MAIL = "discord", "line", "mail"
SMALL_THREADS, SMALL_CHANNELS = "discord/digest/スレッド_小規模まとめ.md", "discord/digest/小規模チャンネル.md"
_THREAD = "__スレッド_"
_ARCHIVED = re.compile(r"[(（][^()（）]*archive[^()（）]*[)）]$")
_DISCORD_EPOCH_MS = 1_420_070_400_000
# 流れをつかむために付ける、前の回までに読んだ投稿の数と古さ。
_CONTEXT_POSTS, _CONTEXT_AGE = 12, dt.timedelta(days=4)
_EDITS, _EDIT_AGE = 10, dt.timedelta(days=60)
# 返信のメールの、元のメールが始まる所。
_QUOTED = re.compile(r"\n(?:>|-{2,}\s*(?:Original|元の)|On .{8,120}wrote:|20\d\d[年/-]\d{1,2}[月/-]\d{1,2}日?.{0,80}[:：]\s*\n)")
_ADVERT = re.compile(r"配信停止|配信の停止|メール配信|unsubscribe", re.IGNORECASE)
_TAB = re.compile(r"^=+ タブ: (.*?) =+$", re.MULTILINE)
_DAY = re.compile(r"(?<!\d)(20\d\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)")
_LINK = re.compile(r"https?://([^/\s<>()「」、。]+)[^\s<>「」、。]*")


@dataclasses.dataclass
class Post:
    key: int
    when: dt.datetime
    who: str
    text: str
    ref: str
    # 委員会の外の人が書いたもの（メール）
    outside: bool = False


@dataclasses.dataclass
class Unit:
    """digest に書く単位。ふつうは 1 つの原文が 1 つの頁になり、小さなスレッドは同じ頁を分け合う。"""

    name: str
    kind: str
    title: str
    page: str
    posts: list[Post]
    context: list[Post] = dataclasses.field(default_factory=list)
    # 前の回までに読んだ投稿のうち、そのあと編集されたもの
    edited: list[Post] = dataclasses.field(default_factory=list)
    # 未完了の続きを探す頁。月で頁が変わるメールは、前の月も見る。
    open_pages: list[str] = dataclasses.field(default_factory=list)
    shares_page: bool = False
    new_page: bool = False
    # メールだけ：読んだメールの ID と日時
    mail_ids: dict[str, str] = dataclasses.field(default_factory=dict)

    @property
    def mark(self) -> int:
        return max(post.key for post in self.posts)

    @property
    def first(self) -> dt.datetime:
        return min(post.when for post in self.posts)

    @property
    def last(self) -> dt.datetime:
        return max(post.when for post in self.posts)


def json_lines(text: str | None) -> tuple[list[dict], int]:
    """1 行 1 件の JSON と、読めなかった行の数。本文に行の区切りに見える文字が混じるので、splitlines は使わない。"""
    rows, broken = [], 0
    for line in (text or "").split("\n"):
        if line.strip():
            try:
                rows.append(json.loads(line))
            except ValueError:
                broken += 1
    return rows, broken


def snowflake(when: dt.datetime) -> int:
    """その時刻より前の Discord の投稿の ID の上限。"""
    return int(when.timestamp() * 1000 - _DISCORD_EPOCH_MS) << 22


def parse_time(value: str) -> dt.datetime:
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))


def shorten_links(text: str) -> str:
    return _LINK.sub(lambda found: f"[リンク: {found[1]}]", text)


class Names:
    """投稿者とメンションを、委員会での呼び名にする。"""

    def __init__(self, source: BackupSource) -> None:
        def table(path: str) -> dict:
            return json.loads(source.catalog_text(path) or "{}")

        authors = table("discord/raw/_authors.json")
        self._people = {key: _joined(person["nick"]) for key, person in authors.get("people", {}).items()}
        self._aliases = {key: _joined(nick) for key, nick in authors.get("aliases", {}).items()}
        self._roles = table("discord/raw/_roles.json").get("roles", {})
        self._line = {key: person.get("nick") for key, person in table("line/raw/_oa_contacts.json").get("contacts", {}).items()}
        members = [member for group in table("line/raw/_members.json").get("groups", {}).values()
                   for member in group.get("members", {}).values() if isinstance(member, dict)]
        self.known = {name for name in [*self._people.values(), *self._aliases.values(),
                                        *(_joined(str(member.get("nick") or "")) for member in members)] if len(name) >= 3}

    def discord(self, message: dict) -> str:
        return self._people.get(str(message.get("author_id"))) or self._aliases.get(message["author"]) or message["author"]

    def line(self, message: dict) -> str:
        name = message.get("nick") or self._line.get(str(message.get("user_id"))) or message.get("author") or "不明"
        return f"{_joined(name)}（{message['campus']}）" if message.get("campus") else _joined(name)

    def fill_mentions(self, text: str, channels: dict[str, str]) -> str:
        text = re.sub(r"<@!?(\d+)>", lambda found: "@" + self._people.get(found[1], found[1]), text)
        text = re.sub(r"<@&(\d+)>", lambda found: "@" + self._roles.get(found[1], found[1]), text)
        text = re.sub(r"<#(\d+)>", lambda found: "#" + channels.get(found[1], found[1]), text)
        return re.sub(r"<a?(:\w+:)\d+>", r"\1", text)


def _joined(name: str) -> str:
    """空白と、うしろに付けた読みがなを落とす。"""
    return re.sub(r"\s+|[(（][^()（）]*[)）]$", "", name)


class Collector:
    """印（前の回に読み終えた所）より後の原文を、digest の単位に分ける。"""

    def __init__(self, source: BackupSource, names: Names, rules: dict, zone: dt.tzinfo) -> None:
        self._source, self._names, self._rules, self._zone = source, names, rules, zone
        # 読めなかった材料。そこだけ飛ばして、ほかは進める
        self.problems: list[str] = []

    @contextlib.contextmanager
    def _skipping(self, path: str):
        try:
            yield
        except (KeyError, TypeError, ValueError, AttributeError) as error:
            self.problems.append(f"{path} を読めなかった（{type(error).__name__}: {error}）")

    def _rows(self, path: str) -> list[dict]:
        rows, broken = json_lines(self._source.catalog_text(path))
        if broken:
            self.problems.append(f"{path} に読めない行が {broken} 行ある")
        return rows

    def _post(self, key: int, when: dt.datetime, who: str, text: str, tail: str = "") -> Post:
        local = when.astimezone(self._zone)
        return Post(key, local, who, mask(shorten_links(text), self._rules).strip(), f"{local.month}/{local.day} {local:%H:%M} {who}{tail}")

    def discord(self, mark_of: Callable[[str], int], read_at: Callable[[str], dt.datetime]) -> list[Unit]:
        """mark_of は単位ごとの読み終えた所、read_at は単位ごとの前に読んだ時刻（そのあとの編集を拾う）。"""
        paths = {path: path.removeprefix("discord/raw/")[:-6].rpartition("__")
                 for path in self._source.catalog if path.startswith("discord/raw/") and path.endswith(".jsonl") and "__" in path}
        channels = {channel_id: stem.split(_THREAD)[-1] for stem, _, channel_id in paths.values()}
        units = []
        for path, (stem, _, _) in sorted(paths.items()):
            if stem.startswith(tuple(self._rules.get("skip_channels", ["bottest"]))):
                continue
            with self._skipping(path):
                messages = [message for message in self._rows(path) if not message.get("bot")]
                unit = self._discord_unit(stem, messages, mark_of(f"{DISCORD}:{stem}"), read_at(f"{DISCORD}:{stem}"), channels)
                if unit:
                    units.append(unit)
        return units

    def _discord_unit(self, stem: str, messages: list[dict], mark: int, last_run: dt.datetime, channels: dict[str, str]) -> Unit | None:
        parent, _, thread = stem.partition(_THREAD)
        written = {message["id"]: message for message in messages}
        posts = [self._discord_post(message, written, channels) for message in messages]
        fresh = [post for post in posts if post.key > mark and post.text]
        edited = [self._discord_post(message, written, channels, "（前に読んだ投稿が、あとで編集された）") for message in messages
                  if int(message["id"]) <= mark and message.get("edited_ts") and parse_time(message["edited_ts"]) > last_run
                  and last_run - parse_time(message["ts"]) < _EDIT_AGE][-_EDITS:]
        if not fresh:
            # 新しい投稿が無くても、書き直された投稿があれば読む
            fresh, edited = [post for post in edited if post.text], []
        if not fresh:
            return None
        name = _ARCHIVED.sub("", thread or parent)
        own = f"discord/digest/{'スレッド_' if thread else ''}{name}.md"
        if own in self._source.catalog:
            unit = Unit(f"{DISCORD}:{stem}", DISCORD, f"スレッド「{name}」" if thread else f"#{name}", own, fresh)
        elif len(messages) >= self._rules.get("own_page_threads" if thread else "own_page_channels", 30 if thread else 15):
            return Unit(f"{DISCORD}:{stem}", DISCORD, f"スレッド「{name}」（#{parent}）" if thread else f"#{name}", own,
                        [post for post in posts if post.text], new_page=True)
        else:
            unit = Unit(f"{DISCORD}:{stem}", DISCORD, f"{name}〔{parent}〕" if thread else f"#{name}",
                        SMALL_THREADS if thread else SMALL_CHANNELS, fresh, shares_page=True)
        earlier = [post for post in posts if post.key <= mark and post.text]
        unit.context = [post for post in earlier[-_CONTEXT_POSTS:] if fresh[0].when - post.when <= _CONTEXT_AGE]
        unit.edited = edited
        unit.open_pages = [unit.page]
        return unit

    def _discord_post(self, message: dict, written: dict[str, dict], channels: dict[str, str], note: str = "") -> Post:
        text = self._names.fill_mentions(message.get("content") or "", channels)
        extra = "".join(f" [添付: {name}]" for name in message.get("attachments") or [] if isinstance(name, str))
        if message.get("poll"):
            extra += f" [投票: {json.dumps(message['poll'], ensure_ascii=False)[:300]}]"
        if text or extra:
            extra += "".join(f" [{item['name']}{item['count']}]" for item in message.get("reactions") or [] if item.get("name"))
            parent = written.get(str(message.get("reply_to")))
            if parent:
                quoted = self._names.fill_mentions(parent.get("content") or "", channels).replace("\n", " ")[:60]
                extra += f" [返信先: {self._names.discord(parent)}「{quoted}」]"
            if message.get("deleted_at"):
                note += "（投稿者があとで削除）"
        else:
            note = ""
        return self._post(int(message["id"]), parse_time(message["ts"]), self._names.discord(message), note + text + extra)

    def line(self, mark_of: Callable[[str], int], start: dt.datetime) -> list[Unit]:
        units = []
        for group in self._rules.get("line_groups", []):
            path = f"line/raw/{group}.jsonl"
            with self._skipping(path):
                rows = [(int(row["id"].rpartition("#")[2]), row) for row in self._rows(path)]
                mark = mark_of(f"{LINE}:{group}") or max((key for key, row in rows if parse_time(row["ts"]) <= start), default=0)
                posts = [self._post(key, parse_time(row["ts"]), self._names.line(row), row.get("content") or "")
                         for key, row in rows if row.get("kind") not in ("system", "unparsed")]
                fresh = [post for post in posts if post.key > mark and post.text]
                if fresh:
                    page = f"line/digest/{group}.md"
                    units.append(Unit(f"{LINE}:{group}", LINE, f"LINE「{group}」", page, fresh,
                                      [post for post in posts if post.key <= mark and post.text][-_CONTEXT_POSTS:], open_pages=[page]))
        return units

    def mail(self, seen: set[str], start: dt.datetime) -> list[Unit]:
        """まだ書いていないメール。あとから届く古い日付のものもあるので、印は日時でなく ID の集まりで持つ。"""
        rows: dict[str, dict] = {}
        for path in sorted(self._source.catalog):
            month = re.fullmatch(r"mail/raw/mail_(20\d\d-\d\d)\.jsonl", path)
            if month and month[1] >= f"{start.astimezone(self._zone) - dt.timedelta(days=3):%Y-%m}":
                found = self._rows(path)
                whole = {row["id"]: row for row in found if all(row.get(key) for key in ("id", "date", "from", "threadId"))}
                if len(whole) < len({row.get("id") for row in found}):
                    self.problems.append(f"{path} に、差出人か日時の無いメールがある（読んでいない）")
                rows.update(whole)
        fresh = {key: row for key, row in rows.items() if parse_time(row["date"]) > start and key not in seen}
        threads: dict[str, list[dict]] = defaultdict(list)
        for row in sorted(fresh.values(), key=lambda row: parse_time(row["date"])):
            threads[row["threadId"]].append(row)
        months: dict[str, list[dict]] = defaultdict(list)
        for row in (row for thread in threads.values() for row in thread):
            months[f"{parse_time(row['date']).astimezone(self._zone):%Y-%m}"].append(row)
        units = []
        for month, found in sorted(months.items()):
            page = f"mail/digest/月次_{month}.md"
            before = dt.date.fromisoformat(month + "-01") - dt.timedelta(days=1)
            units.append(Unit(f"{MAIL}:{month}", MAIL, f"委員会メール {month}", page, [self._mail_post(row) for row in found],
                              open_pages=[page, f"mail/digest/月次_{before:%Y-%m}.md"], new_page=page not in self._source.catalog,
                              mail_ids={row["id"]: row["date"] for row in found}))
        return units

    def minutes(self, since: dt.date) -> list[Post]:
        """since からあとの会議の議事録。1 つの文書に会議ごとのタブがあるものは、そのタブだけ。"""
        found = []
        for path in sorted(self._source.catalog):
            if not (path.startswith("fulltext/text/") and "/議事録/" in path) or "【AI】" in path or ".gdoc__" in path:
                continue
            if self._source.catalog[path].modified.date() < since:
                continue
            name = re.sub(r"\.txt$|\.\w+(?=\.txt$)", "", path.rpartition("/")[2])
            parts = _TAB.split(self._source.catalog_text(path) or "")
            meetings = list(zip(parts[1::2], parts[2::2], strict=True)) or [(name, parts[0])]
            for title, body in meetings:
                # タブの名前は打ち間違いがあるので、だめなら本文の題を見る
                day = _DAY.search(title) or _DAY.search(body[:200])
                if not day:
                    continue
                with self._skipping(path):
                    when = dt.datetime(*map(int, day.groups()), tzinfo=self._zone)
                    if when.date() >= since:
                        ref = f"{when.month}/{when.day} の議事録（{name.split('.')[0]}）"
                        text = re.sub(r"\n\s*", "\n", mask(shorten_links(body), self._rules)).strip()
                        found.append(Post(0, when, "議事録", text[:self._rules.get("max_minutes_chars", 20000)], ref))
        return found

    def _mail_post(self, row: dict) -> Post:
        body = row.get("body") or ""
        if not re.match(r"\s*(?:Fwd?|転送)[:：]", row.get("subject") or "", re.IGNORECASE):
            body = _QUOTED.split("\n" + body, maxsplit=1)[0]
        body = re.sub(r"[ \t　]*\n\s*", "\n", shorten_links(body)).strip()
        ours = any(domain in row["from"] for domain in self._rules.get("keep_mail_domains", []))
        limit = 300 if _ADVERT.search(row.get("body") or "") and not ours else self._rules.get("max_mail_chars", 3000)
        body = body if len(body) <= limit else body[:limit] + "…(以下略)"
        sender = re.sub(r'["\s]*<.*', "", row["from"]).strip('" ') or row["from"]
        to = "、".join(re.sub(r'["\s]*<.*', "", one).strip('" ') for one in (row.get("to") or "").split(",")[:4])
        when = parse_time(row["date"])
        post = self._post(int(when.timestamp()), when, mask(sender, self._rules), f"件名: {row.get('subject') or '（無し）'}\n宛先: {to}\n{body}")
        post.ref = f"{post.when.month}/{post.when.day} {post.who}・raw参照: id {row['id']}"
        post.outside = not ours
        return post
