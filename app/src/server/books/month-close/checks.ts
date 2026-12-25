import { accountTitle, tokyoDate } from '../../../shared/books.js';
import { BACKUP_IMPORT_FEATURE, BACKUP_IMPORT_SECTION } from '../../../shared/books-backup.js';
import { FILEBOX_FEATURE } from '../../../shared/books-filebox.js';
import {
  CLOSE_CHECK_KEYS,
  CLOSE_CHECK_LABELS,
  monthShortLabel,
  monthOf,
  type CloseCheck,
  type CloseCheckKey,
  type CloseCheckPart,
  type CloseCheckResult,
  type CloseCheckState,
} from '../../../shared/books-month-close.js';
import { fmtDate } from '../../../shared/fmtDate.js';
import { backupFiles, lastRead } from '../backup-import/store.js';
import { CashStore } from '../cash/store.js';
import { claimsStore } from '../claims/store.js';
import { fileboxStore } from '../filebox/store.js';
import { addDays, type LedgerStore } from '../ledger/index.js';
import { StatementsStore } from '../statements/store.js';
import type { BooksStore } from '../store.js';
import { fixList, piecesOfYear, readForYayoi } from '../yayoi-ledger/export.js';
// The state of each statement line is 担当 A's one rule (statements/state.ts, A-2a): a line whose key another
// account's line ties is 未処理 there.
import { lineStatuses } from '../statements/state.js';

// The checks of a month for 月の締め (第 3 弾 R8, 担当 D, 2026-12-12). Each is counted from what the parts keep, read
// only, and counts what has a day up to the month's last day (what is dated later belongs to a later month): closing
// the month makes those days unwritable (ledger/write.ts checkClosed: 日付 and 発生日), so what is left of them now
// could not be booked after the close. The states and which stop the close (AI の案): shared/books-month-close.ts.
// A part may answer a check itself (ctx.addCloseCheck): its answer replaces the default one below, e.g. 残高の一致 from
// 担当 A's 残高照合 (statements/close-check.ts, A-4a; it may name its own screen). Without a part's answer 残高の一致
// is 'unknown'.

export interface CloseCheckDeps {
  store: BooksStore;
  ledger: LedgerStore;
  /** Today in Japan. */
  today: string;
  featureOn(key: string): boolean;
  /** A part's own check of a key (ctx.closeCheck). */
  own(key: CloseCheckKey): ((month: { from: string; to: string }) => CloseCheckResult | null) | undefined;
}

interface Month {
  from: string;
  to: string;
}

const SECTIONS: Record<CloseCheckKey, string | null> = {
  statements: 'accounts',
  filebox: 'filebox',
  claims: 'claims-review',
  backup: BACKUP_IMPORT_SECTION,
  balances: 'reports',
  cash: 'accounts',
  yayoi: 'yayoi',
};

const md = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;

/** The state of a check from its accounts: one left stops it; else one unknown; else done. */
function worst(parts: CloseCheckPart[]): CloseCheckState {
  if (parts.some((p) => p.state === 'open')) return 'open';
  if (parts.some((p) => p.state === 'unknown')) return 'unknown';
  if (parts.every((p) => p.state === 'off')) return 'off';
  return 'ok';
}

// ---- 未処理の明細（口座ごと）

function statementsCheck(d: CloseCheckDeps, m: Month): CloseCheckResult {
  if (!d.featureOn('statements')) return { state: 'off', text: '明細の取り込みを使っていません（機能が無効）。' };
  // The lines and their states as 口座's own counts read them (GET /api/books/ledger/statements: liveLines, then the
  // state of each line), only up to the month's last day.
  const statements = new StatementsStore(d.store);
  const lines = statements.liveLines();
  const states = lineStatuses(d.ledger, statements, lines);
  const byAccount = new Map<string, { open: number; last: string | null }>();
  for (const l of lines) {
    const e = byAccount.get(l.accountId) ?? { open: 0, last: null };
    if (e.last === null || l.date > e.last) e.last = l.date;
    if (l.date <= m.to && states.get(l.id)?.state === 'open') e.open += 1;
    byAccount.set(l.accountId, e);
  }
  if (lines.length === 0) return { state: 'unknown', text: '明細をまだ 1 行も取り込んでいません。通帳と帳簿を手で見比べてください。' };
  // The bank accounts: the money accounts in use that are not cash, and any account with lines.
  const cash = new Set(new CashStore(d.store).cashAccountIds());
  const accounts = d.store.accounts().filter((a) => a.money === 1 && ((a.active === 1 && !cash.has(a.id)) || byAccount.has(a.id)));
  const parts: CloseCheckPart[] = accounts.map((a) => {
    const e = byAccount.get(a.id);
    const name = accountTitle(a);
    if (!e) return { name, state: 'unknown', text: '明細の取り込みがありません' };
    if (e.open > 0) return { name, state: 'open', text: `未処理 ${e.open} 件（${md(m.to)} までの日付）` };
    // Nothing on or after the month's first day: the month's statement may not be imported yet (or nothing moved).
    if (e.last !== null && e.last < m.from) return { name, state: 'unknown', text: `${monthShortLabel(monthOf(m.from))}の明細がまだありません（最後の明細 ${e.last}）` };
    return { name, state: 'ok', text: `未処理 0 件（明細は ${e.last} まで）` };
  });
  const state = worst(parts);
  const open = [...byAccount.values()].reduce((s, e) => s + e.open, 0);
  const text = state === 'open' ? `${md(m.to)} までの日付の未処理の明細が ${open} 件あります。` : state === 'ok' ? '口座ごとに、未処理の明細はありません。' : '明細が無い口座があります。通帳と帳簿を手で見比べてください。';
  return { state, text, parts };
}

// ---- 未処理の証憑

function fileboxCheck(d: CloseCheckDeps, m: Month): CloseCheckResult {
  if (!d.featureOn(FILEBOX_FEATURE)) return { state: 'off', text: '証憑を使っていません（機能が無効）。' };
  const files = fileboxStore(d.store);
  const open = files.list('open', 0, Math.max(1, files.counts().open));
  // The document's day; without one, the day it was put in (AI の案).
  const dayOf = (f: (typeof open)[number]) => f.doc_date ?? tokyoDate(f.created_at);
  const due = open.filter((f) => dayOf(f) <= m.to).length;
  const later = open.length - due;
  const rest = later > 0 ? `（それより後の日付の ${later} 件は次の月で）` : '';
  if (due > 0) return { state: 'open', text: `日付が ${md(m.to)} までの未処理の証憑が ${due} 件あります${rest}。日付の無いものは、入れた日で数えます。` };
  return { state: 'ok', text: `日付が ${md(m.to)} までの未処理の証憑はありません${rest}。` };
}

// ---- 確認待ちの立替

function claimsCheck(d: CloseCheckDeps, m: Month): CloseCheckResult {
  const waiting = claimsStore(d.store)
    .allClaims()
    .filter((c) => c.state === 'submitted');
  const due = waiting.filter((c) => c.spent_on <= m.to).length;
  const later = waiting.length - due;
  const rest = later > 0 ? `（それより後に払った分の ${later} 件は次の月で）` : '';
  // Paid back on the spot by the one who recorded them (2026-12-19): the month waits for another member's check of
  // those paid back by its last day.
  const spot = claimsStore(d.store)
    .spotUnchecked()
    .filter((c) => c.paid_on !== null && c.paid_on <= m.to).length;
  const spotText = spot > 0 ? `その場で返金した立替のうち、まだ承認されていないものが ${spot} 件あります（登録した人とは別の「会計の確定」の人が［承認する］を押してください）。` : '';
  if (due > 0) return { state: 'open', text: `${md(m.to)} までに払った分の確認待ちが ${due} 件あります${rest}。承認するか差し戻してください。${spotText}` };
  if (spot > 0) return { state: 'open', text: spotText };
  return { state: 'ok', text: `${md(m.to)} までに払った分の確認待ちはありません${rest}。` };
}

// ---- 口座ごとに残高が一致 (担当 A's 残高照合 answers it through ctx.addCloseCheck: statements/close-check.ts, A-4a)

function balancesCheck(): CloseCheckResult {
  return { state: 'unknown', text: 'アプリでは確かめられません。通帳・銀行の残高と、レポート › 出納帳の月末の残高を手で見比べてください。' };
}

// ---- 現金の実査

function cashCheck(d: CloseCheckDeps, m: Month): CloseCheckResult {
  if (!d.featureOn('cash')) return { state: 'off', text: '現金出納帳を使っていません（機能が無効）。' };
  const cash = new CashStore(d.store);
  const accounts = new Map(d.store.accounts().map((a) => [a.id, a]));
  const ids = cash.cashAccountIds().filter((id) => accounts.get(id)?.active === 1);
  if (ids.length === 0) return { state: 'off', text: '現金の口座がありません。' };
  // A count on or after the month's first day (in the month, or after it before the close) does (AI の案): the last
  // one counted is shown. Counts are kept per day and never changed (cash/store.ts). Without one, the close stops, or
  // (the setting 会計設定 › 記帳・照合ルール › 現金の設定, K3 2026-12-20) it is 手で確認: the last day counted and the
  // movements since are shown either way, so a month in which the safe did not move is seen as such.
  const missing: CloseCheckState = cash.closeRule() === 'manual' ? 'unknown' : 'open';
  const since = cash.countsBetween(m.from, d.today, 10_000);
  const before = cash.countsBetween('0000-01-01', addDays(m.from, -1), 10_000);
  /** The live movements of the account after a day (or all) up to the month's last day. */
  const movedAfter = (id: string, day: string | null) =>
    d.ledger.txs(`voided=0 AND date<=? AND (account_id=? OR to_account_id=?)${day ? ' AND date>?' : ''}`, ...(day ? [m.to, id, id, day] : [m.to, id, id])).length;
  const parts: CloseCheckPart[] = ids.map((id) => {
    const name = accountTitle(accounts.get(id)!);
    const last = since.find((c) => c.accountId === id);
    if (last) {
      const diff = last.countedYen - last.bookYen;
      const diffText = diff === 0 ? '帳簿と一致' : `現金が帳簿より ${Math.abs(diff).toLocaleString('ja-JP')}円 ${diff > 0 ? '多い' : '少ない'}`;
      return { name, state: 'ok', text: `最後に数えた日 ${last.countedOn}（${diffText}）` };
    }
    const earlier = before.find((c) => c.accountId === id);
    return {
      name,
      state: missing,
      text: earlier
        ? `${md(m.from)} 以降の実査がありません（最後に数えた日 ${earlier.countedOn}・その翌日から ${md(m.to)} までの出し入れ ${movedAfter(id, earlier.countedOn)} 件）`
        : `まだ数えていません（${md(m.to)} までの出し入れ ${movedAfter(id, null)} 件）`,
    };
  });
  const state = worst(parts);
  const text =
    state === 'open'
      ? `${md(m.from)} 以降に数えた記録の無い現金の口座があります。「現金（金庫）› 金種実査」で数えてください（数えずに締めるときの扱いは、会計設定 › 記帳のルール › 現金の設定で選べます）。`
      : state === 'unknown'
        ? `${md(m.from)} 以降に数えた記録の無い現金の口座があります。締めは止めません（会計設定で「手で確認」にしています）。金庫の現金と帳簿の残高を見比べてから締めてください。`
        : `現金の口座ごとに、${md(m.from)} 以降の実査があります。`;
  return { state, text, parts };
}

// ---- 弥生への未反映（並走中）

function yayoiCheck(d: CloseCheckDeps, m: Month): CloseCheckResult {
  // 並走中 (AI の案): as long as 会計 has its 弥生会計連携 tab (it stays until 弥生 is no longer run beside the books,
  // BooksView.tsx), there is no setting of its own; when the tab goes, this check goes with it.
  const r = readForYayoi(d.store);
  const year = d.ledger.yearOf(m.to);
  // What 弥生 does not have yet, the same count as the 弥生会計連携 tab's but up to the month's last day: the journals
  // still to write (of this fiscal year and the one before) and the changes to fix by hand in 弥生 dated up to it.
  // Not a comparison with 弥生's own figures (no such reading exists yet).
  const toWrite = [year - 1, year].reduce((n, y) => n + piecesOfYear(d.store, r, y, m.to).length, 0);
  const toFix = fixList(d.store, r).filter((f) => f.date <= m.to).length;
  if (toWrite + toFix > 0) {
    // Left to 弥生 does not stop the close (the chair, 2026-12-12): 手で確認, named in the close's record.
    const what = [toWrite > 0 ? `弥生へ書き出していない仕訳 ${toWrite} 本` : '', toFix > 0 ? `弥生で手で直すもの ${toFix} 件` : ''].filter(Boolean).join('・');
    return { state: 'unknown', text: `${md(m.to)} までの分で、${what}があります。締めは止めません。弥生会計連携で書き出してから締めると、弥生とそろいます。` };
  }
  return { state: 'ok', text: `${md(m.to)} までの分で、弥生へ書き出していない仕訳・弥生で手で直すものはありません（弥生の側の残高は、弥生の画面で確かめてください）。` };
}

// ---- 控えの未処理

/**
 * What people wrote on 会計帳簿（控え） while the app was down and is not in the book yet, as the last reading of each file
 * left it (控えの取り込み): the rows dated up to the month's last day, and those with no day to go by. It never stops the
 * close (the chair, 2026-12-25). The app does not know what was written after it read the file: a reading from before
 * the month's end is 手で確認 too, for the file of the month's year.
 */
function backupCheck(d: CloseCheckDeps, m: Month): CloseCheckResult {
  const year = d.ledger.yearOf(m.to);
  const files = backupFiles(d.store).filter((f) => f.fiscalYear <= year);
  if (files.length === 0) return { state: 'off', text: '控えのファイルを指定していません。' };
  const before = '先に取り込むと、あとで締めを解除する手間がありません。';
  // The next year's 控え too: days of this one may be written there. A row without a day counts with its own year.
  const reads = backupFiles(d.store).map((f) => ({ year: f.fiscalYear, read: lastRead(d.store, f) }));
  const left = reads.flatMap(({ year: y, read }) => {
    const n = read?.left.filter((day) => (day === null ? y <= year : day <= m.to)).length ?? 0;
    return read && n > 0 ? [{ name: `${y}年度の控え`, state: 'unknown' as const, text: `${n} 件（${fmtDate(read.at)} に読み込んだとき）` }] : [];
  });
  if (left.length > 0) return { state: 'unknown', text: `${md(m.to)} までの日付の行が、まだ取り込まれていません。締めは止めません。${before}`, parts: left };
  const own = reads.find((r) => r.year === year);
  if (!own) return { state: 'ok', text: '前に読み込んだときの未処理はありません。' };
  if (!own.read) return { state: 'unknown', text: `${year}年度の控えは、まだ読み込んでいません。控えに記帳したことがなければ、そのまま締めて構いません。記帳したものがあれば、${before}` };
  if (tokyoDate(own.read.at) <= m.to) return { state: 'unknown', text: `${fmtDate(own.read.at)} に読み込んだときの未処理はありません。そのあと控えに記帳したものがあれば、${before}` };
  return { state: 'ok', text: `${fmtDate(own.read.at)} に読み込んだときに、${md(m.to)} までの未処理はありませんでした。` };
}

const DEFAULTS: Record<CloseCheckKey, (d: CloseCheckDeps, m: Month) => CloseCheckResult> = {
  statements: statementsCheck,
  filebox: fileboxCheck,
  claims: claimsCheck,
  backup: backupCheck,
  balances: balancesCheck,
  cash: cashCheck,
  yayoi: yayoiCheck,
};

/** The checks of a month, in the screen's order: a part's own check (ctx.addCloseCheck) or the default one. */
export function monthChecks(d: CloseCheckDeps, m: Month): CloseCheck[] {
  return CLOSE_CHECK_KEYS.filter((key) => key !== 'backup' || d.featureOn(BACKUP_IMPORT_FEATURE)).map((key) => {
    const result = d.own(key)?.({ from: m.from, to: m.to }) ?? DEFAULTS[key](d, m);
    return { key, label: CLOSE_CHECK_LABELS[key], state: result.state, text: result.text, parts: result.parts ?? [], section: result.section !== undefined ? result.section : SECTIONS[key] };
  });
}

/** The checks that stop the close: those with something left. */
export const blocking = (checks: readonly CloseCheck[]) => checks.filter((c) => c.state === 'open');
