# -*- coding: utf-8 -*-
"""基盤システムの写し(ミラーの kiban/)を定期的に作り直す常駐ループ。本体は kiban.py。

Discord 収集(collector.py)の 30 分間隔とは別に回す: 祭り当日は物品の貸出・返却が分単位で動くため、
「いまどこにあるか」の答えが 30 分古いと困る。1回の同期はタスク DB の読み取りと HTTPS 1 往復だけで軽い。

期限と見張り(2026-12-11): 同期のたびに AI の健康をアプリに渡し、アプリが決めた知らせ(期限の 30・7 日前と当日、
AI が答えられない・戻った)を受け取る。[kiban] の watch_channel_id があればそこへ 1 通ずつ投稿し、投稿した ID を
アプリに返す(同じ知らせは二度出さない)。無ければ投稿しない。アプリが silent を付けた知らせ(システムの更新の結果)は、
Discord のサイレントメッセージ(音とプッシュ通知を出さない)で投稿する。
"""

from __future__ import annotations

import asyncio
import logging

import discord
from discord.ext import commands, tasks

from .kiban import KibanFetchError, KibanSync

log = logging.getLogger("iyakusai.kiban")


class KibanSyncCog(commands.Cog):
    def __init__(self, bot: commands.Bot, sync: KibanSync, interval_sec: int):
        self.bot = bot
        self.sync = sync
        self._last: dict[str, str] = {}
        self._posted: dict[str, None] = {}      # 投稿した知らせ(新しい 200 件。アプリへの報告が届く前の重複を防ぐ)
        self._unacked: list[str] = []           # 投稿したがアプリにまだ届けていない ID
        self._watch_warned: str | None = None
        self.loop.change_interval(seconds=interval_sec)

    async def cog_load(self):
        self.loop.start()

    async def cog_unload(self):
        self.loop.cancel()

    @tasks.loop(seconds=300)
    async def loop(self):
        # collector.py と同じ理由で tick 本体を必ず握る(tasks.Loop は未捕捉の例外で無言停止する)。
        try:
            result = await asyncio.to_thread(self.sync.run_once)
        except Exception:
            log.error("基盤システムの写しの同期で想定外の例外(次回に再試行)", exc_info=True)
            return
        # 状態が変わったときだけ INFO(5 分ごとに同じ行を出さない)
        if result != self._last:
            log.info("基盤システムの写し: %s", " / ".join(f"{k}={v}" for k, v in result.items()))
            self._last = result
        await self.watch_once()

    def _watch_warn(self, message: str) -> None:
        if message != self._watch_warned:
            log.warning("kiban: %s", message)
            self._watch_warned = message

    def _watch_channel(self):
        channel_id = self.sync.settings.watch_channel_id
        if not channel_id:
            return None
        channel = self.bot.get_channel(channel_id)
        if channel is None:
            self._watch_warn("期限と見張りの送り先のチャンネルが見えません(watch_channel_id・Bot の閲覧権限を確認)")
        return channel

    async def _report(self, posting: bool):
        """アプリに報告し、届けた ID を外す。今出す知らせを返す(アプリが未対応なら None)。失敗は外に出す。"""
        sent = list(self._unacked)
        notices = await asyncio.to_thread(self.sync.watch, sent, posting)
        self._unacked = [i for i in self._unacked if i not in sent]
        return notices

    async def watch_once(self) -> None:
        """期限と見張りの知らせを受け取り、送り先があれば投稿する(例外は外に出さない)。"""
        is_ready = getattr(self.bot, "is_ready", None)
        if callable(is_ready) and not is_ready():
            return      # 起動直後はチャンネルがまだ見えない(送り先が無いと報告しない)
        channel = self._watch_channel()
        try:
            notices = await self._report(channel is not None)
        except Exception as e:  # noqa: BLE001  次の回に再試行
            self._watch_warn(f"期限と見張りの報告に失敗: {e if isinstance(e, KibanFetchError) else type(e).__name__}")
            return
        if channel is not None or not self.sync.settings.watch_channel_id:
            self._watch_warned = None   # 直ったら、次に同じ失敗が起きたときもログに出す
        if notices is None or channel is None:
            return
        posted = False
        for notice in notices:
            if notice["id"] in self._posted:
                continue
            try:
                await channel.send(notice["text"], allowed_mentions=discord.AllowedMentions.none(),
                                   silent=notice.get("silent") is True)
            except Exception as e:  # noqa: BLE001  権限・一時的な失敗。残りは次の回に
                self._watch_warn(f"期限と見張りの知らせを投稿できません({type(e).__name__})")
                break
            self._posted[notice["id"]] = None
            while len(self._posted) > 200:
                self._posted.pop(next(iter(self._posted)))
            self._unacked.append(notice["id"])
            posted = True
        if posted:
            try:
                await self._report(True)
            except Exception:  # noqa: BLE001  届かなければ次の回に渡す
                pass

    @loop.error
    async def loop_error(self, exc: Exception):
        log.error("基盤システムの写しのループが停止しました → 再起動します", exc_info=exc)
        try:
            self.loop.restart()
        except Exception:
            log.error("基盤システムの写しのループの再起動に失敗(Bot の再起動が必要)", exc_info=True)
