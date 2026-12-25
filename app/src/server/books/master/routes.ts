import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fiscalRange } from '../../../shared/books.js';
import { MASTER_FEATURE, MASTER_FIRST_YEAR, MASTER_KIND_LABELS, MASTER_KINDS, spreadsheetIdOf, spreadsheetUrl, type MasterFilesView, type MasterFileView, type MissingMasterFiles } from '../../../shared/books-master.js';
import { DomainError, type User } from '../../domain/types.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { bookMode } from '../ledger/mode.js';
import { SHEETS_FAILURE_LABELS, SheetsError } from '../sheets.js';
import { masterFiles, saveMasterFiles, type MasterFile } from './files.js';
import { fileMark, masterState, missingMasterFiles, staleMasterFiles, TITLES } from './sync.js';

// 会計帳簿（原本・控え） on the screen (会計設定 › 外部連携, 2026-12-25): which spreadsheets a fiscal year's book is written
// to, and how the last writes went. 会計を見る reads, 会計の確定 chooses a file and writes now. The checks, in this order:
// the part's switch (404 while it is off), the permission (403). A file is looked at before it is saved, so that one
// that is not shared with the app, or that holds something else, is said at once.

const YEARS_AHEAD = 1;
/** How long 「今すぐ書き込む」 waits for the write: it goes on after that, and the screen reads how it went. */
const WAIT_MS = 25_000;

const body = z.strictObject({
  expectedVersion: z.number().int().min(1),
  kind: z.enum(MASTER_KINDS),
  fiscalYear: z.number().int(),
  /** The spreadsheet's address or its id; null: no file for this year any more (the file itself is not touched). */
  file: z.string().max(500).nullable(),
});

export function registerMasterRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  const master = deps.master ?? null;

  /** Asked of nobody while the server has no key: no file could be chosen. */
  const missing = () => (master ? missingMasterFiles(store, deps.now()) : []);
  ctx.addSummaryCount('settings', (_year, member) => staleMasterFiles(store, deps.now()) + (ctx.can(member, 'accounting.confirm') ? missing().length : 0));
  ctx.addHistoryText((h) => {
    const { d, n } = historyDetail(h);
    if (h.action !== 'master_file_set') return null;
    const book = `${n('fiscalYear')}年度の会計帳簿（${MASTER_KIND_LABELS[d.kind === 'backup' ? 'backup' : 'original']}）`;
    return d.removed === true ? `${book}のファイルの指定を解除しました` : `${book}のファイルを指定しました`;
  });

  const years = () => Array.from({ length: Math.max(ctx.thisYear() + YEARS_AHEAD - MASTER_FIRST_YEAR + 1, 1) }, (_, i) => MASTER_FIRST_YEAR + i);

  const view = (user: User): MasterFilesView => {
    const { files, version } = masterFiles(store);
    return {
      configured: master !== null,
      ready: bookMode(store) === 'ledger',
      account: master && ctx.can(user, 'accounting.confirm') ? master.writer.account : null,
      years: years(),
      files: files.map((f): MasterFileView => {
        const s = masterState(store, f);
        const startsOn = fiscalRange(f.fiscalYear, store.fiscalStartMonth()).from;
        return {
          kind: f.kind,
          fiscalYear: f.fiscalYear,
          url: spreadsheetUrl(f.spreadsheetId),
          state: s.lastError ? 'failed' : ctx.today() < startsOn ? 'waiting' : s.lastOkAt === null || master?.behindAChange() ? 'pending' : 'ok',
          startsOn,
          lastOkAt: s.lastOkAt,
          lastError: s.lastError ? (SHEETS_FAILURE_LABELS[s.lastError] ?? s.lastError) : null,
          failingSince: s.failingSince,
          setAt: f.setAt,
          setByName: ctx.nameOf(f.setBy),
        };
      }),
      missing: missing(),
      version,
    };
  };

  const configured = () => {
    if (!master) throw new DomainError('validation', 'サーバーにスプレッドシートの鍵の設定（books-sheets.json）がありません。システム課に依頼してください。');
    if (bookMode(store) !== 'ledger') throw new DomainError('conflict', '単式の帳簿に切り替えたあとに使えます。');
    return master;
  };

  // The app's home (2026-12-26). Not under /api/books: the home is open without the confirmation of the 会計 tab, and the
  // answer holds nothing of the books. No 404 while the switch is off: every member's home asks.
  app.get('/api/home/master-files', async (request): Promise<MissingMasterFiles> => ({ missing: ctx.can(ctx.member(request), 'accounting.confirm') ? missing() : [] }));

  app.get('/api/books/master-files', async (request): Promise<MasterFilesView> => {
    ctx.requireFeature(MASTER_FEATURE);
    return view(ctx.viewer(request));
  });

  app.put('/api/books/master-files', async (request): Promise<MasterFilesView> => {
    ctx.requireFeature(MASTER_FEATURE);
    const user = ctx.editor(request);
    const input = deps.parse(body, request.body);
    const sync = configured();
    if (!years().includes(input.fiscalYear)) throw new DomainError('validation', 'その年度は選べません。画面を再読み込みしてください。', { field: 'fiscalYear' });
    const spreadsheetId = input.file === null ? null : spreadsheetIdOf(input.file);
    if (input.file !== null && spreadsheetId === null) throw new DomainError('validation', 'Google スプレッドシートの URL（https://docs.google.com/spreadsheets/d/ で始まるもの）を入力してください。', { field: 'file' });

    const isThis = (f: MasterFile) => f.fiscalYear === input.fiscalYear && f.kind === input.kind;
    /** The version and the other files: before the file is looked at, and again when it is saved. */
    const others = () => {
      const { files, version } = masterFiles(store);
      if (version !== input.expectedVersion) throw new DomainError('conflict', 'ほかの人が先にファイルの指定を変えました。再読み込みしてください。');
      const rest = files.filter((f) => !isThis(f));
      const taken = spreadsheetId ? rest.find((f) => f.spreadsheetId === spreadsheetId) : undefined;
      if (taken) throw new DomainError('validation', `このスプレッドシートは ${taken.fiscalYear}年度の会計帳簿（${MASTER_KIND_LABELS[taken.kind]}）に使っています。年度ごと、原本と控えごとに、別のスプレッドシートを指定してください。`, { field: 'file' });
      return { files, rest };
    };
    others();
    if (spreadsheetId) {
      try {
        await sync.writer.check(spreadsheetId, fileMark(input), TITLES[input.kind]);
      } catch (err) {
        if (err instanceof SheetsError) throw new DomainError('validation', `このスプレッドシートは使えません：${SHEETS_FAILURE_LABELS[err.failure]}`, { field: 'file' });
        throw err;
      }
    }
    store.tx(() => {
      const { files, rest } = others();
      if ((files.find(isThis)?.spreadsheetId ?? null) === spreadsheetId) return;
      const now = deps.clock();
      saveMasterFiles(store, spreadsheetId ? [...rest, { kind: input.kind, fiscalYear: input.fiscalYear, spreadsheetId, setAt: now, setBy: user.id }] : rest, input.expectedVersion + 1);
      store.addHistory('settings', 'master-files', user.id, now, 'master_file_set', { kind: input.kind, fiscalYear: input.fiscalYear, removed: spreadsheetId === null });
    });
    sync.request();
    return view(user);
  });

  app.post('/api/books/master-files/sync', async (request): Promise<MasterFilesView> => {
    ctx.requireFeature(MASTER_FEATURE);
    const user = ctx.editor(request);
    const sync = configured();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([sync.run(true), new Promise<void>((resolve) => (timer = setTimeout(resolve, WAIT_MS)))]);
    clearTimeout(timer);
    return view(user);
  });
}
