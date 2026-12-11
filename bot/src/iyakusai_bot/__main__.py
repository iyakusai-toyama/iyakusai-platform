# -*- coding: utf-8 -*-
"""起動エントリポイント。

    python -m iyakusai_bot [--config PATH] [--force]

起動シーケンス(要件定義 §4.1): ロック取得 → 開始。停止時にロック解放。
停止の後始末には期限がある(STOP_GRACE_SEC。超えたら残りを待たずに終わる)。
mirror モードの down/up 同期は外側のラッパースクリプト(RPi 側)が担う。
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import sys
import threading

from .bot import IyakusaiBot
from .config import load_config, load_token
from .lockfile import InstanceLock, LockBusy

# 停止が始まって(bot.start を抜けて)から、後始末がこの秒数を超えたら残りを待たずに終わる。
# 後始末は Discord の切断・取り消した仕事の片付けと、asyncio.run が既定のスレッドプールの仕事(asyncio.to_thread)の
# 終わりを待つところ。スレッドの仕事(収集の回のミラー同期など)は途中で止められず、この待ちは最長 300 秒になる。
# 2026-12-11 には収集の回のあとで Bot が core の supervisor の待ち(stopwaitsecs=90)を超えても止まらず、
# core ごと再起動された。ふだんの停止は約 2 秒。
# 打ち切った仕事は次の回にやり直す(書き出しは一時ファイル→置き換え、ミラーは次の同期で作り直す)。
STOP_GRACE_SEC = 10.0
# 期限が来たとき、終了のログとロックの解放を待つ上限(ログの出力先やロックの置き場が固まっていても終われるように)
_FAREWELL_WAIT_SEC = 2.0


def _exit_after(seconds: float, lock: InstanceLock) -> threading.Timer:
    """seconds 秒たっても終わっていなければ、ロックを解放してプロセスを終える(daemon のタイマー)。"""
    def farewell():
        log = logging.getLogger("iyakusai")
        log.warning("停止の後始末が %g 秒で終わらないため、残りを待たずに終了します(途中の仕事は次の回にやり直します)",
                    seconds)
        lock.release()
        log.info("ロックを解放して終了")

    def expire():
        helper = threading.Thread(target=farewell, name="stop-farewell", daemon=True)
        helper.start()
        helper.join(_FAREWELL_WAIT_SEC)
        os._exit(0)

    timer = threading.Timer(seconds, expire)
    timer.name = "stop-deadline"
    timer.daemon = True
    timer.start()
    return timer


def main() -> int:
    ap = argparse.ArgumentParser(prog="iyakusai_bot")
    ap.add_argument("--config", help="config.toml のパス(既定: ~/.iyakusai/config.toml)")
    ap.add_argument("--force", action="store_true",
                    help="他ホストのロックを強制的に乗っ取る(相手の停止を確認してから)")
    args = ap.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    cfg = load_config(args.config)
    token = load_token()

    lock = InstanceLock(cfg.data_dir, cfg.host_name, cfg.takeover_after_sec)
    try:
        lock.acquire(force=args.force)
    except LockBusy as e:
        print(f"起動中止: {e}", file=sys.stderr)
        return 1

    bot = IyakusaiBot(cfg, lock)

    async def runner():
        async with bot:
            try:
                await bot.start(token)
            finally:
                # ここから停止(SIGINT で取り消された・接続が終わった・ロックを失った)。後始末に期限を付ける
                _exit_after(STOP_GRACE_SEC, lock)

    try:
        asyncio.run(runner())
    except KeyboardInterrupt:
        pass
    finally:
        lock.release()
        logging.getLogger("iyakusai").info("ロックを解放して終了")
    return 0


if __name__ == "__main__":
    sys.exit(main())
