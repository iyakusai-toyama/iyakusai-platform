import { accountTitle } from '../../../shared/books.js';
import { TX_SOURCE_LABELS, type Tx } from '../../../shared/books-ledger.js';
import { STATEMENT_CANDIDATE_LIMITS as LIMITS, type StatementCandidate, type StatementCandidateTx, type StatementDraft } from '../../../shared/books-statements.js';
import type { BooksRouteContext } from '../context.js';
import { fileboxStore, type FileboxRow } from '../filebox/store.js';
import { addDays, flowOn, txList, type LedgerStore } from '../ledger/index.js';
import { depositLineRef } from '../ledger/payments-links.js';
import { ledgerDeposits } from '../ledger-screens/deposit-routes.js';
import { ruleSuggestions, StatementRulesStore, type StatementRuleRow } from './rules.js';
import { lineStatuses } from './state.js';
import type { StatementLineRow, StatementsStore } from './store.js';

// The candidates of an open statement line (口座：明細から記帳 A-2a), strongest first (AI の案), each with the tag (札) of
// where it came from (見直し_v1 §5.3 (a)):
// 1. 照合 (match): 入金確認's deposit of the same bank line, confirmed against an invoice and not in the books yet (the
//    same key); an existing transaction of the account moving the same money within a day (one, or several of one
//    source on one day adding up to it, as a bulk transfer of refunds paid in 立替精算); the other side of a move between
//    two accounts already tied to the other account's line (marked, as a transaction is tied to one line only).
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
}

export function candidateSources(ctx: BooksRouteContext): CandidateSources {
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
  return { deposits, fileboxes, rules: new StatementRulesStore(ctx.store).list() };
}

const dayDiff = (a: string, b: string) => Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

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
  out.push(...[...single, ...groups].slice(0, LIMITS.txs), ...transfers.slice(0, LIMITS.txs));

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

  // The form's start: the 前例, else a rule, else the 証憑's partner. Only a suggestion: the screen sends what is chosen.
  const precedent = out.find((c) => c.kind === 'precedent');
  const rule = out.find((c) => c.kind === 'rule');
  const box = out.find((c) => c.kind === 'filebox');
  const category = precedent?.kind === 'precedent' ? precedent.categoryId : rule?.kind === 'rule' ? rule.categoryId : null;
  const draft: StatementDraft = {
    kind,
    categoryId: category && ctx.store.account(category)?.kind === kind ? category : null,
    counterparty: precedent?.kind === 'precedent' ? precedent.counterparty : rule?.kind === 'rule' ? rule.counterparty : box?.kind === 'filebox' ? box.partner : '',
    memo: line.description,
    department: precedent?.kind === 'precedent' ? precedent.department : rule?.kind === 'rule' ? rule.department : '',
    fileboxId: box?.kind === 'filebox' ? box.fileboxId : null,
  };
  return { candidates: out, draft };
}
