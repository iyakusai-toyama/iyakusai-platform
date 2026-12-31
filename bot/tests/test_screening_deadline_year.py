# -*- coding: utf-8 -*-
"""タスク候補の指示に年の決め打ちが無いことの試験(2026-12-10)。

棚卸しの指示と差し戻しの直しの指示は、年の無い日付を「今日以降で最も近いその日付」にさせる。
以前は「2026 年として」と決め打ちしていたため、12 月に「1/15 まで」が過去の日付になり、
期限の検査(今日の前日より前は捨てる)で黙って消えていた。合成データのみ・discord 不要。
"""

from __future__ import annotations

import sys
import unittest
from datetime import date, datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from iyakusai_bot import screening_logic as L, taskdraft_logic as TD  # noqa: E402

ROUTES = [L.Route("yakuin", "役員会", 200, "全体")]


def _item(now: datetime) -> L.ReturnItem:
    ref = L.Message(ref="R1", kind="discord", source="#企画課", trusted=False, ts=now, author="合成 太郎",
                    text="1/15 までに見積書を受け取る", link="https://discord.com/channels/9/1/2", file_key="")
    return L.ReturnItem(cid=7, route=ROUTES[0], tags=("yakuin",), title="見積書を受け取る", deadline=None,
                        assignee_name=None, description="", purpose="", deliverable="", completion_criteria="",
                        open_questions="", comment="期限は 1/15", commenter="合成 花子", refs=[ref])


class DeadlineYearTests(unittest.TestCase):
    def prompts(self, now: datetime) -> dict[str, str]:
        return {
            "棚卸し": L.build_prompt([], ROUTES, [], now, L.Limits(), mode="inventory"),
            "差し戻しの直し": L.build_revision_prompt([_item(now)], ROUTES, now),
        }

    def test_no_fixed_year_and_today_is_in_the_prompt(self):
        for now, today in ((datetime(2027, 12, 10, 3, 0, tzinfo=timezone.utc), "2027-12-10"),
                           (datetime(2030, 1, 2, 3, 0, tzinfo=timezone.utc), "2030-01-02")):
            for name, prompt in self.prompts(now).items():
                with self.subTest(name=name, today=today):
                    self.assertNotIn("2026 年", prompt)
                    self.assertNotIn("2026年", prompt)
                    self.assertIn(f"現在: {today} ", prompt)
                    self.assertIn("今日以降で最も近いその日付", prompt)
                    # 年を決める基準(「現在」)が、年の決め方の説明より前に出ている
                    self.assertLess(prompt.index("現在: "), prompt.index("今日以降で最も近いその日付"))

    def test_a_deadline_in_a_later_year_is_kept(self):
        # 1 年より先の期限を黙って空にしていた(2027-01)。年の読み違いのような遠い日付だけを使わない
        today = date(2027, 1, 1)
        for read in (L._deadline, TD._deadline):
            with self.subTest(read=read.__module__):
                self.assertEqual(read("2028-10-28", today), "2028-10-28")
                self.assertIsNone(read("2072-01-15", today))
                self.assertIsNone(read("2026-11-01", today))


if __name__ == "__main__":
    unittest.main()
