# -*- coding: utf-8 -*-
"""部局の表(org_departments.py・2026-12-10)の試験。合成データのみ・discord 不要(選択肢の確認だけ、あれば使う)。

- parse: アプリの応答を厳しく検査する(断る条件の一つずつ)
- load_departments: 写しが無い・使えないときは組み込みに倒れる(例外を出さない)
- write_snapshot: 0600・中身が同じなら書かない・検査に通らなければ写しを変えない
- task_domain: 写しがあるときの DEPARTMENTS(子プロセスで読み込む。ほかの試験の DEPARTMENTS を変えないため)
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

from iyakusai_bot import coverage as C  # noqa: E402
from iyakusai_bot import org_departments as O  # noqa: E402

BUILTIN_ITEMS = [
    ("yakuin", ("役員会", None)), ("soumu", ("総務部", None)), ("kaikei", ("会計課", "soumu")),
    ("system", ("システム課", "soumu")), ("naimu", ("内務部", None)), ("kikaku", ("企画課", "naimu")),
    ("kaijo", ("会場課", "naimu")), ("gaimu", ("外務部", None)), ("koho", ("広報課", "gaimu")),
    ("shogai", ("渉外課", "gaimu")),
]
OLD_REJECT = "部局は 役員会・総務部・会計課・システム課・内務部・企画課・会場課・外務部・広報課・渉外課 から選んでください"
# 本番の割り振りに近い形(使っている 10 件 + 廃止 6 件)。廃止のキーと親は合成
RETIRED_ROWS = [
    ("tenji", "出展管理課", "naimu"), ("setsubi", "会場・設備課", "naimu"), ("seisaku", "制作部", None),
    ("design", "デザイン課", "seisaku"), ("syskyoku", "システム局", None), ("kaikeik", "会計局", None),
]


def row(key, name, parent=None, order=0, retired=False):
    return {"key": key, "name": name, "parent": parent, "order": order, "retired": retired}


def response(active=BUILTIN_ITEMS, retired=(), generated="2026-12-10T09:00:00.000Z") -> dict:
    rows = [row(k, n, p, i) for i, (k, (n, p)) in enumerate(active)]
    rows += [row(k, n, p, len(rows) + i, True) for i, (k, n, p) in enumerate(retired)]
    return {"version": 1, "generatedAt": generated, "departments": rows}


def tmpdir() -> Path:
    return Path(tempfile.mkdtemp(prefix="org-departments-test-"))


class ParseTests(unittest.TestCase):
    def test_the_current_ten_come_back_unchanged(self):
        active, retired = O.parse(response())
        self.assertEqual(list(active.items()), BUILTIN_ITEMS)
        self.assertEqual(list(O.BUILTIN_DEPARTMENTS.items()), BUILTIN_ITEMS)
        self.assertEqual(retired, {})

    def test_retired_rows_and_order(self):
        data = response(retired=RETIRED_ROWS)
        data["departments"].reverse()                       # 並びは order で決める
        active, retired = O.parse(data)
        self.assertEqual(list(active.items()), BUILTIN_ITEMS)
        self.assertEqual(list(retired), [k for k, _, _ in RETIRED_ROWS])
        self.assertEqual(retired["setsubi"], ("会場・設備課", "naimu"))   # 「・」入りの名前も受ける
        self.assertEqual(retired["design"], ("デザイン課", "seisaku"))    # 廃止どうしの親子
        # 廃止した部署は使っている部署と同じ名前でもよい(名前から引くのは使っている部署だけ)
        O.parse(response(retired=[("kaikeiold", "会計課", "soumu")]))

    def test_rejections(self):
        def with_row(extra):
            data = response()
            data["departments"].append(extra)
            return data

        def changed(index, **fields):
            data = response()
            data["departments"][index].update(fields)
            return data

        too_many = response(active=BUILTIN_ITEMS + [(f"x{chr(97 + i // 26)}{chr(97 + i % 26)}", (f"部署{i}", None))
                                                    for i in range(51)])
        cases = {
            "オブジェクトでない": [],
            "version が 2": {**response(), "version": 2},
            "version が文字列": {**response(), "version": "1"},
            "version が真偽値": {**response(), "version": True},
            "departments が無い": {"version": 1},
            "departments が空": {"version": 1, "departments": []},
            "departments が配列でない": {"version": 1, "departments": {}},
            "61 件": too_many,
            "行がオブジェクトでない": with_row("kikaku"),
            "キーが大文字": changed(1, key="Soumu"),
            "キーが 1 文字": changed(1, key="s"),
            "キーが 17 文字": changed(1, key="a" * 17),
            "キーに数字": changed(1, key="soumu2"),
            "キーが文字列でない": changed(1, key=3),
            "キーの重複": with_row(row("kikaku", "企画課二", "naimu", 99)),
            "名前が空": changed(1, name=""),
            "名前が空白だけ": changed(1, name="　 "),
            "名前が文字列でない": changed(1, name=None),
            "名前が 31 文字": changed(1, name="あ" * 31),
            "名前に制御文字": changed(1, name="総務\u0007部"),
            "名前に改行": changed(1, name="総務\n部"),
            "名前に向きの上書き": changed(1, name="総務‮部"),
            "使っている部署どうしの名前の重複": with_row(row("soumuni", "総務部", None, 99)),
            "親が表に無い": changed(2, parent="nothing"),
            "親の形が違う": changed(2, parent=1),
            "親の親がある(3 段)": with_row(row("kakari", "係", "kaikei", 99)),
            "自分が親": changed(1, parent="soumu"),
            "使っている部署の親が廃止": changed(1, retired=True),
            "役員会が無い": {"version": 1, "departments": response()["departments"][1:]},
            "役員会が廃止": changed(0, retired=True),
            "役員会に親がある": changed(0, parent="soumu"),
            "order の重複": changed(1, order=0),
            "order が整数でない": changed(1, order="1"),
            "order が真偽値": changed(1, order=True),
            "retired が真偽値でない": changed(1, retired=0),
            "retired が無い": with_row({"key": "tenji", "name": "出展管理課", "parent": None, "order": 99}),
        }
        for name, data in cases.items():
            with self.subTest(name), self.assertRaises(O.OrgError):
                O.parse(data)

    def test_sixty_is_the_limit(self):
        extra = [(f"x{chr(97 + i // 26)}{chr(97 + i % 26)}", (f"部署{i}", None)) for i in range(50)]
        active, _ = O.parse(response(active=BUILTIN_ITEMS + extra))
        self.assertEqual(len(active), 60)

    def test_names_are_trimmed_and_thirty_is_allowed(self):
        data = response()
        data["departments"][1]["name"] = " 総務部 "
        data["departments"][2]["name"] = "あ" * 30
        active, _ = O.parse(data)
        self.assertEqual(active["soumu"][0], "総務部")
        self.assertEqual(active["kaikei"][0], "あ" * 30)


class LoadTests(unittest.TestCase):
    def setUp(self):
        self.dir = tmpdir()
        self.path = self.dir / O.SNAPSHOT_NAME

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def assert_builtin(self, result, reason):
        active, retired, source = result
        self.assertEqual(list(active.items()), BUILTIN_ITEMS)
        self.assertEqual(retired, {})
        self.assertTrue(source.startswith("組み込み"), source)
        self.assertIn(reason, source)

    def test_snapshot_path_follows_the_config_location(self):
        with mock.patch.dict(os.environ, {"IYAKUSAI_CONFIG": str(self.dir / "config.toml")}):
            self.assertEqual(O.snapshot_path(), self.path)
        env = {k: v for k, v in os.environ.items() if k != "IYAKUSAI_CONFIG"}
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(O.snapshot_path(), Path("~/.iyakusai").expanduser() / O.SNAPSHOT_NAME)

    def test_reads_a_valid_snapshot(self):
        self.path.write_text(json.dumps(response(retired=RETIRED_ROWS), ensure_ascii=False), encoding="utf-8")
        active, retired, source = O.load_departments(self.path)
        self.assertEqual(list(active.items()), BUILTIN_ITEMS)
        self.assertEqual(len(retired), 6)
        self.assertEqual(source, "写し(org-departments.json)")
        with mock.patch.dict(os.environ, {"IYAKUSAI_CONFIG": str(self.dir / "config.toml")}):
            self.assertEqual(O.load_departments()[2], "写し(org-departments.json)")

    def test_falls_back_to_builtin(self):
        self.assert_builtin(O.load_departments(self.path), "写しなし")
        self.assert_builtin(O.load_departments(self.dir / "nothing" / O.SNAPSHOT_NAME), "写しなし")
        cases = [
            (b"{not json", "JSON でない"),
            (b"\xff\xfe\x00", "JSON でない"),                                   # UTF-8 でない
            (b" " * (O.SNAPSHOT_MAX_BYTES + 1), "大きすぎる"),
            (json.dumps({"version": 1, "departments": [row("soumu", "総務部")]}).encode(), "役員会(yakuin)が無い"),
            (b"[" * 30000 + b"]" * 30000, "組み込み"),                          # 入れ子が深すぎる(RecursionError)
        ]
        for body, reason in cases:
            with self.subTest(reason):
                self.path.write_bytes(body)
                self.assert_builtin(O.load_departments(self.path), reason)
        # フォルダ(通常のファイルでない)
        self.path.unlink()
        self.path.mkdir()
        self.assert_builtin(O.load_departments(self.path), "通常のファイルでない")

    @unittest.skipIf(os.name == "nt", "シンボリックリンクは POSIX だけで確かめる")
    def test_a_symlink_is_not_followed(self):
        real = self.dir / "real.json"
        real.write_text(json.dumps(response()), encoding="utf-8")
        self.path.symlink_to(real)
        self.assert_builtin(O.load_departments(self.path), "通常のファイルでない")

    def test_no_exception_even_when_home_is_unknown(self):
        with mock.patch.object(O, "snapshot_path", side_effect=RuntimeError("no home")):
            self.assert_builtin(O.load_departments(), "写しの場所を確かめられない")

    def test_builtin_is_returned_as_a_copy(self):
        active, _, _ = O.load_departments(self.path)
        active["extra"] = ("余分", None)
        self.assertNotIn("extra", O.BUILTIN_DEPARTMENTS)


class WriteTests(unittest.TestCase):
    def setUp(self):
        self.dir = tmpdir()
        self.path = self.dir / O.SNAPSHOT_NAME

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_round_trip_and_unchanged_is_not_rewritten(self):
        data = response(retired=RETIRED_ROWS)
        self.assertTrue(O.write_snapshot(self.path, data))
        active, retired, source = O.load_departments(self.path)
        self.assertEqual((list(active.items()), list(retired.items())),
                         tuple(list(t.items()) for t in O.parse(data)))
        self.assertTrue(source.startswith("写し"))
        self.assertNotIn("generatedAt", json.loads(self.path.read_text(encoding="utf-8")))
        before = self.path.read_bytes()
        # generatedAt だけが違う応答は「同じ中身」(書かない)
        with mock.patch.object(O.os, "replace") as replace:
            self.assertFalse(O.write_snapshot(self.path, response(retired=RETIRED_ROWS, generated="2027-01-01T00:00:00Z")))
            replace.assert_not_called()
        self.assertEqual(self.path.read_bytes(), before)
        # 中身が変われば書き換える
        self.assertTrue(O.write_snapshot(self.path, response()))
        self.assertEqual(O.load_departments(self.path)[1], {})
        self.assertEqual([p.name for p in self.dir.iterdir()], [O.SNAPSHOT_NAME])   # 一時ファイルが残らない

    @unittest.skipIf(os.name == "nt", "権限は POSIX だけで確かめる")
    def test_permission_is_owner_only(self):
        O.write_snapshot(self.path, response())
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_rejected_data_keeps_the_old_snapshot(self):
        O.write_snapshot(self.path, response())
        before = self.path.read_bytes()
        with self.assertRaises(O.OrgError):
            O.write_snapshot(self.path, {"version": 2, "departments": []})
        self.assertEqual(self.path.read_bytes(), before)


class CoverageTests(unittest.TestCase):
    BUILTIN_DIGESTS = ("役員会", "総務部", "内務部", "外務部",
                       "会計課", "システム課", "会場課", "企画課", "渉外課", "広報課")

    def test_same_names_keep_the_current_tuple(self):
        self.assertEqual(C.org_digests(dict(BUILTIN_ITEMS)), self.BUILTIN_DIGESTS)
        # 名前が同じなら、組み込みのタプルそのもの(並びを変えない)。写しがあるときは子プロセスの試験で見る
        self.assertIs(C.org_digests(dict(BUILTIN_ITEMS)), C._BUILTIN_ORG_DIGESTS)

    def test_a_new_table_is_root_then_heads_then_sections(self):
        table = dict(BUILTIN_ITEMS)
        table.update({"seisaku": ("制作部", None), "design": ("デザイン課", "seisaku"), "bad": ("../x", None)})
        self.assertEqual(C.org_digests(table), (
            "役員会", "総務部", "内務部", "外務部", "制作部",
            "会計課", "システム課", "企画課", "会場課", "広報課", "渉外課", "デザイン課"))


# 子プロセスで task_domain などを読み込み、結果を JSON で返す(写しの場所は IYAKUSAI_CONFIG で一時フォルダに向ける)
CHILD = r"""
import importlib.util, json, sys
from pathlib import Path
from iyakusai_bot import coverage as C
from iyakusai_bot import task_domain as D
from iyakusai_bot import task_store as S
args = json.loads(sys.argv[1])
out = {
    "active": [[k, v[0], v[1]] for k, v in D.DEPARTMENTS.items()],
    "retired": [[k, v[0], v[1]] for k, v in D.RETIRED_DEPARTMENTS.items()],
    "all": list(D.ALL_DEPARTMENTS), "source": D.DEPARTMENTS_SOURCE, "digests": list(C.ORG_DIGESTS),
}
try:
    D.clean_tags(["存在しない部局"])
except D.TaskError as e:
    out["reject"] = e.details[0]
def tags(value):
    try:
        return list(D.clean_tags(value))
    except D.TaskError:
        return None
out["tags"] = [tags(v) for v in args.get("tags", [])]
out["keys"] = [[D.department_key(v), D.department_key(v, include_retired=True)] for v in args.get("keys", [])]
out["format"] = [D.format_tags(v) for v in args.get("format", [])]
out["filter"] = [list(D.department_filter(v)) for v in args.get("filter", [])]
if importlib.util.find_spec("discord") is not None:
    from iyakusai_bot import task_cog
    out["choices"] = [c.value for c in task_cog.DEPARTMENT_CHOICES]
    out["list_choices"] = [c.value for c in task_cog.LIST_DEPARTMENT_CHOICES]
store_dir = args.get("store")
if store_dir:
    store = S.TaskStore.open(Path(store_dir))
    scope, actor = D.Scope(9001, 0), D.Actor(1000000000000000001, None, "web")
    steps = []
    for step in args.get("steps", []):
        try:
            if step[0] == "create":
                v = store.create(D.Actor(1000000000000000001, step[2], "web"), scope, title=step[1], tags=step[3]).view
            elif step[0] == "update":
                v = store.update(D.Actor(1000000000000000001, step[3], "web"), scope, step[1],
                                 store.get_task(scope, step[1]).task.version, step[2]).view
            elif step[0] == "list":
                steps.append(["list", [x.task.number for x in store.list_tasks(scope, tag=step[1])]])
                continue
            steps.append([step[0], v.task.number, v.task.title, list(v.task.tags), D.format_tags(v.task.tags)])
        except D.TaskError as e:
            steps.append([step[0], "error", e.code])
    out["steps"] = steps
print(json.dumps(out, ensure_ascii=False))
"""


class DomainWithSnapshotTests(unittest.TestCase):
    """写しがあるときの task_domain(子プロセス)。"""

    def setUp(self):
        self.dir = tmpdir()
        self.store = self.dir / "store"

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def child(self, data=None, **args) -> dict:
        snapshot = self.dir / O.SNAPSHOT_NAME
        if data is None:
            snapshot.unlink(missing_ok=True)
        else:
            O.write_snapshot(snapshot, data)
        env = {**os.environ, "IYAKUSAI_CONFIG": str(self.dir / "config.toml"), "PYTHONPATH": str(SRC),
               "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8"}
        done = subprocess.run([sys.executable, "-B", "-c", CHILD, json.dumps(args, ensure_ascii=False)],
                              env=env, capture_output=True, timeout=120)
        self.assertEqual(done.returncode, 0, done.stderr.decode("utf-8", "replace"))
        return json.loads(done.stdout.decode("utf-8"))

    def as_items(self, rows):
        return [(k, (n, p)) for k, n, p in rows]

    def test_without_snapshot_is_builtin(self):
        out = self.child()
        self.assertEqual(self.as_items(out["active"]), BUILTIN_ITEMS)
        self.assertEqual((out["retired"], out["source"]), ([], "組み込み(写しなし)"))
        self.assertEqual(out["reject"], OLD_REJECT)

    def test_the_same_ten_from_the_app_is_exactly_the_builtin_table(self):
        out = self.child(response())
        self.assertEqual(out["source"], "写し(org-departments.json)")
        self.assertEqual(self.as_items(out["active"]), BUILTIN_ITEMS)      # キー・名前・親・並び
        self.assertEqual(out["retired"], [])
        self.assertEqual(out["reject"], OLD_REJECT)                       # 断るときの文言も今のまま
        self.assertEqual(out["digests"], list(CoverageTests.BUILTIN_DIGESTS))
        if "choices" in out:
            self.assertEqual(out["choices"], [k for k, _ in BUILTIN_ITEMS])
            self.assertEqual(out["list_choices"], [k for k, _ in BUILTIN_ITEMS] + ["all"])

    def test_retired_departments(self):
        out = self.child(response(retired=RETIRED_ROWS),
                         tags=[["kikaku", "tenji"], ["tenji"], ["出展管理課"], "企画課・tenji"],
                         keys=["tenji", "出展管理課", "kikaku"], format=[["kikaku", "tenji"]],
                         filter=["naimu"])
        self.assertEqual(self.as_items(out["active"]), BUILTIN_ITEMS)
        self.assertEqual([k for k, _, _ in out["retired"]], [k for k, _, _ in RETIRED_ROWS])
        self.assertEqual(out["all"], [k for k, _ in BUILTIN_ITEMS] + [k for k, _, _ in RETIRED_ROWS])
        # 人の入力・編集(clean_tags)は廃止のキーも受ける。名前では引かない。並びは使っている部署が先
        self.assertEqual(out["tags"], [["kikaku", "tenji"], ["tenji"], None, ["kikaku", "tenji"]])
        self.assertEqual(out["keys"], [[None, "tenji"], [None, None], ["kikaku", "kikaku"]])
        self.assertEqual(out["format"], ["企画課・出展管理課"])
        self.assertEqual(out["filter"], [["naimu", "kikaku", "kaijo"]])     # 部の絞り込みは使っている部署だけ
        self.assertEqual(out["reject"], OLD_REJECT)
        self.assertEqual(out["digests"], list(CoverageTests.BUILTIN_DIGESTS))
        if "choices" in out:                                                  # 選択肢には出ない
            self.assertEqual(out["choices"], [k for k, _ in BUILTIN_ITEMS])

    def test_an_old_task_with_a_retired_tag_stays_editable(self):
        # 制作部(seisaku)が使われているうちに作ったタスク
        before = response(active=BUILTIN_ITEMS + [("seisaku", ("制作部", None))])
        out = self.child(before, store=str(self.store), steps=[["create", "合成のタスク", "org-test-create-1", ["seisaku"]]])
        self.assertEqual(out["steps"], [["create", 1, "合成のタスク", ["seisaku"], "制作部"]])
        # 制作部を廃止したあと
        after = response(retired=[("seisaku", "制作部", None)])
        out = self.child(after, store=str(self.store), steps=[
            ["update", 1, {"title": "合成のタスク(題を編集)"}, "org-test-update-1"],
            ["update", 1, {"tags": ["seisaku", "kikaku"]}, "org-test-update-2"],
            ["list", "seisaku"],
            ["create", "新しいタスク", "org-test-create-2", ["制作部"]],
        ])
        self.assertEqual(out["steps"], [
            ["update", 1, "合成のタスク(題を編集)", ["seisaku"], "制作部"],
            ["update", 1, "合成のタスク(題を編集)", ["kikaku", "seisaku"], "企画課・制作部"],
            ["list", [1]],
            ["create", "error", "VALIDATION"],                                 # 廃止した部署の名前は引けない
        ])

    def test_a_new_department(self):
        table = BUILTIN_ITEMS + [("seisaku", ("制作部", None)), ("design", ("デザイン課", "seisaku"))]
        out = self.child(response(active=table), tags=[["制作部", "design"]], filter=["seisaku"])
        self.assertEqual(self.as_items(out["active"]), table)
        self.assertEqual(out["tags"], [["seisaku", "design"]])
        self.assertEqual(out["filter"], [["seisaku", "design"]])
        self.assertEqual(out["reject"], OLD_REJECT.replace("渉外課 から", "渉外課・制作部・デザイン課 から"))
        self.assertEqual(out["digests"][:5], ["役員会", "総務部", "内務部", "外務部", "制作部"])
        self.assertEqual(out["digests"][-1], "デザイン課")
        if "choices" in out:
            self.assertEqual(out["choices"], [k for k, _ in table])

    def test_a_broken_snapshot_falls_back_to_builtin(self):
        (self.dir / O.SNAPSHOT_NAME).write_text("{broken", encoding="utf-8")
        env = {**os.environ, "IYAKUSAI_CONFIG": str(self.dir / "config.toml"), "PYTHONPATH": str(SRC),
               "PYTHONIOENCODING": "utf-8"}
        code = "from iyakusai_bot import task_domain as D; print(D.DEPARTMENTS_SOURCE); print(len(D.DEPARTMENTS))"
        done = subprocess.run([sys.executable, "-B", "-c", code], env=env, capture_output=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr.decode("utf-8", "replace"))
        self.assertEqual(done.stdout.decode("utf-8").split(), ["組み込み(写しを使えない:", "JSON", "でない)", "10"])


if __name__ == "__main__":
    unittest.main()
