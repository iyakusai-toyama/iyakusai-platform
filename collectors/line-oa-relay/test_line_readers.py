from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

from line_readers import read_line_readers
from live_access import AdministratorApprovalRequired
import runner
from test_oa_relay import test_directory

NOW = datetime(2026, 12, 10, 3, 0, tzinfo=timezone.utc)
A = "1888888888888888888"
B = "1999999999999999999"


def write(path: Path, data, mode=0o600):
    path.write_text(json.dumps(data) if not isinstance(data, str) else data, encoding="utf-8")
    path.chmod(mode)


def valid(**change):
    return {"version": 1, "generatedAt": (NOW - timedelta(hours=1)).isoformat(), "discordUserIds": [A, B], **change}


class ReadLineReadersTests(unittest.TestCase):
    def setUp(self):
        self.folder_context = test_directory()
        self.folder = Path(self.folder_context.__enter__())
        self.folder.chmod(0o700)
        self.path = self.folder / "readers.json"

    def tearDown(self):
        self.folder_context.__exit__(None, None, None)

    def test_not_configured_and_missing_approve_nobody(self):
        self.assertEqual(read_line_readers(None, now=NOW), (frozenset(), "not_configured"))
        self.assertEqual(read_line_readers(self.path, now=NOW), (frozenset(), "missing"))

    def test_valid_file_returns_ids(self):
        write(self.path, valid())
        self.assertEqual(read_line_readers(self.path, now=NOW), (frozenset({A, B}), "ok"))
        write(self.path, valid(generatedAt="2026-12-10T02:00:00Z", discordUserIds=[]))
        self.assertEqual(read_line_readers(self.path, now=NOW), (frozenset(), "ok"))

    def test_old_or_future_file_approves_nobody(self):
        write(self.path, valid(generatedAt=(NOW - timedelta(hours=27)).isoformat()))
        self.assertEqual(read_line_readers(self.path, now=NOW), (frozenset(), "stale"))
        write(self.path, valid(generatedAt=(NOW + timedelta(hours=1)).isoformat()))
        self.assertEqual(read_line_readers(self.path, now=NOW), (frozenset(), "invalid"))

    def test_malformed_file_approves_nobody(self):
        cases = ["not json", [A], valid(version=2), valid(extra=True), valid(generatedAt="2026-12-10T02:00:00"),
                 valid(discordUserIds=[A, A]), valid(discordUserIds=["12345"]), valid(discordUserIds=[int(A)]),
                 valid(discordUserIds=[str(10**19 + i) for i in range(1001)])]
        for data in cases:
            with self.subTest(data=str(data)[:40]):
                write(self.path, data)
                self.assertEqual(read_line_readers(self.path, now=NOW), (frozenset(), "invalid"))

    @unittest.skipUnless(os.name == "posix", "file modes")
    def test_file_or_folder_others_can_write_approves_nobody(self):
        write(self.path, valid(), mode=0o622)
        self.assertEqual(read_line_readers(self.path, now=NOW)[1], "invalid")
        write(self.path, valid())
        self.folder.chmod(0o777)
        try:
            self.assertEqual(read_line_readers(self.path, now=NOW)[1], "invalid")
        finally:
            self.folder.chmod(0o700)
        self.path.unlink()
        (self.folder / "real.json").write_text(json.dumps(valid()), encoding="utf-8")
        (self.folder / "real.json").chmod(0o600)
        self.path.symlink_to(self.folder / "real.json")
        self.assertEqual(read_line_readers(self.path, now=NOW)[1], "invalid")


class RunnerUsesReadersTests(unittest.TestCase):
    def test_readers_are_added_to_the_approved_people_and_reported_when_stopped(self):
        seen = {}

        def inspect(*args, **kwargs):
            seen.update(kwargs)
            raise AdministratorApprovalRequired([{"id": B}])

        with patch.object(runner, "validate_config", return_value="1"), \
                patch.object(runner, "existing_token", return_value="synthetic"), \
                patch.object(runner, "DiscordAPI"), \
                patch.object(runner, "read_line_readers", return_value=(frozenset({A}), "ok")), \
                patch.object(runner, "inspect_access", side_effect=inspect):
            with self.assertRaises(AdministratorApprovalRequired) as caught:
                runner.run_once({"known_member_ids": [], "approved_admin_bot_exceptions": [],
                                 "approved_admin_member_ids": [B]}, [])
        self.assertEqual(seen["approved_admin_members"], frozenset({A, B}))
        self.assertEqual(caught.exception.line_readers, {"status": "ok", "count": 1})


if __name__ == "__main__":
    unittest.main()
