import { REPORT_OWNER_LABELS } from '../../../shared/books-ledger-reports.js';
import { ITEM_KIND_LABELS, type Item } from '../../../shared/books-ledger.js';
import { STATEMENT_CANDIDATE_LIMITS as LIMITS, type StatementCandidate, type StatementCandidateClaim } from '../../../shared/books-statements.js';
import { accountTitle, tokyoDate } from '../../../shared/books.js';
import { nameSimilarity, normalizePayerName, rankInvoicesFor, yen, type RankInvoice } from '../../../shared/payments.js';
import { invoiceRanker } from '../../payments/confirm.js';
import type { DepositRow, InvoiceRow } from '../../payments/store.js';
import { stateOf } from '../../payments/store.js';
import { refundAccountsStore } from '../claims/refund-store.js';
import { claimNumber, claimsStore, type ClaimRow } from '../claims/store.js';
import type { BooksRouteContext } from '../context.js';
import { settledHere } from '../ledger-screens/item-routes.js';
import { bookMode, LedgerStore } from '../ledger/index.js';
import { depositLineRef } from '../ledger/payments-links.js';
import { isSelf } from '../not-self.js';
import { StatementsStore, type StatementLineRow } from './store.js';

// 口座：明細から記帳 A-2b (2026-12-12; 見直し_v1 §5.1・§5.3 (a), 委員長の決定 Q3「照合で取引を作る」): what a line can be
// matched to besides the book's own transactions — an invoice of 入金確認 waiting for its money (a line of money in)
// and approved claims waiting to be paid back (a line of money out, one claim or a 総合振込 of several). Read once per
// request (the candidates) and again inside the writes (settle-routes.ts), so both see the same rules. Read only.
// AI の案:
// - an invoice is offered only when its remaining amount (請求額 − 確定済み) is the line's exactly (the first version:
//   a transfer fee taken off, or a part payment, is confirmed on 入金確認's screen), best match of the payer first;
// - claims: approved by the line's day; one claim of the line's amount, or a 総合振込's natural set adding up to it —
//   every claim waiting, those approved on one day, or one claimant's — leaving out the members paid back in cash
//   (返金先: 現金). Not any set adding up to it: with 15 claims waiting, a free search (subsetSum) found a set for 34 of
//   100 lines of other money out (books-c6), which only misleads.
// K1 (2026-12-19, 記帳テストの指摘_v1 §3 K1: a 55,000 line paying a 未払 of 移行 was registered as a new 支出, the
// 未払 left open and the spending counted twice — the 未払 was nowhere on the line): an item of 未収・未払 that only
// 未収・未払 settles (移行・弥生, item-routes.ts settledHere) whose remaining amount is the line's, money out
// for 未払 and in for 未収, arisen by the line's day. The items of 立替精算・入金確認 are not offered: their own
// candidates (the claims, the invoices) settle them on their screens' terms.

export interface InvoiceChoice {
  row: InvoiceRow;
  remainingYen: number;
  orgName: string;
  /** The 収入の科目 set for the organization's kind (設定 › 記帳の決まり), when it can be used. */
  categoryId: string | null;
  rank: RankInvoice;
}

export interface SettleSources {
  /** The person asking: their own claims are marked (not-self.ts). */
  userId: string;
  /** 入金確認's invoices waiting for money (未入金・一部入金); none without 入金確認. */
  invoices: InvoiceChoice[];
  /** 入金確認's deposits not on an invoice, by the key of their bank line (the same key as 口座's line). */
  depositsByKey: Map<string, DepositRow>;
  /** 入金確認's live deposits by day, 摘要 and amount, whatever their balance (looseKey). */
  depositsLoose: Map<string, DepositRow[]>;
  /** Approved claims waiting to be paid back, approved first first. */
  claims: ClaimRow[];
  /** The day in Japan each of them was approved (read once: every line of money out asks it). */
  approvedOn: Map<string, string>;
  /** The claimants paid back in cash (their claims are not in a bank's 総合振込). */
  cashClaimants: Set<string>;
  /** 未収・未払 of 移行・弥生 still open (K1), the oldest first; none before the switch. */
  items: Item[];
  /**
   * 入金確認's deposits on no invoice, not set aside, whose own bank line no statement has (K4: read there on another
   * day, by hand, or before the statements), and the account 入金から記帳 starts with: apartDeposit's ground.
   */
  unmatchedApart: DepositRow[];
  depositMoneyAccountId: string | null;
  /** The name of an account of income or spending (an item's 科目). */
  titleOf: (accountId: string) => string;
}

/** A bank line by its day, 摘要 and amount, whatever its balance (入金確認 may have read it without the column). */
export const looseKey = (date: string, description: string, amountYen: number) => `${date}${description}${amountYen}`;

/**
 * Why a line cannot be confirmed from 口座 as the payment of an invoice, or null: 入金確認 set its deposit aside, or has
 * the same deposit under another key (read without the balance column) — confirming would make a second deposit of the
 * same money there (AI の案: 入金確認's screen is where that one is confirmed).
 */
export function invoiceBlock(s: SettleSources, line: StatementLineRow): string | null {
  const own = s.depositsByKey.get(line.lineKey) ?? null;
  if (own) return own.excluded === 1 ? '入金確認で、この入金は「請求に充てない入金」になっています。「請求」の画面で確かめてください。' : null;
  if ((s.depositsLoose.get(looseKey(line.date, line.description, line.amountYen)) ?? []).length > 0) {
    return '入金確認に、同じ日・同じ摘要・同じ金額の入金があります（残高の列なしで取り込んだものなど）。二重にしないよう、「請求」の画面で確定してください。';
  }
  return null;
}

export function settleSources(ctx: BooksRouteContext, userId: string): SettleSources {
  const payments = ctx.deps.payments;
  const invoices: InvoiceChoice[] = [];
  const depositsByKey = new Map<string, DepositRow>();
  const depositsLoose = new Map<string, DepositRow[]>();
  const unmatchedApart: DepositRow[] = [];
  if (payments) {
    const orgs = ctx.deps.organizations;
    const rank = invoiceRanker(payments, orgs, null);
    const byKind = ctx.store.setting<Record<string, string | null>>('depositAccountByKind', {});
    const income = new Set(ctx.store.accounts().filter((a) => a.active === 1 && a.money !== 1 && a.kind === 'income').map((a) => a.id));
    for (const row of payments.openInvoices()) {
      const org = orgs?.get(row.org_id) ?? null;
      const suggested = byKind[org?.data.kind ?? 'other'] ?? null;
      invoices.push({ row, remainingYen: row.amount_yen - row.paid_yen, orgName: org?.data.name ?? row.org_name, categoryId: suggested && income.has(suggested) ? suggested : null, rank: rank(row) });
    }
    const lineKeys = new Set(new StatementsStore(ctx.store).liveLines().map((l) => l.lineKey));
    for (const d of payments.deposits()) {
      const key = d.invoice_id === null ? depositLineRef(payments, d).key : null;
      if (key !== null) depositsByKey.set(key, d);
      if (key !== null && d.excluded === 0 && !lineKeys.has(key)) unmatchedApart.push(d);
      const loose = looseKey(d.booked_on, d.description, d.amount_yen);
      depositsLoose.set(loose, [...(depositsLoose.get(loose) ?? []), d]);
    }
  }
  const claims = claimsStore(ctx.store)
    .allClaims()
    .filter((c) => c.state === 'approved')
    .sort((a, b) => (a.approved_at ?? '').localeCompare(b.approved_at ?? '') || a.id.localeCompare(b.id));
  const approvedOn = new Map(claims.flatMap((c) => (c.approved_at === null ? [] : [[c.id, tokyoDate(c.approved_at)] as const])));
  const refunds = refundAccountsStore(ctx.store);
  const cashClaimants = new Set(claims.map((c) => c.claimant_id).filter((id) => refunds.row(id)?.method === 'cash'));
  const items =
    bookMode(ctx.store) === 'ledger'
      ? LedgerStore.of(ctx.store)
          .items()
          .filter((i) => i.state === 'open' && !i.voided && i.openYen > 0 && (i.kind === 'payable' || i.kind === 'receivable') && settledHere(i.owner))
      : [];
  const titleOf = (id: string) => {
    const a = ctx.store.account(id);
    return a ? accountTitle(a) : '';
  };
  const depositMoneyAccountId = ctx.store.setting<string | null>('depositMoneyAccountId', null);
  return { userId, invoices, depositsByKey, depositsLoose, claims, approvedOn, cashClaimants, items, unmatchedApart, depositMoneyAccountId, titleOf };
}

const apartDays = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

/**
 * 入金確認's deposit on no invoice that is very likely this line's money read on another day (K4, 2026-12-20): the same
 * amount, within depositApartDays, the payer's name close, on the account 入金から記帳 starts with (when one is set);
 * the nearest day. 請求への照合 confirms it instead of making a second deposit of the same money from the line (which
 * left the first one on no invoice, in 請求管理's 移行前の未照合の入金). null: none.
 */
export function apartDeposit(s: SettleSources, line: Pick<StatementLineRow, 'accountId' | 'direction' | 'amountYen' | 'date' | 'description'>): DepositRow | null {
  if (line.direction !== 'in' || (s.depositMoneyAccountId !== null && s.depositMoneyAccountId !== line.accountId)) return null;
  const key = normalizePayerName(line.description);
  return (
    s.unmatchedApart
      .filter((d) => d.amount_yen === line.amountYen && apartDays(d.booked_on, line.date) <= LIMITS.depositApartDays && nameSimilarity(d.payer_key, key) >= LIMITS.depositApartName)
      .sort((a, b) => apartDays(a.booked_on, line.date) - apartDays(b.booked_on, line.date) || a.id.localeCompare(b.id))[0] ?? null
  );
}

/** The way an item's money goes: 未払 is paid out, 未収 comes in. */
export const itemDirection = (kind: Item['kind']): 'in' | 'out' | null => (kind === 'payable' ? 'out' : kind === 'receivable' ? 'in' : null);

/**
 * The 未収・未払 a line can settle (K1): money out for 未払 and in for 未収, the remaining amount the line's, arisen by the
 * line's day; the nearest 発生日 first. Never one press (the amount alone says it is this one).
 */
export function itemCandidates(s: SettleSources, line: StatementLineRow): StatementCandidate[] {
  const fit = s.items.filter((i) => itemDirection(i.kind) === line.direction && i.openYen === line.amountYen && i.accrualDate <= line.date);
  const days = (d: string) => Math.abs(Date.parse(`${line.date}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`));
  return fit
    .sort((a, b) => days(a.accrualDate) - days(b.accrualDate) || a.id.localeCompare(b.id))
    .slice(0, LIMITS.items)
    .map((i) => {
      const label = ITEM_KIND_LABELS[i.kind];
      return {
        kind: 'item' as const,
        source: 'match' as const,
        itemId: i.id,
        itemVersion: i.version,
        itemKind: i.kind as 'payable' | 'receivable',
        counterparty: i.counterparty,
        memo: i.memo,
        categoryTitle: s.titleOf(i.categoryId),
        accrualDate: i.accrualDate,
        openYen: i.openYen,
        ownerLabel: REPORT_OWNER_LABELS[i.owner] ?? i.owner,
        reasons: [
          `${label}の残り ${yen(i.openYen)} と同じ金額（${i.accrualDate} に立った${label}）`,
          ...(fit.length > 1 ? [`同じ金額の${label}がほかにもあります`] : []),
          i.kind === 'payable' ? 'この出金がその支払いか、相手先と中身を確かめてください' : 'この入金がその受け取りか、相手先と中身を確かめてください',
        ],
      };
    });
}

/**
 * The invoices a line of money in can be the payment of. None when 入金確認's deposit of the same bank line is set aside
 * there (照合の対象外: its decision stands).
 */
/** Whether an invoice still owing more than the line can be chosen for it by hand (the opened line's 請求を選んで結び付ける). */
export const canPickInvoice = (s: SettleSources, line: StatementLineRow): boolean =>
  line.direction === 'in' && invoiceBlock(s, line) === null && s.invoices.some((i) => i.remainingYen > line.amountYen && stateOf(i.row) !== 'void');

export function invoiceCandidates(s: SettleSources, line: StatementLineRow): StatementCandidate[] {
  if (line.direction !== 'in' || invoiceBlock(s, line)) return [];
  const deposit = s.depositsByKey.get(line.lineKey) ?? apartDeposit(s, line);
  const apart = deposit !== null && !s.depositsByKey.has(line.lineKey);
  const fit = s.invoices.filter((i) => i.remainingYen === line.amountYen && stateOf(i.row) !== 'void');
  if (fit.length === 0) return [];
  const byId = new Map(fit.map((i) => [i.row.id, i]));
  const ranked = rankInvoicesFor({ id: line.id, bookedOn: line.date, amountYen: line.amountYen, payerKey: normalizePayerName(line.description) }, fit.map((i) => i.rank));
  // One press only when the choice is plain (AI の案): the only invoice of the amount, or the only one whose payer's
  // name matches. Several of one amount (出展料) are opened and chosen by a person.
  const named = ranked.filter((r) => r.nameScore >= 0.9);
  const plain = ranked.length === 1 ? ranked[0]!.invoice.id : named.length === 1 ? named[0]!.invoice.id : null;
  return ranked
    .slice(0, LIMITS.invoices)
    .map((r) => {
      const i = byId.get(r.invoice.id)!;
      return {
        kind: 'invoice' as const,
        source: 'match' as const,
        invoiceId: i.row.id,
        invoiceVersion: i.row.version,
        number: i.row.number,
        orgName: i.orgName,
        amountYen: i.remainingYen,
        depositId: deposit?.id ?? null,
        categoryId: i.categoryId,
        reasons: [
          `残りの請求額 ${yen(i.remainingYen)} と同じ金額`,
          ...r.reasons.filter((x) => x !== '金額が一致' && x !== '残りの額と一致'),
          ...(deposit ? [apart ? `入金確認に ${deposit.booked_on} の日付で取り込んだ入金（同じ金額・名前が近い）を、この請求の入金にします` : '入金確認に取り込み済みの入金'] : []),
          ...(plain === i.row.id ? [] : ['同じ金額の請求がほかにもあります']),
        ],
        onePress: plain === i.row.id,
      };
    });
}

const claimView = (s: SettleSources, c: ClaimRow): StatementCandidateClaim => ({
  id: c.id,
  version: c.version,
  number: claimNumber(c.fiscal_year, c.seq),
  claimantName: c.claimant_name,
  payee: c.payee,
  spentOn: c.spent_on,
  amountYen: c.amount_yen,
  own: isSelf(s.userId, c.claimant_id),
});

/** Approved claims a line of money out can be the refund of: one claim of its amount, or a set adding up to it. */
export function claimCandidates(s: SettleSources, line: StatementLineRow): StatementCandidate[] {
  if (line.direction !== 'out' || s.claims.length === 0) return [];
  // A refund comes after the approval: claims approved by the line's day (in Japan) only (AI の案).
  const day = (c: ClaimRow) => s.approvedOn.get(c.id) ?? '';
  const claims = s.claims.filter((c) => day(c) !== '' && day(c) <= line.date);
  const out: StatementCandidate[] = [];
  const offer = (rows: ClaimRow[], reasons: string[], onePress: boolean) => {
    const claims = rows.map((c) => claimView(s, c));
    out.push({ kind: 'claims', source: 'match', claims, totalYen: claims.reduce((n, c) => n + c.amountYen, 0), own: claims.some((c) => c.own), reasons, onePress });
  };
  // One press only for the only approved claim of the amount (AI の案); a set adding up to it is opened and checked.
  const same = claims.filter((x) => x.amount_yen === line.amountYen);
  for (const c of same.slice(0, LIMITS.claims)) offer([c], same.length === 1 ? ['承認済みの立替（返金待ち）と同じ金額'] : ['承認済みの立替（返金待ち）と同じ金額', '同じ金額の立替がほかにもあります'], same.length === 1);
  // A 総合振込's natural sets: every claim waiting (but the ones paid back in cash), by the day approved, by claimant.
  const bank = claims.filter((c) => !s.cashClaimants.has(c.claimant_id));
  const sets = new Map<string, { rows: ClaimRow[]; why: string }>();
  const add = (rows: ClaimRow[], why: string) => {
    const key = rows.map((c) => c.id).join(',');
    if (rows.length >= 2 && !sets.has(key) && rows.reduce((n, c) => n + c.amount_yen, 0) === line.amountYen) sets.set(key, { rows, why });
  };
  add(bank, '返金待ちの立替（振込）全部');
  const groups = (by: (c: ClaimRow) => string) => {
    const m = new Map<string, ClaimRow[]>();
    for (const c of bank) {
      const g = m.get(by(c));
      if (g) g.push(c);
      else m.set(by(c), [c]);
    }
    return [...m.values()];
  };
  for (const rows of groups(day)) add(rows, `${day(rows[0]!)} に承認した立替`);
  for (const rows of groups((c) => c.claimant_id)) add(rows, `${rows[0]!.claimant_name} の立替`);
  for (const { rows, why } of [...sets.values()].slice(0, Math.max(0, LIMITS.claims - out.length))) {
    offer(rows, [`${why} ${rows.length} 件の合計が同じ金額（総合振込など）。開いて立替を確かめてください`], false);
  }
  return out;
}
