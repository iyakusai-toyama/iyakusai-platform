# -*- coding: utf-8 -*-
"""停止を求められたら、走りかけの仕事があっても決めた秒数で Bot のプロセスが終わる試験(2026-12-11)。

本番の core の supervisor は Bot を stopsignal=INT・stopasgroup=true で止める(Bot と子プロセスのグループ全体に
SIGINT)。2026-12-11 に、Discord の収集の回のあとで Bot が 90 秒(stopwaitsecs)止まらず、健康の検査が落ちて
core ごと再起動された。

- スレッドの仕事(ミラー同期など asyncio.to_thread)が走っていると、asyncio.run の後始末が既定のスレッドプールの
  終わりを最長 300 秒待つ。__main__ の停止の期限(STOP_GRACE_SEC)で打ち切って終わることを確かめる。
  (直す前の __main__ では、この試験は期限内に終わらず落ちる)
- 意味検索の索引作り(子プロセス)の途中でも止まり、子が残らず、公開中の世代(current.json)が変わらないこと。
  こちらは直す前から通る(collector が取り消しで子を kill する)。退行の見張り。

本物の Discord・Ollama には繋がない。Bot は偽物、埋め込みは遅い偽物(本物の semantic_index.refresh を通す)。
__main__.main() は本物を使い、設定・トークン・Bot の組み立てだけを差し替える(本番の launch-bot.py → launcher と同じ呼び方)。
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
sys.path.insert(0, str(SRC))

# 試験では期限を短くする。上限は「期限＋余裕」で、asyncio の待ち(300 秒)・supervisor の待ち(90 秒)よりずっと短い。
GRACE_SEC = 2.0
STOP_LIMIT_SEC = 12.0
READY_LIMIT_SEC = 60.0

# 子(Bot の代わり)。本物の __main__.main() を、偽の設定・トークン・Bot で動かす。
BOT_SCRIPT = textwrap.dedent('''
    import asyncio, os, signal, sys, threading, time
    from pathlib import Path

    SRC, WORK, MODE = sys.argv[1], Path(sys.argv[2]), sys.argv[3]
    sys.path.insert(0, SRC)
    # 起こし方(シェルの & など)で SIGINT が無視に継がれていても、supervisor の下と同じ既定の扱いにする
    signal.signal(signal.SIGINT, signal.default_int_handler)

    import iyakusai_bot.__main__ as entry
    from iyakusai_bot.collector import Collector


    class Cfg:
        data_dir = WORK / "data"
        host_name = "synthetic-host"
        takeover_after_sec = 900
        knowledge_dir = WORK / "knowledge"
        config_path = WORK / "config.toml"
        kn_vector = True


    class FakeBot:
        """IyakusaiBot の代わり。start で仕事を始め、async with の出口(close)で取り消す(cog_unload と同じ)。"""

        def __init__(self, cfg, lock):
            self.cfg = cfg
            self.jobs = []

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            for job in self.jobs:
                job.cancel()

        async def start(self, token):
            if MODE == "thread":
                started = threading.Event()

                def blocking():  # ミラー同期のように、途中で止められないスレッドの仕事
                    started.set()
                    time.sleep(120)

                self.jobs.append(asyncio.ensure_future(asyncio.to_thread(blocking)))
                while not started.is_set():
                    await asyncio.sleep(0.05)
            else:
                collector = Collector(self, WORK / "tools", 30, knowledge_dir=WORK / "knowledge")
                self.jobs.append(asyncio.ensure_future(collector._maybe_rebuild_digest_index()))
                while not (WORK / "embedding.started").exists():  # 子が埋め込みを始めるまで待つ
                    await asyncio.sleep(0.05)
            (WORK / "ready").write_text(str(os.getpid()), encoding="utf-8")
            await asyncio.Event().wait()


    entry.load_config = lambda path=None: Cfg
    entry.load_token = lambda: "synthetic-token"
    entry.IyakusaiBot = FakeBot
    entry.STOP_GRACE_SEC = float(os.environ["SYNTHETIC_STOP_GRACE_SEC"])
    sys.argv = ["iyakusai_bot"]
    sys.exit(entry.main())
''')

# 索引作りの子(build_semantic_indexes.py の代わり)。本物の refresh を、遅い偽の埋め込みで回す。
# SIGINT は無視する(グループに届かなくても、Bot 側が kill して残さないことを確かめるため)。
INDEX_SCRIPT = textwrap.dedent('''
    import json, os, signal, sys, time
    from pathlib import Path

    signal.signal(signal.SIGINT, signal.SIG_IGN)
    sys.path.insert(0, os.environ["IYAKUSAI_BOT_SRC"])
    import numpy as np
    from iyakusai_bot.semantic_index import DIMENSIONS, refresh

    marker = Path(__file__).resolve().parents[1] / "embedding.started"


    def slow_embedder(texts):
        marker.touch()
        time.sleep(1.0)
        return np.ones((len(texts), DIMENSIONS), dtype=np.float32)


    report = refresh(Path(os.environ["IYAKUSAI_KNOWLEDGE_DIR"]), "digest", embedder=slow_embedder,
                     progress=lambda r: print(json.dumps(r), flush=True))
    print(json.dumps(report), flush=True)
''')


def _section(i: int) -> str:
    return f"## 合成の見出し {i}\n" + "合成の本文です。" * 8 + f" {i}\n"


def _group_members(pgid: int) -> list[int]:
    """プロセスグループに残っている(ゾンビでない)プロセス。/proc が無ければ killpg で有無だけ見る。"""
    proc = Path("/proc")
    if not proc.is_dir():
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            return []
        return [pgid]
    members = []
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / "stat").read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        fields = stat[stat.rfind(")") + 2:].split()
        if len(fields) > 2 and fields[0] != "Z" and int(fields[2]) == pgid:
            members.append(int(entry.name))
    return members


@unittest.skipIf(os.name == "nt", "プロセスグループへ SIGINT を送る試験は POSIX だけ(本番の Bot ホストは Linux)")
class StopDeadlineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.work = Path(self.tmp.name)
        (self.work / "data").mkdir()
        (self.work / "bot.py").write_text(BOT_SCRIPT, encoding="utf-8")
        self.proc = None

    def tearDown(self):
        if self.proc is not None and self.proc.poll() is None:
            try:
                os.killpg(self.proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            self.proc.wait()
        if self.proc is not None:
            try:
                os.killpg(self.proc.pid, signal.SIGKILL)  # 取り残しがあっても次の試験に持ち越さない
            except ProcessLookupError:
                pass
        self.tmp.cleanup()

    def _log(self) -> str:
        try:
            return (self.work / "bot.log").read_text(encoding="utf-8", errors="replace")[-3000:]
        except OSError:
            return ""

    def _start(self, mode: str) -> None:
        env = dict(os.environ, SYNTHETIC_STOP_GRACE_SEC=str(GRACE_SEC), PYTHONUNBUFFERED="1")
        with (self.work / "bot.log").open("wb") as log:
            # supervisor と同じく、Bot を新しいプロセスグループの頭にする(子の索引作りも同じグループに入る)
            self.proc = subprocess.Popen(
                [sys.executable, "-B", str(self.work / "bot.py"), str(SRC), str(self.work), mode],
                stdout=log, stderr=subprocess.STDOUT, start_new_session=True, env=env)
        deadline = time.monotonic() + READY_LIMIT_SEC
        while not (self.work / "ready").exists():
            if self.proc.poll() is not None or time.monotonic() > deadline:
                self.fail("偽の Bot が仕事を始める前に終わった・始まらなかった:\n" + self._log())
            time.sleep(0.05)

    def _stop_as_supervisor(self) -> float:
        """supervisor の stopsignal=INT・stopasgroup=true と同じく、グループ全体に SIGINT を送り、終わるまでの秒数を返す。"""
        started = time.monotonic()
        os.killpg(self.proc.pid, signal.SIGINT)
        try:
            self.proc.wait(timeout=STOP_LIMIT_SEC)
        except subprocess.TimeoutExpired:
            self.fail(f"SIGINT から {STOP_LIMIT_SEC} 秒たっても Bot が終わらない:\n" + self._log())
        return time.monotonic() - started

    def _assert_group_empty(self) -> None:
        deadline = time.monotonic() + 5.0
        while (members := _group_members(self.proc.pid)) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertEqual(members, [], "Bot が終わったあとも子プロセスが残っている:\n" + self._log())

    def test_thread_job_does_not_hold_the_stop(self):
        self._start("thread")
        elapsed = self._stop_as_supervisor()
        self.assertEqual(self.proc.returncode, 0, self._log())
        # 期限まではふつうに後始末を待ち、期限で打ち切る(asyncio の 300 秒・supervisor の 90 秒は待たない)
        self.assertGreaterEqual(elapsed, GRACE_SEC - 0.5, self._log())
        self.assertLess(elapsed, GRACE_SEC + 6.0, self._log())
        self.assertIn("残りを待たずに終了", self._log())
        self.assertFalse((self.work / "data" / "lock.json").exists(), "ロックが解放されていない:\n" + self._log())
        self._assert_group_empty()

    def test_stop_during_semantic_index_build(self):
        from iyakusai_bot import semantic_index as si
        import numpy as np

        root = self.work / "knowledge"
        for d in ("discord/digest", "mail/digest", "line/digest", "カタログ", "fulltext/summaries"):
            (root / d).mkdir(parents=True)
        digest = root / "discord/digest/合成.md"
        digest.write_text("# 合成\n\n" + "".join(_section(i) for i in range(3)), encoding="utf-8")
        # 公開中の世代を 1 つ作る(速い偽の埋め込み)
        si.refresh(root, "digest", embedder=lambda texts: np.ones((len(texts), si.DIMENSIONS), dtype=np.float32))
        pointer = si.index_dir(root, "digest") / "current.json"
        published = pointer.read_bytes()
        # digest が増えた=作り直しが要る状態にする(新しい節を埋め込むのに 1 件 1 秒かかる)
        digest.write_text("# 合成\n\n" + "".join(_section(i) for i in range(60)), encoding="utf-8")
        (self.work / "tools").mkdir()
        (self.work / "tools" / "build_semantic_indexes.py").write_text(INDEX_SCRIPT, encoding="utf-8")
        (self.work / "config.toml").write_text("[paths]\n", encoding="utf-8")

        self._start("index")
        elapsed = self._stop_as_supervisor()
        self.assertEqual(self.proc.returncode, 0, self._log())
        self.assertLess(elapsed, GRACE_SEC + 6.0, self._log())
        self.assertFalse((self.work / "data" / "lock.json").exists(), "ロックが解放されていない:\n" + self._log())
        self._assert_group_empty()
        # 途中で止めた索引作りは公開されない。公開中の世代はそのまま読める
        self.assertEqual(pointer.read_bytes(), published)
        _, _, rows, _ = si.read_generation(root, "digest")
        self.assertEqual(len(rows), 3)


if __name__ == "__main__":
    unittest.main()
