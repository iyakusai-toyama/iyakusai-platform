# -*- coding: utf-8 -*-
"""/todo のコマンド(task_cog)の試験: スレッドからの利用・確認なしの完了と再開・長い本文・ほかの部局。

保存先は本物の TaskStore(一時フォルダ)、Discord の形だけ偽物。合成データのみ。
"""

from __future__ import annotations

import asyncio
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import discord  # noqa: E402

from iyakusai_bot.task_cog import TaskCog  # noqa: E402
from iyakusai_bot.task_domain import Scope  # noqa: E402
from iyakusai_bot.task_store import TaskSettings, TaskStore  # noqa: E402

GUILD, CHANNEL, OTHER_CHANNEL = 900000000000000010, 900000000000000020, 900000000000000021
USER = 900000000000000001


class TodoCase(unittest.TestCase):
    def setUp(self):
        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)
        self.store = TaskStore.open(Path(self._dir.name) / "tasks")
        self.cog = TaskCog(None, TaskSettings(enabled=True, guild_ids=(GUILD,), channel_ids=(CHANNEL,)), self.store)
        self.guild = SimpleNamespace(id=GUILD, me=SimpleNamespace(name="bot"))
        self.seq = 0

    def channel(self, channel_id=CHANNEL, *, visible=True, spec=discord.TextChannel):
        channel = mock.Mock(spec=spec)
        channel.id, channel.name, channel.guild = channel_id, "内務部todo", self.guild
        channel.permissions_for = lambda target: SimpleNamespace(
            view_channel=visible or target is self.guild.me, send_messages=True)
        return channel

    def thread(self, parent):
        thread = mock.Mock(spec=discord.Thread)
        thread.id, thread.name, thread.guild, thread.parent = 900000000000000030, "相談", self.guild, parent
        return thread

    def run_command(self, command, channel, *args, seen=True, **kwargs):
        """コマンドの本体を呼び、本人に返した文と添付を返す。"""
        self.seq += 1
        member = mock.Mock(spec=discord.Member)
        member.id, member.guild, member.bot, member.roles = USER, self.guild, False, []
        defer = mock.AsyncMock()
        itx = SimpleNamespace(
            id=900000000000001000 + self.seq, guild=self.guild, guild_id=GUILD, channel=channel, channel_id=channel.id,
            user=member, permissions=SimpleNamespace(view_channel=seen), app_permissions=SimpleNamespace(view_channel=True),
            response=SimpleNamespace(defer=defer, send_message=mock.AsyncMock(),
                                     is_done=mock.Mock(side_effect=lambda: defer.await_count > 0)),
            followup=SimpleNamespace(send=mock.AsyncMock()))
        asyncio.run(command.callback(self.cog, itx, *args, **kwargs))
        sent = itx.followup.send if defer.await_count else itx.response.send_message
        self.assertTrue(sent.await_args.kwargs["ephemeral"])
        return sent.await_args.args[0], sent.await_args.kwargs.get("file")

    def create(self, title="仕事", channel=None, **kwargs):
        return self.run_command(TaskCog.create, channel or self.channel(), title, **kwargs)

    def task(self, number=1):
        return self.store.get_task(Scope(GUILD, CHANNEL), number).task


class ThreadTests(TodoCase):
    def test_a_thread_of_an_allowed_channel_works_like_the_channel(self):
        text, _ = self.create(channel=self.thread(self.channel()))
        self.assertIn("#1", text)
        self.assertEqual(self.task().tags, ("naimu",))   # 部局は親のチャンネルの名前から

    def test_the_parent_channel_decides_who_may_use_it(self):
        for channel, seen, words in (
                (self.thread(self.channel(OTHER_CHANNEL)), True, "この場所ではタスク機能を使えません"),
                (self.thread(self.channel(visible=False)), True, "閲覧する権限がありません"),
                (self.thread(self.channel()), False, "閲覧する権限がありません"),
                (self.thread(self.channel(spec=discord.ForumChannel)), True, "フォーラム・DM などは不可"),
                (self.thread(None), True, "フォーラム・DM などは不可")):
            with self.subTest(words):
                text, _ = self.run_command(TaskCog.create, channel, "仕事", seen=seen)
                self.assertIn(words, text)
        self.assertEqual(self.store.list_tasks(Scope(GUILD, CHANNEL)), [])


class StatusTests(TodoCase):
    def test_done_and_reopen_need_no_confirmation(self):
        self.create()
        text, _ = self.run_command(TaskCog.status, self.channel(), 1, 1, "done")
        self.assertEqual(self.task().status, "done")
        self.assertIn("完了条件は未入力のままです", text)
        self.assertIn("/todo reopen", text)
        self.run_command(TaskCog.reopen, self.channel(), 1, 2)
        self.assertEqual(self.task().status, "todo")

    def test_done_says_which_children_are_left_and_does_not_stop(self):
        self.create("親")
        self.store.create(self.cog.authorize(self._itx(), edit=True).actor, Scope(GUILD, CHANNEL), title="子",
                          tags=["naimu"], parent=1)
        text, _ = self.run_command(TaskCog.status, self.channel(), 1, 1, "done")
        self.assertIn("未完了の子タスクが 1 件", text)
        self.assertEqual((self.task(1).status, self.task(2).status), ("done", "todo"))

    def _itx(self):
        member = mock.Mock(spec=discord.Member)
        member.id, member.guild, member.bot = USER, self.guild, False
        seen = SimpleNamespace(view_channel=True)
        return SimpleNamespace(id=900000000000009999, guild=self.guild, guild_id=GUILD, channel=self.channel(),
                               user=member, permissions=seen, app_permissions=seen)


class LongTextTests(TodoCase):
    def test_a_long_description_is_kept_and_shown_whole_in_the_attachment(self):
        self.create("題" * 300, 説明="説" * 6000)
        self.assertEqual((len(self.task().title), len(self.task().description)), (300, 6000))
        text, file = self.run_command(TaskCog.show, self.channel(), 1)
        self.assertLessEqual(len(text), 2000)
        self.assertIsNotNone(file)

    def test_more_than_three_departments(self):
        self.create(部局="kikaku", 部局2="kaijo", 部局3="koho", ほかの部局="渉外課・会計課")
        self.assertEqual(set(self.task().tags), {"kikaku", "kaijo", "koho", "shogai", "kaikei"})


if __name__ == "__main__":
    unittest.main()
