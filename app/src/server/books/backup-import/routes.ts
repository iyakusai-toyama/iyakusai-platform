import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accountTitle, BOOKS_LIMITS } from '../../../shared/books.js';
import { BACKUP_CHOICES, BACKUP_IMPORT_FEATURE, BACKUP_IMPORT_SECTION, BACKUP_LIMITS, type BackupImportResult, type BackupImportView, type BackupPlan, type BackupTxView } from '../../../shared/books-backup.js';
import { CASH_PERSON_ID } from '../../../shared/books-cash.js';
import { TX_SOURCE_LABELS, type Tx } from '../../../shared/books-ledger.js';
import { MASTER_FEATURE, spreadsheetUrl } from '../../../shared/books-master.js';
import { DomainError, type User } from '../../domain/types.js';
import { tellClaimants } from '../claims/notice.js';
import { claimsStore } from '../claims/store.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { bookMode } from '../ledger/mode.js';
import type { MasterFile } from '../master/files.js';
import { fileMark } from '../master/sync.js';
import { SHEETS_FAILURE_LABELS, SheetsError, type SheetsFailure } from '../sheets.js';
import { keepReading, noticeOf, receiptsWaiting, takeIn } from './import.js';
import { judge, type BackupReading } from './plan.js';
import { LAST_WRITTEN } from './sheet.js';
import { backupFiles, backupLeft, lastRead } from './store.js';

// 控えの取り込み (会計 › 編集・記帳, 2026-12-26). 会計の確定 only. The checks, in this order: the part's switch (404 while it
// is off), the permission (403), what it needs (the key, the files).
// - read: 「記帳」 is read from Google and judged; nothing is written in the book (what is left is kept for the counts).
// - import: the sheet is read again. When its rows or what they come to are not those the person saw (the token), it
//   stops (409). Else the chosen rows go in together. The spreadsheet is written after that by the usual sync: if that
//   fails, the next reading still says 取り込み済み, from the book's own record.

const ENTRY_TITLE = '記帳';

/** Reading fails in the same ways as writing; these are said for a reading. */
const READ_FAILURES: Partial<Record<SheetsFailure, string>> = {
  forbidden: '控えのスプレッドシートを開く権限がありません（サービスアカウントのアドレスを編集者として共有してください）',
  foreign_tab: '「記帳」という名前の、基盤が作っていないシートがあります。元のシートの名前を変えていないか確認してください',
  other_file: 'ほかの年度の会計帳簿か、原本のファイルです。会計設定 › 外部連携で、控えのファイルの指定を確認してください',
  rate_limited: 'Google の回数の上限に達しました。1〜2 分待ってから、再読み込みしてください',
  server: 'Google 側のエラーです。しばらく待ってから、再読み込みしてください',
  network: 'Google に接続できませんでした。しばらく待ってから、再読み込みしてください',
  timeout: 'Google の応答が時間内にありませんでした。再読み込みしてください',
};

const year = z.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax);
const readBody = z.strictObject({ fiscalYear: year });
const importBody = z.strictObject({
  fiscalYear: year,
  token: z.string().regex(/^[0-9a-f]{64}$/),
  rows: z
    .array(
      z.strictObject({
        number: z.string().regex(/^H-\d{3,5}$/),
        choice: z.enum(BACKUP_CHOICES),
        tx: z.string().max(40).nullish(),
        witnessId: z.string().regex(CASH_PERSON_ID).nullish(),
        reason: z.string().max(BACKUP_LIMITS.reason * 2).optional(),
      }),
    )
    .min(1)
    .max(BACKUP_LIMITS.rows),
});

export function registerBackupImportRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  const master = deps.master ?? null;

  ctx.addSummaryCount(BACKUP_IMPORT_SECTION, () => (ctx.featureOn(BACKUP_IMPORT_FEATURE) && unready() === null ? backupLeft(store) : 0));
  ctx.addHistoryText((h) => {
    if (h.action !== 'backup_imported') return null;
    const { n, s } = historyDetail(h);
    const parts = [
      n('imported') > 0 ? `取り込み ${n('imported')} 行` : '',
      n('same') > 0 ? `帳簿の取引と同じ ${n('same')} 行` : '',
      n('skipped') > 0 ? `取り込まない ${n('skipped')} 行` : '',
      n('kept') > 0 ? `書き換えを確認 ${n('kept')} 行` : '',
    ].filter(Boolean);
    return `${n('fiscalYear')}年度の控えを取り込みました（${parts.join('・')}）：${s('rows')}`;
  });

  /** What is missing before it can be used; null when nothing is. */
  const unready = (): string | null => {
    if (!master) return 'サーバーにスプレッドシートの鍵の設定（books-sheets.json）がありません。システム課に依頼してください。';
    if (bookMode(store) !== 'ledger') return '単式の帳簿に切り替えたあとに使えます。';
    if (!ctx.featureOn(MASTER_FEATURE)) return '会計設定 › 高度な設定の「機能の切り替え」で、「会計帳簿（原本・控え）」を有効にしてください。';
    if (backupFiles(store).length === 0) return '会計設定 › 外部連携で、控えのスプレッドシートを指定してください。';
    return null;
  };

  const txView = (t: Tx): BackupTxView => {
    const title = (id: string | null) => {
      const a = id ? store.account(id) : null;
      return a ? accountTitle(a) : '（なし）';
    };
    return { id: t.id, number: t.number, date: t.date, amountYen: t.amountYen, title: t.kind === 'move' ? `${title(t.accountId)} → ${title(t.toAccountId)}` : `${title(t.accountId)}・${title(t.categoryId)}`, counterparty: t.counterparty, memo: t.memo, sourceLabel: TX_SOURCE_LABELS[t.source] };
  };

  const view = (): BackupImportView => {
    const missing = unready();
    if (missing) return { unready: missing, files: [], defaultYear: null };
    const files = backupFiles(store).map((f) => {
      const read = lastRead(store, f);
      return { fiscalYear: f.fiscalYear, url: spreadsheetUrl(f.spreadsheetId), lastRead: read ? { at: read.at, byName: ctx.nameOf(read.by), left: read.left.length, rows: read.rows } : null, receipts: receiptsWaiting(ctx, f, txView) };
    });
    const begun = files.filter((f) => f.fiscalYear <= ctx.thisYear());
    return { unready: null, files, defaultYear: (files.find((f) => (f.lastRead?.left ?? 0) > 0) ?? begun.at(-1) ?? files[0]!).fiscalYear };
  };

  const fileOf = (fiscalYear: number): MasterFile => {
    const missing = unready();
    if (missing) throw new DomainError('validation', missing);
    const file = backupFiles(store).find((f) => f.fiscalYear === fiscalYear);
    if (!file) throw new DomainError('validation', `${fiscalYear}年度の控えのファイルが指定されていません。会計設定 › 外部連携で確認してください。`);
    if (fiscalYear > ctx.thisYear()) throw new DomainError('validation', `${fiscalYear}年度はまだ始まっていません。`);
    return file;
  };

  const readSheet = async (file: MasterFile): Promise<BackupReading> => {
    try {
      const values = await master!.writer.entries(file.spreadsheetId, fileMark(file), ENTRY_TITLE, LAST_WRITTEN);
      if (values === null) throw new DomainError('validation', '控えには、まだ「記帳」のシートがありません。会計設定 › 外部連携で［今すぐ書き込む］を押してください。');
      return { file, readAt: deps.clock(), values };
    } catch (err) {
      if (err instanceof SheetsError) throw new DomainError('validation', `控えを読み込めませんでした：${READ_FAILURES[err.failure] ?? SHEETS_FAILURE_LABELS[err.failure]}。`);
      throw err;
    }
  };

  /** The file may have been given up, or the part turned off, while Google was asked. */
  const still = (file: MasterFile) => {
    if (fileOf(file.fiscalYear).spreadsheetId !== file.spreadsheetId) throw new DomainError('conflict', 'ほかの人が控えのファイルの指定を変えました。再読み込みしてください。');
  };

  const open = (user: User, reading: BackupReading) => {
    still(reading.file);
    const judged = judge(ctx, user, reading);
    keepReading(ctx, user, reading.file, judged);
    return judged;
  };

  app.get('/api/books/backup-import', async (request): Promise<BackupImportView> => {
    ctx.requireFeature(BACKUP_IMPORT_FEATURE);
    ctx.editor(request);
    return view();
  });

  app.post('/api/books/backup-import/read', async (request): Promise<{ plan: BackupPlan; view: BackupImportView }> => {
    ctx.requireFeature(BACKUP_IMPORT_FEATURE);
    const user = ctx.editor(request);
    const { fiscalYear } = deps.parse(readBody, request.body);
    const reading = await readSheet(fileOf(fiscalYear));
    return { plan: open(user, reading).plan, view: view() };
  });

  app.post('/api/books/backup-import', { bodyLimit: 8 * 1024 * 1024 }, async (request): Promise<BackupImportResult> => {
    ctx.requireFeature(BACKUP_IMPORT_FEATURE);
    const user = ctx.editor(request);
    const body = deps.parse(importBody, request.body);
    if (new Set(body.rows.map((r) => r.number)).size !== body.rows.length) throw new DomainError('validation', '同じ控え番号が 2 回選ばれています。');
    const reading = await readSheet(fileOf(body.fiscalYear));
    ctx.requireFeature(BACKUP_IMPORT_FEATURE);
    const judged = open(user, reading);
    if (judged.plan.token !== body.token) throw new DomainError('conflict', '読み込んだあとに、控えか帳簿が変わりました。何も取り込んでいません。再読み込みして、内容を確認してください。');
    const done = takeIn(ctx, user, reading.file, judged, body.rows);
    const plan = open(user, reading).plan;
    ctx.changed();
    // The 立替 paid back while the app was down, now marked 返金済み.
    const taken = new Set(body.rows.filter((r) => r.choice === 'import').map((r) => r.number));
    const paidBack = judged.rows.flatMap((r) => (r.act?.kind === 'claim' && taken.has(r.row.number) ? [claimsStore(store).claim(r.act.claimId)] : []));
    tellClaimants(ctx, 'paid', paidBack.filter((c) => c !== null), user.id);
    return { notice: noticeOf(done), plan, view: view() };
  });
}
