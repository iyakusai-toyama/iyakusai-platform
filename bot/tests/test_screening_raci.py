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


def person(uid, name, departments=(), history=(), raci=None, lead=0, overdue=0):
    p = {"id": f"discord-{uid}", "name": name, "departments": list(departments), "lead": lead, "helper": 0,
         "overdue": overdue, "history": list(history)}
    if raci is not None:
        p["raciHistory"] = raci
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

    def parse(self, raw, tags=("kaikei",), explicit=None, activity=None):
        return R.parse_raci(raw, ROSTER, tags, self.refs, activity or {}, explicit)

    def test_keeps_only_bases_the_code_can_confirm(self):
        out = self.parse({
            "R": {"who": "P1", "basis": ["dept", "history", "talk"]},       # talk は D1 の発言者でない＝捨てる
            "A": [{"who": "kaikei", "basis": ["scope"]}],
            "C": [{"who": "P2", "basis": ["raci", "talk", "dept"]}],        # dept は企画課＝捨てる
            "I": [{"who": "P3", "basis": ["dept"]}],                        # 広報課は会計課の所属でない＝人ごと捨てる
        })
        self.assertEqual(out["R"]["ref"], f"discord-{ALICE}")
        self.assertEqual(out["R"]["basis"], ["dept", "history"])
        self.assertIn("主担当 2", out["R"]["facts"])
        self.assertEqual(out["A"], [{"kind": "dept", "ref": "kaikei", "name": "会計課", "basis": ["scope"]}])
        self.assertEqual([(e["ref"], e["basis"]) for e in out["C"]], [(f"discord-{BOB}", ["raci", "talk"])])
        self.assertEqual(out["I"], [])

    def test_named_is_checked_against_the_source_text(self):
        out = self.parse({"R": {"who": "P1", "basis": ["named"]}})
        self.assertEqual(out["R"]["basis"], ["named"])
        self.assertIsNone(self.parse({"R": {"who": "P3", "basis": ["named"]}}))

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
        self.assertEqual([e["ref"] for e in out["A"]], ["kaikei"])     # A は 1 つ
        self.assertEqual([e["ref"] for e in out["C"]], ["soumu"])      # R の人・A の部局は重ねない(総務部は会計課の部)

    def test_a_department_whose_member_spoke_may_be_consulted(self):
        out = self.parse({"C": [{"who": "kikaku", "basis": ["talk"]}, {"who": "koho", "basis": ["talk"]}]})
        self.assertEqual(out["C"], [{"kind": "dept", "ref": "kikaku", "name": "企画課", "basis": ["talk"]}])   # D1 は企画課の人

    def test_departments_must_be_related_and_never_r(self):
        self.assertIsNone(self.parse({"R": {"who": "kaikei", "basis": ["scope"]}}))
        self.assertIsNone(self.parse({"C": [{"who": "koho", "basis": ["scope"]}]}))
        out = self.parse({"I": [{"who": "yakuin", "basis": ["scope"]}]})
        self.assertEqual(out["I"][0]["ref"], "yakuin")

    def test_active_needs_messages_in_the_department_rooms(self):
        busy = {CAROL: Counter({"会計課": 4})}
        quiet = {CAROL: Counter({"会計課": 1, "雑談": 30})}
        self.assertEqual(self.parse({"I": [{"who": "P3", "basis": ["active"]}]}, activity=busy)["I"][0]["basis"],
                         ["active"])
        self.assertIsNone(self.parse({"I": [{"who": "P3", "basis": ["active"]}]}, activity=quiet))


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


if __name__ == "__main__":
    unittest.main()
