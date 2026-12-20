import { accountTitle } from '../../../shared/books.js';
import { TX_SOURCE_LABELS, type Tx } from '../../../shared/books-ledger.js';
import { ruleCategoryFits, STATEMENT_CANDIDATE_LIMITS as LIMITS, type StatementCandidate, type StatementCandidateTx, type StatementDraft } from '../../../shared/books-statements.js';
import type { BooksRouteContext } from '../context.js';
import { fileboxStore, type FileboxRow } from '../filebox/store.js';
import { addDays, flowOn, txList, type LedgerStore } from '../ledger/index.js';
import { depositLineRef } from '../ledger/payments-links.js';
import { ledgerDeposits } from '../ledger-screens/deposit-routes.js';
import { ruleSuggestions, StatementRulesStore, type StatementRuleRow } from './rules.js';
import { claimCandidates, invoiceCandidates, itemCandidates, looseKey, settleSources, type SettleSources } from './settle-sources.js';
import { lineStatuses } from './state.js';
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
// 3. 前例 (precedent): the 科目・相手先・部局 of the latest line of the same 摘要 and way registered from 口座.
// 4. ルール (rule): the rules of the settings (rules.ts, A-4b). Where a 前例 and a rule differ, the 前例 starts the form and
//    the row's 登録 (the order of strength, 見直し_v1 §5.3 (a)); the rule is still offered as a candidate.
// Read only: nothing here is written, and the screen sends the values the person chose (Q4: no registration by itself).

/** What every line's candidates read once per request. */
export interface CandidateSources {
  /** 入金確認's confirmed deposits not in the books, by the key of their bank line. */
  deposits: Map<string, { depositId: string; orgName: string; invoiceNumber: string; categoryId: string | null }>;
  /** The open 証憑 with an amount (none while 証憑 is off). */
  fileboxes: FileboxRow[];
  /** 明細のルール (not removed). */
  rules: StatementRuleRow[];
  /** 請求の入金・立替の返金 (A-2b). */
  settle: SettleSources;
  /** The keys of each account's lines, and its lines by day, 摘要 and amount (read when first asked). */
  keysOf: (accountId: string) => ReadonlySet<string>;
  looseOf: (accountId: string) => ReadonlyMap<string, StatementLineRow[]>;
}

export function candidateSources(ctx: BooksRouteContext, statements: StatementsStore, userId: string): CandidateSources {
  const deposits: CandidateSources['deposits'] = new Map();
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
    for (const d of state.toBook) {
      const row = payments.deposit(d.depositId);
      if (!row) continue;
      const categoryId = d.suggestedAccountId && income.has(d.suggestedAccountId) ? d.suggestedAccountId : null;
      deposits.set(depositLineRef(payments, row).key, { depositId: d.depositId, orgName: d.orgName, invoiceNumber: d.invoiceNumber, categoryId });
    }
  }
  const fileboxes = ctx.featureOn('filebox')
    ? fileboxStore(ctx.store)
        .list('open', 0, 2000)
        .filter((f) => f.amount_yen !== null)
    : [];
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
  return { deposits, fileboxes, rules: new StatementRulesStore(ctx.store).list(), settle: settleSources(ctx, userId), keysOf, looseOf };
}

const dayDiff = (a: string, b: string) => Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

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
function plannedCandidates(ledger: LedgerStore, line: StatementLineRow, txView: (t: Tx) => StatementCandidateTx): StatementCandidate[] {
  return txList(ledger, { from: addDays(line.date, -LIMITS.plannedDays), to: addDays(line.date, LIMITS.plannedDays), accountId: line.accountId })
    .filter((t) => plannedFits(ledger, t, line))
    .sort((a, b) => dayDiff(a.date, line.date) - dayDiff(b.date, line.date) || a.number.localeCompare(b.number))
    .slice(0, LIMITS.planned)
    .map((t) => ({
      kind: 'planned' as const,
      source: 'match' as const,
      tx: txView(t),
      txVersion: t.version,
      accrualDate: t.accrualDate,
      reasons: [`帳簿では ${t.date} に払う予定の取引（同じ金額・${t.accrualDate} に立った費用）`, `照合すると、お金が動いた日をこの行の日付（${line.date}）に直します`],
    }));
}

export function lineCandidates(ctx: BooksRouteContext, ledger: LedgerStore, statements: StatementsStore, sources: CandidateSources, line: StatementLineRow): { candidates: StatementCandidate[]; draft: StatementDraft } {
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
  if (deposit) out.push({ kind: 'deposit', source: 'match', ...deposit, reasons: ['入金確認で請求に確定した、同じ銀行の行の入金'] });

  // 照合: existing transactions moving the same money on this account within the days
  const signed = line.direction === 'in' ? line.amountYen : -line.amountYen;
  const near = txList(ledger, { from: addDays(line.date, -LIMITS.txDays), to: addDays(line.date, LIMITS.txDays), accountId: line.accountId }).filter((t) => t.kind !== 'reclass');
  const single: StatementCandidate[] = [];
  const transfers: StatementCandidate[] = [];
  const notices: StatementCandidate[] = [];
  const loose = new Map<string, Tx[]>();
  for (const t of near) {
    const flow = flowOn(t, line.accountId);
    if (flow === 0 || Math.sign(flow) !== Math.sign(signed)) continue;
    const tied = ledger.liveLinkOfTx(t.id);
    if (flow === signed) {
      const diff = dayDiff(t.date, line.date);
      if (!tied) single.push({ kind: 'tx', source: 'match', txs: [txView(t)], dayDiff: diff, reasons: [diff === 0 ? '同じ日・同じ金額' : `${diff} 日違い・同じ金額`, `出どころ：${TX_SOURCE_LABELS[t.source]}`] });
      else if (t.kind === 'move' && tied.accountId !== null && tied.accountId !== line.accountId) {
        const other = titleOf(tied.accountId);
        transfers.push({ kind: 'transfer', source: 'match', tx: txView(t), note: `口座の移動 ${t.number}（${other}の明細に結び付け済み）`.slice(0, 200), reasons: [`${other}の明細の行に結び付いた移動の、この口座の側`] });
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
            `入金確認の「入金から記帳」で記帳した収入 ${t.number}（${diff === 0 ? '同じ日' : `${diff} 日違い`}・同じ金額）`,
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
  // 請求の入金・立替の返金 (A-2b) and 未払・未収 of 移行・弥生 (K1): only when no transaction of the books already moves
  // this money, no move between accounts is its other side, and no confirmed deposit of the same bank line waits to be
  // booked (it is the payment).
  if (single.length + groups.length + transfers.length === 0 && !deposit) {
    out.push(...invoiceCandidates(sources.settle, line), ...claimCandidates(sources.settle, line), ...itemCandidates(sources.settle, line));
    out.push(...plannedCandidates(ledger, line, txView));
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
  const earlier = statements.sameDescription(line.description, line.direction, line.id, LIMITS.precedentLines);
  const statuses = lineStatuses(ledger, statements, earlier);
  for (const e of earlier) {
    const status = statuses.get(e.id)!;
    if (!status.own || status.link?.txIds.length !== 1) continue;
    const t = ledger.tx(status.link.txIds[0]!);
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
  if (out.some((c) => c.kind === 'precedent' || c.kind === 'rule')) {
    const kept = out
      .filter((c) => !(c.kind === 'claims' && c.claims.length > 1))
      .map((c) => (c.kind === 'claims' || (c.kind === 'invoice' && !c.reasons.includes('振込人の名前が一致')) ? { ...c, onePress: false } : c));
    out.length = 0;
    out.push(...kept);
  }

  // The form's start: the 前例, else a rule, else the 証憑's partner. Only a suggestion: the screen sends what is chosen.
  const precedent = out.find((c) => c.kind === 'precedent');
  const rule = out.find((c) => c.kind === 'rule');
  const box = out.find((c) => c.kind === 'filebox');
  const category = precedent?.kind === 'precedent' ? precedent.categoryId : rule?.kind === 'rule' ? rule.categoryId : null;
  const draft: StatementDraft = {
    kind,
    // 収入・支出 of the line's way, or 預り金・仮受金 (#276), as the form takes them.
    categoryId: category && ruleCategoryFits(ctx.store.account(category), line.direction) ? category : null,
    counterparty: precedent?.kind === 'precedent' ? precedent.counterparty : rule?.kind === 'rule' ? rule.counterparty : box?.kind === 'filebox' ? box.partner : '',
    memo: line.description,
    department: precedent?.kind === 'precedent' ? precedent.department : rule?.kind === 'rule' ? rule.department : '',
    fileboxId: box?.kind === 'filebox' ? box.fileboxId : null,
  };
  return { candidates: out, draft };
}
