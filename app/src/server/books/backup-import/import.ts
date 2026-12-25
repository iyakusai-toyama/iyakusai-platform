import { BACKUP_LIMITS, BACKUP_STATE_LABELS, backupDone, type BackupDecision, type BackupReceiptWaiting, type BackupTxView } from '../../../shared/books-backup.js';
import { oneLine, yen } from '../../../shared/books.js';
import type { Tx } from '../../../shared/books-ledger.js';
import { DomainError, type User } from '../../domain/types.js';
import { cashWitnesses } from '../cash/enter.js';
import type { BooksRouteContext } from '../context.js';
import { LedgerStore } from '../ledger/index.js';
import { flowOn } from '../ledger/read.js';
import type { MasterFile } from '../master/files.js';
import { applyAct, type Judged, type PlannedRow } from './plan.js';
import { backupRows, backupTxs, saveBackupRow, saveLastRead } from './store.js';

// The rows a person chose, dealt with together (控えの取り込み, 2026-12-26): in one transaction of books.sqlite3, with the
// record of each row (backup_rows). One row that does not go in leaves all of them as they were, and says which it was.

const TX_NUMBER = /^T-(\d{4})-(\d{1,9})$/i;

/** A transaction by its number as people write it (T-2026-000123). */
function txOf(ledger: LedgerStore, number: string): Tx | null {
  const m = TX_NUMBER.exec(number.trim().normalize('NFKC'));
  return m ? (ledger.txs('fiscal_year=? AND seq=?', Number(m[1]), Number(m[2]))[0] ?? null) : null;
}

export interface Imported {
  imported: number;
  same: number;
  skipped: number;
  kept: number;
}

export function takeIn(ctx: BooksRouteContext, user: User, file: MasterFile, judged: Judged, decisions: readonly BackupDecision[]): Imported {
  const { store } = ctx;
  const ledger = LedgerStore.of(store);
  const now = ctx.deps.clock();
  const chosen = new Map(decisions.map((d) => [d.number, d]));
  const byNumber = new Map(judged.rows.filter((r) => r.row.number !== '').map((r) => [r.row.number, r]));
  const say = (number: string, message: string, field?: string) => new DomainError('validation', `${number}：${message}`, { row: number, ...(field ? { field } : {}) });
  for (const d of decisions) {
    const r = byNumber.get(d.number);
    if (!r?.view.choices.includes(d.choice)) throw say(d.number, 'この行には、その操作はできません。控えを再読み込みしてください。');
  }
  const people = new Set(cashWitnesses(ctx).map((p) => p.id));
  const done: Imported = { imported: 0, same: 0, skipped: 0, kept: 0 };

  /**
   * The transaction a row is said to be: in the book, no other row's, and moving the same amount of the row's account
   * the same way. A slip in the number typed would leave the row's money out of the book for good.
   */
  const sameAs = (r: PlannedRow, number: string | null | undefined): Tx => {
    if (!number?.trim()) throw say(r.row.number, '同じ取引の伝票番号（T-…）を選ぶか、入力してください。', 'tx');
    const tx = txOf(ledger, number);
    if (!tx) throw say(r.row.number, `${number.trim()} という取引は帳簿にありません。`, 'tx');
    if (tx.voided) throw say(r.row.number, `${tx.number} は取り消されています。`, 'tx');
    const other = backupTxs(store).get(tx.id);
    if (other && !(other.file === file.spreadsheetId && other.number === r.row.number)) throw say(r.row.number, `${tx.number} は、控えの ${other.number} と結び付いています。`, 'tx');
    if (r.money && Math.sign(flowOn(tx, r.money.accountId)) !== r.money.sign) throw say(r.row.number, `${tx.number} は、この行の口座の入金・出金と合いません。`, 'tx');
    const { amount } = r.row.written;
    const moved = r.money ? Math.abs(flowOn(tx, r.money.accountId)) : tx.amountYen;
    if (typeof amount === 'number' && moved !== amount) {
      throw say(r.row.number, `${tx.number} の金額（${yen(moved)}）が、控えの金額（${yen(amount)}）と違います。番号を確認してください。別の金額で登録済みのときは、「取り込まない」を選んで理由に伝票番号を入力してください。`, 'tx');
    }
    return tx;
  };

  const lines: string[] = [];
  store.tx(() => {
    for (const r of judged.rows) {
      const d = chosen.get(r.row.number);
      if (!d) continue;
      const { number, written } = r.row;
      const record = { file: file.spreadsheetId, number, content: written, at: now, actorId: user.id };
      if (d.choice === 'keep') {
        saveBackupRow(store, { ...r.saved!, content: written });
        done.kept += 1;
        lines.push(`${number}→そのまま`);
      } else if (d.choice === 'skip') {
        const reason = ctx.checked(() => oneLine(d.reason ?? '', BACKUP_LIMITS.reason, `${number}の理由`, 'reason'));
        if (!reason) throw say(number, '取り込まない理由を書いてください。', 'reason');
        saveBackupRow(store, { ...record, result: 'skipped', txId: null, reason });
        done.skipped += 1;
        lines.push(`${number}→取り込まない`);
      } else if (d.choice === 'same') {
        const tx = sameAs(r, d.tx);
        saveBackupRow(store, { ...record, result: 'same', txId: tx.id, reason: '' });
        done.same += 1;
        lines.push(`${number}＝${tx.number}`);
      } else {
        const witnessId = r.view.witness === 'none' ? null : (d.witnessId ?? null);
        if (r.view.witness === 'required' && !witnessId) throw say(number, '立ち会った人を選んでください。', 'witnessId');
        if (witnessId === user.id) throw say(number, '立ち会った人に自分は選べません。', 'witnessId');
        if (witnessId && !people.has(witnessId)) throw say(number, '立ち会った人には「会計を見る」の権限がある委員を選んでください。', 'witnessId');
        let tx: Tx;
        try {
          tx = ctx.checked(() => applyAct(ctx, file, number, r.act!, { actor: user.id, now, witnessId }));
        } catch (err) {
          if (err instanceof DomainError) throw new DomainError(err.code, `${number}：${err.message}`, { row: number });
          throw err;
        }
        saveBackupRow(store, { ...record, result: r.act!.kind === 'as_planned' ? 'same' : 'imported', txId: tx.id, reason: '' });
        done.imported += 1;
        lines.push(`${number}→${tx.number}`);
      }
    }
    store.addHistory('backup', String(file.fiscalYear), user.id, now, 'backup_imported', { fiscalYear: file.fiscalYear, ...done, rows: lines.join('、') });
  });
  return done;
}

/** After a reading, and after rows were taken in: what is left of the file. */
export function keepReading(ctx: BooksRouteContext, user: User, file: MasterFile, judged: Judged): void {
  const views = judged.plan.rows;
  const day = (date: string) => (/^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null);
  saveLastRead(ctx.store, file.fiscalYear, { spreadsheetId: file.spreadsheetId, at: judged.plan.readAt, by: user.id, rows: views.length, left: views.filter((r) => !backupDone(r.state)).map((r) => day(r.written.date)) });
}

/** Rows that say 「証憑 有」 and whose transaction has none yet (a claim's are with the claim). */
export function receiptsWaiting(ctx: BooksRouteContext, file: MasterFile, view: (t: Tx) => BackupTxView): BackupReceiptWaiting[] {
  const ledger = LedgerStore.of(ctx.store);
  return backupRows(ctx.store, file.spreadsheetId).flatMap((r) => {
    if (r.result === 'skipped' || r.content.receipt !== '有' || !r.txId) return [];
    const tx = ledger.tx(r.txId);
    return tx && !tx.voided && tx.source !== 'claim' && ctx.store.receipts('tx', tx.id).length === 0 ? [{ number: r.number, tx: view(tx) }] : [];
  });
}

/** What was done, in a sentence. */
export function noticeOf(done: Imported): string {
  const parts = [
    done.imported > 0 ? `${done.imported} 行を帳簿に取り込みました` : '',
    done.same > 0 ? `${done.same} 行を帳簿の取引と結び付けました` : '',
    done.skipped > 0 ? `${done.skipped} 行を「${BACKUP_STATE_LABELS.skipped}」にしました` : '',
    done.kept > 0 ? `${done.kept} 行の書き換えを確認済みにしました` : '',
  ].filter(Boolean);
  return `${parts.join('。')}。控えの「取り込み結果」は、このあと自動で更新します。`;
}
