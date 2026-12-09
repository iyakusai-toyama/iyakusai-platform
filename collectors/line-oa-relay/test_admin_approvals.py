import json
import os
from pathlib import Path
import unittest

from oa_relay import ValidationError
import runner
from test_oa_relay import test_directory


class AdminApprovalConfigTests(unittest.TestCase):
    def test_missing_list_means_nobody_is_approved(self):
        self.assertEqual(runner.approved_admin_members({}), frozenset())

    def test_list_must_be_unique_snowflakes(self):
        self.assertEqual(runner.approved_admin_members({"approved_admin_member_ids": ["1888888888888888888"]}),
                         frozenset({"1888888888888888888"}))
        for bad in ["1888888888888888888", ["x"], ["1888888888888888888"] * 2, [1888888888888888888]]:
            with self.assertRaisesRegex(ValidationError, "approved_admin_members_invalid"):
                runner.approved_admin_members({"approved_admin_member_ids": bad})


class PendingFileTests(unittest.TestCase):
    def test_pending_file_is_private_and_replaced_then_cleared(self):
        with test_directory() as folder:
            path = Path(folder) / "pending-admin-approvals.json"
            runner.write_pending_admin_approvals(path, [{"id": "1", "username": "a"}])
            runner.write_pending_admin_approvals(path, [{"id": "2", "username": "b"}])
            data = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual([p["id"] for p in data["pending"]], ["2"])
            self.assertIn("observed_at", data)
            if os.name == "posix":
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            runner.clear_pending_admin_approvals(path)
            self.assertFalse(path.exists())
            runner.clear_pending_admin_approvals(path)  # already gone is fine


if __name__ == "__main__":
    unittest.main()
