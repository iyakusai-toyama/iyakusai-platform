import { accountTitle, yen } from '../../../shared/books.js';
import { nameSimilarity, normalizePayerName } from '../../../shared/payments.js';
import { TX_SOURCE_LABELS, type Tx } from '../../../shared/books-ledger.js';
import { ruleCategoryFits, STATEMENT_CANDIDATE_LIMITS as LIMITS, type StatementCandidate, type StatementCandidateTx, type StatementDraft } from '../../../shared/books-statements.js';
import type { BooksRouteContext } from '../context.js';
import { fileboxStore, type FileboxRow } from '../filebox/store.js';
import { addDays, flowOn, txList, type LedgerStore } from '../ledger/index.js';
import { depositLineRef } from '../ledger/payments-links.js';
import { ledgerDeposits } from '../ledger-screens/deposit-routes.js';
import { ruleSuggestions, StatementRulesStore, type StatementRuleRow } from './rules.js';
import { canPickInvoice, claimCandidates, invoiceCandidates, itemCandidates, looseKey, settleSources, type SettleSources } from './settle-sources.js';
import { lineStatuses, type LineStatus } from './state.js';
import type { StatementLineRow, StatementsStore } from './store.js';

// The candidates of an open statement line (口座：明細から記帳 A-2a), strongest first (AI の案), each with the tag (札) of
// where it came from (見直し_v1 §5.3 (a)):
// 1. 照合 (match): 入金確認's deposit of the same bank line, confirmed against an invoice and not in the books yet (the
//    same key); an existing transaction of the account moving the same money within a day (one, or several of one
//    source on one day adding up to it, as a bulk transfer of refunds paid in 立替精算); the other side of a move between
//    two accounts already tied to the other account's line (marked, as a transaction is tied to one line only).
//    A-2b: an invoice of 入金確認 whose remaining amount is the line's, and approved claims adding up to it (their
//    refund), offered only when the account has no transaction of that money (並走中, a transaction from 弥生 or by hand
//    is matched instead: a second one would count the money twice) (settle-sources.ts).
//    K1 (2026-12-19): on the same terms, a 未払 (money out) or 未収 (money in) of 移行・弥生 of the line's amount, and a
//    payment the books planned on another day (発生日 apart, more than a day from the line: plannedFits).
// 0. 注意 (notice, A-2b): a 収入 of 入金から記帳 of the same amount within a day whose bank line this account's statement
//    does not have under that key — very likely this very line read by 入金確認 without the balance column: it is
//    marked as in the books rather than registered again (the hole A-2a left, docs/books-statements.md §9).
// 2. 証憑 (filebox): an open 証憑 of the same amount within a week (when 証憑 is on).
// 3. 前例 (precedent): the 科目・相手先・部局 of the latest line of the same 摘要 and way registered from 口座. When that
//    latest one was a move (ATM の引き出し), there is no 科目 to offer: the form starts at 移動 with the same other account
//    (draft.move, 2026-12-28: after one ATM line the next one started again at 支出, and was nearly registered so).
// 4. ルール (rule): the rules of the settings (rules.ts, A-4b). Where a 前例 and a rule differ, the 前例 starts the form and
//    the row's 登録 (the order of strength, 見直し_v1 §5.3 (a)); the rule is still offered as a candidate.
// Read only: nothing here is written, and the screen sends the values the person chose (Q4: no registration by itself).

/** 入金確認's confirmed deposit not in the books (入金から記帳's 記帳待ち), as a line's candidate reads it. */
export interface DepositToBookSource {
  depositId: string;
  orgName: string;
  invoiceNumber: string;
  categoryId: string | null;
  bookedOn: string;
  description: string;
  amountYen: number;
  /** The payer's names it may come under, normalized: its own 摘要, the organization, the invoice's 振込名義. */
  names: string[];
  /** N11: the difference that can be booked as 支払手数料 with it (payments/fee.ts depositFee), else null. */
  feeYen: number | null;
}

/** What every line's candidates read once per request. */
export interface CandidateSources {
  /** 入金確認's confirmed deposits not in the books, by the key of their bank line. */
  deposits: Map<string, DepositToBookSource>;
  /**
   * The same deposits whose bank line no statement has (K4): offered to a line of another day (apartFits). Their money
   * goes into the account 入金から記帳 starts with (設定 depositMoneyAccountId) when one is set, else any.
   */
  apart: DepositToBookSource[];
  depositMoneyAccountId: string | null;
  /** The open 証憑 with an amount (none while 証憑 is off). */
  fileboxes: FileboxRow[];
  /** 明細のルール (not removed). */
  rules: StatementRuleRow[];
  /** 請求の入金・立替の返金 (A-2b). */
  settle: SettleSources;
  /** The keys of each account's lines, and its lines by day, 摘要 and amount (read when first asked). */
  keysOf: (accountId: string) => ReadonlySet<string>;
  looseOf: (accountId: string) => ReadonlyMap<string, StatementLineRow[]>;
  /**
   * The rest a line looks through, also read once when first asked: every open line is answered (no cut of the list),
   * and reading these again for each of 2,000 lines held the server for 15 seconds.
   */
  txsOf: (accountId: string) => AccountTxs;
  linkOf: (txId: string) => ReturnType<LedgerStore['liveLinkOfTx']>;
  /** The latest lines of a 摘要 and way, newest first, each with its state (where 前例 are looked for). */
  earlierOf: (line: Pick<StatementLineRow, 'id' | 'description' | 'direction'>) => { row: StatementLineRow; status: LineStatus }[];
}

/** An account's live transactions by their day (each day in the order put in), and its 支出 by their amount. */
interface AccountTxs {
  byDay: ReadonlyMap<string, Tx[]>;
  expenses: ReadonlyMap<number, Tx[]>;
}

export function candidateSources(ctx: BooksRouteContext, ledger: LedgerStore, statements: StatementsStore, userId: string): CandidateSources {
  const deposits: CandidateSources['deposits'] = new Map();
  const apart: DepositToBookSource[] = [];
  const depositMoneyAccountId = ctx.store.setting<string | null>('depositMoneyAccountId', null);
  const payments = ctx.deps.payments;
  if (payments) {
    const byKind = ctx.store.setting<Record<string, string | null>>('depositAccountByKind', {});
    const income = new Set(ctx.store.accounts().filter((a) => a.active === 1 && a.money !== 1 && a.kind === 'income').map((a) => a.id));
    const state = ledgerDeposits(
      ctx.store,
      payments,
      (orgId) => {
        const org = ctx.deps.organizations?.get(orgId) ?? null;
        return { name: org?.data.name ?? null, kind: org?.data.kind ?? 'other' };
      },
      (kind) => byKind[kind] ?? null,
    );
    const lineKeys = state.toBook.length > 0 ? new Set(statements.liveLines().map((l) => l.lineKey)) : new Set<string>();
    for (const d of state.toBook) {
      const row = payments.deposit(d.depositId);
      if (!row) continue;
      const categoryId = d.suggestedAccountId && income.has(d.suggestedAccountId) ? d.suggestedAccountId : null;
      const invoice = row.invoice_id ? payments.invoice(row.invoice_id) : null;
      const names = [...new Set([row.payer_key, normalizePayerName(d.orgName), normalizePayerName(invoice?.payer_kana ?? '')].filter(Boolean))];
      const source: DepositToBookSource = { depositId: d.depositId, orgName: d.orgName, invoiceNumber: d.invoiceNumber, categoryId, bookedOn: d.bookedOn, description: d.description, amountYen: d.amountYen, names, feeYen: d.feeYen };
      const key = depositLineRef(payments, row).key;
      deposits.set(key, source);
      if (!lineKeys.has(key)) apart.push(source);
    }
  }
  const files = fileboxStore(ctx.store);
  const fileboxes = ctx.featureOn('filebox') ? files.list('open', 0, Math.max(1, files.counts().open)).filter((f) => f.amount_yen !== null) : [];
  const lines = new Map<string, StatementLineRow[]>();
  const linesOf = (accountId: string) => {
    let l = lines.get(accountId);
    if (!l) lines.set(accountId, (l = statements.linesOf(accountId)));
    return l;
  };
  const keys = new Map<string, Set<string>>();
  const keysOf = (accountId: string) => {
    let k = keys.get(accountId);
    if (!k) keys.set(accountId, (k = new Set(linesOf(accountId).map((l) => l.lineKey))));
    return k;
  };
  const loose = new Map<string, Map<string, StatementLineRow[]>>();
  const looseOf = (accountId: string) => {
    let m = loose.get(accountId);
    if (!m) {
      m = new Map();
      for (const l of linesOf(accountId)) m.set(looseKey(l.date, l.description, l.amountYen), [...(m.get(looseKey(l.date, l.description, l.amountYen)) ?? []), l]);
      loose.set(accountId, m);
    }
    return m;
  };
  const accountTxs = new Map<string, AccountTxs>();
  const txsOf = (accountId: string) => {
    let a = accountTxs.get(accountId);
    if (!a) {
      const byDay = new Map<string, Tx[]>();
      const expenses = new Map<number, Tx[]>();
      for (const t of txList(ledger, { accountId })) {
        pushTo(byDay, t.date, t);
        if (t.kind === 'expense') pushTo(expenses, t.amountYen, t);
      }
      accountTxs.set(accountId, (a = { byDay, expenses }));
    }
    return a;
  };
  const links = new Map<string, ReturnType<LedgerStore['liveLinkOfTx']>>();
  const linkOf = (txId: string) => {
    let l = links.get(txId);
    if (l === undefined) links.set(txId, (l = ledger.liveLinkOfTx(txId)));
    return l;
  };
  let same: Map<string, StatementLineRow[]> | null = null;
  const statuses = new Map<string, LineStatus>();
  const earlierOf: CandidateSources['earlierOf'] = (line) => {
    if (!same) {
      same = new Map();
      for (const l of statements.newestLines()) pushTo(same, descriptionKey(l), l);
    }
    const rows = (same.get(descriptionKey(line)) ?? []).slice(0, LIMITS.precedentLines + 1).filter((l) => l.id !== line.id).slice(0, LIMITS.precedentLines);
    for (const [id, s] of lineStatuses(ledger, statements, rows.filter((l) => !statuses.has(l.id)))) statuses.set(id, s);
    return rows.map((row) => ({ row, status: statuses.get(row.id)! }));
  };
  return { deposits, apart, depositMoneyAccountId, fileboxes, rules: new StatementRulesStore(ctx.store).list(), settle: settleSources(ctx, userId), keysOf, looseOf, txsOf, linkOf, earlierOf };
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const descriptionKey = (l: Pick<StatementLineRow, 'description' | 'direction'>) => `${l.direction}:${l.description}`;

const dayDiff = (a: string, b: string) => Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

/** How close a line's payer is to a deposit's names (0–1). */
const apartName = (d: DepositToBookSource, line: Pick<StatementLineRow, 'description'>) => {
  const key = normalizePayerName(line.description);
  return Math.max(0, ...d.names.map((n) => nameSimilarity(n, key)));
};

/**
 * Whether a confirmed deposit not in the books, of another day, can be this line's money (K4, 2026-12-20: 入金確認 had
 * the 4,560 of an invoice on 11/23, the bank's statement on 12/13; neither the line nor 入金から記帳 said they were one,
 * and it was booked twice): a line of money in of its amount, within depositApartDays of it, the payer's name close
 * (depositApartName), on the account 入金から記帳 starts with when one is set. A deposit whose own bank line is in a
 * statement is that line's (the same key), never another's. The candidates and the write (match-deposit) ask the same.
 */
export function apartFits(sources: Pick<CandidateSources, 'depositMoneyAccountId'>, d: DepositToBookSource, line: Pick<StatementLineRow, 'accountId' | 'direction' | 'amountYen' | 'date' | 'description'>): boolean {
  if (line.direction !== 'in' || d.amountYen !== line.amountYen) return false;
  if (sources.depositMoneyAccountId !== null && sources.depositMoneyAccountId !== line.accountId) return false;
  if (dayDiff(d.bookedOn, line.date) > LIMITS.depositApartDays) return false;
  return apartName(d, line) >= LIMITS.depositApartName;
}

/** N11: what a deposit with a difference that can be a fee says (the pane offers to split it). */
const feeReason = (d: DepositToBookSource): string[] => (d.feeYen !== null ? [`入金確認で、請求との差額 ${yen(d.feeYen)} を不足として認めて確定した入金です（差額を支払手数料に分けて記帳できます）`] : []);

/** K4: the deposits apartFits takes, the nearest day first; never one press. */
function apartCandidates(sources: CandidateSources, line: StatementLineRow): StatementCandidate[] {
  return sources.apart
    .filter((d) => apartFits(sources, d, line))
    .sort((a, b) => dayDiff(a.bookedOn, line.date) - dayDiff(b.bookedOn, line.date) || a.depositId.localeCompare(b.depositId))
    .slice(0, LIMITS.depositsApart)
    .map((d) => {
      const days = dayDiff(d.bookedOn, line.date);
      const name = apartName(d, line);
      return {
        kind: 'deposit' as const,
        source: 'match' as const,
        depositId: d.depositId,
        orgName: d.orgName,
        invoiceNumber: d.invoiceNumber,
        categoryId: d.categoryId,
        apart: { bookedOn: d.bookedOn, description: d.description, dayDiff: days },
        feeYen: d.feeYen,
        reasons: [
          `入金確認で請求 ${d.invoiceNumber} に確定した入金で、まだ帳簿にありません（入金確認の日付 ${d.bookedOn}・この行と ${days} 日違い・同じ金額）`,
          name >= 0.9 ? '振込人の名前が一致' : '振込人の名前が近い',
          ...feeReason(d),
          `押すと、この行の日付（${line.date}）・この口座で収入を記帳し、この行と結び付けます。「未記帳の入金（移行回収）」からは消えます`,
        ],
      };
    });
}

/** The sources a 照合 may move the day of (the entry form's, and what 手入力 may change: 移行・弥生). */
export const PLANNED_SOURCES: readonly Tx['source'][] = ['manual', 'migration', 'yayoi'];

/**
 * Whether a transaction is a payment planned for another day that this line can take (支払予定, K1): a 支出 of the
 * line's account and amount, on a line of money out, 発生日 apart from its day (記帳's 「まだ払っていない」), a source
 * 手入力 may change, not tied to a line, more than a day from the line (within a day it is an ordinary 照合) and within
 * plannedDays. The candidates and the write (match-planned) ask the same. Money in is left to 請求管理 (its invoices are
 * the receipts planned), so that one sum of money has one way in.
 */
export function plannedFits(ledger: LedgerStore, t: Tx, line: Pick<StatementLineRow, 'accountId' | 'direction' | 'amountYen' | 'date'>): boolean {
  if (line.direction !== 'out' || t.kind !== 'expense' || t.voided || !PLANNED_SOURCES.includes(t.source) || t.accrualDate === t.date) return false;
  if (t.accountId !== line.accountId || t.amountYen !== line.amountYen) return false;
  const days = dayDiff(t.date, line.date);
  return days > LIMITS.txDays && days <= LIMITS.plannedDays && !ledger.liveLinkOfTx(t.id);
}

/** 支払予定 (K1): the transactions plannedFits takes, the nearest first. */
function plannedCandidates(ledger: LedgerStore, sources: CandidateSources, line: StatementLineRow, txView: (t: Tx) => StatementCandidateTx): StatementCandidate[] {
  return (sources.txsOf(line.accountId).expenses.get(line.amountYen) ?? [])
    .filter((t) => plannedFits(ledger, t, line))
    .sort((a, b) => dayDiff(a.date, line.date) - dayDiff(b.date, line.date) || a.number.localeCompare(b.number))
    .slice(0, LIMITS.planned)
    .map((t) => ({
      kind: 'planned' as const,
      source: 'match' as const,
      tx: txView(t),
      txVersion: t.version,
      accrualDate: t.accrualDate,
      reasons: [`帳簿では ${t.date} に払う予定の取引（同じ金額・${t.accrualDate} に立った費用）`, `結び付けると、お金が動いた日をこの行の日付（${line.date}）に直します`],
    }));
}

export function lineCandidates(ctx: BooksRouteContext, ledger: LedgerStore, statements: StatementsStore, sources: CandidateSources, line: StatementLineRow): { candidates: StatementCandidate[]; draft: StatementDraft; pickInvoice: boolean } {
  const titleOf = (id: string | null) => {
    const a = id ? ctx.store.account(id) : null;
    return a ? accountTitle(a) : '';
  };
  const txView = (t: Tx): StatementCandidateTx => ({
    id: t.id,
    number: t.number,
    date: t.date,
    kind: t.kind === 'reclass' ? 'move' : t.kind,
    amountYen: t.amountYen,
    counterparty: t.counterparty,
    memo: t.memo,
    title: t.kind === 'move' ? `${titleOf(t.accountId)} → ${titleOf(t.toAccountId)}` : titleOf(t.categoryId),
    sourceLabel: TX_SOURCE_LABELS[t.source],
  });
  const out: StatementCandidate[] = [];

  // 照合: 入金確認's deposit of the same bank line
  const deposit = line.direction === 'in' ? sources.deposits.get(line.lineKey) : undefined;
  if (deposit) {
    out.push({
      kind: 'deposit',
      source: 'match',
      depositId: deposit.depositId,
      orgName: deposit.orgName,
      invoiceNumber: deposit.invoiceNumber,
      categoryId: deposit.categoryId,
      apart: null,
      feeYen: deposit.feeYen,
      reasons: ['入金確認で請求に確定した、同じ銀行の行の入金', ...feeReason(deposit)],
    });
  }

  // 照合: existing transactions moving the same money on this account within the days
  const signed = line.direction === 'in' ? line.amountYen : -line.amountYen;
  const byDay = sources.txsOf(line.accountId).byDay;
  const near: Tx[] = [];
  for (let d = -LIMITS.txDays; d <= LIMITS.txDays; d += 1) near.push(...(byDay.get(addDays(line.date, d)) ?? []).filter((t) => t.kind !== 'reclass'));
  const single: StatementCandidate[] = [];
  const transfers: StatementCandidate[] = [];
  const notices: StatementCandidate[] = [];
  const loose = new Map<string, Tx[]>();
  for (const t of near) {
    const flow = flowOn(t, line.accountId);
    if (flow === 0 || Math.sign(flow) !== Math.sign(signed)) continue;
    const tied = sources.linkOf(t.id);
    // N11: a 収入 入金から記帳 booked is compared by the money its tie says came in (the deposit's amount), not by its own
    // amount: booked with its 支払手数料 it is the invoice's amount (5,000 for 4,560 in). So a line of the deposit's amount
    // is noticed, and a line of the invoice's amount (another payer's 5,000) is not.
    const depositTie = t.kind === 'income' && tied?.lineKind === 'payments_deposit' ? tied : null;
    const sameMoney = depositTie ? depositTie.direction === line.direction && depositTie.lineAmountYen === line.amountYen : flow === signed;
    const splitDeposit = depositTie !== null && flow !== signed;
    if (sameMoney) {
      const diff = dayDiff(t.date, line.date);
      if (!tied) single.push({ kind: 'tx', source: 'match', txs: [txView(t)], dayDiff: diff, reasons: [diff === 0 ? '同じ日・同じ金額' : `${diff} 日違い・同じ金額`, `出どころ：${TX_SOURCE_LABELS[t.source]}`] });
      else if (t.kind === 'move' && tied.accountId !== null && tied.accountId !== line.accountId) {
        const other = titleOf(tied.accountId);
        transfers.push({ kind: 'transfer', source: 'match', tx: txView(t), note: `口座の移動 ${t.number}（${other}の明細に結び付け済み）`, reasons: [`${other}の明細の行に結び付いた移動の、この口座の側`] });
      } else if (t.kind === 'income' && tied.lineKind === 'payments_deposit' && !sources.keysOf(line.accountId).has(tied.lineKey)) {
        // The deposit's own day and 摘要: when they are this line's, it is the same bank line (one press marks it); when
        // another line of this account has them, that line is its counterpart and this one gets no notice.
        const dep = ctx.deps.payments?.deposit(tied.lineId) ?? null;
        const exact = dep !== null && dep.booked_on === line.date && dep.description === line.description;
        const twin = dep ? (sources.looseOf(line.accountId).get(looseKey(dep.booked_on, dep.description, dep.amount_yen)) ?? []) : [];
        if (!exact && twin.some((l) => l.id !== line.id)) continue;
        const diff = dayDiff(t.date, line.date);
        notices.push({
          exact,
          kind: 'notice',
          source: 'notice',
          tx: txView(t),
          note: `入金から記帳で記帳済み（${t.number}）`,
          reasons: [
            `入金確認の「入金から記帳」で記帳した収入 ${t.number}（${diff === 0 ? '同じ日' : `${diff} 日違い`}・${splitDeposit ? `入金の額が同じ。差額を支払手数料に分けたので、収入は ${yen(t.amountYen)}` : '同じ金額'}）`,
            exact ? 'その入金は、この行と同じ日・同じ摘要です（入金確認が残高の列なしで取り込んだ同じ行）' : 'その入金は、この行と日付か摘要が違います。同じお金か確かめてください',
          ],
        });
      }
      continue;
    }
    if (!tied && Math.abs(flow) < Math.abs(signed)) {
      const key = `${t.source}\u001f${t.date}`;
      loose.set(key, [...(loose.get(key) ?? []), t]);
    }
  }
  single.sort((a, b) => (a.kind === 'tx' && b.kind === 'tx' ? a.dayDiff - b.dayDiff : 0));
  const groups: StatementCandidate[] = [];
  for (const txs of loose.values()) {
    if (txs.length < 2) continue;
    if (txs.reduce((s, t) => s + Math.abs(flowOn(t, line.accountId)), 0) !== line.amountYen) continue;
    const diff = dayDiff(txs[0]!.date, line.date);
    groups.push({ kind: 'tx', source: 'match', txs: txs.map(txView), dayDiff: diff, reasons: [`${TX_SOURCE_LABELS[txs[0]!.source]}の ${txs.length} 件の合計が同じ金額（総合振込など）`, diff === 0 ? '同じ日' : `${diff} 日違い`] });
  }
  out.unshift(...notices.slice(0, LIMITS.txs));
  out.push(...[...single, ...groups].slice(0, LIMITS.txs));
  // 請求の入金・立替の返金 (A-2b) and 未収・未払 of 移行・弥生 (K1): only when no transaction of the books already moves
  // this money, no move between accounts is its other side, and no confirmed deposit of the same bank line waits to be
  // booked (it is the payment).
  // A deposit 入金確認 confirmed on another day (K4) comes first: it is confirmed already, and its payer's name is close.
  if (single.length + groups.length + transfers.length === 0 && !deposit) {
    const apartOnes = apartCandidates(sources, line);
    out.push(...apartOnes);
    // Beside such a deposit an invoice of the same amount (出展料) is opened, and says so: the line is very likely that
    // deposit's money, and confirming another invoice with it would count the money twice once the deposit is booked.
    const invoices = invoiceCandidates(sources.settle, line).map((c) =>
      apartOnes.length > 0 && c.kind === 'invoice' ? { ...c, onePress: false, reasons: [...c.reasons, '入金確認に、同じ金額で名前の近い確定済みの入金があります（上の候補）。別の請求の入金か確かめてください'] } : c,
    );
    out.push(...invoices, ...claimCandidates(sources.settle, line), ...itemCandidates(sources.settle, line));
    out.push(...plannedCandidates(ledger, sources, line, txView));
  }
  out.push(...transfers.slice(0, LIMITS.txs));

  // 証憑: the same amount within the days
  const boxes = sources.fileboxes
    .filter((f) => f.amount_yen === line.amountYen && f.doc_date !== null && dayDiff(f.doc_date, line.date) <= LIMITS.fileboxDays)
    .sort((a, b) => dayDiff(a.doc_date!, line.date) - dayDiff(b.doc_date!, line.date) || b.no - a.no)
    .slice(0, LIMITS.fileboxes);
  for (const f of boxes) out.push({ kind: 'filebox', source: 'filebox', fileboxId: f.id, no: f.no, version: f.version, date: f.doc_date, partner: f.partner, memo: f.memo, dayDiff: dayDiff(f.doc_date!, line.date) });

  // 前例: the latest line of the same 摘要 and way registered from 口座 (a 科目 turned off since is not offered)
  const kind = line.direction === 'in' ? 'income' : 'expense';
  let moved: StatementDraft['move'] = null;
  for (const { status } of sources.earlierOf(line)) {
    if (!status.own || status.link?.txIds.length !== 1) continue;
    const t = ledger.tx(status.link.txIds[0]!);
    if (t && !t.voided && t.kind === 'move') {
      // A move: the account on its other side, while it is still one to move to or from.
      const other = line.direction === 'in' ? t.accountId : t.toAccountId;
      const account = other && other !== line.accountId ? ctx.store.account(other) : null;
      if (!account || account.active !== 1 || account.money !== 1) continue;
      moved = { otherAccountId: account.id, fromNumber: t.number, fromDate: t.date };
      break;
    }
    const category = t?.categoryId ? ctx.store.account(t.categoryId) : null;
    if (!t || t.voided || t.kind !== kind || !category || category.active !== 1) continue;
    out.push({ kind: 'precedent', source: 'precedent', categoryId: category.id, categoryName: accountTitle(category), counterparty: t.counterparty, department: t.department, fromNumber: t.number, fromDate: t.date });
    break;
  }

  // ルール (A-4b)
  for (const r of ruleSuggestions(ctx.store, line, sources.rules)) out.push({ kind: 'rule', source: 'rule', ...r });

  // A line its 前例 or a rule already says what it is (a fee that comes back each month) keeps that: a set of claims
  // adding up to it is not offered, and a claim or an invoice found by its amount alone is offered but opened, not
  // pressed from the row (an invoice in the payer's name still is) (AI の案).
  if (moved || out.some((c) => c.kind === 'precedent' || c.kind === 'rule')) {
    const kept = out
      .filter((c) => !(c.kind === 'claims' && c.claims.length > 1))
      .map((c) => (c.kind === 'claims' || (c.kind === 'invoice' && !c.reasons.includes('振込人の名前が一致')) ? { ...c, onePress: false } : c));
    out.length = 0;
    out.push(...kept);
  }

  // The form's start: the 前例, else a rule, else the 証憑's partner. Only a suggestion: the screen sends what is chosen.
  // A 前例 gives its 科目 only (N4, 2026-12-20: the 手数料 of another payee came with the last payee and 部局, and was
  // nearly registered so): its 相手先・部局 are shown on the candidate and put in by its［フォームに入力］. A rule's
  // 相手先・部局 were written into the rule by a person, so they start the form (AI の判断).
  const precedent = out.find((c) => c.kind === 'precedent');
  const rule = out.find((c) => c.kind === 'rule');
  const box = out.find((c) => c.kind === 'filebox');
  const category = precedent?.kind === 'precedent' ? precedent.categoryId : rule?.kind === 'rule' ? rule.categoryId : null;
  const ruled = precedent === undefined && rule?.kind === 'rule' ? rule : null;
  const draft: StatementDraft = {
    kind,
    // 収入・支出 of the line's way, or 預り金・仮受金 (#276), as the form takes them.
    categoryId: category && ruleCategoryFits(ctx.store.account(category), line.direction) ? category : null,
    counterparty: ruled ? ruled.counterparty : box?.kind === 'filebox' ? box.partner : '',
    memo: line.description,
    department: ruled ? ruled.department : '',
    fileboxId: box?.kind === 'filebox' ? box.fileboxId : null,
    // A rule was written by a person for this 摘要: it starts the form, as before.
    move: rule ? null : moved,
  };
  return { candidates: out, draft, pickInvoice: canPickInvoice(sources.settle, line) };
}
