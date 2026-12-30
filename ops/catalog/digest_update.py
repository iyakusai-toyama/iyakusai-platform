"""Discord・LINE・メールのまとめ（digest）に、前の回からあとの動きを書き足す。週 1 回。

  python3 digest_update.py --config catalog.json                 本物の digest に書き足す
  python3 digest_update.py --config catalog.json --trial DIR     DIR に書くだけ（今の digest は読むだけ）

前からある文は消さない。頁ごとに独立していて、うまくいかない頁は前の版のまま残り、次の回に同じ所から読み直す。
終了コード：0＝すべて済んだ、1＝前の版のまま残した頁がある、2＝材料が使えず何もしていない。
"""
from __future__ import annotations

import argparse
import dataclasses
import datetime as dt
import json
from pathlib import Path
import time
import traceback

from backup_source import BackupSource
from digest_page import MAYBE_DONE, OpenItem, add_section, note_on, open_items, period
from digest_sources import DISCORD, MAIL, Collector, Names, Post, Unit, parse_time, snowflake
from digest_step import TODO, Draft, Unverified, Writer, render, render_overall, short
from outputs import ChangedByOthers
from summary_step import GIVE_UP_AFTER, NoAnswer
from weekly import PageWriter, run_weekly

REGENERATED = "discord/digest/_last_regen.json"
OVERALL = {DISCORD: "discord/digest/_総合まとめ.md", MAIL: "mail/digest/_総合まとめ.md"}
THREADS_OVERALL = "discord/digest/_スレッド総合まとめ.md"


@dataclasses.dataclass
class Written:
    unit: Unit
    title: str
    section: str
    finished: list[str]


class DigestRun:
    STATUS_PAGE = "raw/digestの更新状況.md"

    def __init__(self, source: BackupSource, pages: PageWriter, rules: dict) -> None:
        self.source, self.pages, self.rules = source, pages, rules
        self.outputs, self.state, self.now, self.zone = pages.outputs, pages.state, pages.now, pages.now.tzinfo
        self.names = Names(source)
        self.writer = Writer(rules, self.names, self.now.date())
        self.written: list[Written] = []
        self.quiet: list[str] = []
        self.held: dict[str, str] = {}
        self.problems = pages.problems
        self.marks: dict[str, int] = self.state.setdefault("marks", {})
        # あとから届く古い日付のメールもあるので、メールの印は、読んだ ID の集まりで持つ
        self.mail: dict = self.state.setdefault("mail", {"start": rules["start"], "seen": {}})
        self.start = parse_time(rules["start"])
        self._regenerated = json.loads(self.outputs.read_shared(REGENERATED) or "{}")

    def _mark_of(self, name: str) -> int:
        """読み終えた所。人が手で作り直して印を進めていたら、そちらに合わせる。"""
        mark = self.marks.get(name, 0)
        if name.startswith(DISCORD) and (not mark or self._regenerated.get("by") != "auto"):
            regenerated = parse_time(self._regenerated["ts"]) if self._regenerated.get("ts") else self.start
            # 初めて見るチャンネルの印も残す。次の回に、ほかのチャンネルの時刻に引きずられないようにする
            mark = self.marks[name] = max(mark, snowflake(regenerated) | 0x3FFFFF)
        return mark

    def _read_at(self, name: str) -> dt.datetime:
        """この単位を前に読んだ時刻。前の版のまま残した頁は、その前の時刻のままにしてある。"""
        return parse_time(self.state.get("waiting_since", {}).get(name) or self.state.get("ran_at") or self.rules["start"])

    def run(self) -> None:
        collector = Collector(self.source, self.names, self.rules, self.zone)
        last_run = self._read_at("")
        units = [*collector.discord(self._mark_of, self._read_at), *collector.line(self._mark_of, self.start),
                 *collector.mail(set(self.mail["seen"]), parse_time(self.mail["start"]))]
        drafts = self._draft_all(units)
        minutes = collector.minutes(last_run.astimezone(self.zone).date() - dt.timedelta(days=1))
        self.problems += collector.problems
        self._reconcile(drafts, minutes)
        self._write_all(drafts)
        self._advance_mail([parse_time(date) for unit in units if unit.name in self.held for date in unit.mail_ids.values()])
        self._overall()
        if self.written or not self.held:
            self.state["waiting_since"] = {name: self._read_at(name).isoformat() for name in self.held}
            self.state["ran_at"] = self.now.isoformat()
        self._mark_regenerated()

    def _draft_all(self, units: list[Unit]) -> list[tuple[Unit, Draft]]:
        drafts: list[tuple[Unit, Draft]] = []
        silent, deadline = 0, time.monotonic() + self.rules.get("timeout_seconds", 5400)
        budget = self.rules.get("max_units", 80)
        # 長く待っている頁から。前の回にうまくいかなかった頁は後ろへ回し、毎回そこで止まらないようにする。
        failed = set(self.state.get("held", []))
        for unit in sorted(units, key=lambda unit: (unit.name in failed, unit.last)):
            if silent >= GIVE_UP_AFTER:
                self.held[unit.name] = "AI が答えないので、途中でやめた"
            elif budget <= 0 or time.monotonic() > deadline:
                self.held[unit.name] = "1 回の上限に達したので、次の回へ"
            else:
                budget -= 1
                try:
                    drafts.append((unit, self.writer.draft(unit, self._open_items(unit))))
                    silent = 0
                except NoAnswer as error:
                    silent += 1
                    self.held[unit.name] = f"AI の答えが無い（{error}）"
                except Unverified as error:
                    self.held[unit.name] = str(error)
                except Exception as error:  # noqa: BLE001 1 つの頁の失敗で、ほかの頁を止めない
                    traceback.print_exc()
                    self.held[unit.name] = f"{type(error).__name__}: {error}"
        return drafts

    def _open_items(self, unit: Unit) -> list[OpenItem]:
        only = unit.title.split("〔")[0] if unit.shares_page else ""
        return [item for page in unit.open_pages for item in open_items(page, self.outputs.read_shared(page), only)]

    def _reconcile(self, drafts: list[tuple[Unit, Draft]], minutes: list[Post]) -> None:
        """残っている件を、ほかの頁の原文と議事録に照らす。チャンネルをまたいで済んでいることが多い。"""
        raised = [(draft, item) for _, draft in drafts for item in draft.items if item.kind == TODO]
        known = {update.target.line for _, draft in drafts for update in draft.updates}
        # 先月の頁の未完了は、先月と今月のメールの両方から見える。1 回だけ突き合わせる
        pending = {(item.page, item.line): (draft, item) for unit, draft in drafts for item in self._open_items(unit) if item.line not in known}
        earlier = list(pending.values())
        listed = [OpenItem("", item.text) for _, item in raised] + [item for _, item in earlier]
        if not listed:
            return
        evidence = minutes + [dataclasses.replace(post, text=post.text[:400], ref=f"{_place(unit)} {post.ref}") for unit, _ in drafts for post in unit.posts]
        try:
            updates = self.writer.reconcile(listed, evidence)
        except (NoAnswer, Unverified, ValueError) as error:
            self.problems.append(f"残っている件を、ほかの記録と突き合わせられなかった（{error}）")
            return
        for update in updates:
            position = next(index for index, item in enumerate(listed) if item is update.target)
            if position >= len(raised):
                earlier[position - len(raised)][0].updates.append(update)
            else:
                raised[position][1].follow(update)

    def _write_all(self, drafts: list[tuple[Unit, Draft]]) -> None:
        for unit, draft in drafts:
            try:
                self._write(unit, draft)
            except (ChangedByOthers, OSError, ValueError) as error:
                traceback.print_exc()
                self.held[unit.name] = f"{type(error).__name__}: {error}"
        self.state["held"] = sorted(self.held)

    def _write(self, unit: Unit, draft: Draft) -> None:
        if draft.empty:
            self.quiet.append(unit.name)
        else:
            section = render(unit, draft, self.now.date())
            pages = self._new_pages(unit, draft, section)
            self.pages.replace(unit.page, pages.pop(unit.page))
            self.written.append(Written(unit, draft.title, section, [
                f"- {short(update.target)} → {update.text}（→ {_name(unit.page)}）" for update in draft.updates if update.finished]))
        if unit.kind == MAIL:
            self.mail["seen"].update(unit.mail_ids)
        else:
            self.marks[unit.name] = max(self.marks.get(unit.name, 0), unit.mark)
        self.pages.save_state()
        # 節を書いて印を進めてから、ほかの頁の未完了の行に印を付ける。ここでだめでも、節を二重に書かない
        for page in ([] if draft.empty else pages):
            try:
                self.pages.replace(page, pages[page])
                self.pages.save_state()
            except (ChangedByOthers, OSError, ValueError) as error:
                self.problems.append(f"{_name(page)} の未完了に、続きがあることを書けなかった（{error}）")

    def _new_pages(self, unit: Unit, draft: Draft, section: str) -> dict[str, str]:
        """この単位で変わる頁の、新しい中身。書く直前に読み直した版を土台にする。"""
        pages: dict[str, str] = {}
        for update in draft.updates:
            page = update.target.page
            text = pages.get(page) or self.outputs.read_shared(page)
            note = f" → **{self.now.month}/{self.now.day} の自動の節に続き**" + (f" **{MAYBE_DONE}**" if update.finished else "")
            pages[page] = note_on(text, OpenItem(page, update.target.line), note)
        text = pages.get(unit.page) or self.outputs.read_shared(unit.page)
        if not text and unit.page in self.source.catalog:
            raise ValueError("前からある頁が見えない")
        text = text or _blank_page(unit, self.now)
        last = unit.last
        stamp = f"{self.now:%Y-%m-%d}（原文は {last.month}/{last.day} {last:%H:%M} まで。見出しに「自動」とある節は、人が確かめる前のもの）"
        pages[unit.page] = add_section(text, section, stamp)
        return pages

    def _advance_mail(self, waiting: list[dt.datetime]) -> None:
        """1 週間より遅れて届くメールは無いとみなし、覚えておく ID を減らす。"""
        start = max(parse_time(self.mail["start"]), min([*waiting, self.now]) - dt.timedelta(days=7))
        self.mail.update(start=start.isoformat(), seen={key: date for key, date in self.mail["seen"].items() if parse_time(date) > start})

    def _overall(self) -> None:
        for kind, page in OVERALL.items():
            chosen = [one for one in self.written if one.unit.kind == kind]
            if not chosen:
                continue
            # 頁を作ったばかりの単位は昔の投稿から数えるので、期間はほかの頁で決める
            going = [one.unit for one in chosen if not one.unit.new_page] or [one.unit for one in chosen]
            days = period(min(unit.first for unit in going), max(unit.last for unit in going))
            stamp = f"{self.now:%Y-%m-%d}（{days} の分）"
            try:
                records = [(_name(one.unit.page), one.section) for one in chosen]
                draft = self.writer.overall(records)
                finished = [line for one in chosen for line in one.finished]
                if draft.items or finished:
                    section = render_overall(draft, finished, f"## {self.now:%Y-%m-%d} 更新（自動・{days} の動き）")
                    self.pages.replace(page, add_section(self.outputs.read_shared(page), section, stamp))
                    self.pages.save_state()
                threads = [one for one in chosen if _name(one.unit.page).startswith("スレッド_")]
                if threads:
                    lines = [f"## {self.now:%Y-%m-%d} 更新（自動・{days} に動きのあったスレッド）", ""]
                    lines += [f"- {one.unit.title}（{len(one.unit.posts)} 件）{one.title}　→ {_name(one.unit.page)}" for one in threads]
                    self.pages.replace(THREADS_OVERALL, add_section(self.outputs.read_shared(THREADS_OVERALL), "\n".join(lines) + "\n", stamp))
                    self.pages.save_state()
            except (NoAnswer, Unverified, ChangedByOthers, OSError, ValueError) as error:
                self.problems.append(f"全体のまとめ（{_name(page)}）を書けなかった（{error}）")

    def _mark_regenerated(self) -> None:
        """手で確かめる道具（digest_staleness.py）の印。書けなかった頁があるときは進めない。"""
        latest = [one.unit.last for one in self.written if one.unit.kind == DISCORD]
        if latest and not any(name.startswith(DISCORD) for name in self.held):
            stamp = {"ts": max(latest).astimezone(dt.timezone.utc).isoformat(), "date": f"{self.now:%Y-%m-%d}", "by": "auto"}
            try:
                self.outputs.write(REGENERATED, json.dumps(stamp, ensure_ascii=False, indent=2))
            except (ChangedByOthers, OSError) as error:
                self.problems.append(f"{REGENERATED} を書けなかった（{error}）")

    def status_page(self) -> str:
        counts = self.writer.counts
        lines = [
            "# digest の更新状況（自動）", "",
            f"- 最後の更新：{self.now:%Y-%m-%d %H:%M}（週 1 回の自動の更新）",
            f"- 書き足した頁：{len(self.written)}・書くことが無かった：{len(self.quiet)}・前の版のまま：{len(self.held)}",
            f"- 原文と合わず載せなかった項目：{counts['dropped']}・AI への問い合わせ：{counts['asked']} 回・トークン：{counts['tokens']}",
            "- 見出しに「自動」とある節は、人が確かめる前のもの。直すときは、その節を書き換えてよい（次の回は上書きしない）", "",
            "| 頁 | 対象 | 読んだ件数 | 見出し |", "|---|---|---|---|",
        ]
        lines += [f"| {one.unit.page} | {one.unit.title} | {len(one.unit.posts)} | {one.title} |" for one in self.written]
        for title, found in (("前の版のまま（次の回に読み直す）", [f"{name}：{why}" for name, why in self.held.items()]), ("見送ったこと", self.problems)):
            if found:
                lines += ["", f"## {title}", ""] + [f"- {line}" for line in found]
        return "\n".join(lines) + "\n"

    def summary(self) -> dict:
        return {"written": [one.unit.name for one in self.written], "quiet": self.quiet,
                "counts": dict(self.writer.counts), "refused": self.writer.refused}


def _place(unit: Unit) -> str:
    return "メール" if unit.kind == MAIL else unit.title.split("〔")[0]


def _name(page: str) -> str:
    return page.rpartition("/")[2]


def _blank_page(unit: Unit, now: dt.datetime) -> str:
    title = f"月次_{unit.name.partition(':')[2]}（メール）" if unit.kind == MAIL else f"{unit.title} digest"
    return f"# {title}\n\n- 作成: {now:%Y-%m-%d}（自動）\n"


def run(config: dict, trial: Path | None, now: dt.datetime | None = None) -> int:
    # 要約の段と同じ AI の使い方・伏せ字を土台にする
    rules = {**config.get("summaries", {}), **config["digests"]}
    return run_weekly(config, "digest", rules, trial, now, DigestRun)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="digest の週 1 回の更新")
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--trial", type=Path, help="ここに書くだけにする。今の digest は読むだけ")
    args = parser.parse_args(argv)
    return run(json.loads(args.config.read_text(encoding="utf-8")), args.trial)


if __name__ == "__main__":
    raise SystemExit(main())
