# -*- coding: utf-8 -*-
"""タスクの承認・相談・報告(RACI)の知らせを Discord の DM で届ける(2026-12-14 委員長決定)。

- 何を知らせるかは task_domain.raci_notices が決め、task_store が変更と同じトランザクションで送り待ち
  (task_notices 表)に積む。Web(タスク API)と /todo のどちらの変更でも同じ。再送の操作では積まない。
- ここは TaskCog のループから 30 秒ごとに呼ばれ、送り待ちを古い順に本人へ DM で送る。DM を受け取らない
  設定の人には、アプリからの知らせと同じチャンネル([notify] の app_notice。無ければ [assistant] の
  share_channel_id)で、その人だけにメンションして同じ本文を出す(assistant_cog の知らせと同じ考え)。
- 送る前に「送った」と書き、送れなかったら戻す(task_store.claim_notice)。同じ DM を何度も出さない。
  送る直前に、まだその役にいるか(完了の知らせはまだ完了か)を確かめ、外れていれば送らない。
- 本文は題名などの Discord の書式を消して入れ、メンションは効かせない。部署の欄は知らせない(v1)。
"""

from __future__ import annotations

import logging

import discord

from .notify import routed_channel_id
from .task_domain import (
    NOTICE_ADDED, RACI_LABELS, RACI_LETTERS, STATUS_LABELS, TaskError, format_date_only, md_inline,
)

log = logging.getLogger("iyakusai.tasks")

NOTICE_INTERVAL_SEC = 30
NOTICE_BATCH = 20

# 受け取った人が「何を求められているか」が分かるように、役の一言の説明を添える
ROLE_HINTS = {
    "accountable": "承認（A）は、結果を確かめて最後に責任を持つ役です。",
    "consulted": "相談（C）は、進める前に意見を聞かれる役です。",
    "informed": "報告（I）は、決まったことや終わったことを知らせてもらう役です。",
}


def app_url(bot) -> str:
    """統合アプリのオリジン([kiban] の app_url)。無い・形が違うときは空。"""
    kiban = getattr(getattr(bot, "cfg", None), "kiban", None)
    url = kiban.get("app_url", "") if isinstance(kiban, dict) else ""
    url = url.strip().rstrip("/") if isinstance(url, str) else ""
    return url if url.startswith("https://") and "/" not in url[len("https://"):] else ""


def notice_text(notice, *, actor_name: str | None, url: str) -> str:
    """DM の本文。notice は task_store.Notice(task は今のタスク)。"""
    t = notice.task
    title = md_inline(t.title)
    who = f"{md_inline(actor_name)}さんが" if actor_name else ""
    if notice.event == NOTICE_ADDED:
        role = f"{RACI_LABELS[notice.role]}（{RACI_LETTERS[notice.role]}）"
        lines = [f"📌 タスク #{t.number}「{title}」で、{who}あなたを{role}に入れました。", ROLE_HINTS[notice.role]]
    else:
        lines = [f"✅ 報告先になっているタスク #{t.number}「{title}」を、{who or '委員が'}完了にしました。"]
    lines.append(f"状態: {STATUS_LABELS.get(t.status, t.status)}／期限: {format_date_only(t.deadline)}")
    if url:
        lines.append(f"開く: {url}/#/tasks?task=task-{t.number}")
    else:
        lines.append(f"Discord では `/todo show id:{t.number}` で開けます。")
    return "\n".join(lines)


def notice_channel(bot):
    """DM で届かない人へのメンションの投稿先。見えなければ None。"""
    assistant = getattr(getattr(bot, "cfg", None), "assistant", None)
    share_id = getattr(assistant, "share_channel_id", None)
    for channel_id in (routed_channel_id(bot, "app_notice", share_id), share_id):
        channel = bot.get_channel(channel_id) if channel_id else None
        if isinstance(channel, discord.TextChannel):
            return channel
    return None


async def _member(guild, user_id: int):
    """サーバーのメンバー。いない(NotFound)ときは None。一時的な失敗は例外のまま返す(送り直すため)。"""
    member = guild.get_member(user_id)
    if member is None:
        try:
            member = await guild.fetch_member(user_id)
        except discord.NotFound:
            return None
    return member


def still_due(notice) -> bool:
    """送る時点でもまだ知らせる意味があるか。入った知らせはまだその役にいる、完了の知らせはまだ完了で報告先にいる。
    積んでから送るまで(最大 30 秒ほど)の間に外された・再開されたものは送らない。"""
    t = notice.task
    if notice.event == NOTICE_ADDED:
        return ("user", notice.user_id) in getattr(t, notice.role, ())
    return t.status == "done" and ("user", notice.user_id) in t.informed


async def deliver(bot, notice, guild_ids) -> str:
    """1 件を届ける(claim のあと)。戻り値は sent / retry / failed。"""
    if notice.guild_id not in guild_ids or not still_due(notice):
        return "failed"
    guild = bot.get_guild(notice.guild_id)
    if guild is None:
        return "retry"
    try:
        member = await _member(guild, notice.user_id)
    except discord.HTTPException:
        return "retry"   # Discord の一時的な失敗。あとで送り直す
    if member is None or getattr(member, "bot", False):
        return "failed"   # 委員でなくなった人には送らない
    try:
        actor = await _member(guild, notice.actor_id)
    except discord.HTTPException:
        actor = None      # 名前が引けなくても本文は送る
    text = notice_text(notice, actor_name=getattr(actor, "display_name", None), url=app_url(bot))
    try:
        await member.send(text, allowed_mentions=discord.AllowedMentions.none())
        return "sent"
    except discord.Forbidden:
        pass   # DM を閉じている。チャンネルでメンションする
    except discord.HTTPException:
        return "retry"
    channel = notice_channel(bot)
    if channel is None:
        return "failed"
    try:
        await channel.send(f"<@{member.id}>\n{text}",
                           allowed_mentions=discord.AllowedMentions(everyone=False, roles=False, users=[member]))
        return "sent"
    except discord.HTTPException:
        return "retry"


async def deliver_pending(bot, store, guild_ids, call) -> int:
    """送り待ちを古い順に最大 NOTICE_BATCH 件届ける。call は保存処理をスレッドで動かす関数(TaskCog._call)。
    戻り値は届けた件数。1 件の失敗で残りを止めない。"""
    sent = 0
    for notice in await call(store.pending_notices, limit=NOTICE_BATCH):
        try:
            if not await call(store.claim_notice, notice.id):
                continue
        except TaskError as error:
            log.warning("タスクの知らせを送れる状態にできません: %s", error.code)
            return sent
        try:
            outcome = await deliver(bot, notice, guild_ids)
        except Exception as error:  # noqa: BLE001  想定外でも残りの知らせは続ける
            log.warning("タスクの知らせの送信に失敗: %s", type(error).__name__)
            outcome = "retry"
        if outcome == "sent":
            sent += 1
            continue
        try:
            await call(store.release_notice, notice.id, outcome)
        except TaskError as error:
            log.warning("タスクの知らせを送り待ちに戻せません(この知らせは落ちます): %s", error.code)
    return sent
