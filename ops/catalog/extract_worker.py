"""文書から本文を取り出す係。ネットワークの無いコンテナの中で動く。

標準入力に 1 行 1 件の依頼（JSON）を受け、標準出力に 1 行 1 件の結果（JSON）を返す。
ドライブには委員会の外の人が作ったファイルもあるため、鍵やネットワークに触れられる側では開かない。
1 件ごとに子プロセスへ分け、固まる・メモリを使い切るファイルがあっても残りを続ける。
"""
from __future__ import annotations

import codecs
import io
import json
import multiprocessing
from pathlib import Path
import sys

# 1 ページの平均がこれより少ない PDF は、画像だけのスキャンとみなす。
PDF_TEXT_MIN_CHARS_PER_PAGE = 30
MAX_CHARS = 800_000
TIMEOUT_SECONDS = 120
MEMORY_BYTES = 1_200 * 1024 * 1024
TRUNCATED = "[...truncated...]"

# 文字起こしの設定。ページに文字が乗っていれば、そのページは読み取らずにその文字を使う。
OCR_PAGE_TEXT_MIN = 20
OCR_DPI = 300
OCR_MAX_PIXELS = 4000
OCR_MEMORY_BYTES = 6 * 1024 * 1024 * 1024
# コンテナに渡す CPU の数（設定の --cpus）に合わせる。既定ではホストの全部の数だけ立ち、枠の取り合いで待たされる。
OCR_THREADS = 3


def extract_pdf(data: bytes):
    import fitz

    parts, total = [], 0
    with fitz.open(stream=data, filetype="pdf") as document:
        pages = document.page_count
        for page in document:
            text = page.get_text()
            parts.append(text)
            total += len(text.strip())
            if total > MAX_CHARS:
                parts.append("\n" + TRUNCATED)
                break
    scanned = (total / pages if pages else 0) < PDF_TEXT_MIN_CHARS_PER_PAGE
    return "\n".join(parts), pages, scanned


def ocr_pdf(data: bytes):
    import cv2
    import fitz
    import numpy
    from rapidocr import LangRec, RapidOCR

    cv2.setNumThreads(OCR_THREADS)
    engine = RapidOCR(params={
        "Rec.lang_type": LangRec.JAPAN,
        "Global.log_level": "error",
        "EngineConfig.onnxruntime.intra_op_num_threads": OCR_THREADS,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    })
    parts = []
    with fitz.open(stream=data, filetype="pdf") as document:
        for number, page in enumerate(document, 1):
            layer = page.get_text()
            if len(layer.strip()) >= OCR_PAGE_TEXT_MIN:
                parts.append(f"[p{number}]\n{layer}")
                continue
            longest = max(page.rect.width, page.rect.height) * OCR_DPI / 72
            dpi = OCR_DPI if longest <= OCR_MAX_PIXELS else max(150, OCR_DPI * OCR_MAX_PIXELS / longest)
            pixels = page.get_pixmap(matrix=fitz.Matrix(dpi / 72, dpi / 72), colorspace=fitz.csRGB, alpha=False)
            image = numpy.frombuffer(pixels.samples, dtype=numpy.uint8).reshape(pixels.height, pixels.width, 3)
            lines = [line for line in engine(image).txts or () if line]
            parts.append(f"[p{number} OCR]\n" + "\n".join(lines))
        return "\n\n".join(parts), document.page_count, False


def _table_lines(table):
    for row in table.rows:
        line = "\t".join(cell.text.strip() for cell in row.cells).strip()
        if line:
            yield line


def extract_docx(data: bytes):
    import docx

    document = docx.Document(io.BytesIO(data))
    parts = [paragraph.text for paragraph in document.paragraphs if paragraph.text.strip()]
    for table in document.tables:
        parts.extend(_table_lines(table))
    return "\n".join(parts), None, False


def extract_xlsx(data: bytes):
    import openpyxl

    workbook = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    parts, total = [], 0
    for sheet in workbook.worksheets:
        parts.append(f"# シート: {sheet.title}")
        for row in sheet.iter_rows(values_only=True):
            values = [str(value) for value in row if value is not None and str(value).strip()]
            if not values:
                continue
            parts.append("\t".join(values))
            total += len(parts[-1])
            if total > MAX_CHARS:
                parts.append(TRUNCATED)
                return "\n".join(parts), None, False
    return "\n".join(parts), None, False


def extract_pptx(data: bytes):
    from pptx import Presentation

    slides = Presentation(io.BytesIO(data)).slides
    parts = []
    for index, slide in enumerate(slides, 1):
        parts.append(f"# スライド {index}")
        for shape in slide.shapes:
            if shape.has_text_frame:
                lines = ("".join(run.text for run in p.runs) for p in shape.text_frame.paragraphs)
                parts.extend(line for line in lines if line.strip())
            if shape.has_table:
                parts.extend(_table_lines(shape.table))
        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame.text
            if notes.strip():
                parts.append("[ノート] " + notes)
    return "\n".join(parts), len(slides), False


def extract_plain(data: bytes):
    if data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return data.decode("utf-16", "replace"), None, False
    for encoding in ("utf-8-sig", "cp932"):
        try:
            return data.decode(encoding), None, False
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1"), None, False


EXTRACTORS = {
    "pdf": extract_pdf,
    "docx": extract_docx,
    "xlsx": extract_xlsx,
    "pptx": extract_pptx,
    "txt": extract_plain,
    "csv": extract_plain,
    "pdf-ocr": ocr_pdf,
}


def _child(path: str, extension: str, channel) -> None:
    try:
        try:
            import resource

            limit = OCR_MEMORY_BYTES if extension == "pdf-ocr" else MEMORY_BYTES
            resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        except ImportError:
            pass  # Windows での試験だけ。本番のコンテナは Linux。
        text, pages, needs_ocr = EXTRACTORS[extension](Path(path).read_bytes())
        channel.send({"text": text, "pages": pages, "needs_ocr": needs_ocr})
    except BaseException as error:  # noqa: BLE001 ライブラリの落ち方はさまざま。1 件の失敗として返す
        channel.send({"error": f"{type(error).__name__}: {error}"[:80]})


def extract(path: str, extension: str, timeout: float = TIMEOUT_SECONDS) -> dict:
    if extension not in EXTRACTORS:
        return {"error": "unsupported"}
    receiver, sender = multiprocessing.Pipe(duplex=False)
    process = multiprocessing.Process(target=_child, args=(path, extension, sender))
    process.start()
    sender.close()
    try:
        if not receiver.poll(timeout):
            return {"error": "timeout"}
        return receiver.recv()
    except EOFError:
        return {"error": "crashed"}
    finally:
        process.kill()
        process.join()


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    for line in sys.stdin.buffer:
        job = json.loads(line)
        result = {"key": job["key"], **extract(job["path"], job["ext"], job.get("timeout", TIMEOUT_SECONDS))}
        # 壊れた PDF から来る片割れのサロゲートは UTF-8 で書けないので置き換える。
        print(json.dumps(result, ensure_ascii=False).encode("utf-8", "replace").decode("utf-8"), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
