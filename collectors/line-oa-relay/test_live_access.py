from collections import Counter
import json
from pathlib import Path
import unittest

from oa_relay import GUILD, ValidationError
from operating_policy import ADMIN, BOT, CATEGORY, COMMITTEE_ROLES, VIEW, READ, SEND, IN_THREADS, forum_proposal
from live_access import ADMIN_BOT_EXCEPTION, AdministratorApprovalRequired, inspect_access
from forum_provision import provision
from test_oa_relay import FORUM, test_directory


class FakeAccess:
    def __init__(self):
        self.role = next(iter(COMMITTEE_ROLES))
        self.people = [{"id": BOT, "bot": True, "roles": []},
                       {"id": ADMIN_BOT_EXCEPTION, "bot": True, "roles": ["admin"]},
                       {"id": "1777777777777777777", "bot": False, "roles": [self.role]}]
        self.roles = [{"id": GUILD, "permissions": str(VIEW | READ | SEND | IN_THREADS)},
                      {"id": "admin", "name": "管理", "permissions": str(ADMIN)}]
        self.roles += [{"id": role, "permissions": "0"} for role in COMMITTEE_ROLES]
        self.counts = dict(Counter(r for m in self.people for r in m["roles"]))
        self.channels = []
        self.posts = []

    def get(self, path):
        if path == "/users/@me":
            return {"id": BOT}
        if path == f"/guilds/{GUILD}":
            return {"id": GUILD, "owner_id": "1777777777777777777"}
        if path.endswith("/roles"):
            return self.roles
        if path.endswith("/roles/member-counts"):
            return self.counts
        if path.endswith("/channels"):
            return self.channels
        if path.startswith(f"/guilds/{GUILD}/members?"):
            after = path.rsplit("after=", 1)[-1]
            people = sorted(self.people, key=lambda m: int(m["id"]))
            return [{"user": {"id": m["id"], "bot": m["bot"], "username": "u" + m["id"][-4:]},
                     "roles": m["roles"], "nick": None}
                    for m in people if int(m["id"]) > int(after)]
        if "/members/" in path:
            member = next(m for m in self.people if m["id"] == path.rsplit("/", 1)[-1])
            return {"user": {"id": member["id"], "bot": member["bot"]}, "roles": member["roles"]}
        if path == f"/channels/{CATEGORY}":
            return {"id": CATEGORY, "type": 4, "guild_id": GUILD}
        if path == f"/channels/{FORUM['id']}":
            return self.channels[0]
        raise AssertionError(path)

    def request(self, method, path, *, payload):
        self.posts.append((method, path))
        forum = dict(payload, name=payload["name"].lower(), id=FORUM["id"], guild_id=GUILD)
        self.channels.append(forum)
        return forum

    def ids(self):
        return [m["id"] for m in self.people]

    def add(self, member_id, roles, *, bot=False):
        self.people.append({"id": member_id, "bot": bot, "roles": roles})
        self.counts = dict(Counter(r for m in self.people for r in m["roles"]))


class AccessTests(unittest.TestCase):
    def test_exact_audience_readback_accepts_only_approved_admin_bot(self):
        api = FakeAccess()
        _, _, _, report = inspect_access(api, api.ids(), approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))
        self.assertTrue(report["ready"])
        self.assertEqual(report["committee_administrative_writers"], 1)  # guild owner bypass
        with self.assertRaisesRegex(ValidationError, "audience"):
            inspect_access(api, api.ids())

    def test_new_committee_member_follows_without_editing_any_list(self):
        api = FakeAccess()
        known = api.ids()
        api.add("1888888888888888888", [api.role])
        _, _, _, report = inspect_access(api, known, approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))
        self.assertTrue(report["ready"])
        self.assertEqual(report["committee_readers"], 2)

    def test_new_admin_without_committee_role_waits_for_approval(self):
        api = FakeAccess()
        api.add("1888888888888888888", ["admin"])
        with self.assertRaises(AdministratorApprovalRequired) as caught:
            inspect_access(api, api.ids(), approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))
        self.assertEqual([p["id"] for p in caught.exception.pending], ["1888888888888888888"])
        self.assertEqual(caught.exception.pending[0]["administrator_roles"], ["管理"])
        self.assertEqual(str(caught.exception), "administrator_not_approved")
        self.assertEqual(api.posts, [])
        _, _, _, report = inspect_access(api, api.ids(), approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}),
                                         approved_admin_members=frozenset({"1888888888888888888"}))
        self.assertTrue(report["ready"])
        self.assertEqual(report["approved_admin_readers"], 1)

    def test_old_hand_written_list_does_not_approve_an_administrator(self):
        # Being on the old hand-written list no longer lets an administrator through.
        api = FakeAccess()
        api.add("1888888888888888888", ["admin"])
        with self.assertRaises(AdministratorApprovalRequired):
            inspect_access(api, api.ids(), approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))

    def test_member_list_that_disagrees_with_role_counts_blocks_before_post(self):
        for role in [next(iter(COMMITTEE_ROLES)), "admin"]:
            api = FakeAccess()
            api.counts[role] = api.counts.get(role, 0) + 1
            with self.assertRaisesRegex(ValidationError, "member_list_count_mismatch"):
                inspect_access(api, api.ids(), approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))
            self.assertEqual(api.posts, [])

    def test_unlisted_bot_with_committee_role_blocks(self):
        api = FakeAccess()
        known = api.ids()
        api.add("1666666666666666666", [api.role], bot=True)
        with self.assertRaisesRegex(ValidationError, "audience"):
            inspect_access(api, known, approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))
        # A listed bot keeps its deny overwrite and cannot see the forum.
        _, _, _, report = inspect_access(api, api.ids(), approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))
        self.assertTrue(report["ready"])

    def test_listed_person_who_left_the_server_does_not_block(self):
        api = FakeAccess()
        _, _, _, report = inspect_access(api, api.ids() + ["1555555555555555555"],
                                         approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))
        self.assertTrue(report["ready"])

    def test_changed_forum_overwrite_blocks(self):
        api = FakeAccess()
        proposal = forum_proposal(api.roles, api.people)
        api.channels = [dict(proposal, id=FORUM["id"], guild_id=GUILD)]
        api.channels[0]["permission_overwrites"][0]["deny"] = "0"
        with self.assertRaisesRegex(ValidationError, "permissions_or_name"):
            inspect_access(api, api.ids(), forum_id=FORUM["id"], approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))

    def test_owner_without_committee_role_needs_approval_even_without_admin_role(self):
        api = FakeAccess()
        api.add("1999999999999999999", [])
        original = api.get
        def get(path):
            if path == f"/guilds/{GUILD}":
                return {"id": GUILD, "owner_id": "1999999999999999999"}
            return original(path)
        api.get = get
        with self.assertRaises(AdministratorApprovalRequired) as caught:
            inspect_access(api, api.ids(), approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))
        self.assertTrue(caught.exception.pending[0]["owner"])
        self.assertEqual(api.posts, [])
        _, _, _, report = inspect_access(api, api.ids(), approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}),
                                         approved_admin_members=frozenset({"1999999999999999999"}))
        self.assertTrue(report["ready"])

    def test_owner_missing_from_member_list_blocks(self):
        api = FakeAccess()
        original = api.get
        def get(path):
            if path == f"/guilds/{GUILD}":
                return {"id": GUILD, "owner_id": "1999999999999999999"}
            return original(path)
        api.get = get
        with self.assertRaisesRegex(ValidationError, "owner_not_in_member_list"):
            inspect_access(api, api.ids(), approved_admin_bots=frozenset({ADMIN_BOT_EXCEPTION}))

    def test_provision_normalized_name_is_reused_without_duplicate_creation(self):
        api = FakeAccess()
        with test_directory() as folder:
            path = Path(folder) / "receipt.json"
            first = provision(api, api.ids(), path, approved_exception=True)
            second = provision(api, api.ids(), path, approved_exception=True)
            self.assertTrue(first["created_this_run"])
            self.assertFalse(second["created_this_run"])
            self.assertEqual(len(api.posts), 1)
            self.assertEqual(second["forum_id"], FORUM["id"])

    def test_unknown_creation_and_absent_forum_do_not_recreate(self):
        api = FakeAccess()
        with test_directory() as folder:
            path = Path(folder) / "receipt.json"
            path.write_text(json.dumps({"state": "creating"}))
            with self.assertRaisesRegex(ValidationError, "requires_reconciliation"):
                provision(api, api.ids(), path, approved_exception=True)
            self.assertEqual(api.posts, [])


if __name__ == "__main__":
    unittest.main()
