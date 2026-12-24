import { createHash } from 'node:crypto';
import { accountTitle } from '../../../shared/books.js';
import { readStatementLine, type StatementImportCounts, type StatementImportResponse, type StatementPlanLine } from '../../../shared/books-statements.js';
import type { StatementRowInput } from '../../../shared/payments.js';
import { DomainError, type User } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { lineKey, lineLinks, type LedgerStore } from '../ledger/index.js';
import type { AccountRow } from '../store.js';
import type { NewStatementLine, StatementLineRow, StatementsStore } from './store.js';

// 明細の取り込み (要件 C): the plan of a statement's rows and its import, the same for a CSV and for the bank's API
// (2026-12-24, bank-routes.ts). The rows are only the cells; where they came from is the label.
// - The preview and the import read the same rows; the import is written only when its plan is the one previewed
//   (planToken), in one SQLite transaction.
// - A line the account has already (the same key) is not added again. The CSV and the API may write a 摘要 differently
//   (not compared with real ones yet, 2026-12-24), so a line with the same day, way, amount and balance after it as one
//   in the account is that line too (sameAs), unless that one is itself in this statement. Where one of the two has no
//   balance (a CSV read without that column), the same day, way, amount and 摘要 is the same line.

/** The day and the money of a line. */
const moneyKey = (l: { direction: 'in' | 'out'; date: string; amountYen: number }) => `${l.direction} ${l.date} ${l.amountYen}`;
/** 摘要 to compare: full or half width and the spaces are only the way it is written. */
const plain = (description: string) => description.normalize('NFKC').replace(/\s/g, '').toUpperCase();

/** The line of the account a row is, although their keys differ. */
interface KnownAs {
  description: string;
  /** balance: the day, the money and the balance are the same; text: one has no balance, and the 摘要 is the same. */
  by: 'balance' | 'text';
}
type ReadLine = Extract<ReturnType<typeof readStatementLine>, { kind: 'line' }>;

export interface StatementImportRequest {
  user: User;
  ledger: LedgerStore;
  account: AccountRow;
  rows: StatementRowInput[];
  label: string;
  dryRun: boolean;
  planToken: string | undefined;
}

export function statementImporter(ctx: BooksRouteContext, statements: StatementsStore, nameOfAccount: (id: string) => string): (request: StatementImportRequest) => StatementImportResponse {
  /**
   * The rows without a line of the same key that are a line of the account all the same, by their place in the
   * statement. Each line of the account is taken once, and not at all when the statement repeats it word for word
   * (`repeated`: how many times each key): two real lines of a day never fall into one. The surest pairs go first, so
   * of two rows with the same balance the one with the line's own 摘要 is that line.
   */
  const knownAs = (accountId: string, rows: { at: number; line: ReadLine }[], repeated: Map<string, number>): Map<number, KnownAs> => {
    const out = new Map<number, KnownAs>();
    if (rows.length === 0) return out;
    const days = rows.map((r) => r.line.date).sort();
    const skip = new Map(repeated);
    const left = new Map<string, StatementLineRow[]>();
    for (const l of statements.linesOf(accountId, { from: days[0]!, to: days[days.length - 1]! })) {
      const n = skip.get(l.dupKey) ?? 0;
      if (n > 0) skip.set(l.dupKey, n - 1);
      else left.set(moneyKey(l), [...(left.get(moneyKey(l)) ?? []), l]);
    }
    const pair = (by: KnownAs['by'], same: (row: ReadLine, l: StatementLineRow) => boolean) => {
      for (const { at, line } of rows) {
        const among = left.get(moneyKey(line));
        if (!among || out.has(at)) continue;
        const i = among.findIndex((l) => same(line, l));
        if (i >= 0) out.set(at, { description: among.splice(i, 1)[0]!.description, by });
      }
    };
    const sameBalance = (row: ReadLine, l: StatementLineRow) => row.balanceYen !== null && row.balanceYen === l.balanceYen;
    const sameText = (row: ReadLine, l: StatementLineRow) => plain(row.description) === plain(l.description);
    pair('balance', (row, l) => sameBalance(row, l) && sameText(row, l));
    pair('balance', sameBalance);
    pair('text', (row, l) => (row.balanceYen === null) !== (l.balanceYen === null) && sameText(row, l));
    return out;
  };

  /** Each row: a new line (with its key), one the account has already, or unreadable. Read only. */
  const plan = (ledger: LedgerStore, accountId: string, rows: StatementRowInput[]): { rows: StatementPlanLine[]; lines: NewStatementLine[] } => {
    const read = rows.map((r) => ({ line: r.line, result: readStatementLine(r) }));
    const dupKeys = read.flatMap((r) => (r.result.kind === 'line' ? [lineKey(r.result)] : []));
    const stored = statements.liveKeys(accountId, dupKeys);
    // Equal rows in one file (a statement without a balance column) are separate lines: the n-th is a duplicate only
    // when the account has n already (入金確認's rule). A new one takes the first number free among the account's
    // lines and this plan's: n itself, unless an import taken back left a gap (then the keys stay 1…m, as 入金確認's).
    const seen = new Map<string, number>();
    const repeated = new Map<string, number>();
    const known = read.map(({ result }) => {
      if (result.kind === 'unreadable') return false;
      const dupKey = lineKey(result);
      const n = (seen.get(dupKey) ?? 0) + 1;
      seen.set(dupKey, n);
      if ((stored.get(dupKey)?.size ?? 0) < n) return false;
      repeated.set(dupKey, n);
      return true;
    });
    const others = knownAs(accountId, read.flatMap(({ result }, at) => (result.kind === 'line' && !known[at] ? [{ at, line: result }] : [])), repeated);
    const used = new Map<string, Set<string>>();
    const out: StatementPlanLine[] = [];
    const lines: NewStatementLine[] = [];
    read.forEach(({ line, result }, i) => {
      if (result.kind === 'unreadable') {
        out.push({ line, action: 'unreadable', direction: null, date: null, description: '', amountYen: null, balanceYen: null, reason: result.reason, booked: false, otherAccount: null, sameAs: null });
        return;
      }
      const base = { line, direction: result.direction, date: result.date, description: result.description, amountYen: result.amountYen, balanceYen: result.balanceYen };
      if (known[i]) {
        out.push({ ...base, action: 'duplicate', reason: 'この口座に取り込み済みの行です', booked: false, otherAccount: null, sameAs: null });
        return;
      }
      const as = others.get(i);
      if (as?.by === 'balance') {
        out.push({ ...base, action: 'duplicate', reason: `取り込み済みの行「${as.description}」と日付・金額・残高が同じです（摘要だけが違います）`, booked: false, otherAccount: null, sameAs: as.description });
        return;
      }
      if (as) {
        out.push({ ...base, action: 'duplicate', reason: 'この口座に取り込み済みの行です（日付・金額・摘要が同じで、どちらかに残高がありません）', booked: false, otherAccount: null, sameAs: null });
        return;
      }
      const dupKey = lineKey(result);
      const taken = used.get(dupKey) ?? new Set(stored.get(dupKey));
      let occurrence = 1;
      while (taken.has(lineKey(result, occurrence))) occurrence += 1;
      taken.add(lineKey(result, occurrence));
      used.set(dupKey, taken);
      out.push({ ...base, action: 'new', reason: '', booked: false, otherAccount: null, sameAs: null });
      lines.push({ ...base, dupKey, lineKey: lineKey(result, occurrence) });
    });
    const keys = lines.map((l) => l.lineKey);
    const links = lineLinks(ledger, keys);
    const elsewhere = statements.otherAccounts(accountId, keys);
    const byLine = new Map(lines.map((l) => [l.line, l]));
    for (const row of out) {
      const l = row.action === 'new' ? byLine.get(row.line) : undefined;
      if (!l) continue;
      // In the books already through 入金確認 (入金から記帳 or its mark). A key tied by another account's line shows as
      // otherAccount instead (state.ts: the line comes in 未処理 with a conflict).
      row.booked = links.get(l.lineKey)?.lineKind === 'payments_deposit';
      const other = elsewhere.get(l.lineKey);
      row.otherAccount = other ? nameOfAccount(other) : null;
    }
    return { rows: out, lines };
  };

  const tokenOf = (accountId: string, rows: StatementPlanLine[]) =>
    createHash('sha256')
      .update(JSON.stringify([accountId, rows.map((r) => [r.line, r.action, r.direction, r.date, r.amountYen, r.balanceYen, r.description, r.reason, r.booked, r.otherAccount])]))
      .digest('hex');

  const countsOf = (rows: StatementPlanLine[]): StatementImportCounts => {
    const c: StatementImportCounts = { new: 0, duplicate: 0, unreadable: 0, newIn: 0, newOut: 0, booked: 0, otherAccount: 0, sameAs: 0 };
    for (const r of rows) {
      c[r.action] += 1;
      if (r.sameAs !== null) c.sameAs += 1;
      if (r.action !== 'new') continue;
      if (r.direction === 'in') c.newIn += 1;
      else c.newOut += 1;
      if (r.booked) c.booked += 1;
      if (r.otherAccount) c.otherAccount += 1;
    }
    return c;
  };

  return ({ user, ledger, account, rows, label, dryRun, planToken: checkedToken }) => {
    const run = (): StatementImportResponse => {
      const p = plan(ledger, account.id, rows);
      const planToken = tokenOf(account.id, p.rows);
      let importId: string | null = null;
      if (!dryRun) {
        // Only the plan the person checked is written: a statement imported since, a line booked since, or a line the
        // bank has added since, stops it.
        if (checkedToken !== planToken) throw new DomainError('conflict', 'プレビューのあとに、この口座の明細か帳簿が変わりました。プレビューを作り直してから、もう一度取り込んでください。');
        if (p.lines.length > 0) {
          const now = ctx.deps.clock();
          importId = statements.addImport(account.id, label, p.lines, user.id, now);
          const dates = p.lines.map((l) => l.date).sort();
          ctx.store.addHistory('stmt_import', importId, user.id, now, 'statement_imported', {
            accountId: account.id,
            accountName: accountTitle(account),
            inCount: p.lines.filter((l) => l.direction === 'in').length,
            outCount: p.lines.filter((l) => l.direction === 'out').length,
            firstDate: dates[0] ?? '',
            lastDate: dates[dates.length - 1] ?? '',
          });
        }
      }
      return { dryRun, accountId: account.id, counts: countsOf(p.rows), rows: p.rows, planToken, importId };
    };
    return dryRun ? run() : ctx.store.tx(run);
  };
}
