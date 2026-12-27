# -*- coding: utf-8 -*-
"""統合アプリの「掲示板 › News」を書く常駐ループ(2026-12-28)。本体は news.py。

5 分ごとにアプリへ「まだ書いていない変更」を聞き、あれば 1 回分(1 日分の変更)だけ記事にして渡す。無ければ AI は使わない。
アプリがこの口を持たない版なら何もしない。Discord には何も投稿しない。
AI が答えられないとき(認証切れ・利用枠・混雑)は、書けなかったことにせず 30 分あけてやり直す。
"""

from __future__ import annotations

import asyncio
import logging
import time

from discord.ext import commands, tasks

from . import ai_health
from . import news as N
from .ai_provider import AIError
from .kiban import KibanFetchError, KibanSettings

log = logging.getLogger("iyakusai.news")

PAUSE_SEC = 30 * 60


class NewsWriterCog(commands.Cog):
    def __init__(self, bot: commands.Bot, settings: KibanSettings, key: bytes, *, exchange=N.exchange,
                 pulls: N.PullReader | None = None):
        self.bot = bot
        self.settings = settings
        self.key = key
        self.exchange = exchange
        self.pulls = pulls or N.PullReader()
        self._paused_until = 0.0
        self._warned: str | None = None
        self.loop.change_interval(seconds=settings.interval_sec)

    async def cog_load(self):
        self.loop.start()

    async def cog_unload(self):
        self.loop.cancel()

    @tasks.loop(seconds=300)
    async def loop(self):
        # tasks.Loop は未捕捉の例外で無言停止するので、必ず握る(collector.py と同じ)
        try:
            await self.write_once()
        except Exception:
            log.error("News の執筆で想定外の例外(次回に再試行)", exc_info=True)

    @loop.before_loop
    async def before_loop(self):
        await self.bot.wait_until_ready()

    def _warn(self, message: str) -> None:
        if message != self._warned:
            log.warning("News: %s", message)
            self._warned = message

    async def write_once(self) -> str:
        """1 回分。何をしたかを返す(ログと試験のため)。"""
        if time.monotonic() < self._paused_until:
            return "paused"
        try:
            got = await asyncio.to_thread(self.exchange, self.settings, self.key, None)
        except KibanFetchError as e:
            self._warn(f"アプリに聞けません({e})")
            return "unreachable"
        if got is None or got["batch"] is None:
            self._warned = None
            return "nothing"
        # /doc と同じ AI と記帳(Documents の provider・usage_log)
        documents = self.bot.get_cog("Documents")
        provider = getattr(documents, "provider", None)
        if provider is None:
            self._warn("AI が使えないため書けません")
            return "no-ai"
        batch, guide = got["batch"], got["guide"]
        try:
            bodies = {n: await asyncio.to_thread(self.pulls.body, n) for n in N.pull_numbers(batch)}
        except N.PullsUnavailable as e:
            self._warn(f"変更の説明を読めません({e})。次の回にやり直します")
            return "no-material"
        prompt = N.build_prompt(batch, guide, bodies)
        model = provider.choose_model("")
        try:
            res = await provider.complete(prompt, model)
        except AIError as e:
            if ai_health.classify(e) != "timeout":
                self._paused_until = time.monotonic() + PAUSE_SEC
                self._warn("AI が答えられないため、30 分あけてやり直します")
                return "ai-down"
            answer = {"releases": [r["id"] for r in batch["releases"]], "outcome": "failed", "items": [],
                      "reason": "Bot の AI が時間内に答えませんでした。"}
        else:
            usage_log = getattr(documents, "usage_log", None)
            if usage_log is not None:
                try:        # 記帳は落ちてよい(/doc と同じ)
                    await asyncio.to_thread(usage_log.record, "news", "(自動)", res)
                except Exception as e:  # noqa: BLE001
                    log.warning("使用量の記帳に失敗(記事は渡す): %s", type(e).__name__)
            answer = N.parse_answer(res.text, batch, guide)
        try:
            after = await asyncio.to_thread(self.exchange, self.settings, self.key, answer)
        except KibanFetchError as e:
            self._warn(f"書いた記事をアプリに渡せません({e})。次の回に書き直します")
            return "not-handed"
        taken = (after or {}).get("taken") or {}
        if taken.get("ok") is True:
            self._warned = None
            log.info("News: %s の変更 %d 件 → 記事 %d 件", batch["day"], len(batch["releases"]), len(answer["items"]))
            return answer["outcome"]
        self._warn(f"{batch['day']} の変更の記事は載りませんでした({taken.get('problem') or '理由なし'})")
        return "refused"

    @loop.error
    async def loop_error(self, exc: Exception):
        log.error("News の執筆のループが停止しました → 再起動します", exc_info=exc)
        try:
            self.loop.restart()
        except Exception:
            log.error("News の執筆のループの再起動に失敗(Bot の再起動が必要)", exc_info=True)
