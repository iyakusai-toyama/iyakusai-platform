import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import path from 'node:path';
import { PRINT_FORM_ID, type PrintForm, type PrintFormSides } from '../../shared/print-forms.js';
import { parseFill } from './fill.js';

/**
 * The blank forms of 印刷 › 申請用紙 (2026-12-25): PDFs and their list, in a folder of the server (`print-forms/` next to
 * the mailbox configuration, or SMM_PRINT_FORMS_DIR). They are not in this repository, which is public.
 *
 *   print-forms/forms.json
 *   { "version": 1, "forms": [ { "id": "sample", "title": "…", "note": "…", "file": "sample.pdf", "sides": "long" } ] }
 *
 * A form may also say what can be typed on it and where that goes (`fill`: fill.ts, docs/print.md).
 * Read on each request, so that a form put there or replaced shows without a restart. The app only reads the folder.
 */

export const PRINT_FORMS_DIR = 'print-forms';
export const PRINT_FORMS_LIST = 'forms.json';
export const MAX_FORM_BYTES = 20 * 1024 * 1024;

/** A plain name in the folder itself: no separator, no leading dot. */
const FILE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}\.pdf$/;
const SIDES: readonly PrintFormSides[] = ['single', 'long', 'short'];

interface Entry extends PrintForm {
  file: string;
}

export interface ReadForms {
  forms: Entry[];
  /** Why the list or some of its entries cannot be used, for the log. */
  problems: string[];
}

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max;

function entryOf(raw: unknown): Entry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !PRINT_FORM_ID.test(o.id)) return null;
  if (!text(o.title, 100)) return null;
  if (o.note !== undefined && !text(o.note, 300)) return null;
  if (typeof o.file !== 'string' || !FILE.test(o.file)) return null;
  if (!SIDES.includes(o.sides as PrintFormSides)) return null;
  return { id: o.id, title: o.title, note: (o.note as string | undefined) ?? null, file: o.file, sides: o.sides as PrintFormSides, fill: o.fill === undefined ? null : parseFill(o.fill) };
}

/** Whether the file is there, not too large, and starts as a PDF does. */
function isPdf(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return false;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FORM_BYTES) return false;
    const head = Buffer.alloc(5);
    return readSync(fd, head, 0, 5, 0) === 5 && head.toString('latin1') === '%PDF-';
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** The forms that can be printed now. No folder or no list in it: none, and nothing is wrong. */
export function readPrintForms(dir: string | null): ReadForms {
  if (!dir) return { forms: [], problems: [] };
  const list = path.join(dir, PRINT_FORMS_LIST);
  if (!existsSync(list)) return { forms: [], problems: [] };
  let raw: unknown;
  try {
    const json = readFileSync(list, 'utf8');
    raw = JSON.parse(json.charCodeAt(0) === 0xfeff ? json.slice(1) : json);
  } catch {
    return { forms: [], problems: [`${PRINT_FORMS_LIST} を JSON として読み込めません。`] };
  }
  const o = raw as { version?: unknown; forms?: unknown } | null;
  if (!o || typeof o !== 'object' || o.version !== 1 || !Array.isArray(o.forms)) {
    return { forms: [], problems: [`${PRINT_FORMS_LIST} の形が違います（version は 1、forms は配列）。`] };
  }
  const forms: Entry[] = [];
  const problems: string[] = [];
  o.forms.forEach((item, i) => {
    const entry = entryOf(item);
    if (!entry) problems.push(`${PRINT_FORMS_LIST} の ${i + 1} 番目の用紙の項目が正しくありません。`);
    else if (forms.some((f) => f.id === entry.id)) problems.push(`${PRINT_FORMS_LIST} に同じ id が 2 つあります: ${entry.id}`);
    else if (!isPdf(path.join(dir, entry.file))) problems.push(`用紙のファイルがないか、PDF として読めません: ${entry.file}`);
    else {
      forms.push(entry);
      // Its blank form can still be printed.
      if (entry.fill === null && (item as { fill?: unknown }).fill !== undefined) problems.push(`用紙の入力欄（fill）の形が違います: ${entry.id}`);
    }
  });
  return { forms, problems };
}

/** A listed form's PDF, or null. Only a file named in the list is read. */
export function readPrintForm(dir: string | null, id: string): { title: string; data: Buffer } | null {
  const entry = readPrintForms(dir).forms.find((f) => f.id === id);
  if (!dir || !entry) return null;
  return { title: entry.title, data: readFileSync(path.join(dir, entry.file)) };
}
