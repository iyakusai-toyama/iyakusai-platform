import { yen } from '../../../../shared/books';
import type { TxDraft } from '../../../../shared/books-ledger-tx';
import { STATEMENT_YAYOI_NOTE, type StatementCandidate, type StatementLineCandidates, type StatementLineView, type StatementRegisterResponse } from '../../../../shared/books-statements';
import { api, ApiFailure } from '../../../api';

// The writes of 口座's statement lines (A-3) and what a row's own button does: the strongest candidate when it ties the
// line in one press (照合), else 登録 with the 前例・ルール's 科目 already known, else nothing (the line is opened).
// The values sent are the ones shown on the row (Q4: the server never fills them in).

const BASE = '/api/books/ledger/statements';

export type RowAction =
  | { kind: 'match'; label: string; txIds: string[] }
  | { kind: 'deposit'; label: string; depositId: string; categoryId: string }
  | { kind: 'mark'; label: string; note: string }
  | { kind: 'register'; label: string; c: StatementLineCandidates; filebox: { id: string; version: number } | null };

/**
 * The one-press action of an open line, or null (it is opened instead). A line whose strongest candidate is a 照合 is
 * never registered from the row (nor with まとめて登録): a new transaction beside the one the line is would count the
 * money twice; a 照合 it cannot finish in one press (an 入金確認's deposit without a 科目) is opened.
 */
export function rowAction(c: StatementLineCandidates | undefined): RowAction | null {
  if (!c) return null;
  const top = c.candidates[0];
  if (top?.kind === 'tx') return { kind: 'match', label: '照合', txIds: top.txs.map((t) => t.id) };
  if (top?.kind === 'deposit' && top.categoryId) return { kind: 'deposit', label: '照合', depositId: top.depositId, categoryId: top.categoryId };
  if (top?.kind === 'transfer') return { kind: 'mark', label: '照合', note: top.note };
  if (top?.source === 'match') return null;
  if (c.draft.categoryId) {
    const box = c.candidates.find((x): x is Extract<StatementCandidate, { kind: 'filebox' }> => x.kind === 'filebox' && x.fileboxId === c.draft.fileboxId);
    return { kind: 'register', label: '登録', c, filebox: box ? { id: box.fileboxId, version: box.version } : null };
  }
  return null;
}

/** A candidate in words: what it is and why (the 札 is shown beside it). */
export function candidateText(c: StatementCandidate, titleOf: (id: string | null) => string): string {
  switch (c.kind) {
    case 'tx':
      return c.txs.length === 1
        ? `${c.txs[0]!.number} ${c.txs[0]!.title}・${c.txs[0]!.counterparty || c.txs[0]!.memo}（${c.txs[0]!.sourceLabel}${c.dayDiff > 0 ? `・${c.dayDiff} 日違い` : ''}）`
        : `${c.txs[0]!.sourceLabel}の ${c.txs.length} 件の合計（${c.txs.map((t) => t.number).join('・')}）`;
    case 'transfer':
      return `口座の移動 ${c.tx.number}（${c.tx.title}）の相手側`;
    case 'deposit':
      return `入金確認の入金：${c.orgName}（請求 ${c.invoiceNumber}）${c.categoryId ? `・${titleOf(c.categoryId)}` : ''}`;
    case 'filebox':
      return `証憑 No.${c.no}${c.partner ? `・${c.partner}` : ''}${c.date ? `（${c.date}）` : ''}`;
    case 'precedent':
      return `${c.categoryName}${c.counterparty ? `・${c.counterparty}` : ''}${c.department ? `・${c.department}` : ''}（前回 ${c.fromNumber}）`;
    case 'rule':
      return `${c.name}：${c.categoryId ? titleOf(c.categoryId) : ''}${c.counterparty ? `・${c.counterparty}` : ''}`;
  }
}

const one = (line: StatementLineView) => ({ lineId: line.id, expectedVersion: line.version });

/** Runs a row's action; answers what was done, in words. */
export async function runRowAction(line: StatementLineView, action: RowAction): Promise<string> {
  switch (action.kind) {
    case 'match': {
      await api('POST', `${BASE}/match`, { ...one(line), txIds: action.txIds });
      return `${line.date} ${yen(line.amountYen)} の行を照合しました。`;
    }
    case 'deposit': {
      const r = await api<{ number: string }>('POST', `${BASE}/match-deposit`, { ...one(line), depositId: action.depositId, categoryId: action.categoryId });
      return `${line.date} ${yen(line.amountYen)} の行を入金確認の入金に照合し、${r.number} を登録しました。`;
    }
    case 'mark':
      await api('POST', `${BASE}/mark`, { ...one(line), note: action.note });
      return `${line.date} ${yen(line.amountYen)} の行を、帳簿に記帳済みとして片付けました。`;
    case 'register': {
      const r = await register([{ line, draft: action.c.draft, filebox: action.filebox }]);
      return registeredText(r);
    }
  }
}

export async function register(items: { line: StatementLineView; draft: Pick<StatementLineCandidates['draft'], 'categoryId' | 'counterparty' | 'memo' | 'department'>; filebox: { id: string; version: number } | null }[]): Promise<StatementRegisterResponse> {
  return api<StatementRegisterResponse>('POST', `${BASE}/register`, {
    items: items.map(({ line, draft, filebox }) => ({
      ...one(line),
      categoryId: draft.categoryId,
      counterparty: draft.counterparty.slice(0, 60),
      memo: draft.memo.slice(0, 200),
      department: draft.department.slice(0, 40),
      ...(filebox ? { fileboxId: filebox.id, fileboxVersion: filebox.version } : {}),
    })),
  });
}

export function registeredText(r: StatementRegisterResponse): string {
  const numbers = r.registered.map((x) => x.number).join('・');
  const failed = r.fileboxFailed.map((f) => f.message).join(' ');
  return `${r.registered.length} 件を登録しました（${numbers}）。${failed}`;
}

/** What a row's 登録 writes, in words (shown on the row before it is pressed: Q4). */
export function registerText(c: StatementLineCandidates, titleOf: (id: string | null) => string, filebox: { id: string } | null): string {
  const d = c.draft;
  const box = filebox ? c.candidates.find((x) => x.kind === 'filebox' && x.fileboxId === filebox.id) : undefined;
  return [titleOf(d.categoryId), d.counterparty, d.department, box?.kind === 'filebox' ? `証憑 No.${box.no} を添付` : ''].filter(Boolean).join('・');
}

/** 登録 from the form (TxForm's own fields): the line's day, amount and account stay; the rest as chosen. */
export function registerDraft(line: StatementLineView, tx: TxDraft) {
  const other = tx.kind === 'move' ? (line.direction === 'out' ? tx.toAccountId : tx.accountId) : null;
  if (tx.kind === 'move' && !other) {
    // Without the other account the line would be sent as 収入・支出 (and refused for its 科目): said here instead.
    const field = line.direction === 'out' ? 'toAccountId' : 'accountId';
    const message = line.direction === 'out' ? '移す先の口座を選んでください。' : '移す元の口座を選んでください。';
    return Promise.reject(new ApiFailure(422, { error: 'validation', message, details: { field } }, message));
  }
  return api<StatementRegisterResponse>('POST', `${BASE}/register`, {
    items: [
      {
        ...one(line),
        ...(other ? { otherAccountId: other } : { categoryId: tx.categoryId }),
        counterparty: tx.counterparty,
        memo: tx.memo,
        department: tx.department,
        accrualDate: tx.kind === 'move' ? null : tx.accrualDate,
      },
    ],
  });
}

export const markYayoi = (line: StatementLineView, note = STATEMENT_YAYOI_NOTE) => api('POST', `${BASE}/mark`, { ...one(line), note });
export const unlinkLine = (line: StatementLineView, reason: string) => api<{ voided: number; fileboxReturned: number }>('POST', `${BASE}/unlink`, { ...one(line), reason });
export const excludeLines = (lines: StatementLineView[], note: string) => api<{ excluded: number }>('POST', `${BASE}/exclude`, { lines: lines.map((l) => ({ id: l.id, expectedVersion: l.version })), note });
export const restoreLines = (lines: StatementLineView[]) => api<{ restored: number }>('POST', `${BASE}/restore`, { lines: lines.map((l) => ({ id: l.id, expectedVersion: l.version })) });

/** A time the server keeps (ISO, UTC) as the day and the minute in Japan: 2026-12-12 09:05. */
export const inJapan = (iso: string) => new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 16);
/** The day in Japan of such a time. */
export const dayInJapan = (iso: string) => inJapan(iso).slice(0, 10);
