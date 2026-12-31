# -*- coding: utf-8 -*-
"""タスク候補の RACI の案(2026-12-19)を、TaskScreening Cog の［起票する］と［今すぐ抽出する］で確かめる。

test_screening_cog.py と同じ偽の Discord オブジェクトと一時的な /todo の SQLite を使う(実際の Discord には接続しない)。
名前・ID はすべて合成。
"""

from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from test_screening_cog import CHANNEL, GUILD, OTHER, USER, Bot, Channel, Itx, Message, row  # noqa: E402

from iyakusai_bot import screening_cog as C  # noqa: E402
from iyakusai_bot import screening_logic as L  # noqa: E402
from iyakusai_bot import screening_run as R  # noqa: E402
from iyakusai_bot.screening_raci import roster_path, write_roster  # noqa: E402
from iyakusai_bot.screening_store import ScreeningStore  # noqa: E402
from iyakusai_bot.task_cog import Access  # noqa: E402
from iyakusai_bot.task_domain import Actor, Scope  # noqa: E402
from iyakusai_bot.task_store import TaskSettings, TaskStore  # noqa: E402

ABSENT = 9099   # サーバーにいない人(Guild.get_member が None・fetch_member は NotFound)

SUGGESTION = {"v": 1, "R": {"kind": "user", "ref": f"discord-{USER}", "name": "合成 花子", "basis": ["dept"]},
              "A": [{"kind": "dept", "ref": "kaikei", "name": "会計課", "basis": ["scope"]}],
              "C": [{"kind": "user", "ref": f"discord-{OTHER}", "name": "合成 太郎", "basis": ["talk"]}],
              "I": [{"kind": "user", "ref": f"discord-{ABSENT}", "name": "合成 次郎", "basis": ["active"]}]}


class RaciApprove(unittest.TestCase):
    def setUp(self):
        base = Path(os.environ.get("SCREENING_TEST_DIR", Path.home() / ".iyakusai/task-screening/test-tmp"))
        base.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.dir = Path(tempfile.mkdtemp(dir=base))
        self.tasks = TaskStore.open(self.dir / "tasks")
        self.store = ScreeningStore.open(self.dir / "cand.sqlite3")
        settings = TaskSettings(enabled=True, guild_ids=(GUILD,), channel_ids=(), store_dir=self.dir / "tasks")
        self.cog = C.TaskScreening(Bot(), settings, self.tasks, self.store, trigger_path=self.dir / "followup.request",
                                   run_trigger_path=self.dir / "run.request")
        self.channel = Channel()
        self.cog._channel = lambda c: self.channel

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def access(self, uid):
        return Access(scope=Scope(GUILD, CHANNEL), actor=Actor(user_id=uid, operation_id="x" * 10),
                      guild=self.channel.guild, channel=self.channel)

    def posted(self, fp, title, assignee_id=None, assignee_name=None):
        run = self.store.start_run()
        values = row(fp, "review", title, assignee_id)
        if assignee_name:
            values["assignee_name"] = assignee_name
        cid = self.store.add(run, values)
        self.store.claim_new(10)
        self.store.transition(cid, "publishing", "posted")
        self.store.put_raci(cid, SUGGESTION)
        return cid

    def approve(self, cid, choice):
        itx = Itx(Message(1, "候補"))
        if choice is not None:
            itx.raci_choice = choice
        return asyncio.run(self.cog._approve(itx, self.access(OTHER), self.store.get(cid)))

    def task(self, number):
        return self.tasks.get_task(Scope(GUILD, CHANNEL), number).task

    def notices(self):
        """Bot が DM で届ける知らせの送り待ち(人・役)。"""
        con = sqlite3.connect(self.tasks.db_path)
        try:
            return sorted(con.execute("SELECT user_id, role FROM task_notices WHERE event='added'").fetchall())
        finally:
            con.close()

    def test_the_kept_suggestion_goes_into_the_task_with_its_notices(self):
        cid = self.posted("r1", "領収書を集める")
        text = self.approve(cid, {"skip": []})
        task = self.task(1)
        self.assertEqual(task.assignee_id, USER)                                  # 推測の R を主担当に
        self.assertEqual(task.accountable, (("dept", "kaikei"),))
        self.assertEqual(task.consulted, (("user", OTHER),))
        self.assertEqual(task.informed, ())                                       # サーバーにいない人は入れない
        self.assertIn("RACI の案から入れたもの", text)
        self.assertIn("主担当 合成 花子", text)
        self.assertIn("サーバーにいないため入れなかった 合成 次郎", text)
        # DM は残した人だけ(部局には出さない・押した本人 OTHER には出さない＝今のタスクの決まり)
        self.assertEqual(self.notices(), [])

    def test_skipped_entries_stay_out(self):
        cid = self.posted("r2", "看板を頼む")
        self.approve(cid, {"skip": [f"R:user:discord-{USER}", "A:dept:kaikei"]})
        task = self.task(1)
        self.assertIsNone(task.assignee_id)
        self.assertEqual(task.accountable, ())
        self.assertEqual(task.consulted, (("user", OTHER),))

    def test_a_picked_other_replaces_the_suggestion(self):
        """「ほかの候補」(2026-12-27)から主担当を選ぶと入れ替わり、選んでいない候補は入らない。"""
        cid = self.posted("r8", "名札を並べる")
        self.store.put_raci(cid, {**SUGGESTION, "C": [], "alt": {
            "R": [{"kind": "user", "ref": f"discord-{OTHER}", "name": "合成 太郎", "basis": ["dept"]}],
            "C": [{"kind": "dept", "ref": "koho", "name": "広報課", "basis": ["scope"]}]}})
        text = self.approve(cid, {"skip": [f"R:user:discord-{USER}"], "pick": [f"R:user:discord-{OTHER}"]})
        task = self.task(1)
        self.assertEqual(task.assignee_id, OTHER)
        self.assertEqual(task.consulted, ())
        self.assertIn("主担当 合成 太郎", text)

    def test_dm_goes_to_the_kept_people_only(self):
        cid = self.posted("r5", "会計の締めを知らせる")
        itx = Itx(Message(1, "候補"))
        itx.raci_choice = {"skip": []}
        asyncio.run(self.cog._approve(itx, self.access(USER), self.store.get(cid)))   # 押したのは USER
        self.assertEqual(self.notices(), [(OTHER, "consulted")])
        cid2 = self.posted("r6", "会計の締めを確かめる")
        itx2 = Itx(Message(2, "候補"))
        itx2.raci_choice = {"skip": [f"C:user:discord-{OTHER}"]}
        asyncio.run(self.cog._approve(itx2, self.access(USER), self.store.get(cid2)))
        self.assertEqual(self.notices(), [(OTHER, "consulted")])      # 外した人には増えない

    def test_a_name_in_the_source_keeps_the_guess_out_of_the_assignee(self):
        cid = self.posted("r7", "受付の名札を作る", assignee_name="合成 三郎")   # 原文に名前・ID は引けない
        self.approve(cid, {"skip": []})
        task = self.task(1)
        self.assertIsNone(task.assignee_id)
        self.assertEqual(task.accountable, (("dept", "kaikei"),))

    def test_without_a_choice_nothing_is_added(self):
        """Discord のボタン・古いアプリ(画面で案を見ていない)では、今までどおり何も足さない。"""
        cid = self.posted("r3", "会場図を直す")
        text = self.approve(cid, None)
        task = self.task(1)
        self.assertIsNone(task.assignee_id)
        self.assertEqual((task.accountable, task.consulted, task.informed), ((), (), ()))
        self.assertNotIn("RACI", text)
        self.assertEqual(self.notices(), [])

    def test_an_explicit_assignee_is_kept(self):
        cid = self.posted("r4", "業者に連絡する", assignee_id=OTHER)
        self.approve(cid, {"skip": []})
        task = self.task(1)
        self.assertEqual(task.assignee_id, OTHER)

    HELPER = {"kind": "user", "ref": f"discord-{USER}", "name": "合成 花子", "basis": ["comment"]}

    def test_a_helper_goes_in_beside_the_lead(self):
        """差し戻しで指定した副担当(2026-12-28)がタスクの副担当に入る。"""
        cid = self.posted("r9", "追加で連絡する", assignee_id=OTHER, assignee_name="太郎君")
        self.store.put_raci(cid, {**SUGGESTION, "R": None, "H": [self.HELPER], "C": [], "I": []})
        text = self.approve(cid, {"skip": []})
        task = self.task(1)
        self.assertEqual((task.assignee_id, task.helpers), (OTHER, (USER,)))
        self.assertIn("副担当 合成 花子", text)

    def test_a_helper_goes_in_without_a_lead_too(self):
        cid = self.posted("r10", "追加で電話する")
        self.store.put_raci(cid, {**SUGGESTION, "R": None, "H": [self.HELPER], "C": [], "I": []})
        text = self.approve(cid, {"skip": []})
        task = self.task(1)
        self.assertEqual((task.assignee_id, task.helpers), (None, (USER,)))
        self.assertIn("副担当 合成 花子", text)
        absent = {**self.HELPER, "ref": f"discord-{ABSENT}", "name": "合成 次郎"}
        cid = self.posted("r11", "追加で訪ねる", assignee_id=OTHER)
        self.store.put_raci(cid, {**SUGGESTION, "R": None, "H": [absent, self.HELPER], "C": [], "I": []})
        text = self.approve(cid, {"skip": [f"H:user:discord-{USER}"]})
        self.assertEqual(self.task(2).helpers, ())
        self.assertIn("サーバーにいないため入れなかった 合成 次郎", text)


class RosterOnRun(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.store = ScreeningStore.open(self.dir / "cand.sqlite3")
        settings = TaskSettings(enabled=True, guild_ids=(GUILD,), channel_ids=(), store_dir=self.dir / "tasks")
        self.cog = C.TaskScreening(Bot(), settings, None, self.store, run_trigger_path=self.dir / "run.request")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_roster_is_placed_with_the_request_and_an_old_one_is_removed(self):
        now = datetime(2026, 12, 19, 1, 0, tzinfo=timezone.utc)
        roster = [{"id": f"discord-{USER}", "name": "合成 花子", "departments": ["kaikei"], "lead": 0, "helper": 0,
                   "overdue": 0, "history": []}]
        accepted, _ = self.cog.request_run("合成 花子", now, roster)
        self.assertTrue(accepted)
        placed = json.loads(roster_path(self.store.path).read_text(encoding="utf-8"))
        self.assertEqual(placed["roster"], roster)
        self.store.set_meta(C.RUN_REQUEST_META, None)
        self.store.start_run()
        later = datetime(2026, 12, 19, 2, 0, tzinfo=timezone.utc)
        with self.store._connect() as con:
            con.execute("UPDATE runs SET finished_at=?, status='ok'", (later.isoformat(),))
        accepted, _ = self.cog.request_run("合成 花子", later, None)
        self.assertTrue(accepted)
        self.assertFalse(roster_path(self.store.path).exists())


class RaciOnScreening(unittest.TestCase):
    """抽出と差し戻しの修正(2026-12-27)を、一時の台帳・タスクの DB・決まった AI の答えで通す。"""

    ROSTER = [{"id": f"discord-{USER}", "name": "合成 花子", "departments": ["kaikei"], "lead": 0, "helper": 0,
               "overdue": 0, "history": [], "posts": [{"name": "会計課長", "department": "kaikei"}]},
              {"id": f"discord-{OTHER}", "name": "合成 太郎", "departments": ["kikaku"], "lead": 0, "helper": 0,
               "overdue": 0, "history": []}]

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        (self.dir / "raw").mkdir()
        tasks = TaskStore.open(self.dir / "tasks")
        tasks.create(Actor(user_id=USER, operation_id="t" * 10), Scope(GUILD, CHANNEL), title="領収書を集めて渡す",
                     description="", assignee_id=OTHER, deadline=None, requirements={}, tags=["kaikei"],
                     raci={"accountable": [("user", USER)]})
        self.cfg = {"guild_id": str(GUILD), "discord_raw_dir": str(self.dir / "raw"), "task_db": str(tasks.db_path),
                    "store_path": str(self.dir / "candidates.sqlite3"),
                    "routes": [{"key": "soumu", "label": "総務部", "channel_id": str(CHANNEL)}]}
        self.store = ScreeningStore.open(Path(self.cfg["store_path"]))
        self.prompts: list[str] = []

    def answer(self, data):
        def reply(prompt, _conf):
            self.prompts.append(prompt)
            return json.dumps(data, ensure_ascii=False)
        return mock.patch.object(R, "ask_claude", side_effect=reply)

    def roster(self):
        write_roster(roster_path(self.store.path), self.ROSTER, datetime.now(timezone.utc))

    RACI = {"R": [{"who": "P2", "basis": ["task"], "tasks": ["T1"]}], "A": [{"who": "P1", "basis": ["post"]}],
            "C": [], "I": [{"who": "yakuin", "basis": ["scope"], "sure": False}]}

    def screen(self):
        message = L.Message(ref="", kind="discord", source="#会計課", trusted=True, ts=datetime.now(timezone.utc),
                            author="合成 花子", text="領収書を集めて会計課に渡してください", link="", file_key="x",
                            author_id=str(USER))
        with mock.patch.object(R, "read_discord", return_value=[message]), self.answer({"candidates": [{
                "title": "12 月分の証憑を集める", "tags": ["kaikei"], "kind": "new", "confidence": "medium",
                "refs": ["D1"], "quote": "領収書を集めて会計課に渡してください", "raci": self.RACI}]}):
            self.assertEqual(R.run(self.cfg, dry_run=False, lookback_hours=None, print_prompt=False), 0)
        (found,) = self.store.recent(1)
        return found.id

    def test_the_suggestion_rests_on_the_tasks_people_were_in(self):
        self.roster()
        raci = self.store.raci_of(self.screen())
        self.assertIn("- T1 [会計課] 領収書を集めて渡す（タスク・未着手・主担当 P2・承認 P1）", self.prompts[0])
        self.assertEqual(raci["R"]["details"][0], "似たタスク #1「領収書を集めて渡す」の主担当")
        self.assertEqual(raci["A"][0]["details"][0], "会計課長")
        self.assertEqual([e["ref"] for e in raci["alt"]["I"]], ["yakuin"])

    def test_without_a_roster_the_prompt_is_as_before(self):
        self.assertIsNone(self.store.raci_of(self.screen()))
        self.assertIn("- [会計課] 領収書を集めて渡す（タスク・未着手）", self.prompts[0])
        self.assertNotIn("RACI", self.prompts[0])

    def returned(self, comment="題名を短く"):
        self.roster()
        cid = self.screen()
        self.store.claim_new(10)
        self.store.transition(cid, "publishing", "posted")
        self.store.transition(cid, "posted", "returned", decided_by=USER, comment=comment,
                              log=("return", USER, comment, None, ""))
        return cid

    def revise(self, cid, book=None, **item):
        with self.answer({"revisions": [{"candidate": f"C{cid}", "note": "短くした", "items": [
                {"title": "証憑を集める", "tags": ["kaikei"], "assignee": None, "deadline": None, **item}]}]}):
            R.revise_returned(self.cfg, self.store, R.routes_from(self.cfg), L.NameBook(book), datetime.now(timezone.utc))
        return next(c.id for c in self.store.recent(1) if c.id != cid)

    def test_a_revision_changes_only_the_roles_the_comment_is_about(self):
        """RACI に触れていないコメントでは、AI が別の案を書いても元の案のまま(2026-12-28)。"""
        cid = self.returned()
        raci = self.store.raci_of(self.revise(cid, raci={"touched": [], "A": [{"who": "yakuin", "basis": ["scope"]}]}))
        self.assertIn("- T1 [会計課] 領収書を集めて渡す（主担当 P2・承認 P1）", self.prompts[-1])
        self.assertIn("今の RACI の案: 主担当(R) P2 合成 太郎(案)／副担当(H) なし／承認(A) P1 合成 花子", self.prompts[-1])
        self.assertEqual(raci, self.store.raci_of(cid))

    def test_a_revision_puts_in_the_people_the_comment_names(self):
        """翌日の差し戻し(名簿は前の抽出のもの): 主担当・副担当・報告の指定が、候補と案の両方に入る。"""
        cid = self.returned("主担当は花子さん、副担当は太郎君で。報告は広報課に")
        path = roster_path(self.store.path)
        old = json.loads(path.read_text(encoding="utf-8"))
        old["at"] = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
        path.write_text(json.dumps(old, ensure_ascii=False), encoding="utf-8")
        new = self.revise(cid, assignee="花子さん", raci={"touched": ["R", "H", "I"], "H": [{"who": "P2", "basis": ["comment"]}],
                                                       "I": [{"who": "koho", "basis": ["comment"]}]})
        found, raci = self.store.get(new), self.store.raci_of(new)
        self.assertEqual((found.assignee_name, found.assignee_id), ("花子さん", USER))
        self.assertIsNone(raci["R"])
        self.assertEqual([e["name"] for e in raci["H"]], ["合成 太郎"])
        self.assertEqual([e["name"] for e in raci["I"]], ["広報課"])
        self.assertEqual(raci["A"], [])                     # 承認の案だった花子さんは主担当になった

    def test_a_revision_without_any_roster_reads_the_names_of_discord(self):
        cid = self.returned("副担当は太郎君で")
        roster_path(self.store.path).unlink()
        book = {"people": {str(USER): {"nick": "合成 花子"}, str(OTHER): {"nick": "合成 太郎"}}}
        raci = self.store.raci_of(self.revise(cid, book, raci={"touched": ["H"], "H": [{"who": "P2", "basis": ["comment"]}]}))
        self.assertEqual([e["name"] for e in raci["H"]], ["合成 太郎"])
        self.assertIsNone(raci["R"])                        # 主担当の案だった人は副担当に移る

    def test_a_revision_without_a_roster_keeps_the_earlier_suggestion(self):
        cid = self.returned()
        roster_path(self.store.path).unlink()
        self.assertEqual(self.store.raci_of(self.revise(cid)), self.store.raci_of(cid))
        self.assertNotIn("RACI", self.prompts[-1])


if __name__ == "__main__":
    unittest.main()
