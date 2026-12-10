"""廃止した部署のタグが付いたタスクをタスク API で表示・編集できること(2026-12-10)。合成データのみ。

Bot の部局の表は統合アプリの割り振りから受け取り、廃止した部署は ALL_DEPARTMENTS にだけ残る。
- 一覧の名前(tagLabels)と編集で受けるタグ(tags)は、廃止した部署も含める
- タスクのワークスペースは使っている部署(アプリの /me の所属にあるもの)を指す。廃止した部署だけなら役員会
- 部局の集計・ワークスペースの経路は使っている部署だけ
- ALL_DEPARTMENTS の無い古い Bot では従来どおり
"""
import importlib.util
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location("retired_gateway", Path(__file__).with_name("bot_task_gateway.py"))
api = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = api
spec.loader.exec_module(api)

ACTIVE = {"yakuin": ("役員会", None), "naimu": ("内務部", None), "kikaku": ("企画課", "naimu")}
RETIRED = {"seisaku": ("制作部", None), "tenji": ("出展管理課", "naimu")}
ALL = {**ACTIVE, **RETIRED}


def view(number, tags):
    task = types.SimpleNamespace(
        number=number, tags=tuple(tags), title="合成のタスク", description="", assignee_id=None, deadline=None,
        status="todo", requirements={}, version=1, created_at="2026-12-10T00:00:00Z", created_by=1000000000000000001,
        updated_at="2026-12-10T00:00:00Z", updated_by=1000000000000000001, parent=None, helpers=())
    return types.SimpleNamespace(task=task, overdue=False, missing=())


class Context:
    actor_id = "discord-1000000000000000001"

    def authorize(self, department=None, level="viewer"):
        if department is not None and department not in ACTIVE:
            raise api.ApiError(404, "NOT_FOUND")
        return "editor"

    def role(self, department=None, member_id=None):
        return "editor"

    def name(self, member_id):
        return "合成の委員"

    def scope(self, domain, department=None):
        return "synthetic-scope"


class RetiredTagTests(unittest.TestCase):
    def setUp(self):
        self.store = types.SimpleNamespace(list_tasks=Mock(return_value=[]))
        self.domain = types.SimpleNamespace(DEPARTMENTS=ACTIVE, ALL_DEPARTMENTS=ALL, TASK_FIELDS=())
        self.gateway = api.SqliteGateway(self.domain, self.store)
        self.context = Context()

    def test_labels_and_workspace(self):
        only_retired = self.gateway.task_view(view(1, ["seisaku"]), self.context)
        self.assertEqual((only_retired["workspaceId"], only_retired["tagLabels"]), ("dept-yakuin", ["制作部"]))
        mixed = self.gateway.task_view(view(2, ["kikaku", "tenji"]), self.context)
        self.assertEqual((mixed["workspaceId"], mixed["tagLabels"]), ("dept-kikaku", ["企画課", "出展管理課"]))
        retired_first = self.gateway.task_view(view(3, ["tenji", "naimu"]), self.context)
        self.assertEqual(retired_first["workspaceId"], "dept-naimu")
        untagged = self.gateway.task_view(view(4, []), self.context)
        self.assertEqual(untagged["workspaceId"], "dept-yakuin")

    def test_edits_accept_retired_tags_but_not_unknown_ones(self):
        self.assertEqual(self.gateway.tags(["kikaku", "tenji"]), ["kikaku", "tenji"])
        with self.assertRaises(api.ApiError):
            self.gateway.tags(["nothing"])

    def test_workspace_routes_and_summary_use_active_departments(self):
        with self.assertRaises(api.ApiError) as failure:
            self.gateway.dispatch("GET", "/api/integration/v1/workspaces/dept-seisaku/tasks", {}, self.context)
        self.assertEqual(failure.exception.status, 404)
        with self.assertRaises(api.ApiError):
            self.gateway.dispatch("POST", "/api/integration/v1/workspaces/dept-seisaku/tasks",
                                  {"title": "x", "operationId": "retired-create-1"}, self.context)
        self.store.list_tasks.return_value = [view(1, ["seisaku"]), view(2, ["kikaku"])]
        summary = self.gateway.summary(self.context)
        self.assertEqual([d["workspaceId"] for d in summary["departments"]], ["dept-yakuin", "dept-naimu", "dept-kikaku"])
        self.assertEqual(summary["total"], 2)

    def test_an_old_bot_without_retired_departments_is_unchanged(self):
        old = api.SqliteGateway(types.SimpleNamespace(DEPARTMENTS=ACTIVE, TASK_FIELDS=()), self.store)
        self.assertEqual(old.all_departments, ACTIVE)
        row = old.task_view(view(1, ["kikaku", "naimu"]), self.context)
        self.assertEqual((row["workspaceId"], row["tagLabels"]), ("dept-kikaku", ["企画課", "内務部"]))
        with self.assertRaises(api.ApiError):
            old.tags(["seisaku"])


if __name__ == "__main__":
    unittest.main()
