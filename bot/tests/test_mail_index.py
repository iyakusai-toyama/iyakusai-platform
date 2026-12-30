# -*- coding: utf-8 -*-
"""委員会メールの意味検索の索引(mail/vector)の試験。名前・番号はすべて架空。"""
from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "bot" / "src"))

from iyakusai_bot import semantic_index as si  # noqa: E402
from iyakusai_bot.mail_chunks import mail_rows, split  # noqa: E402

SCRIPT = REPO / "collectors" / "discord" / "build_semantic_indexes.py"
BODY = "お世話になっております。机の貸し出しの件で、ご相談です。"


def mail(ident: str, subject="机の件", body=BODY, **extra) -> dict:
    return {"id": ident, "date": "2026-12-01T16:30:00+00:00", "from": '"架空商店 青木" <aoki@example.com>',
            "subject": subject, "body": body, **extra}


def lines(*mails: dict) -> str:
    return "".join(json.dumps(one, ensure_ascii=False) + "\n" for one in mails)


class WhatIsIndexed(unittest.TestCase):
    def left_out(self, **parts) -> str | None:
        rows, left_out = mail_rows([lines(mail("a", **parts))])
        self.assertEqual(bool(rows), not left_out)
        return next(iter(left_out), None)

    def test_mails_with_signs_of_a_secret_are_left_out_whole(self):
        for parts in ({"body": BODY + "\n初期パスワードは abc123 です"}, {"subject": "コードは 799768 です"},
                      {"body": BODY + "\n\n-- \nユーザー名 aoki"}, {"body": "お振込先：架空銀行 本店 普通 1234567"}):
            self.assertEqual(self.left_out(**parts), "secret", parts)
        self.assertEqual(self.left_out(subject="【今だけ】クーポンのお知らせ"), "promotion")
        self.assertEqual(self.left_out(subject="", body="了解です"), "empty")
        self.assertIsNone(self.left_out(body=BODY + "\n12月4日の9時半に伺います。配信停止はこちら。"))

    def test_contacts_and_the_signature_are_removed(self):
        body = (f"{BODY}\n\nーーー ーーー ーーー\n〒000-0000 架空市1-2\nphone: 080-0000-0000\naoki@example.com\n"
                "https://example.com/x\n\n\nよろしくお願いします。\n-- \n青木\n")
        rows, _ = mail_rows([lines(mail("a", subject="aoki@example.com の件", body=body))])
        self.assertEqual([row["text"] for row in rows], [f"件名: 〔メール〕 の件\n{BODY}\n\nよろしくお願いします。"])
        self.assertEqual((rows[0]["sender"], rows[0]["date"], rows[0]["src"]), ("架空商店 青木", "2026-12-02", "a"))

    def test_the_same_mail_is_indexed_once_and_a_broken_line_is_counted(self):
        rows, left_out = mail_rows([lines(mail("a")), lines(mail("a"), mail("b", body=BODY + "\u2028続き")) + '{"id": '])
        self.assertEqual([row["src"] for row in rows], ["a", "b"])
        self.assertEqual(left_out, {"unreadable": 1})

    def test_a_long_mail_is_indexed_to_the_end(self):
        chunks = split("\n".join(f"{number} 行目の文です。" for number in range(2000)))
        self.assertGreater(len(chunks), 6)
        self.assertTrue(chunks[-1].endswith("1999 行目の文です。"))


class Refresh(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.root = self.home / "root"
        (self.root / "mail/raw").mkdir(parents=True)
        self.put("2026-11", mail("a"))
        self.asked: list[str] = []

    def put(self, month: str, *mails: dict) -> None:
        (self.root / f"mail/raw/mail_{month}.jsonl").write_text(lines(*mails), encoding="utf-8")

    def embed(self, texts):
        self.asked += texts
        return np.ones((len(texts), si.DIMENSIONS), dtype=np.float32)

    def refresh(self) -> dict:
        return si.refresh(self.root, "mail", embedder=self.embed)

    def test_only_new_mails_are_embedded(self):
        self.assertEqual(self.refresh()["embedded"], 1)
        self.put("2026-12", mail("b", body=BODY + "椅子も借ります。"))
        self.assertEqual(self.refresh()["embedded"], 1)
        self.assertIn("椅子も", self.asked[-1])
        _, matrix, rows, manifest = si.read_generation(self.root, "mail")
        self.assertEqual(([row["src"] for row in rows], len(matrix)), (["a", "b"], 2))
        self.assertNotIn("text", rows[0])
        # 載せないメールが増えただけなら、索引を出し直さない
        self.put("2026-12", mail("b", body=BODY + "椅子も借ります。"), mail("c", body="パスワードは abc123"))
        self.assertEqual(self.refresh()["status"], "fresh")
        self.assertEqual(manifest["left_out"], {})

    def test_vectors_of_the_former_index_are_reused(self):
        text = f"件名: 机の件\n{BODY}"
        folder = self.root / "mail/vector"
        folder.mkdir()
        np.save(folder / "vectors.npy", np.ones((1, si.DIMENSIONS), dtype=np.float32))
        (folder / "meta.tsv").write_text("idx\tmail_id\tchunk_idx\tdate\tsender\tsubject\tsnippet\thash\n"
                                         f"0\ta\t0\t2026-12-01\t青木\t机の件\t\t{hashlib.md5(text.encode()).hexdigest()}\n", encoding="utf-8")
        report = self.refresh()
        self.assertEqual((report["embedded"], report["reused"], self.asked), (0, 1, []))

    def test_a_missing_archive_keeps_the_index(self):
        self.put("2026-12", mail("b"))
        self.refresh()
        (self.root / "mail/raw/mail_2026-11.jsonl").unlink()
        with self.assertRaises(si.IndexErrorBase):
            self.refresh()
        (self.root / "mail/raw/mail_2026-12.jsonl").unlink()
        with self.assertRaises(si.IndexErrorBase):
            self.refresh()
        self.assertEqual(len(si.read_generation(self.root, "mail")[2]), 2)

    def test_the_scheduled_run_publishes_mail_once_a_day(self):
        config = self.home / "config.toml"
        config.write_text("", encoding="utf-8")
        environment = {"IYAKUSAI_CONFIG": str(config), "IYAKUSAI_KNOWLEDGE_DIR": str(self.root),
                       "IYAKUSAI_BOT_SRC": str(REPO / "bot" / "src")}
        with mock.patch.dict(os.environ, environment), mock.patch.object(Path, "home", return_value=self.home):
            spec = importlib.util.spec_from_file_location("build_semantic_indexes", SCRIPT)
            script = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(script)

            def run(*args) -> dict[str, str]:
                output = io.StringIO()
                with contextlib.redirect_stdout(output), \
                        mock.patch.object(script, "refresh", lambda root, kind, **_: self.refresh() if kind == "mail" else {"kind": kind, "status": "fresh"}):
                    self.assertEqual(script.main(list(args)), 0)
                return {report["kind"]: report["status"] for report in map(json.loads, output.getvalue().splitlines())}

            self.assertEqual(run(), {"digest": "fresh", "raw": "fresh", "mail": "updated"})
            self.put("2026-12", mail("b"))
            self.assertEqual(run()["mail"], "waiting_for_next_day")
            self.assertEqual(run("--kind", "mail"), {"mail": "updated"})
            with mock.patch.object(script, "built_today", return_value=False):
                self.assertEqual(run()["mail"], "fresh")


if __name__ == "__main__":
    unittest.main()
