# -*- coding: utf-8 -*-
"""タスク候補の RACI の案(2026-12-19)の純ロジック。名前・ID はすべて合成。"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from iyakusai_bot import screening_raci as R  # noqa: E402
from iyakusai_bot.screening_logic import Message  # noqa: E402

NOW = datetime(2026, 12, 19, 10, 0, tzinfo=timezone.utc)
ALICE, BOB, CAROL = "1000000000000000001", "1000000000000000002", "1000000000000000003"


def person(uid, name, departments=(), history=(), raci=None, lead=0, overdue=0, posts=None):
    p = {"id": f"discord-{uid}", "name": name, "departments": list(departments), "lead": lead, "helper": 0,
         "overdue": overdue, "history": list(history)}
    if raci is not None:
        p["raciHistory"] = raci
    if posts is not None:
        p["posts"] = [{"name": n, "department": d} for n, d in posts]
    return p


ROSTER = [
    person(ALICE, "合成 花子", ["kaikei"], ["kaikei"], lead=2),
    person(BOB, "合成 太郎", ["kikaku"], [], {"accountable": ["kaikei"], "consulted": [], "informed": []}),
    person(CAROL, "合成 次郎", ["koho"]),
]


def msg(ref, author_id, text, ts=NOW):
    return Message(ref=ref, kind="discord", source="#会計課", trusted=True, ts=ts, author="名前", text=text,
                   link="", file_key="x", author_id=author_id)


class ParseRaciTests(unittest.TestCase):
    def setUp(self):
        self.refs = [msg("D1", BOB, "合成 花子 さん、領収書の締めをお願いします")]

    def parse(self, raw, tags=("kaikei",), explicit=None, activity=None, **more):
        return R.parse_raci(raw, more.pop("roster", ROSTER), tags, self.refs, activity or {}, explicit, **more)

    def test_keeps_only_bases_the_code_can_confirm(self):
        out = self.parse({
            "R": {"who": "P1", "basis": ["dept", "history", "talk"]},       # talk は D1 の発言者でない＝捨てる
            "A": [{"who": "kaikei", "basis": ["scope"]}],
            "C": [{"who": "P2", "basis": ["raci", "talk", "dept"]}],        # dept は企画課＝捨てる
            "I": [{"who": "P3", "basis": ["dept"]}],                        # 広報課は会計課の所属でない＝人ごと捨てる
        })
        self.assertEqual(out["R"]["ref"], f"discord-{ALICE}")
        # AI が書かなかった印(根拠に名前)も、コードが確かめた事実なので付く。確かめられない talk は付かない
        self.assertEqual(out["R"]["basis"], ["named", "history", "dept"])
        self.assertEqual(out["R"]["details"], ["根拠に名前（#会計課 12/19 19:00）", "会計課のタスクを担当した"])
        self.assertIn("主担当 2", out["R"]["facts"])
        self.assertEqual(out["A"], [{"kind": "dept", "ref": "kaikei", "name": "会計課", "basis": ["scope"],
                                     "details": ["担当範囲"]}])
        self.assertEqual([(e["ref"], e["basis"]) for e in out["C"]], [(f"discord-{BOB}", ["talk", "raci"])])
        self.assertEqual(out["I"], [])
        self.assertNotIn("alt", out)

    def test_named_is_checked_against_the_source_text(self):
        out = self.parse({"R": {"who": "P1", "basis": ["named"]}})
        self.assertIn("named", out["R"]["basis"])
        self.assertIsNone(self.parse({"R": {"who": "P3", "basis": ["named"]}}))

    def test_a_family_name_counts_only_with_an_honorific_and_only_when_it_is_one_person(self):
        roster = [person(ALICE, "見本 花子"), person(BOB, "架空太郎"), person(CAROL, "架空 次郎")]
        self.refs = [msg("D1", "9", "見本さんに確認してください。架空さんは欠席です")]
        self.assertIn("named", self.parse({"R": {"who": "P1", "basis": ["named"]}}, roster=roster)["R"]["basis"])
        self.assertIsNone(self.parse({"R": {"who": "P2", "basis": ["named"]}}, roster=roster))   # 2 人いて決まらない
        self.refs = [msg("D1", "9", "見本を 3 部印刷する")]
        self.assertIsNone(self.parse({"R": {"who": "P1", "basis": ["named"]}}, roster=roster))   # 名前ではない

    def test_out_of_roster_unknown_basis_and_free_text_are_dropped(self):
        self.assertIsNone(self.parse({"R": {"who": "P9", "basis": ["dept"]}}))
        self.assertIsNone(self.parse({"R": {"who": "合成 花子", "basis": ["dept"]}}))
        self.assertIsNone(self.parse({"R": {"who": "P1", "basis": ["頼れる人"]}}))
        self.assertIsNone(self.parse("P1"))
        self.assertIsNone(self.parse({"R": {"who": "P1", "basis": True}, "A": [{"who": "kaikei", "basis": "scope"}]}))
        self.assertIsNone(R.parse_raci({"R": {"who": "P1", "basis": ["dept"]}}, [], ("kaikei",), self.refs, {}, None))

    def test_explicit_assignee_wins_and_is_not_repeated_in_other_roles(self):
        out = self.parse({"R": {"who": "P2", "basis": ["talk"]}, "C": [{"who": "P1", "basis": ["dept"]},
                                                                      {"who": "P2", "basis": ["talk"]}]},
                         explicit=ALICE)
        self.assertIsNone(out["R"])
        self.assertEqual([e["ref"] for e in out["C"]], [f"discord-{BOB}"])

    def test_a_name_in_the_source_that_could_not_be_matched_still_keeps_r_out(self):
        out = R.parse_raci({"R": {"who": "P1", "basis": ["dept"]}, "A": [{"who": "kaikei", "basis": ["scope"]}]},
                           ROSTER, ("kaikei",), self.refs, {}, None, explicit_named=True)
        self.assertIsNone(out["R"])
        self.assertEqual([e["ref"] for e in out["A"]], ["kaikei"])

    def test_limits_and_one_role_per_person(self):
        out = self.parse({"R": {"who": "P1", "basis": ["dept"]},
                          "A": [{"who": "kaikei", "basis": ["scope"]}, {"who": "yakuin", "basis": ["scope"]}],
                          "C": [{"who": "P1", "basis": ["dept"]}, {"who": "kaikei", "basis": ["scope"]},
                                {"who": "soumu", "basis": ["scope"]}]})
        self.assertEqual([e["ref"] for e in out["A"]], ["kaikei"])     # A は 1 つ。次の人は「ほかの候補」
        self.assertEqual([e["ref"] for e in out["alt"]["A"]], ["yakuin"])
        self.assertEqual([e["ref"] for e in out["C"]], ["soumu"])      # R の人・A の部局は重ねない(総務部は会計課の部)

    def test_a_department_whose_member_spoke_may_be_consulted(self):
        out = self.parse({"C": [{"who": "kikaku", "basis": ["talk"]}, {"who": "koho", "basis": ["talk"]}]})
        self.assertEqual([(e["ref"], e["basis"], e["details"]) for e in out["C"]],
                         [("kikaku", ["talk"], ["この部局の人が根拠で発言"])])   # D1 は企画課の人

    def test_departments_must_be_related_and_never_r(self):
        self.assertIsNone(self.parse({"R": {"who": "kaikei", "basis": ["scope"]}}))
        self.assertIsNone(self.parse({"C": [{"who": "koho", "basis": ["scope"]}]}))
        out = self.parse({"I": [{"who": "yakuin", "basis": ["scope"]}]})
        self.assertEqual(out["I"][0]["ref"], "yakuin")

    def test_active_needs_messages_in_the_department_rooms(self):
        busy = {CAROL: Counter({"会計課": 4})}
        quiet = {CAROL: Counter({"会計課": 1, "雑談": 30})}
        out = self.parse({"I": [{"who": "P3", "basis": ["active"]}]}, activity=busy)
        # 最近の発言だけの人は、チェックを付けない「ほかの候補」に置く(報告に入ると DM が届くため)
        self.assertEqual(out["I"], [])
        self.assertEqual(out["alt"]["I"][0]["details"], ["この部局の部屋で直近 30 日に 4 回発言"])
        self.assertIsNone(self.parse({"I": [{"who": "P3", "basis": ["active"]}]}, activity=quiet))


TASKS = [
    R.TaskPeople(12, "領収書を集めて会計課に渡す", ("kaikei",), ALICE, (CAROL,), {"accountable": (BOB,)}),
    R.TaskPeople(13, "領収書の締め日を決める", ("kaikei", "soumu"), ALICE, (), {"consulted": (BOB,), "informed": ("77",)}),
    R.TaskPeople(14, "看板の色を決める", ("koho",), CAROL),
]


class DetailedRaciTests(unittest.TestCase):
    """人の名前・役職・似たタスク・ほかの候補(2026-12-27)。"""

    ROSTER = [
        person(ALICE, "合成 花子", ["kaikei"], ["kaikei"], posts=[("会計課長", "kaikei")]),
        person(BOB, "合成 太郎", ["kikaku"], [], posts=[("委員長", None), ("内務部長", "naimu")]),
        person(CAROL, "合成 次郎", ["koho"]),
    ]

    def setUp(self):
        self.refs = [msg("D1", "9", "領収書の締めをお願いします")]

    def parse(self, raw, tags=("kaikei",), explicit=None, **more):
        return R.parse_raci(raw, self.ROSTER, tags, self.refs, {}, explicit, tasks=TASKS, title="領収書を集める", **more)

    def test_a_post_counts_for_its_department_and_its_parts(self):
        out = self.parse({"A": [{"who": "P1", "basis": ["post"]}]})
        self.assertEqual(out["A"][0]["details"][0], "会計課長")
        self.assertIsNone(self.parse({"A": [{"who": "P2", "basis": ["post"]}]}))          # 内務部長・委員長は会計課の長でない
        self.assertEqual(self.parse({"A": [{"who": "P2", "basis": ["post"]}]}, tags=("kikaku",))["A"][0]["details"][0],
                         "内務部長")                                                       # 企画課の部の長
        # 部局を持たない役職は、役員会の仕事か、部をまたぐ仕事のときだけ
        self.assertEqual(self.parse({"A": [{"who": "P2", "basis": ["post"]}]}, tags=("yakuin",))["A"][0]["details"][0],
                         "委員長")
        self.assertEqual(self.parse({"A": [{"who": "P2", "basis": ["post"]}]}, tags=("kaikei", "koho"))["A"][0]["details"][0],
                         "委員長")

    def test_a_similar_task_must_really_have_the_person_in_it(self):
        out = self.parse({"R": [{"who": "P3", "basis": ["task"], "tasks": ["T12"]}],
                          "C": [{"who": "P2", "basis": ["task"], "tasks": ["T12", "T13", "T99", 5, "x"]}]})
        self.assertEqual(out["R"]["details"][0], "似たタスク #12「領収書を集めて会計課に渡す」の副担当")
        self.assertEqual(out["alt"]["C"][0]["details"][0],
                         "似たタスク #12「領収書を集めて会計課に渡す」の承認、#13「領収書の締め日を決める」の相談")
        self.assertIsNone(self.parse({"R": [{"who": "P2", "basis": ["task"], "tasks": ["T14"]}]}))   # 入っていない
        self.assertIsNone(self.parse({"R": [{"who": "P3", "basis": ["task"], "tasks": ["T14"]}]}))   # 部局も題も違う
        self.assertIsNone(self.parse({"R": [{"who": "P3", "basis": ["task"]}]}))                     # 番号が無い

    def test_counts_are_tasks_not_departments(self):
        out = self.parse({"C": [{"who": "P2", "basis": ["raci"], "sure": True}]}, tags=("kaikei", "soumu"))
        self.assertIn("この部局のタスクで承認 1・相談 1", out["alt"]["C"][0]["details"])     # #13 は 2 部局でも 1 件

    def test_the_first_is_the_suggestion_and_the_rest_are_others(self):
        out = self.parse({"R": [{"who": "P1", "basis": ["dept"]}, {"who": "P3", "basis": ["task"], "tasks": ["T12"]}],
                          "A": [{"who": "P2", "basis": ["raci"]}, {"who": "kaikei", "basis": ["scope"]},
                                {"who": "P1", "basis": ["post"]}],
                          "C": [{"who": "P3", "basis": ["task"], "tasks": ["T12"]}]})
        self.assertEqual(out["R"]["ref"], f"discord-{ALICE}")
        self.assertEqual([e["ref"] for e in out["A"]], [f"discord-{BOB}"])
        self.assertEqual([e["ref"] for e in out["alt"]["A"]], ["kaikei"])      # 主担当の案の人は承認の候補に出さない
        self.assertEqual([e["ref"] for e in out["C"]], [f"discord-{CAROL}"])
        self.assertEqual([e["ref"] for e in out["alt"]["R"]], [f"discord-{CAROL}"])   # 相談の案の人でも、主担当の代わりには出す

    def test_unsure_or_loosely_tied_people_are_not_ticked(self):
        out = self.parse({"C": [{"who": "P1", "basis": ["post"], "sure": False}, {"who": "P2", "basis": ["raci"]}],
                          "I": [{"who": "P1", "basis": ["post"]}, {"who": "yakuin", "basis": ["scope"], "sure": False}]})
        self.assertEqual(out["C"], [])
        self.assertEqual([e["ref"] for e in out["alt"]["C"]], [f"discord-{BOB}"])     # P1 は報告の案に入ったので出さない
        self.assertEqual([e["ref"] for e in out["I"]], [f"discord-{ALICE}"])
        self.assertEqual([e["ref"] for e in out["alt"]["I"]], ["yakuin"])

    def test_only_those_who_did_a_similar_task_are_tied_to_it(self):
        """承認・相談・報告の欄は AI の一括の割り振りが多い。それだけの人は、相談・報告の案に入れない。"""
        for who, number, ticked in (("P1", "T13", True), ("P3", "T12", True), ("P2", "T12", False), ("P2", "T13", False)):
            out = self.parse({"C": [{"who": who, "basis": ["task"], "tasks": [number], "sure": True}]}, tags=("soumu", "kaikei"))
            self.assertEqual((bool(out["C"]), "alt" in out), (ticked, not ticked), (who, number))

    def test_an_explicit_assignee_has_no_other_r(self):
        out = self.parse({"R": [{"who": "P1", "basis": ["dept"]}, {"who": "P3", "basis": ["task"], "tasks": ["T12"]}],
                          "A": [{"who": "kaikei", "basis": ["scope"]}]}, explicit=BOB)
        self.assertIsNone(out["R"])
        self.assertNotIn("alt", out)


class InheritTests(unittest.TestCase):
    STORED = {"v": 2, "R": {"kind": "user", "ref": f"discord-{ALICE}"},
              "A": [{"kind": "dept", "ref": "kaikei"}], "C": [{"kind": "user", "ref": f"discord-{BOB}"}], "I": [],
              "alt": {"R": [{"kind": "user", "ref": f"discord-{CAROL}"}], "I": [{"kind": "user", "ref": f"discord-{BOB}"}]}}

    def test_a_returned_candidate_keeps_its_suggestion(self):
        self.assertEqual(R.inherit_raci(self.STORED, ("kaikei",), ("kaikei", "soumu"), None, False), self.STORED)

    def test_a_named_assignee_replaces_the_guess(self):
        out = R.inherit_raci(self.STORED, ("kaikei",), ("kaikei",), BOB, True)
        self.assertEqual((out["R"], out["C"]), (None, []))
        self.assertNotIn("alt", out)
        self.assertEqual(out["A"], self.STORED["A"])

    def test_another_department_or_nothing_stored(self):
        self.assertIsNone(R.inherit_raci(self.STORED, ("kaikei",), ("koho",), None, False))
        self.assertIsNone(R.inherit_raci(None, ("kaikei",), ("kaikei",), None, False))


class ChosenTests(unittest.TestCase):
    SUGGESTION = {"v": 1, "R": {"kind": "user", "ref": f"discord-{ALICE}", "name": "合成 花子", "basis": ["dept"]},
                  "A": [{"kind": "dept", "ref": "kaikei", "name": "会計課", "basis": ["scope"]}],
                  "C": [{"kind": "user", "ref": f"discord-{BOB}", "name": "合成 太郎", "basis": ["talk"]}],
                  "I": [{"kind": "user", "ref": f"discord-{CAROL}", "name": "合成 次郎", "basis": ["active"]}]}

    def test_everything_unless_skipped(self):
        assignee, raci, keys = R.chosen(self.SUGGESTION, [])
        self.assertEqual(assignee, int(ALICE))
        self.assertEqual(raci, {"accountable": [("dept", "kaikei")], "consulted": [("user", int(BOB))],
                                "informed": [("user", int(CAROL))]})
        self.assertEqual(len(keys), 4)

    def test_skipped_and_unknown_keys(self):
        assignee, raci, keys = R.chosen(self.SUGGESTION, [f"R:user:discord-{ALICE}", "C:user:discord-1", "I:dept:x"])
        self.assertIsNone(assignee)
        self.assertEqual(set(raci), {"accountable", "consulted", "informed"})
        assignee, raci, _ = R.chosen(self.SUGGESTION, [f"I:user:discord-{CAROL}", "A:dept:kaikei"])
        self.assertEqual(raci, {"consulted": [("user", int(BOB))]})

    def test_no_suggestion(self):
        self.assertEqual(R.chosen(None, []), (None, {}, []))

    OTHERS = {**SUGGESTION, "alt": {
        "R": [{"kind": "user", "ref": f"discord-{BOB}", "name": "合成 太郎", "basis": ["dept"]}],
        "A": [{"kind": "dept", "ref": "yakuin", "name": "役員会", "basis": ["scope"]}],
        "I": [{"kind": "dept", "ref": "koho", "name": "広報課", "basis": ["scope"]}]}}

    def test_others_go_in_only_when_picked(self):
        self.assertEqual(R.chosen(self.OTHERS, []), R.chosen(self.SUGGESTION, []))
        _, raci, _ = R.chosen(self.OTHERS, [], ["I:dept:koho", "I:dept:kaijo"])
        self.assertEqual(raci["informed"], [("user", int(CAROL)), ("dept", "koho")])

    def test_a_picked_r_or_a_replaces_the_suggested_one(self):
        """画面は入れ替えで元の案を外して送る。外し忘れた形で届いても、主担当と承認は 1 つ・同じ人は 1 つの役。"""
        for skip in ([], [f"R:user:discord-{ALICE}", "A:dept:kaikei", f"C:user:discord-{BOB}"]):
            assignee, raci, _ = R.chosen(self.OTHERS, skip, [f"R:user:discord-{BOB}", "A:dept:yakuin"])
            self.assertEqual(assignee, int(BOB))
            self.assertEqual(raci, {"accountable": [("dept", "yakuin")], "informed": [("user", int(CAROL))]})


class RosterFileTests(unittest.TestCase):
    def test_written_roster_is_read_while_fresh(self):
        with tempfile.TemporaryDirectory() as d:
            path = R.roster_path(Path(d) / "candidates.sqlite3")
            R.write_roster(path, ROSTER, NOW)
            self.assertEqual([p["name"] for p in R.read_roster(path, NOW + timedelta(hours=1))],
                             ["合成 花子", "合成 太郎", "合成 次郎"])
            self.assertEqual(R.read_roster(path, NOW + timedelta(hours=7)), [])
            path.write_text("{", encoding="utf-8")
            self.assertEqual(R.read_roster(path, NOW), [])
            self.assertEqual(R.read_roster(Path(d) / "none.json", NOW), [])


class ActivityTests(unittest.TestCase):
    def test_counts_recent_messages_of_roster_people_by_room(self):
        with tempfile.TemporaryDirectory() as d:
            lines = [
                {"author_id": ALICE, "ts": (NOW - timedelta(days=1)).isoformat()},
                {"author_id": ALICE, "ts": (NOW - timedelta(days=2)).isoformat()},
                {"author_id": ALICE, "ts": (NOW - timedelta(days=40)).isoformat()},   # 30 日より前
                {"author_id": "999", "ts": NOW.isoformat()},                         # 名簿の外
                {"author_id": BOB, "ts": NOW.isoformat(), "bot": True},              # Bot の投稿
            ]
            for name in ("会計課__1500000000000000001", "会計課__スレッド_締め__1500000000000000002"):
                (Path(d) / f"{name}.jsonl").write_text("\n".join(json.dumps(x) for x in lines) + "\nnot json\n",
                                                       encoding="utf-8")
            os.utime(Path(d) / "会計課__1500000000000000001.jsonl", (NOW.timestamp(), NOW.timestamp()))
            os.utime(Path(d) / "会計課__スレッド_締め__1500000000000000002.jsonl", (NOW.timestamp(), NOW.timestamp()))
            got = R.recent_activity(Path(d), NOW, {ALICE, BOB})
            self.assertEqual(got, {ALICE: Counter({"会計課": 4})})


class PromptTests(unittest.TestCase):
    def test_block_lists_people_by_number_with_counted_facts(self):
        refs = [msg("D3", BOB, "相談です")]
        block = R.prompt_block(ROSTER, {ALICE: Counter({"会計課": 5})}, refs)
        self.assertIn("- P1 合成 花子（会計課｜主担当 2", block)
        self.assertIn("直近 30 日の発言: 会計課 5", block)
        self.assertIn("承認に入ったことのある部局: 会計課", block)
        self.assertIn("今回の資料での発言: D3", block)
        self.assertNotIn(ALICE, block)            # Discord の ID は AI に渡さない
        self.assertEqual(R.prompt_block([], {}, refs), "")

    def test_block_and_lines_show_who_was_in_the_tasks(self):
        roster = DetailedRaciTests.ROSTER
        block = R.prompt_block(roster, {}, [], TASKS, known=R.task_lines(TASKS, roster, ("kaikei",)))
        self.assertIn("｜役職: 会計課長｜担当したタスクの数: 会計課 2・総務部 1", block)
        self.assertIn("｜承認に入ったタスクの数: 会計課 1｜相談に入ったタスクの数: 会計課 1・総務部 1", block)
        self.assertIn("- T13 [会計課・総務部] 領収書の締め日を決める（主担当 P1・相談 P2）", block)   # 名簿の外の人は出さない
        self.assertNotIn("T14", block)
        self.assertNotIn(ALICE, block)


if __name__ == "__main__":
    unittest.main()
