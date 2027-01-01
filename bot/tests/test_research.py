# -*- coding: utf-8 -*-
"""/ask と同じ検索をほかの機能から使う部品(research.py・2027-01-01)の試験。合成データのみ。AI は呼ばない。"""

from __future__ import annotations

import asyncio
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from iyakusai_bot import research as R  # noqa: E402
from iyakusai_bot.ai_provider import AIError, AIResult  # noqa: E402

GUIDE = "2026医薬祭/総務部/使い方.pdf"
LINK = "https://drive.google.com/open?id=synthetic"
CHANNEL_FILE = "discord/raw/全体連絡__123456789012345678.txt"


class _Mirror(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "mirror"
        for rel, text in {
            "CLAUDE.md": "掟", "raw/ファイルの場所.tsv": f"場所\t更新日\tリンク\n{GUIDE}\t2026-12-19\t{LINK}\n",
            f"fulltext/text/{GUIDE}.txt": "「設定」を開く", "fulltext/summaries/perdoc/要綱.docx.md": "要約",
            CHANNEL_FILE: "発言", "mail/raw/mail_2026-12.txt": "メール",
        }.items():
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        (self.root.parent / "secret.txt").write_text("外", encoding="utf-8")


class FileTests(_Mirror):
    def test_finds_a_file_however_the_ai_writes_its_path(self):
        guide = f"fulltext/text/{GUIDE}.txt"
        for path, expected in (
            (guide, guide), (GUIDE, guide), (f"`{GUIDE}`", guide), (str(self.root / guide), guide), ("fulltext\\text\\" + GUIDE + ".txt", guide),
            ("要綱.docx", "fulltext/summaries/perdoc/要綱.docx.md"), ("mail/raw/mail_2026-12.jsonl", "mail/raw/mail_2026-12.txt"),
        ):
            self.assertEqual(R.find_file(self.root, path), expected)

    def test_never_leaves_the_folder(self):
        for path in ("../secret.txt", str(self.root.parent / "secret.txt"), "fulltext", "無い.txt", "", None, "a\0b"):
            self.assertIsNone(R.find_file(self.root, path))

    def test_names_the_place_people_know(self):
        for rel, label in (
            (f"fulltext/text/{GUIDE}.txt", GUIDE), ("fulltext/summaries/perdoc/要綱.docx.md", "要綱.docx(AI の要約)"),
            (CHANNEL_FILE, "Discord #全体連絡"), ("mail/raw/mail_2026-12.txt", "委員会メール 2026年12月"), ("kiban/tasks.md", "基盤システムのタスク"),
            ("discord/roles_current.md", "Discord のロールの一覧"),
        ):
            self.assertEqual(R.label_of(rel), label)
        self.assertEqual(R.source_names([f"fulltext/text/{GUIDE}.txt", "fulltext/text/別/使い方.pdf.txt"]), ["使い方.pdf"])
        self.assertEqual(R.drive_entry(self.root, GUIDE), ("2026-12-19", LINK))
        self.assertIsNone(R.drive_entry(self.root, "無い.pdf"))


def _use(**given):
    return {"message": {"content": [{"type": "tool_use", "name": "Read", "input": given}]}}


def _result(content):
    return {"message": {"content": [{"type": "tool_result", "content": content}]}}


class TrailTests(_Mirror):
    def test_keeps_what_was_opened_and_read(self):
        trail = R.Trail(self.root)
        for ev in (_use(file_path=str(self.root / f"fulltext/text/{GUIDE}.txt")), _use(file_path=f"fulltext/text/{GUIDE}.txt"),
                   _use(file_path="raw/ファイルの場所.tsv"), _use(pattern="設定"), _use(path="fulltext"), _use(path=CHANNEL_FILE, pattern="発言"),
                   _result("申込先 https://example.com/form"), _result([{"type": "text", "text": "二つ目"}, {"type": "image"}]), {}, {"message": {"content": "文"}}):
            trail.feed(ev)
        found = R.Found(AIResult(text="x", model="synthetic"), trail)
        self.assertEqual(found.opened, [f"fulltext/text/{GUIDE}.txt", CHANNEL_FILE])
        self.assertTrue(trail.saw("二つ目"))
        self.assertEqual([found.has_link(u) for u in ("https://example.com/form", LINK, "https://example.com/made-up")], [True, True, False])


class ResearchTests(_Mirror):
    def make(self, run_agent, **options):
        return R.Research(SimpleNamespace(run_agent=run_agent), SimpleNamespace(), self.root, **options)

    def test_hands_the_task_and_says_what_was_read(self):
        async def run_agent(prompt, mirror, *, on_progress, **options):
            self.prompt, self.options = prompt, options
            on_progress(_use(file_path=GUIDE))
            return AIResult(text="答え", model="synthetic")
        seen = []
        progress = SimpleNamespace(feed=lambda ev: seen.append("ev"), set_phase=seen.append)
        found = asyncio.run(self.make(run_agent).run("{これ}を書く", "言葉", deadline=time.monotonic() + 780, model="m", progress=progress))
        self.assertEqual((found.res.text, found.opened), ("答え", [f"fulltext/text/{GUIDE}.txt"]))
        self.assertTrue(self.prompt.endswith("# 【依頼】\n{これ}を書く"))
        self.assertEqual(seen, ["seed", "start", "ev"])
        self.assertEqual(self.options["resume_prompt"], R.RESUME_PROMPT)

    def test_every_failure_is_an_ai_error_and_frees_the_slot(self):
        async def broken(*a, **k):
            raise RuntimeError("不具合")

        async def limited(*a, **k):
            raise AIError("上限", kind="limit")
        for run_agent, kind in ((broken, "other"), (limited, "limit")):
            research, seen = self.make(run_agent), []

            async def go():
                try:
                    await research.run("x", "y", deadline=time.monotonic() + 780, progress=SimpleNamespace(feed=None, set_phase=seen.append))
                except AIError as e:
                    return e.kind, research.slots.locked()
            with self.assertLogs("iyakusai.research", level="DEBUG"):
                R.log.debug("-")
                self.assertEqual(asyncio.run(go()), (kind, False))
            self.assertEqual(seen[-1], "fallback")

    def test_waits_for_its_turn_only_while_there_is_time(self):
        async def never(*a, **k):
            self.fail("順番が来ていないのに呼んだ")
        research, seen = self.make(never), []

        async def go():
            for _ in range(R.AGENT_SLOTS):
                await research.slots.acquire()
            with self.assertRaises(AIError) as caught:
                await research.run("x", "y", deadline=time.monotonic() + 1, progress=SimpleNamespace(feed=None, set_phase=seen.append))
            return caught.exception.kind
        self.assertEqual(asyncio.run(go()), "busy")
        self.assertEqual(seen, ["seed", "queue", "fallback"])

    def test_is_ready_only_where_ask_would_look_things_up(self):
        self.assertTrue(self.make(lambda: None).ready())
        for research in (self.make(None), self.make(lambda: None, mode="off"), R.Research(SimpleNamespace(run_agent=lambda: None), None, None),
                         R.Research(SimpleNamespace(run_agent=lambda: None), None, self.root / "無い")):
            self.assertFalse(research.ready())


if __name__ == "__main__":
    unittest.main()
