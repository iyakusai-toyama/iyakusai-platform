/**
 * The form with what was typed set on it (入力して印刷, 2026-12-27), made in this browser with pdf-lib: what is typed goes
 * to no server. The letters are the Japanese font of the envelope tool, which this app serves to the same people
 * (/envelope/, src/server/envelope/routes.ts). Loaded only when someone opens the screen.
 */

import type { PDFDocument as PdfDocument } from 'pdf-lib';
import { place, type Mark } from './fill.js';

export const FILL_FONT_URL = '/envelope/fonts/ZenKakuGothicNew-Regular.ttf';

/**
 * Letters the font lacks, and the ones it has that look the same (as vendor/envelope/js/units.js does): ～ and － are what
 * a Windows keyboard gives, so 13:00～17:00 needs this.
 */
const SAME_LOOK: Record<string, string> = { '～': '〜', '－': '−', '―': '—', '∥': '‖', '‑': '‐', '＄': '$', '￠': '¢', '￡': '£', '′': "'", '″': '"' };

export interface FilledPdf {
  bytes: Uint8Array;
  pages: number;
  /** Entries that could not be set, and why. The rest is on the form. */
  problems: Map<string, string>;
}

async function openForm(blank: ArrayBuffer): Promise<PdfDocument> {
  const [{ PDFDocument }, { default: fontkit }] = await Promise.all([import('pdf-lib'), import('@pdf-lib/fontkit')]);
  const doc = await PDFDocument.load(blank, { updateMetadata: false });
  doc.registerFontkit(fontkit);
  return doc;
}

/** `sheets`: how many times the last page is there, for a list that goes on (fillRows.ts). */
export async function fillPdf(blank: ArrayBuffer, fontFile: ArrayBuffer, marks: Mark[], sheets = 1): Promise<FilledPdf> {
  const problems = new Map<string, string>();
  const doc = await openForm(blank);
  const last = doc.getPageCount() - 1;
  // One at a time: pages copied together share what is written on them.
  for (let i = 1; i < sheets; i += 1) doc.addPage((await doc.copyPages(doc, [last]))[0]);
  if (marks.length > 0) {
    // The whole font: pdf-lib's own cutting down (subset) breaks this one (as vendor/envelope/js/pdfout.js says).
    const font = await doc.embedFont(fontFile, { subset: false });
    const known = new Set(font.getCharacterSet());
    const wrong = (mark: Mark, why: string) => {
      if (!problems.has(mark.from)) problems.set(mark.from, mark.where ? `${mark.where}：${why}` : why);
    };
    const has = (letter: string) => letter === '\n' || known.has(letter.codePointAt(0)!);
    for (const typed of marks) {
      const mark = { ...typed, text: [...typed.text].map((letter) => (has(letter) ? letter : (SAME_LOOK[letter] ?? letter))).join('') };
      const missing = [...mark.text].find((letter) => !has(letter));
      if (missing) {
        wrong(mark, `「${missing}」は印刷できない文字です。ほかの字にするか、空欄にして手書きしてください。`);
        continue;
      }
      if (mark.page > doc.getPageCount()) continue;
      const lines = place(mark, (text, size) => font.widthOfTextAtSize(text, size));
      if (!lines) {
        wrong(mark, '用紙の欄に入りきりません。短くしてください。');
        continue;
      }
      const page = doc.getPage(mark.page - 1);
      for (const line of lines) page.drawText(line.text, { x: line.x, y: page.getHeight() - line.base, size: line.size, font });
    }
  }
  return { bytes: await doc.save(), pages: doc.getPageCount(), problems };
}
