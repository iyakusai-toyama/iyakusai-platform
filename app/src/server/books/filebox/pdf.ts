import { PDFDocument } from 'pdf-lib';
import { BOOKS_LIMITS } from '../../../shared/books.js';
import { FILEBOX_LIMITS, type FileboxSplitPart } from '../../../shared/books-filebox.js';

// The pages of a PDF of 証憑 (2026-12-14): how many there are, and the PDFs of a few pages each. A scan of a stack of
// receipts comes as one PDF, a receipt a page (seen in the committee's files: 3 to 5 receipts of different shops in one
// PDF); one 証憑 is one paper on the books, so such a PDF is cut into files of its own (routes.ts, ページで分ける).
// pdf-lib (already a dependency of the app) reads and writes it on the server: no rendering, no scripts of the PDF, and
// the pages are copied as they are (a scan stays the same picture, text stays text).

export class FileboxPdfError extends Error {}

/** The PDF read once, for its page count and to cut it. */
export interface OpenedFileboxPdf {
  pageCount: number;
  /**
   * The PDFs of the parts, in the order given (each part's pages copied as they are), one at a time: the caller writes
   * one down before the next is made, so a long PDF is not held in memory many times over. Stops with FileboxPdfError
   * when one comes to more than a receipt may be, or all of them to more than FILEBOX_LIMITS.splitBytes.
   */
  cut(parts: FileboxSplitPart[], limits?: { each: number; total: number }): AsyncGenerator<Buffer>;
}

export async function openFileboxPdf(data: Uint8Array): Promise<OpenedFileboxPdf> {
  let source: PDFDocument;
  try {
    source = await PDFDocument.load(data, { updateMetadata: false, ignoreEncryption: true, throwOnInvalidObject: false });
  } catch {
    throw new FileboxPdfError('この PDF は読み取れませんでした（壊れているか、PDF の形が特殊です）。');
  }
  // pdf-lib cannot decrypt: the pages it would copy out of a protected PDF are unreadable.
  if (source.isEncrypted) throw new FileboxPdfError('パスワードや編集の制限が付いた PDF は分けられません。制限を解除して保存した PDF をアップロードし直してください。');
  const pageCount = source.getPageCount();
  if (pageCount < 1) throw new FileboxPdfError('ページの無い PDF です。');
  return {
    pageCount,
    async *cut(parts, limits = { each: BOOKS_LIMITS.receiptBytes, total: FILEBOX_LIMITS.splitBytes }) {
      let total = 0;
      for (const part of parts) {
        const doc = await PDFDocument.create({ updateMetadata: false });
        const indices = Array.from({ length: part.last - part.first + 1 }, (_, i) => part.first - 1 + i);
        for (const page of await doc.copyPages(source, indices)) doc.addPage(page);
        const data = Buffer.from(await doc.save());
        total += data.length;
        if (data.length > limits.each) throw new FileboxPdfError(`分けたファイルが大きすぎます（1 件 ${limits.each / 1024 / 1024} MB まで）。分け方を細かくしてください。`);
        if (total > limits.total) throw new FileboxPdfError(`分けたファイルが合わせて大きすぎます（${limits.total / 1024 / 1024} MB まで）。ページの多い PDF は、いくつかに分けてからアップロードしてください。`);
        yield data;
      }
    },
  };
}

/** The number of pages, or 0 when it cannot be cut here (unreadable, protected): kept so it is not read again. */
export async function fileboxPdfPages(data: Uint8Array): Promise<number> {
  try {
    return (await openFileboxPdf(data)).pageCount;
  } catch {
    return 0;
  }
}
