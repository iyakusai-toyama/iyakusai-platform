# -*- coding: utf-8 -*-
"""統合アプリの「事務 › お知らせの候補」を作る常駐ループ(2026-12-28)。本体は board.py。

30 秒ごとにアプリへ「抽出の依頼や、差し戻された下書きがあるか」を聞き、あれば 1 つずつ片付けて渡す。無ければ AI は使わない。
アプリがこの口を持たない版なら何もしない。Discord には何も投稿しない。
"""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timezone
from pathlib import Path

from discord.ext import commands, tasks

from . import ai_health
from . import board as B
from .ai_provider import AIError
from .kiban import KibanFetchError, KibanSettings

log = logging.getLogger("iyakusai.board")

POLL_SEC = 30
OLD_APP_PAUSE_SEC = 10 * 60     # アプリがこの口を持たないとき、次に聞くまで

# 画面に出す、できなかった理由
NO_AI = "Bot の AI が使えません。"
UNREADABLE = "Bot の AI の答えを読み取れませんでした。"


class BoardCandidatesCog(commands.Cog):
    def __init__(self, bot: commands.Bot, settings: KibanSettings, key: bytes, *, mirror: Path, knowledge_dir: Path,
                 guild_id: int | None = None, exchange=B.exchange):
        self.bot = bot
        self.settings = settings
        self.key = key
        self.discord_dir = Path(mirror) / "discord" / "raw"
        self.mail_dir = Path(knowledge_dir) / "mail" / "raw"
        self.guild_id = guild_id
        self.exchange = exchange
        self._paused_until = 0.0
        self._warned: str | None = None

    async def cog_load(self):
        self.loop.start()

    async def cog_unload(self):
        self.loop.cancel()

    @tasks.loop(seconds=POLL_SEC)
    async def loop(self):
        # tasks.Loop は未捕捉の例外で無言停止するので、必ず握る(collector.py と同じ)
        try:
            # 差し戻しが続けて来ているときは、次の 30 秒を待たずに片付ける
            while await self.run_once() == "revised":
                pass
        except Exception:
            log.error("お知らせの候補の抽出で想定外の例外(次回に再試行)", exc_info=True)

    @loop.before_loop
    async def before_loop(self):
        await self.bot.wait_until_ready()

    def _warn(self, message: str) -> None:
        if message != self._warned:
            log.warning("お知らせの候補: %s", message)
            self._warned = message

    async def run_once(self) -> str:
        """1 回分(差し戻しか抽出を 1 つ)。何をしたかを返す。"""
        if time.monotonic() < self._paused_until:
            return "paused"
        try:
            got = await asyncio.to_thread(self.exchange, self.settings, self.key, None)
        except KibanFetchError as e:
            self._warn(f"アプリに聞けません({e})")
            return "unreachable"
        if got is None:
            self._paused_until = time.monotonic() + OLD_APP_PAUSE_SEC
            return "old-app"
        self._warned = None
        if got["revise"] is not None:
            result = await self._answer_revise(got["revise"], got["limits"])
        elif got["search"] is not None:
            result = await self._answer(got["search"], got["limits"])
        else:
            return "nothing"
        try:
            after = await asyncio.to_thread(self.exchange, self.settings, self.key, result)
        except KibanFetchError as e:
            # 渡せなかった依頼は、アプリが次の問い合わせでもう一度渡す
            self._warn(f"候補をアプリに渡せません({e})")
            return "not-handed"
        taken = (after or {}).get("taken") or {}
        if taken.get("ok") is not True:
            self._warn(f"候補が受け取られませんでした({taken.get('problem') or '理由なし'})")
            return "refused"
        if "revise" in result:
            log.info("お知らせの候補: 差し戻しの書き直し %d 件(%s)", len(result["items"]), result["outcome"])
            return "revised"
        log.info("お知らせの候補: 新着 %d 件 → 候補 %d 件(%s)", result["messages"], len(result["items"]), result["outcome"])
        return result["outcome"]

    async def _answer(self, search: dict, limits: dict) -> dict:
        try:
            return await self._search(search, limits)
        except Exception as e:  # noqa: BLE001  答えないと、アプリは「抽出中」のまま待つ
            log.error("お知らせの候補の抽出に失敗", exc_info=True)
            return B.answer(search, "failed", reason=f"Bot の中でエラーが起きました({type(e).__name__})。")

    async def _answer_revise(self, order: dict, limits: dict) -> dict:
        try:
            now = datetime.now(timezone.utc)
            batch = await asyncio.to_thread(B.read_origin, self.discord_dir, self.mail_dir, order["draft"]["sources"], now, self.guild_id, self._own_id())
            label = "(お知らせの候補の差し戻し)"
            draft = order["draft"]
            query = f"{order['comment']}\n{draft['title']}\n{draft['body']}"
            research = self._research(query)
            found = None
            if research is not None:
                found = await self._look_up(research, B.build_revise_prompt(batch, order, limits, now, look=True), query, label,
                                            time.monotonic() + B.REVISE_BUDGET_SEC)
            if found is not None:
                text = found.res.text
            else:
                text, problem = await self._complete(B.build_revise_prompt(batch, order, limits, now), label)
                if text is None:
                    return B.revised(order, "failed", reason=problem)
            try:
                items, note = await asyncio.to_thread(B.parse_revision, text, batch, order, limits, now, found, self.mail_dir, self.guild_id)
            except ValueError:
                return B.revised(order, "failed", reason=UNREADABLE)
            if research is not None and found is None:
                note = f"{B.NOT_LOOKED_UP}{note}"[:limits["note"]]
            return B.revised(order, "done", items=items, note=note)
        except Exception as e:  # noqa: BLE001  答えないと、アプリは「書き直しています」のまま待つ
            log.error("お知らせの候補の書き直しに失敗", exc_info=True)
            return B.revised(order, "failed", reason=f"Bot の中でエラーが起きました({type(e).__name__})。")

    def _own_id(self) -> str:
        return str(getattr(self.bot.user, "id", "") or "")

    async def _search(self, search: dict, limits: dict) -> dict:
        if self._ai()[0] is None:
            return B.answer(search, "failed", reason=NO_AI)
        now = datetime.now(timezone.utc)
        deadline = time.monotonic() + B.SEARCH_BUDGET_SEC
        cursor = search["cursor"]
        messages = await asyncio.to_thread(B.read_discord, self.discord_dir, cursor, now, self.guild_id, self._own_id())
        messages += await asyncio.to_thread(B.read_mail, self.mail_dir, cursor, now)
        batches, backlog = B.rounds(messages)
        known, items, read = list(search["known"]), [], 0
        problem = None
        full = False
        for batch in batches:
            fresh = sum(not m.context for m in batch)
            found = None
            if problem is None and not full:
                found, problem = await self._ask(batch, search, limits, known, now)
            if found is not None:
                more, more_known = B.add_found(items, known, found)
                # アプリが 1 回に受け取る数に入らない回は、捨てずに次の依頼で読み直す
                full = len(more) > limits["items"]
                if full and not items:
                    # 1 回目だけで入りきらない。入る分を渡し、読んだ所は進めない(渡した分は、次は「すでにある候補」になる)
                    items = more[:limits["items"]]
            if found is None or full:
                backlog += fresh        # 読めなかった分は、次の依頼で続きから読む
                continue
            items, known = more, more_known
            cursor = B.advance(cursor, batch)
            read += fresh
        if problem is not None and read == 0:
            return B.answer(search, "failed", backlog=backlog, reason=problem)
        items = await self._fill(items, limits, now, deadline)
        return B.answer(search, "done", items=items, cursor=cursor, messages=read, backlog=backlog)

    async def _fill(self, items: list[dict], limits: dict, now: datetime, deadline: float) -> list[dict]:
        """選んだ下書きに足りないこと(手順・置き場など)を、資料を調べて補う。できなければ、そのまま返す。"""
        query = "\n".join(x["title"] for x in items)
        research = self._research(query) if items else None
        if research is None:
            return items
        found = await self._look_up(research, B.build_fill_prompt(items, limits, now), query, "(お知らせの候補の下調べ)", deadline)
        if found is None:
            return items
        try:
            filled = await asyncio.to_thread(B.parse_fill, items, found, self.mail_dir, self.guild_id, now, limits)
        except ValueError:
            log.warning("お知らせの候補: 調べて補った下書きを読み取れず、補わずに渡します")
            return items
        log.info("お知らせの候補: %d 件のうち %d 件を、資料を調べて補いました", len(items), sum(a is not b for a, b in zip(items, filled)))
        return filled

    async def _ask(self, batch, search, limits, known, now) -> tuple[list[dict] | None, str | None]:
        """AI に 1 回聞く。戻り値: (候補, None) か (None, 画面に出す理由)。"""
        text, problem = await self._complete(B.build_prompt(batch, search, limits, known, now), "(お知らせの候補)")
        if text is None:
            return None, problem
        try:
            return B.parse_items(text, batch, search, limits, known, now), None
        except ValueError:
            return None, UNREADABLE

    def _ai(self):
        """/doc と同じ AI と記帳(Documents の provider・usage_log)。"""
        documents = self.bot.get_cog("Documents")
        return getattr(documents, "provider", None), getattr(documents, "usage_log", None)

    def _research(self, query: str):
        """/ask と同じ検索(Documents の research)。いま使えない設定なら None。"""
        research = getattr(self.bot.get_cog("Documents"), "research", None)
        return research if research is not None and research.ready(query) else None

    async def _look_up(self, research, prompt: str, query: str, label: str, deadline: float):
        """資料を調べながら書かせて記帳する。できなければ None(呼び出し側が、渡した記録だけで続ける)。"""
        try:
            found = await research.run(prompt, query, deadline=deadline)
        except AIError as e:
            log.warning("お知らせの候補: 資料を調べられません(kind=%s): %s", e.kind, e)
            return None
        await self._record(label, found.res)
        return found

    async def _complete(self, prompt: str, label: str) -> tuple[str | None, str | None]:
        """AI を 1 回呼んで記帳する。戻り値: (答え, None) か (None, 画面に出す理由)。"""
        provider = self._ai()[0]
        if provider is None:
            return None, NO_AI
        try:
            res = await provider.complete(prompt, provider.choose_model(""))
        except AIError as e:
            if ai_health.classify(e) == "timeout":
                return None, "Bot の AI が時間内に答えませんでした。"
            return None, "Bot の AI が、いま答えられません。"
        await self._record(label, res)
        return res.text, None

    async def _record(self, label: str, res) -> None:
        usage_log = self._ai()[1]
        if usage_log is None:
            return
        try:        # 記帳は落ちてよい(/doc と同じ)
            await asyncio.to_thread(usage_log.record, "board", label, res)
        except Exception as e:  # noqa: BLE001
            log.warning("使用量の記帳に失敗(候補は渡す): %s", type(e).__name__)

    @loop.error
    async def loop_error(self, exc: Exception):
        log.error("お知らせの候補のループが停止しました → 再起動します", exc_info=exc)
        try:
            self.loop.restart()
        except Exception:
            log.error("お知らせの候補のループの再起動に失敗(Bot の再起動が必要)", exc_info=True)
