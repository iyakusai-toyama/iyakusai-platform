import { yen } from '../../../../shared/books';
import type { TxDraft } from '../../../../shared/books-ledger-tx';
import {
  STATEMENT_CANDIDATE_LIMITS,
  STATEMENT_YAYOI_NOTE,
  type StatementCandidate,
  type StatementLineCandidates,
  type StatementLineView,
  type StatementMatchDepositResponse,
  type StatementMatchInvoiceResponse,
  type StatementRegisterResponse,
} from '../../../../shared/books-statements';
import { api, ApiFailure } from '../../../api';

// The writes of 口座's statement lines (A-3) and what a row's own button does: the strongest candidate when it ties the
// line in one press (照合), else 登録 with the 前例・ルール's 科目 already known, else nothing (the line is opened).
// The values sent are the ones shown on the row (Q4: the server never fills them in).

const BASE = '/api/books/ledger/statements';

export type RowAction =
  /** `what`: the transactions in words (番号・科目・相手先), said after the 照合 (N3). */
  | { kind: 'match'; label: string; txIds: string[]; what?: string; settleAhead?: boolean }
  /** `feeAsExpense` (N11): the difference the payer took off booked as 支払手数料 with the 収入 (from the open line only). */
  | { kind: 'deposit'; label: string; depositId: string; categoryId: string; feeAsExpense?: boolean }
  | { kind: 'mark'; label: string; note: string }
  | { kind: 'invoice'; label: string; invoiceId: string; invoiceVersion: number; categoryId: string; number: string }
  | { kind: 'claims'; label: string; claims: { id: string; expectedVersion: number }[]; numbers: string }
  | { kind: 'item'; label: string; itemId: string; itemVersion: number }
  | { kind: 'planned'; label: string; txId: string; txVersion: number }
  | { kind: 'register'; label: string; c: StatementLineCandidates; filebox: { id: string; version: number } | null };

/**
 * The one-press action of an open line, or null (it is opened instead). A line whose strongest candidate is a 照合 is
 * never registered from the row (nor with まとめて登録): a new transaction beside the one the line is would count the
 * money twice; a 照合 it cannot finish in one press (an 入金確認's deposit without a 科目) is opened.
 */
export function rowAction(c: StatementLineCandidates | undefined): RowAction | null {
  if (!c) return null;
  const top = c.candidates[0];
  // 注意 (A-2b): the money is very likely in the books already (入金から記帳): the row marks it, never registers it.
  if (top?.kind === 'notice') return top.exact ? { kind: 'mark', label: '記帳済みにする', note: top.note } : null;
  if (top?.kind === 'tx') return { kind: 'match', label: '結び付ける', txIds: top.txs.map((t) => t.id), what: txsWords(top.txs) };
  // v2 委員長合意 (2026-12-18): 請求消込と立替返金消込は誤操作防止のため一覧から 1 クリック即確定せず、
  // 必ず詳細ペイン（確認ドロワー）を開いて確認してから確定する。未収・未払と支払予定（K1）、日付の違う入金確認の入金（K4）も
  // 金額と名前だけの一致なので同じ。手数料を引かれた入金確認の入金（N11）も、分けるかを開いて選ぶ。
  if (rowNeedsConfirm(c)) return null;
  if (top?.kind === 'deposit' && top.categoryId && !top.apart) return { kind: 'deposit', label: '結び付ける', depositId: top.depositId, categoryId: top.categoryId };
  if (top?.kind === 'transfer') return { kind: 'mark', label: '記帳済みにする', note: top.note };
  if (top?.source === 'match') return null;
  if (c.draft.categoryId) {
    const box = c.candidates.find((x): x is Extract<StatementCandidate, { kind: 'filebox' }> => x.kind === 'filebox' && x.fileboxId === c.draft.fileboxId);
    return { kind: 'register', label: '登録', c, filebox: box ? { id: box.fileboxId, version: box.version } : null };
  }
  return null;
}

/**
 * Whether a statement line's top candidate is a settlement that requires drawer confirmation (v2; 未収・未払・支払予定 K1;
 * a deposit with the bank's fee taken off, N11: whether to book the difference as 支払手数料 is chosen on the open line).
 */
export function rowNeedsConfirm(c: StatementLineCandidates | undefined): boolean {
  const top = c?.candidates[0];
  return top?.kind === 'invoice' || top?.kind === 'claims' || top?.kind === 'item' || top?.kind === 'planned' || (top?.kind === 'deposit' && (top.apart !== null || typeof top.feeYen === 'number'));
}

const ITEM_WORDS = { payable: '未払', receivable: '未収' } as const;

/** Transactions of the books in words: T-2026-000011（運搬費・合成運送）, or several numbers. */
function txsWords(txs: readonly { number: string; title: string; counterparty: string; memo: string }[]): string {
  if (txs.length === 1) {
    const t = txs[0]!;
    return `${t.number}（${[t.title, t.counterparty || t.memo].filter(Boolean).join('・')}）`;
  }
  return `${txs.length} 件の取引（${txs.map((t) => t.number).join('・')}）`;
}

/** A line in words for the answers: 12/04 出金 3,300円. */
export const lineWords = (line: Pick<StatementLineView, 'date' | 'direction' | 'amountYen'>) => `${line.date.slice(5).replace('-', '/')} ${line.direction === 'in' ? '入金' : '出金'} ${yen(line.amountYen)}`;

/** A candidate in words: what it is and why (the 札 is shown beside it). */
export function candidateText(c: StatementCandidate, titleOf: (id: string | null) => string): string {
  switch (c.kind) {
    case 'tx':
      return c.txs.length === 1
        ? `${c.txs[0]!.number} ${c.txs[0]!.title}・${c.txs[0]!.counterparty || c.txs[0]!.memo}（${c.txs[0]!.sourceLabel}${c.dayDiff > 0 ? `・${c.dayDiff} 日違い` : ''}）`
        : `${c.txs[0]!.sourceLabel}の ${c.txs.length} 件の合計（${c.txs.map((t) => t.number).join('・')}）`;
    case 'transfer':
      return `口座の移動 ${c.tx.number}（${c.tx.title}）の相手側`;
    case 'notice':
      return `入金から記帳で記帳済みの ${c.tx.number}（${c.tx.counterparty || c.tx.memo}）と同じ入金かもしれません。登録すると二重になります`;
    case 'invoice':
      return `請求 ${c.number} ${c.orgName}（残り ${yen(c.amountYen)}）${c.categoryId ? `・${titleOf(c.categoryId)}` : ''}`;
    case 'claims':
      return c.claims.length === 1
        ? `立替 ${c.claims[0]!.number} ${c.claims[0]!.claimantName}・${c.claims[0]!.payee}（${yen(c.claims[0]!.amountYen)}）の返金`
        : `立替 ${c.claims.length} 件の返金（${c.claims.map((x) => `${x.number} ${x.claimantName}`).join('・')}）`;
    case 'deposit':
      return c.apart
        ? `入金確認の入金（${c.apart.bookedOn.slice(5).replace('-', '/')} に確定済み・${c.apart.dayDiff} 日違い）：${c.orgName}（請求 ${c.invoiceNumber}）${c.categoryId ? `・${titleOf(c.categoryId)}` : ''}`
        : `入金確認の入金：${c.orgName}（請求 ${c.invoiceNumber}）${c.categoryId ? `・${titleOf(c.categoryId)}` : ''}`;
    case 'item':
      return `${ITEM_WORDS[c.itemKind]}：${c.counterparty || c.memo || '（相手先なし）'}・${c.categoryTitle}（${c.accrualDate} に立った・残り ${yen(c.openYen)}）`;
    case 'planned':
      return `支払予定：${c.tx.number} ${c.tx.title}・${c.tx.counterparty || c.tx.memo}（帳簿では ${c.tx.date}）`;
    case 'filebox':
      return `証憑 No.${c.no}${c.partner ? `・${c.partner}` : ''}${c.date ? `（${c.date}）` : ''}`;
    case 'precedent':
      // The 科目 starts the form; the last 相手先・部局 are said here and put in only by［フォームに入力］(N4).
      return `${c.categoryName}（前回 ${c.fromNumber}${c.counterparty || c.department ? `。前回の相手先・部局：${[c.counterparty, c.department].filter(Boolean).join('・')}` : ''}）`;
    case 'rule':
      return `${c.name}：${c.categoryId ? titleOf(c.categoryId) : ''}${c.counterparty ? `・${c.counterparty}` : ''}`;
  }
}

/**
 * What a line with no 照合 says, and the next step (K1, 2026-12-19): the places looked in, as far as they reach (a
 * transaction of the books within a day of the same amount, a claim, a 未収・未払 of the same amount), so that "none"
 * is not taken for "none anywhere"; then where to go. `invoiceForm`: the form choosing an invoice is under it.
 */
export function noMatchText(direction: 'in' | 'out', invoiceForm: boolean): string {
  if (direction === 'out') {
    return `帳簿の取引（同じ金額で前後 1 日。払う予定の取引は前後 ${STATEMENT_CANDIDATE_LIMITS.plannedDays} 日）・承認済みの立替・同じ金額の未払の中に、この出金と結び付けられるものはありませんでした。日付が離れた取引は、下の「帳簿の取引から探す」で選べます。新しい支出なら「② 新しく登録」で登録します。ATM の引き出しや口座の間の振替なら、② で区分「移動」を選びます。金額の違う未払（一部だけ払ったなど）は、「未収・未払」で清算済にしてから、この行をその取引と結び付けます。`;
  }
  return `帳簿の取引（同じ金額で前後 1 日）・残りが同じ金額の請求・同じ金額の未収の中に、この入金と結び付けられるものはありませんでした。日付が離れた取引は、下の「帳簿の取引から探す」で選べます。${invoiceForm ? '手数料が引かれた請求の入金や一部だけの入金は、下の「請求を選んで結び付ける」から確定します。' : ''}新しい収入なら「② 新しく登録」で登録します。ATM の預け入れや口座の間の振替なら、② で区分「移動」を選びます。`;
}

const one = (line: StatementLineView) => ({ lineId: line.id, expectedVersion: line.version });

/** The organization's stage after a confirmation, in 入金確認's own words (DepositPane.tsx). */
export const orgWords = (org: StatementMatchInvoiceResponse['org']) => (org === 'advanced' ? '団体の状態を「入金済み」にしました。' : org === 'failed' ? '団体の状態は変えられませんでした。団体の画面で確認してください。' : '');

/** What match-invoice (or match-deposit) booked, in words: the 収入, and the 支払手数料 when the difference went to it (N11). */
export const invoiceBookedWords = (r: Pick<StatementMatchInvoiceResponse, 'number' | 'incomeYen' | 'fee' | 'feeNote'>) =>
  r.fee ? `収入 ${r.number}（${yen(r.incomeYen)}）と支払手数料 ${r.fee.number}（${yen(r.fee.amountYen)}）を登録しました。` : `収入 ${r.number}（${yen(r.incomeYen)}）を登録しました。${r.feeNote ?? ''}`;

/** Runs a row's action; answers what was done, in words (what the line was tied to, N3). */
export async function runRowAction(line: StatementLineView, action: RowAction): Promise<string> {
  const which = `${lineWords(line)} の行`;
  switch (action.kind) {
    case 'match': {
      await api('POST', `${BASE}/match`, { ...one(line), txIds: action.txIds, ...(action.settleAhead ? { settleAhead: true } : {}) });
      return `${which}を、帳簿の${action.what ?? 'すでにある取引'}と結び付けました（新しい取引は作っていません）。`;
    }
    case 'deposit': {
      const r = await api<StatementMatchDepositResponse>('POST', `${BASE}/match-deposit`, { ...one(line), depositId: action.depositId, categoryId: action.categoryId, ...(action.feeAsExpense !== undefined ? { feeAsExpense: action.feeAsExpense } : {}) });
      return `${which}を入金確認の入金と結び付け、${invoiceBookedWords(r)}`;
    }
    case 'mark':
      await api('POST', `${BASE}/mark`, { ...one(line), note: action.note });
      return `${which}を、帳簿に記帳済み（${action.note}）として片付けました。`;
    case 'invoice': {
      const r = await api<StatementMatchInvoiceResponse>('POST', `${BASE}/match-invoice`, { ...one(line), invoiceId: action.invoiceId, invoiceVersion: action.invoiceVersion, categoryId: action.categoryId });
      return `${which}を請求 ${r.invoiceNumber} の入金として確定し、${invoiceBookedWords(r)}${orgWords(r.org)}`;
    }
    case 'claims': {
      const r = await api<{ paid: string[]; txs: { number: string }[] }>('POST', `${BASE}/match-claims`, { ...one(line), claims: action.claims });
      return `${which}を立替 ${r.paid.join('・')} の返金として結び付け、立替を返金済みにしました（${r.txs.map((t) => t.number).join('・')}）。`;
    }
    case 'item': {
      const r = await api<{ number: string; kindLabel: string; name: string }>('POST', `${BASE}/match-item`, { ...one(line), itemId: action.itemId, itemVersion: action.itemVersion });
      return `${which}を${r.kindLabel}「${r.name}」と結び付けて清算済にし、${r.number} を登録しました。`;
    }
    case 'planned': {
      const r = await api<{ number: string; from: string; to: string }>('POST', `${BASE}/match-planned`, { ...one(line), txId: action.txId, txVersion: action.txVersion });
      return `${which}を帳簿の ${r.number} と結び付け、お金が動いた日を ${r.from} から ${r.to} に直しました。`;
    }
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

/**
 * A line まとめて照合 takes (A-2b, AI の案): its only 照合 is one transaction of the books on the same day and of the same
 * amount (no 注意, no second candidate to choose from). Its transaction, or null. Two lines naming the same transaction
 * are left out by the caller (bulkMatchItems).
 */
export function bulkMatchOf(c: StatementLineCandidates | undefined): string | null {
  if (!c) return null;
  const matches = c.candidates.filter((x) => x.source === 'match' || x.source === 'notice');
  const only = matches[0];
  return matches.length === 1 && only?.kind === 'tx' && only.txs.length === 1 && only.dayDiff === 0 ? only.txs[0]!.id : null;
}

export const matchBulk = (items: { line: StatementLineView; txId: string }[]) =>
  api<{ matched: number }>('POST', `${BASE}/match-bulk`, { items: items.map(({ line, txId }) => ({ ...one(line), txIds: [txId] })) });

/**
 * The line to open after one was dealt with (N3, 2026-12-20: it went back to the oldest line at the top): the next 未処理
 * one after it in the order shown, else the nearest before it; none when it is not shown (another day chosen).
 */
export function nextOpenLine<L extends { id: string }>(shown: readonly L[], fromId: string, isOpen: (l: L) => boolean): L | null {
  const at = shown.findIndex((l) => l.id === fromId);
  if (at < 0) return null;
  for (let i = at + 1; i < shown.length; i += 1) if (isOpen(shown[i]!)) return shown[i]!;
  for (let i = at - 1; i >= 0; i -= 1) if (isOpen(shown[i]!)) return shown[i]!;
  return null;
}

/**
 * The 未処理 lines up to a day whose money the books do not have yet (N2, 2026-12-20: 残高照合 said 「説明がつく差」 and
 * the person found the 3 lines by subtraction): no candidate of an existing transaction of the books (照合 within a
 * day, the other side of a move, 入金から記帳's 収入, a payment planned by that day). A line with such a candidate is in
 * the books already, waiting to be tied: it and its transaction cancel out in the difference. Lines the candidates did
 * not reach (more than STATEMENT_CANDIDATE_LIMITS.lines) are counted as not in the books, and said so (`unsure`).
 */
export function linesNotInBooks<L extends Pick<StatementLineView, 'id' | 'date' | 'direction' | 'amountYen' | 'state' | 'conflict'>>(
  lines: readonly L[],
  byLine: ReadonlyMap<string, StatementLineCandidates>,
  range: { after: string | null; upTo: string },
): { lines: L[]; inCount: number; inYen: number; outCount: number; outYen: number; unsure: number } {
  const out = { lines: [] as L[], inCount: 0, inYen: 0, outCount: 0, outYen: 0, unsure: 0 };
  for (const l of lines) {
    if (l.state !== 'open' || l.date > range.upTo || (range.after !== null && l.date <= range.after)) continue;
    const c = byLine.get(l.id);
    const inBooks = c?.candidates.some((x) => x.kind === 'tx' || x.kind === 'transfer' || x.kind === 'notice' || (x.kind === 'planned' && x.tx.date <= range.upTo)) ?? false;
    if (inBooks) continue;
    // A line another account's line holds the key of gets no candidates, and its money is not in this account's books.
    if (!c && !l.conflict) out.unsure += 1;
    out.lines.push(l);
    if (l.direction === 'in') {
      out.inCount += 1;
      out.inYen += l.amountYen;
    } else {
      out.outCount += 1;
      out.outYen += l.amountYen;
    }
  }
  return out;
}

/** The lines まとめて照合 sends among these: each line's one transaction, but none that two lines name. */
export function bulkMatchItems<L extends { id: string }>(lines: readonly L[], txOf: (line: L) => string | null): { line: L; txId: string }[] {
  const items = lines.flatMap((line) => {
    const txId = txOf(line);
    return txId ? [{ line, txId }] : [];
  });
  const named = new Map<string, number>();
  for (const i of items) named.set(i.txId, (named.get(i.txId) ?? 0) + 1);
  return items.filter((i) => named.get(i.txId) === 1);
}
