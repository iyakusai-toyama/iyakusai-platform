"""週 1 回の更新（digest とエリア別目録）に共通の、始め方・終わり方と、頁の書き換え方。"""
from __future__ import annotations

from collections.abc import Callable
import contextlib
import datetime as dt
import json
from pathlib import Path
import shutil
import sys

from backup_source import BackupSource
from catalog_update import single_run
from digest_page import lost_lines
from drive_listing import ListingError
from outputs import Outputs
from summary_step import why_not_now

KEEP_BEFORE = 8


class PageWriter:
    """前の版を控えてから頁を書き換える。前の行が消える書き換えはせず、途中で切れた頁は次の回に戻す。"""

    def __init__(self, outputs: Outputs, state_dir: Path, now: dt.datetime, marker: str) -> None:
        self.outputs, self.now = outputs, now
        self._state_dir, self._marker = state_dir, marker
        state_file = state_dir / "state.json"
        self.state: dict = json.loads(state_file.read_text(encoding="utf-8")) if state_file.exists() else {}
        self.problems: list[str] = []

    def replace(self, page: str, text: str) -> None:
        before = self.outputs.read_shared(page)
        if lost := lost_lines(before, text):
            raise ValueError(f"前の版の行が {len(lost)} 行消える")
        raw = self.outputs.raw(page)
        # 頁によって改行の種類が違う。読むときに \n へそろうので、元の種類に戻して書く
        text = text.replace("\n", "\r\n") if b"\r\n" in raw else text
        if not (self.outputs.root / self._marker).exists():
            raise OSError("目録のフォルダが見えない")
        if before and not self.outputs.trial:
            kept = self._state_dir / "before" / f"{self.now:%Y%m%d-%H%M}" / page
            if not kept.exists():
                kept.parent.mkdir(parents=True, exist_ok=True)
                kept.write_bytes(raw)
            (self._state_dir / "writing.before").write_bytes(raw)
            self.state["writing"] = {"page": page, "text": text}
            self.save_state()
        try:
            self.outputs.write(page, text)
        except OSError:
            self.recover()
            raise
        self.state.pop("writing", None)

    def recover(self) -> None:
        """頁を書いている途中で止まっていたら、書く前の版に戻す。そのあとに人が直していたら触らない。"""
        writing = self.state.get("writing")
        if not writing:
            return
        meant, now = writing["text"].encode("utf-8"), self.outputs.raw(writing["page"])
        if meant.startswith(now):
            self.outputs.restore(writing["page"], (self._state_dir / "writing.before").read_bytes())
            self.problems.append(f"{writing['page']} を書いている途中で止まっていたので、書く前の版に戻した")
        else:
            self.problems.append(f"{writing['page']} を書いている途中で止まった。そのあと書き換えられているので、そのままにした")
        del self.state["writing"]
        self.save_state()

    def save_state(self) -> None:
        # 書いている途中で止まっても、前の中身が残るようにする
        fresh = self._state_dir / "state.json.new"
        fresh.write_text(json.dumps(self.state, ensure_ascii=False), encoding="utf-8")
        fresh.replace(self._state_dir / "state.json")

    def drop_old(self) -> None:
        for old in sorted((self._state_dir / "before").glob("*"))[:-KEEP_BEFORE]:
            shutil.rmtree(old)


def run_weekly(config: dict, name: str, rules: dict, trial: Path | None, now: dt.datetime | None,
               make: Callable[[BackupSource, PageWriter, dict], object]) -> int:
    """name は state_dir の下に作るフォルダの名前。make が返すものは run・status_page・summary・held・STATUS_PAGE を持つ。"""
    zone = dt.timezone(dt.timedelta(hours=config.get("utc_offset_hours", 9)))
    root, marker = Path(config["catalog_dir"]), config.get("marker", "INDEX.md")
    if not (root / marker).exists():
        print("目録のフォルダが見えません", file=sys.stderr)
        return 2
    if reason := why_not_now(rules):
        print(f"見合わせた（{reason}）", file=sys.stderr)
        return 2
    state_dir = Path(config["state_dir"]) / f"{name}-{'trial' if trial else 'live'}"
    state_dir.mkdir(parents=True, exist_ok=True)
    with single_run(state_dir):
        pages = PageWriter(Outputs(root, trial or root), state_dir, now or dt.datetime.now(zone), marker)
        try:
            source = BackupSource(Path(config["backup_dir"]), config["catalog_folder"], config.get("max_backup_age_hours", 3))
        except (ListingError, OSError, KeyError, ValueError) as error:
            print(f"バックアップが材料に使えません: {error}", file=sys.stderr)
            return 2
        with contextlib.closing(source):
            job = make(source, pages, rules)
            pages.recover()
            job.run()
            pages.save_state()
            pages.outputs.write(job.STATUS_PAGE, job.status_page())
            pages.drop_old()
    summary = {"finished_at": dt.datetime.now(zone).isoformat(timespec="seconds"), "trial": pages.outputs.trial,
               **job.summary(), "held": job.held, "problems": pages.problems}
    (state_dir / "last-run.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    return 1 if job.held or pages.problems else 0
