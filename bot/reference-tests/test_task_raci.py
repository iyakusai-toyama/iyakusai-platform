# -*- coding: utf-8 -*-
"""RACI(承認・相談・報告、2026-12-14)の /todo 保存と知らせの送り待ちのテスト。合成データのみ。

一時ディレクトリの置き場は test_task_tags.py と同じ(SCREENING_TEST_DIR、既定 ~/.iyakusai/task-screening/test-tmp)。
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from iyakusai_bot import task_domain as D  # noqa: E402
from iyakusai_bot import task_store as S  # noqa: E402

G, CH, USER = 9001, 9101, 9201
A, B, C, E = 9301, 9302, 9303, 9304  # 委員(合成)

OLD_INSERT = (f"INSERT INTO tasks(guild_id, channel_id, {S._TASK_COLUMNS}) "
              "VALUES (?,?,?,?,'',?,NULL,'todo','','','','',1,?,1,?,1)")


def tmpdir() -> Path:
    base = Path(os.environ.get("SCREENING_TEST_DIR", Path.home() / ".iyakusai/task-screening/test-tmp"))
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(dir=base))


class Clock:
    def __init__(self):
        self.now = datetime(2026, 12, 14, 3, 0, tzinfo=timezone.utc)

    def __call__(self):
        return self.now


class _StoreCase(unittest.TestCase):
    def setUp(self):
        self.dir = tmpdir()
        self.clock = Clock()
        self.store = S.TaskStore.open(self.dir, clock=self.clock)
        self.scope = D.Scope(G, CH)
        self.n = 0

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def actor(self, user=USER):
        self.n += 1
        return D.Actor(user, f"raci-op-{self.n:04d}", "web")

    def create(self, title="仕事", raci=None, **kwargs):
        return self.store.create(self.actor(), self.scope, title=title, tags=["kikaku"], raci=raci, **kwargs).view.task

    def update(self, number, version, changes, user=USER):
        return self.store.update(self.actor(user), self.scope, number, version, changes, confirmed=True).view.task

    def notices(self):
        con = sqlite3.connect(self.store.db_path)
        rows = con.execute("SELECT user_id, event, role, actor_id, state FROM task_notices ORDER BY id").fetchall()
        con.close()
        return rows

    def assert_code(self, code, fn):
        with self.assertRaises(D.TaskError) as caught:
            fn()
        self.assertEqual(caught.exception.code, code)
        return caught.exception


class CleanTests(unittest.TestCase):
    def test_entries_are_people_and_departments_in_order(self):
        self.assertEqual(D.clean_raci("consulted", []), ())
        self.assertEqual(D.clean_raci("consulted", [("user", B), ("dept", "kaikei"), ("user", B), ("dept", "会計課")]),
                         (("user", B), ("dept", "kaikei")))                             # 名前でも受け、同じものは 1 つに
        self.assertEqual(D.clean_raci("accountable", [["dept", "yakuin"]]), (("dept", "yakuin"),))

    def test_bad_entries_and_limits(self):
        for bad in (None, "u:1", [("user", 0)], [("user", True)], [("user", "9301")], [("dept", "nowhere")],
                    [("team", 1)], [("user",)], [1]):
            with self.assertRaises(D.TaskError):
                D.clean_raci("informed", bad)
        with self.assertRaises(D.TaskError) as caught:
            D.clean_raci("accountable", [("user", A), ("dept", "yakuin")])
        self.assertIn("承認は 1 つ（人か部署）だけです", caught.exception.details)
        D.clean_raci("consulted", [("user", 100 + i) for i in range(D.RACI_MAX["consulted"])])
        with self.assertRaises(D.TaskError):
            D.clean_raci("consulted", [("user", 100 + i) for i in range(D.RACI_MAX["consulted"] + 1)])

    def test_history_value_round_trips(self):
        entries = (("user", A), ("dept", "kaikei"))
        self.assertEqual(D.format_raci(entries), f"u:{A},d:kaikei")
        self.assertEqual(D.parse_raci(D.format_raci(entries)), entries)
        self.assertIsNone(D.format_raci(()))
        self.assertEqual(D.parse_raci("u:x,d:,junk"), ())

    def test_labels(self):
        self.assertEqual(D.FIELD_LABELS["accountable"], "承認（A）")
        self.assertEqual(D.FIELD_LABELS["consulted"], "相談（C）")
        self.assertEqual(D.FIELD_LABELS["informed"], "報告（I）")


class RaciStoreTests(_StoreCase):
    def test_create_with_raci_and_read_back(self):
        task = self.create(raci={"accountable": [("dept", "yakuin")],
                                 "consulted": [("user", C), ("dept", "kaikei")], "informed": [("user", E)]},
                           assignee_id=A)
        self.assertEqual(task.accountable, (("dept", "yakuin"),))
        got = self.store.get_task(self.scope, 1).task
        self.assertEqual((got.accountable, got.consulted, got.informed),
                         ((("dept", "yakuin"),), (("user", C), ("dept", "kaikei")), (("user", E),)))
        self.assertEqual(self.store.list_tasks(D.Scope(G))[0].task.consulted, (("user", C), ("dept", "kaikei")))
        entries, _ = self.store.history(self.scope, 1)
        changes = {c.field: c.after for c in entries[0].changes}
        self.assertEqual(changes["accountable"], "d:yakuin")
        self.assertEqual(changes["consulted"], f"u:{C},d:kaikei")

    def test_create_without_raci_keeps_the_old_fingerprint(self):
        payload = {"title": "仕事", "description": "", "assignee_id": A, "deadline": None,
                   "requirements": {f: "" for f in D.REQUIREMENT_FIELDS}, "tags": ["kikaku"]}
        self.store.create(D.Actor(USER, "same-op-0001", "web"), self.scope, title="仕事", tags=["kikaku"], assignee_id=A,
                          raci={"consulted": []})
        con = sqlite3.connect(self.store.db_path)
        stored = con.execute("SELECT fingerprint FROM operations").fetchone()[0]
        con.close()
        self.assertEqual(stored, D.fingerprint("create-task", None, payload, self.scope))

    def test_create_refuses_unknown_roles(self):
        for bad in ({"responsible": []}, ["accountable"]):
            with self.assertRaises(D.TaskError):
                self.create(raci=bad)

    def test_update_records_and_writes_only_changed_roles(self):
        self.create(raci={"consulted": [("user", C)]})
        task = self.update(1, 1, {"accountable": [("user", A)], "consulted": [("user", C)]})
        self.assertEqual((task.accountable, task.consulted), ((("user", A),), (("user", C),)))
        entries, _ = self.store.history(self.scope, 1)
        self.assertEqual([c.as_dict() for c in entries[0].changes],
                         [{"field": "accountable", "before": None, "after": f"u:{A}"}])  # 変わらない役は記録しない
        task = self.update(1, 2, {"consulted": []})
        self.assertEqual(task.consulted, ())
        self.assertEqual(self.store.get_task(self.scope, 1).task.consulted, ())
        self.assert_code("NO_CHANGE", lambda: self.update(1, 3, {"consulted": []}))

    def test_the_main_assignee_may_also_approve(self):
        task = self.create(assignee_id=A, raci={"accountable": [("user", A)]})          # A/R の兼任は許す
        self.assertEqual((task.assignee_id, task.accountable), (A, (("user", A),)))
        self.assertTrue(task.is_assigned_to(A))
        self.assertFalse(self.store.get_task(self.scope, 1).task.is_assigned_to(C))

    def test_retired_department_keys_stay_editable(self):
        D.RETIRED_DEPARTMENTS["old"] = ("旧部", None)
        D.ALL_DEPARTMENTS["old"] = ("旧部", None)
        try:
            self.assertEqual(D.clean_raci("informed", [("dept", "old")]), (("dept", "old"),))
            with self.assertRaises(D.TaskError):                                         # 名前では引かない
                D.clean_raci("informed", [("dept", "旧部")])
        finally:
            del D.RETIRED_DEPARTMENTS["old"]
            del D.ALL_DEPARTMENTS["old"]


class NoticeTests(_StoreCase):
    def test_people_added_get_a_notice_but_not_the_actor_or_departments(self):
        self.create(raci={"accountable": [("user", A)], "consulted": [("user", USER), ("dept", "kaikei")],
                          "informed": [("user", E)]})
        self.assertEqual(self.notices(), [(A, "added", "accountable", USER, "pending"),
                                          (E, "added", "informed", USER, "pending")])
        self.update(1, 1, {"consulted": [("user", USER), ("dept", "kaikei"), ("user", C)], "informed": [("user", E)]})
        self.assertEqual(self.notices()[2:], [(C, "added", "consulted", USER, "pending")])  # 新しく入った人だけ

    def test_done_tells_the_informed_people_once(self):
        self.create(raci={"informed": [("user", E), ("dept", "koho")]})
        self.update(1, 1, {"informed": [("user", E), ("user", B), ("dept", "koho")], "status": "done"}, user=A)
        # E は入った知らせ(作成時)と完了の知らせ。B は同じ変更で入ったので完了の知らせだけ。
        self.assertEqual(self.notices(), [(E, "added", "informed", USER, "pending"),
                                          (E, "done", "informed", A, "pending"),
                                          (B, "done", "informed", A, "pending")])

    def test_done_by_an_informed_person_skips_them(self):
        self.create(raci={"informed": [("user", E), ("user", B)]})
        self.update(1, 1, {"status": "done"}, user=E)
        self.assertEqual([n[:2] for n in self.notices()[2:]], [(B, "done")])

    def test_other_changes_and_reopen_send_nothing(self):
        self.create(raci={"informed": [("user", E)]})
        self.update(1, 1, {"title": "題名を変えた"})
        self.update(1, 2, {"status": "done"})
        self.store.reopen(self.actor(), self.scope, 1, 3, confirmed=True)
        self.update(1, 4, {"status": "in_progress"})
        self.assertEqual([n[1] for n in self.notices()], ["added", "done"])

    def test_replayed_operation_does_not_notify_twice(self):
        actor = D.Actor(USER, "replay-op-0001", "web")
        first = self.store.create(actor, self.scope, title="仕事", tags=["kikaku"], raci={"informed": [("user", E)]})
        again = self.store.create(actor, self.scope, title="仕事", tags=["kikaku"], raci={"informed": [("user", E)]})
        self.assertFalse(first.replayed)
        self.assertTrue(again.replayed)
        self.assertEqual(len(self.notices()), 1)

    def test_pending_finish_and_expire(self):
        self.create(title="承認の仕事", raci={"accountable": [("user", A)], "informed": [("user", E)]})
        pending = self.store.pending_notices()
        self.assertEqual([(n.user_id, n.event, n.role, n.guild_id, n.task.number, n.task.title) for n in pending],
                         [(A, "added", "accountable", G, 1, "承認の仕事"), (E, "added", "informed", G, 1, "承認の仕事")])
        self.assertTrue(self.store.claim_notice(pending[0].id))
        self.assertFalse(self.store.claim_notice(pending[0].id))                       # 2 度は取れない
        for _ in range(S.NOTICE_MAX_ATTEMPTS - 1):
            self.assertTrue(self.store.claim_notice(pending[1].id))
            self.store.release_notice(pending[1].id, "retry")
        self.assertEqual([n.attempts for n in self.store.pending_notices()], [S.NOTICE_MAX_ATTEMPTS - 1])
        self.assertTrue(self.store.claim_notice(pending[1].id))
        self.store.release_notice(pending[1].id, "retry")                              # 上限の回で failed
        self.assertEqual(self.store.pending_notices(), [])
        self.assertEqual([n[4] for n in self.notices()], ["sent", "failed"])
        # 戻せるのは取ったものだけ。送り終えたものは failed にもしない(release_notice の failed は取ったものだけ)
        self.store.release_notice(pending[1].id, "failed")
        self.assertEqual(self.notices()[1][4], "failed")
        for bad in ("maybe", "sent"):
            with self.assertRaises(ValueError):
                self.store.release_notice(pending[0].id, bad)

    def test_release_failed_after_claim(self):
        self.create(raci={"informed": [("user", E)]})
        notice = self.store.pending_notices()[0]
        self.store.claim_notice(notice.id)
        self.store.release_notice(notice.id, "failed")
        self.assertEqual(self.notices()[0][4], "failed")
        self.assertEqual(self.store.pending_notices(), [])

    def test_old_pending_notices_expire_without_being_sent(self):
        self.create(raci={"informed": [("user", E)]})
        self.clock.now += timedelta(seconds=S.NOTICE_MAX_AGE_SEC + 60)
        self.create(title="新しい", raci={"informed": [("user", B)]})
        self.assertEqual([n.user_id for n in self.store.pending_notices()], [B])
        self.assertEqual([n[4] for n in self.notices()], ["expired", "pending"])

    def test_raci_notices_rule(self):
        before = D.Task(number=1, title="t", description="", assignee_id=None, deadline=None, status="todo",
                        requirements={f: "" for f in D.REQUIREMENT_FIELDS}, version=1, created_at="", created_by=1,
                        updated_at="", updated_by=1, informed=(("user", E),))
        after = D.Task(**{**before.__dict__, "status": "done", "accountable": (("user", A),)})
        self.assertEqual(D.raci_notices(before, after, USER), [(A, "added", "accountable"), (E, "done", "informed")])
        self.assertEqual(D.raci_notices(None, before, E), [])


class _Resp:
    def __init__(self, status):
        self.status = status
        self.reason = "synthetic"


class FakeMember:
    def __init__(self, user_id, name, dm="open", bot=False):
        self.id, self.display_name, self.dm, self.bot = user_id, name, dm, bot
        self.sent = []

    async def send(self, text, **kwargs):
        import discord
        if self.dm == "closed":
            raise discord.Forbidden(_Resp(403), "Cannot send messages to this user")
        if self.dm == "error":
            raise discord.HTTPException(_Resp(500), "server error")
        self.sent.append((text, kwargs.get("allowed_mentions")))


class FakeGuild:
    def __init__(self, members, fetch_fails=False):
        self.members = {m.id: m for m in members}
        self.fetch_fails = fetch_fails   # Discord の一時的な失敗(5xx)

    def get_member(self, user_id):
        return self.members.get(user_id)

    async def fetch_member(self, user_id):
        import discord
        if self.fetch_fails:
            raise discord.HTTPException(_Resp(503), "unavailable")
        raise discord.NotFound(_Resp(404), "unknown member")


class FakeBot:
    def __init__(self, guild, channel=None, app_url="https://app.example.org"):
        import types
        self.guild, self.channel = guild, channel
        self.cfg = types.SimpleNamespace(kiban={"enabled": True, "app_url": app_url},
                                         assistant=types.SimpleNamespace(share_channel_id=777 if channel else None))

    def get_guild(self, guild_id):
        return self.guild if guild_id == G else None

    def get_channel(self, channel_id):
        return self.channel if channel_id == 777 else None


class DeliveryTests(_StoreCase):
    def run_delivery(self, bot):
        import asyncio
        from iyakusai_bot import task_notice as N

        async def call(fn, *args, **kwargs):
            return fn(*args, **kwargs)
        return asyncio.run(N.deliver_pending(bot, self.store, (G,), call))

    def test_dm_with_role_hint_and_link(self):
        a, actor = FakeMember(A, "承認する人"), FakeMember(USER, "起票した*人*")
        self.create(title="会場の **図面**", raci={"accountable": [("user", A)]}, deadline="2026-12-20")
        self.assertEqual(self.run_delivery(FakeBot(FakeGuild([a, actor]))), 1)
        text, mentions = a.sent[0]
        self.assertIn("📌 タスク #1「会場の \\*\\*図面\\*\\*」で、起票した\\*人\\*さんがあなたを承認（A）に入れました。", text)
        self.assertIn("承認（A）は、結果を確かめて最後に責任を持つ役です。", text)
        self.assertIn("期限: 2026/12/20（日）", text)
        self.assertIn("開く: https://app.example.org/#/tasks?task=task-1", text)
        self.assertFalse(mentions.users)                                                 # メンションを効かせない
        self.assertEqual([n[4] for n in self.notices()], ["sent"])
        self.assertEqual(self.run_delivery(FakeBot(FakeGuild([a, actor]))), 0)          # 2 度は送らない
        self.assertEqual(len(a.sent), 1)

    def test_done_notice_text_without_app_url(self):
        e = FakeMember(E, "報告先")
        self.create(raci={"informed": [("user", E)]})
        self.store.claim_notice(self.store.pending_notices()[0].id)                     # 入った知らせは済んだことに
        self.update(1, 1, {"status": "done"}, user=A)
        self.run_delivery(FakeBot(FakeGuild([e]), app_url=""))
        text = e.sent[0][0]
        self.assertIn("✅ 報告先になっているタスク #1「仕事」を、委員が完了にしました。", text)   # 完了にした人が見つからない
        self.assertIn("`/todo show id:1`", text)

    def test_closed_dm_goes_to_the_notice_channel_with_only_that_mention(self):
        from unittest import mock
        import discord
        channel = mock.MagicMock(spec=discord.TextChannel)
        channel.send = mock.AsyncMock()
        c = FakeMember(C, "相談先", dm="closed")
        self.create(raci={"consulted": [("user", C)]})
        self.assertEqual(self.run_delivery(FakeBot(FakeGuild([c]), channel=channel)), 1)
        args, kwargs = channel.send.call_args
        self.assertTrue(args[0].startswith(f"<@{C}>\n📌 タスク #1"))
        self.assertEqual(kwargs["allowed_mentions"].users, [c])

    def test_closed_dm_without_a_channel_fails_and_errors_retry(self):
        c, e = FakeMember(C, "相談先", dm="closed"), FakeMember(E, "報告先", dm="error")
        self.create(raci={"consulted": [("user", C)], "informed": [("user", E)]})
        self.assertEqual(self.run_delivery(FakeBot(FakeGuild([c, e]))), 0)
        self.assertEqual([(n[0], n[4]) for n in self.notices()], [(C, "failed"), (E, "pending")])
        e.dm = "open"
        self.assertEqual(self.run_delivery(FakeBot(FakeGuild([c, e]))), 1)
        self.assertEqual(self.notices()[1][4], "sent")

    def test_people_who_left_or_bots_are_not_sent(self):
        robot = FakeMember(B, "Bot", bot=True)
        self.create(raci={"consulted": [("user", B), ("user", C)]})                    # C はもういない
        self.assertEqual(self.run_delivery(FakeBot(FakeGuild([robot]))), 0)
        self.assertEqual([n[4] for n in self.notices()], ["failed", "failed"])
        self.assertEqual(robot.sent, [])

    def test_a_passing_discord_failure_retries_but_a_missing_member_does_not(self):
        self.create(raci={"consulted": [("user", C)]})
        self.run_delivery(FakeBot(FakeGuild([], fetch_fails=True)))                     # 一時的な失敗 → 送り待ちに戻る
        self.assertEqual(self.notices()[0][4], "pending")
        self.run_delivery(FakeBot(FakeGuild([])))                                       # いない(404) → 送らない
        self.assertEqual(self.notices()[0][4], "failed")

    def test_someone_taken_off_before_sending_is_not_told(self):
        c = FakeMember(C, "相談先")
        self.create(raci={"consulted": [("user", C)]})
        self.update(1, 1, {"consulted": []})                                            # 送る前に外した
        self.assertEqual(self.run_delivery(FakeBot(FakeGuild([c]))), 0)
        self.assertEqual((c.sent, self.notices()[0][4]), ([], "failed"))

    def test_a_done_notice_is_dropped_when_the_task_was_reopened(self):
        e = FakeMember(E, "報告先")
        self.create(raci={"informed": [("user", E)]})
        self.store.claim_notice(self.store.pending_notices()[0].id)
        self.update(1, 1, {"status": "done"}, user=A)
        self.store.reopen(self.actor(), self.scope, 1, 2, confirmed=True)                # 送る前に再開した
        self.assertEqual(self.run_delivery(FakeBot(FakeGuild([e]))), 0)
        self.assertEqual(e.sent, [])

    def test_unknown_guild_retries(self):
        self.create(raci={"consulted": [("user", C)]})
        bot = FakeBot(FakeGuild([FakeMember(C, "相談先")]))
        bot.get_guild = lambda guild_id: None
        self.run_delivery(bot)
        self.assertEqual(self.notices()[0][4], "pending")

    def test_app_url_must_be_an_https_origin(self):
        from iyakusai_bot import task_notice as N
        import types
        for value, want in (("https://app.example.org/", "https://app.example.org"), ("http://x", ""),
                            ("https://x/y", ""), (None, "")):
            bot = types.SimpleNamespace(cfg=types.SimpleNamespace(kiban={"app_url": value}))
            self.assertEqual(N.app_url(bot), want)
        self.assertEqual(N.app_url(object()), "")


class CogTextTests(_StoreCase):
    def test_detail_and_history_show_people_and_departments(self):
        from iyakusai_bot import task_cog as Cog
        self.create(raci={"accountable": [("dept", "yakuin")], "consulted": [("user", C), ("dept", "kaikei")]})
        view = self.store.get_task(self.scope, 1)
        text = Cog.detail_text(view)
        self.assertIn("承認（A）: 役員会", text)
        self.assertIn(f"相談（C）: <@{C}>、会計課", text)
        self.assertNotIn("報告（I）", text)
        self.update(1, 1, {"consulted": []})
        entries, total = self.store.history(self.scope, 1)
        self.assertIn(f"・相談（C）: <@{C}>、会計課 → （なし）", Cog.history_text(1, entries, total, 1))


class RaciMigrationTests(unittest.TestCase):
    """12/14 以前の DB(RACI の表が無い)への追加と、旧コードとの両立。"""

    def setUp(self):
        self.dir = tmpdir()
        self.dir.chmod(0o700)
        db = self.dir / S.DB_NAME
        con = sqlite3.connect(db)
        con.executescript(S._SCHEMA + S._SCHEMA_V2 + S._SCHEMA_PARENT + S._SCHEMA_HELPERS)
        con.execute("INSERT INTO meta(key, value) VALUES ('schema_version', '2')")
        for n in (1, 2):
            at = f"2026-12-01T10:0{n}:00+00:00"
            con.execute(OLD_INSERT, (G, CH, n, f"既存{n}", A, at, at))
            con.execute("INSERT INTO task_tags(task_id, tag) VALUES (?, 'kaijo')", (n,))
        con.commit()
        con.close()
        db.chmod(0o600)
        self.db = db

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def tables(self):
        con = sqlite3.connect(self.db)
        names = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        con.close()
        return names

    def test_store_without_the_tables_is_not_opened(self):
        with self.assertRaises(S.TaskStoreUnavailable):
            S.TaskStore.open(self.dir)

    def test_add_once_then_open_and_old_code_still_works(self):
        self.assertTrue(S.add_raci_tables(self.db))
        self.assertFalse(S.add_raci_tables(self.db))                                   # 2 回目は何もしない
        store = S.TaskStore.open(self.dir)
        self.assertEqual({v.task.number: (v.task.title, v.task.accountable) for v in store.list_tasks(D.Scope(G))},
                         {1: ("既存1", ()), 2: ("既存2", ())})
        store.update(D.Actor(USER, "mig-op-0001", "web"), D.Scope(G), 2, 1, {"informed": [("user", B)]})
        # 旧コードの INSERT・UPDATE は列を明示し、RACI の表を読まないので、そのまま通り承認・相談・報告も消さない
        con = sqlite3.connect(self.db)
        at = "2026-12-14T10:00:00+00:00"
        con.execute(OLD_INSERT, (G, CH, 3, "旧コードの作成", None, at, at))
        con.execute("UPDATE tasks SET title=?, version=version+1 WHERE number=2", ("旧コードの更新",))
        con.commit()
        self.assertEqual(con.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        self.assertIsNone(con.execute("PRAGMA foreign_key_check").fetchone())
        con.close()
        found = {v.task.number: (v.task.title, v.task.informed) for v in store.list_tasks(D.Scope(G))}
        self.assertEqual(found, {1: ("既存1", ()), 2: ("旧コードの更新", (("user", B),)), 3: ("旧コードの作成", ())})

    def test_refuses_partial_tables_old_schema_and_no_helpers(self):
        con = sqlite3.connect(self.db)
        con.execute("CREATE TABLE task_raci(x INTEGER)")
        con.commit()
        con.close()
        with self.assertRaises(S.TaskStoreUnavailable):
            S.add_raci_tables(self.db)
        self.assertNotIn("task_notices", self.tables())
        con = sqlite3.connect(self.db)
        con.execute("DROP TABLE task_raci")
        con.execute("DROP TABLE task_helpers")
        con.commit()
        con.close()
        with self.assertRaises(S.TaskStoreUnavailable):
            S.add_raci_tables(self.db)
        self.assertNotIn("task_raci", self.tables())

    def test_new_store_has_the_tables(self):
        other = tmpdir()
        try:
            S.TaskStore.open(other)
            con = sqlite3.connect(other / S.DB_NAME)
            names = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            con.close()
            self.assertTrue({"task_raci", "task_notices"} <= names)
        finally:
            shutil.rmtree(other, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
