# -*- coding: utf-8 -*-
"""/ask と同じ検索(research.Research)の偽物。/doc・/mail・/image・タスクの下書きの試験で使う。"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from iyakusai_bot.ai_provider import AIResult


class FakeResearch:
    """answer: 調べながら書いた答え(文字列)か、調べられなかったときの例外。opened: AI が開いた資料。"""

    mirror = Path("mirror")
    stream = True

    def __init__(self, answer, opened=()):
        self.answer, self.opened = answer, list(opened)
        self.tasks: list[str] = []
        self.options: list[dict] = []

    def ready(self, query: str = "") -> bool:
        return self.answer is not None

    async def run(self, task, query, **options):
        self.tasks.append(task)
        self.options.append({"query": query, **options})
        if isinstance(self.answer, Exception):
            raise self.answer
        return SimpleNamespace(res=AIResult(text=self.answer, model=options.get("model") or "opus", usage={}), opened=self.opened)
