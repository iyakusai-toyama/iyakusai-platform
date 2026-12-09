"""Readback and exact-scope checks for the approved committee audience.

Every run reads the whole member list of the server, so a person who gets a
committee role is accepted without editing any list (2026-12-10 decision).
A person who can see the forum without a committee role (an administrator role
or the server owner) is accepted only when a human approved that person.
"""
from collections import Counter
from oa_relay import GUILD, ValidationError, validate_destination
from operating_policy import ADMIN, BOT, CATEGORY, COMMITTEE_ROLES, forum_proposal, visibility_report
from relay_site import SITE

ADMIN_BOT_EXCEPTION = SITE["admin_bot_exception"]
MEMBER_PAGE = 1000
MAX_MEMBER_PAGES = 20


class AdministratorApprovalRequired(ValidationError):
    """People who can see the forum without a committee role and are not approved."""

    def __init__(self, pending: list[dict]):
        super().__init__("administrator_not_approved")
        self.pending = pending


def normalized_overwrites(items):
    return sorted((str(x["id"]), int(x["type"]), int(x["allow"]), int(x["deny"])) for x in items)


def list_members(api) -> list[dict]:
    """All members of the server (needs the Server Members intent on the Bot)."""
    listed, after = [], "0"
    for _ in range(MAX_MEMBER_PAGES):
        page = api.get(f"/guilds/{GUILD}/members?limit={MEMBER_PAGE}&after={after}")
        if not isinstance(page, list) or any(
                not isinstance(item, dict) or not isinstance(item.get("user"), dict)
                or not isinstance(item["user"].get("id"), str) or not isinstance(item.get("roles"), list)
                for item in page):
            raise ValidationError("member_list_readback_invalid")
        listed += page
        if len(page) < MEMBER_PAGE:
            ids = [item["user"]["id"] for item in listed]
            if len(ids) != len(set(ids)):
                raise ValidationError("member_list_readback_invalid")
            return listed
        after = page[-1]["user"]["id"]
    raise ValidationError("member_list_too_large")


def pending_details(listed: list[dict], roles: list[dict], ids: list[str], owner_id) -> list[dict]:
    """What a human needs to decide an approval. Shown only to the approvers."""
    by_id = {item["user"]["id"]: item for item in listed}
    admin_names = {role["id"]: role.get("name", "") for role in roles if int(role["permissions"]) & ADMIN}
    result = []
    for member_id in ids:
        item = by_id[member_id]
        user = item["user"]
        result.append({"id": member_id, "username": user.get("username"),
                       "display_name": user.get("global_name"), "nick": item.get("nick"),
                       "administrator_roles": sorted(admin_names[r] for r in item["roles"] if r in admin_names),
                       "owner": member_id == owner_id})
    return result


def inspect_access(api, known_member_ids, *, forum_id=None, approved_admin_bots=frozenset(),
                   approved_admin_members=frozenset()):
    """known_member_ids: the bots listed there keep their deny overwrite on the forum
    (the forum's permissions are compared exactly). People are no longer listed by hand."""
    me = api.get("/users/@me")
    if me.get("id") != BOT:
        raise ValidationError("wrong_bot_identity")
    roles = api.get(f"/guilds/{GUILD}/roles")
    guild = api.get(f"/guilds/{GUILD}")
    if guild.get("id") != GUILD:
        raise ValidationError("guild_readback_mismatch")
    counts = api.get(f"/guilds/{GUILD}/roles/member-counts")
    category = api.get(f"/channels/{CATEGORY}")
    if category.get("guild_id") != GUILD or category.get("type") != 4:
        raise ValidationError("parent_category_changed")
    listed = list_members(api)
    owner_id = guild.get("owner_id")
    members = [{"id": item["user"]["id"], "roles": [str(r) for r in item["roles"]],
                "bot": item["user"].get("bot", False) is True, "owner": item["user"]["id"] == owner_id}
               for item in listed]
    by_id = {member["id"]: member for member in members}
    if BOT not in by_id or not by_id[BOT]["bot"]:
        raise ValidationError("member_readback_mismatch")
    if owner_id not in by_id:
        raise ValidationError("guild_owner_not_in_member_list")
    # The list must agree with Discord's own count of every role that can open the forum.
    observed = Counter(r for m in members for r in m["roles"])
    watched = COMMITTEE_ROLES | {r["id"] for r in roles if int(r["permissions"]) & ADMIN}
    if any(observed[r] != counts.get(r, 0) for r in watched):
        raise ValidationError("member_list_count_mismatch")
    known = set(known_member_ids) | {BOT, ADMIN_BOT_EXCEPTION}
    proposal = forum_proposal(roles, [m for m in members if m["bot"] and m["id"] in known])
    forum = api.get(f"/channels/{forum_id}") if forum_id else None
    if forum:
        validate_destination(forum, category)
        if forum.get("name", "").casefold() != proposal["name"].casefold() or normalized_overwrites(forum.get("permission_overwrites", [])) != normalized_overwrites(proposal["permission_overwrites"]):
            raise ValidationError("forum_permissions_or_name_changed")
    # Everyone in the server is checked, not only listed people.
    report = visibility_report(roles, members, forum or proposal,
                               approved_admin_bots=approved_admin_bots,
                               approved_admin_humans=frozenset(approved_admin_members))
    if report["other_humans_visible"]:
        raise AdministratorApprovalRequired(
            pending_details(listed, roles, report["other_humans_visible"], owner_id))
    report.update(verified_member_ids=len(members), all_committee_and_admin_members_accounted=True,
                  approved_admin_bot_exceptions=sorted(approved_admin_bots),
                  approved_admin_members=len(set(approved_admin_members)))
    if not report["ready"]:
        raise ValidationError("audience_readback_not_approved")
    return proposal, forum, category, report
