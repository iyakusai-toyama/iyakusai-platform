import { BOOKS_LIMITS } from '../../../shared/books.js';
import { apiForm, toFailure } from '../../api.js';

// The receipts picked on the 会計 screens, before and while they are sent (2026-12-31). None is left out in silence:
// those that do not fit are named where they were picked, and one that cannot be sent does not stop the ones after it.

export const RECEIPT_MB = BOOKS_LIMITS.receiptBytes / 1024 / 1024;

/** 「a.jpg、b.jpg、c.jpg、ほか 4 枚」 */
export function fileNames(files: readonly { name: string }[]): string {
  const shown = files.slice(0, 3).map((f) => f.name);
  return files.length > 3 ? `${shown.join('、')}、ほか ${files.length - 3} 枚` : shown.join('、');
}

/**
 * The files picked, added to those there; `room` is how many there may be in all. `left`: which were not added and why
 * (null: all were).
 */
export function addPicked<F extends { name: string; size: number }>(files: readonly F[], picked: Iterable<F> | ArrayLike<F> | null, room: number): { files: F[]; left: string | null } {
  const all = Array.from(picked ?? []);
  const large = all.filter((f) => f.size > BOOKS_LIMITS.receiptBytes);
  const fit = all.filter((f) => f.size <= BOOKS_LIMITS.receiptBytes);
  const free = Math.max(0, room - files.length);
  const over = fit.slice(free);
  const left = [
    over.length > 0 ? `1 件に付けられるのは ${BOOKS_LIMITS.receipts} 枚までなので、${over.length} 枚は入っていません（${fileNames(over)}）。` : null,
    large.length > 0 ? `1 枚 ${RECEIPT_MB} MB を超えるため、${large.length} 枚は入っていません（${fileNames(large)}）。写真を小さくするか、PDF を分けてから選んでください。` : null,
  ].filter(Boolean);
  return { files: [...files, ...fit.slice(0, free)], left: left.length > 0 ? left.join('') : null };
}

/** How the sending went: how many arrived, and which did not and why (null: all arrived). */
export interface ReceiptsSent {
  sent: number;
  error: string | null;
}

/** Sends the receipts one by one to `url` (…/receipts); each is tried, whatever became of the one before. */
export async function sendReceipts(url: string, files: readonly File[]): Promise<ReceiptsSent> {
  const failed = new Map<string, File[]>();
  for (const file of files) {
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      await apiForm(url, form);
    } catch (err) {
      const why = toFailure(err).message;
      failed.set(why, [...(failed.get(why) ?? []), file]);
    }
  }
  const count = [...failed.values()].reduce((n, list) => n + list.length, 0);
  if (count === 0) return { sent: files.length, error: null };
  const words = [...failed].map(([why, list]) => `${fileNames(list)}：${why}`).join(' ');
  return { sent: files.length - count, error: files.length > 1 ? `${files.length} 枚のうち ${count} 枚。${words}` : words };
}
