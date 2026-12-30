"""目録のフォルダへの書き込み口。試しの場所に書くか、本物に書くかをここだけで切り替える。"""
from __future__ import annotations

import contextlib
import hashlib
from pathlib import Path


class ChangedByOthers(RuntimeError):
    """読んでから書くまでの間に、ほかの人や道具が書き換えた。"""


class Outputs:
    """root に今の目録、target に書き先。同じなら本物の更新、違えば試し。

    試しのときは root を読むだけで、削除は記録するだけにする。2 回目からは、前の回の試しの結果に続ける。
    """

    def __init__(self, root: Path, target: Path) -> None:
        self.root = root
        self.target = target
        self.trial = root != target
        self.written: list[str] = []
        self.removed: list[str] = []
        self._seen: dict[str, tuple[int, int] | None] = {}

    def _current(self, relative: str) -> Path:
        tried = self.target / relative
        return tried if self.trial and tried.exists() else self.root / relative

    def _stamp(self, relative: str) -> tuple[int, int] | None:
        try:
            stat = self._current(relative).stat()
        except FileNotFoundError:
            return None
        return stat.st_mtime_ns, stat.st_size

    def read_shared(self, relative: str) -> str:
        """人やほかの道具も書くファイルを読む。書く前に、変わっていないかをもう一度見る。"""
        self._seen[relative] = self._stamp(relative)
        path = self._current(relative)
        return path.read_text(encoding="utf-8") if path.exists() else ""

    def raw(self, relative: str) -> bytes:
        """改行の種類も含めた、今の中身。無ければ空。"""
        path = self._current(relative)
        return path.read_bytes() if path.exists() else b""

    def write(self, relative: str, text: str) -> None:
        if relative in self._seen and self._stamp(relative) != self._seen[relative]:
            raise ChangedByOthers(relative)
        path = self.target / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        # 一時ファイルからの置き換えにしない。rclone のマウントでは閉じたときに 1 回で送られるので途中の版は
        # 見えず、上書きなら Drive のファイル ID と版の履歴が残る。
        with open(path, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        if relative in self._seen:
            self._seen[relative] = self._stamp(relative)
        self.written.append(relative)

    def restore(self, relative: str, data: bytes) -> None:
        """書いている途中で止まった頁を、書く前の中身に戻す。"""
        (self.target / relative).write_bytes(data)

    def remove(self, relative: str) -> None:
        if not self.trial:
            (self.root / relative).unlink(missing_ok=True)
        self.removed.append(relative)

    def remove_folder(self, relative: str) -> None:
        """中のファイルを消し終えた、空のフォルダを消す。"""
        if not self.trial:
            # Drive に消したことがまだ伝わっていないと「空でない」と言われる。残っても次の回に消す
            with contextlib.suppress(OSError):
                (self.root / relative).rmdir()


def md5_of(text: str) -> str:
    return hashlib.md5(text.encode("utf-8"), usedforsecurity=False).hexdigest()
