import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BOOKS_LIMITS, CLAIM_ID, CLAIM_STATE_LABELS, JOURNAL_ID, receiptName, sniffReceiptType } from '../../../shared/books.js';
import {
  checkSplitParts,
  FILEBOX_FEATURE,
  FILEBOX_ID,
  FILEBOX_LIMITS,
  FILEBOX_STATES,
  pagesLabel,
  validateFileboxFields,
  type FileboxAttachedView,
  type FileboxCandidate,
  type FileboxCandidates,
  type FileboxFilter,
  type FileboxItemView,
  type FileboxList,
  type FileboxSplitPart,
  type FileboxSplitResponse,
  type FileboxTarget,
} from '../../../shared/books-filebox.js';
import type { BooksHistoryView } from '../../../shared/books.js';
import { DomainError, notFound, type User } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode } from '../ledger/mode.js';
import { LedgerStore } from '../ledger/store.js';
import { claimNumber, claimsStore } from '../claims/store.js';
import { journalViews } from '../views.js';
import { registerFileboxFromMailRoutes } from './from-mail.js';
import { registerFileboxIngestRoutes } from './ingest-routes.js';
import { fileboxPdfPages, FileboxPdfError, openFileboxPdf } from './pdf.js';
import { fileboxStore, FileboxManyRefused, FileboxRefused, type FileboxRefusal, type FileboxRow, type StagedReceipt } from './store.js';

// 証憑 (2026-12-04, freee会計 の「ファイルボックス」に寄せる) at /api/books/filebox, switched on one by one
// (FILEBOX_FEATURE, off by default: 404).
// - 証憑を入れる (accounting.filebox, a permission of its own since 2026-12-04, the chair's decision; 会計の確定 holds it
//   too since 2026-12-20, PaymentsStore.permissionsOf) puts files in (a
//   photo or a PDF, one a request). 会計を見る sees every file; a member with 証憑を入れる only sees the files they put
//   in. What a file is (種類・日付・金額・取引先・メモ) can be written later, by whoever put it in (while it is not
//   attached) or by 会計の確定.
// - 会計の確定 attaches a file to a journal (版 '1') or a transaction (版 '2'), takes it off again, and sets files
//   aside (対象外); whoever put a file in may set their own aside too. Nothing is deleted.
// - 立替精算 (2026-12-19): a file may also go on a claim (a receipt handed over on paper for a claim filed without it),
//   and 会計の確定 may record a claim from a file for the member who spent (claims/on-behalf.ts).
// - A receipt taken off a journal or a transaction on the books' screens goes back to the box (routes.ts).
// - ページで分ける (2026-12-14): an open PDF of several papers (a scan of a stack of receipts) is cut into files of
//   its own by whoever may change it, the PDF itself set aside and kept (store.ts split, pdf.ts).

const REFUSALS: Record<FileboxRefusal, { code: 'conflict' | 'validation'; message: string }> = {
  version: { code: 'conflict', message: 'ほかの人がこの証憑を先に変えました。画面を再読み込みしてから、もう一度してください。' },
  not_open: { code: 'conflict', message: 'この証憑は未処理ではありません（添付済みか、帳簿に付けない証憑です）。画面を再読み込みしてください。' },
  not_attached: { code: 'conflict', message: 'この証憑は添付されていません。画面を再読み込みしてください。' },
  not_ignored: { code: 'conflict', message: 'この証憑は、帳簿に付けない証憑ではありません。画面を再読み込みしてください。' },
  attached_elsewhere: { code: 'conflict', message: 'この証憑はもうほかの仕訳・取引・立替精算に添付されています。画面を再読み込みしてください。' },
  target_missing: { code: 'validation', message: '添付する先の仕訳・取引・立替精算が見つかりません。選び直してください。' },
  target_voided: { code: 'validation', message: '取り消された仕訳・取引と、取り下げた立替精算には添付できません。選び直してください。' },
  wrong_book: { code: 'conflict', message: '帳簿が切り替わりました（仕訳と取引）。画面を再読み込みしてから選び直してください。' },
  target_full: { code: 'validation', message: `1 件に付けられる領収書は ${BOOKS_LIMITS.receipts} 枚までです。添付する先に入りきらないので、添付していません。証憑を減らすか、別の先を選んでください。` },
  split: { code: 'conflict', message: 'ページで分けた元の PDF は未処理に戻せません（戻すと同じページが 2 回出ます）。分けてできた証憑を使ってください。' },
  split_other: { code: 'conflict', message: 'この PDF はほかの人が先にページで分けました。画面を再読み込みしてください。' },
  split_whole: { code: 'conflict', message: 'ページで分けた元の PDF は帳簿に付けられません。分けてできた証憑を付けてください。' },
};

/**
 * A refusal of the box's store as the API answers it (claims/on-behalf.ts records a claim with its files). One of several
 * files attached at once says which file it is about.
 */
export const fileboxRefusal = (err: FileboxRefused): DomainError => {
  const r = REFUSALS[err.reason];
  return new DomainError(r.code, err instanceof FileboxManyRefused && err.no !== null ? `証憑 No.${err.no}：${r.message}` : r.message);
};

const TX_ID = /^tx_[0-9a-f]{16}$/;

/** Files of 証憑 sent with what they go on (each with the version the screen read), each once. Too many: target_full. */
export const fileboxRefs = z
  .array(z.strictObject({ id: z.string().regex(FILEBOX_ID), expectedVersion: z.number().int().min(1) }))
  .min(1)
  .refine((items) => new Set(items.map((i) => i.id)).size === items.length, '同じ証憑が 2 回入っています。');

/**
 * 記帳して添付 in one request (2026-12-19): files of 証憑 onto the journal or transaction just made, inside the
 * caller's transaction, so that a refusal (answered as the API answers it) leaves nothing made.
 */
export function attachMadeIn(ctx: BooksRouteContext, items: { id: string; expectedVersion: number }[], target: FileboxTarget, actor: string, now: string): void {
  ctx.requireFeature(FILEBOX_FEATURE);
  try {
    if (!fileboxStore(ctx.store).attachManyIn(items, target, actor, now)) throw notFound();
  } catch (err) {
    if (err instanceof FileboxRefused) throw fileboxRefusal(err);
    throw err;
  }
}
const fileboxParams = z.strictObject({ fileboxId: z.string().regex(FILEBOX_ID) });
const version = z.number().int().min(1);
const filterQuery = z.enum(['all', ...FILEBOX_STATES]).default('open');
const target = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('journal'), id: z.string().regex(JOURNAL_ID) }),
  z.strictObject({ kind: z.literal('tx'), id: z.string().regex(TX_ID) }),
  z.strictObject({ kind: z.literal('claim'), id: z.string().regex(CLAIM_ID) }),
]);

const fold = (text: string) => text.normalize('NFKC').toLowerCase();

/** How many candidates to answer with (the screen’s さらに表示 asks for more). */
export const candidateLimit = z.coerce.number().int().min(1).max(100_000).default(FILEBOX_LIMITS.candidates);

/** What is asked of the candidates: words to search, how many, only those of the same amount, and claims among them or not. */
export interface CandidatesAsked {
  query?: string;
  limit?: number;
  sameOnly?: boolean;
  withClaims?: boolean;
}

export function registerFileboxRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps, store } = ctx;
  const files = fileboxStore(store);

  ctx.addHistoryText((h) => {
    const s = (k: string) => (typeof h.detail?.[k] === 'string' ? (h.detail[k] as string) : '');
    switch (h.action) {
      case 'filebox_updated':
        return '内容を変更しました';
      case 'filebox_ignored':
        return '帳簿に付けない証憑にしました';
      case 'filebox_restored':
        return '未処理に戻しました';
      case 'filebox_attached':
        return `${s('number')} に添付しました`;
      case 'filebox_detached':
        return `${s('number')} への添付を解除して、未処理に戻しました`;
      case 'filebox_split': {
        const n = (k: string) => (typeof h.detail?.[k] === 'number' ? (h.detail[k] as number) : 0);
        return `ページで ${n('count')} 件に分けました（No.${n('from')}〜No.${n('to')}）`;
      }
      case 'filebox_split_from':
        return `No.${typeof h.detail?.no === 'number' ? h.detail.no : ''} の ${s('pages')} ページから作りました`;
      default:
        return null;
    }
  });
  ctx.addSummaryCount(FILEBOX_FEATURE, () => (ctx.featureOn(FILEBOX_FEATURE) ? files.counts().open : 0));

  /** 会計を見る or 証憑を入れる, while the part is switched on. */
  const viewer = (request: FastifyRequest): User => {
    const user = ctx.member(request);
    if (!ctx.can(user, 'accounting.view') && !ctx.can(user, 'accounting.filebox')) throw new DomainError('forbidden', '証憑を見る権限がありません。権限管理者に「証憑を入れる」か「会計を見る」の権限を依頼してください。');
    ctx.requireFeature(FILEBOX_FEATURE);
    return user;
  };
  /** 証憑を入れる. */
  const uploader = (request: FastifyRequest): User => {
    const user = ctx.member(request);
    if (!ctx.can(user, 'accounting.filebox')) throw new DomainError('forbidden', '証憑を入れる権限がありません。権限管理者に「証憑を入れる」の権限を依頼してください。');
    ctx.requireFeature(FILEBOX_FEATURE);
    return user;
  };
  /** Every file for 会計を見る; the member's own otherwise. */
  const onlyOwn = (user: User): string | null => (ctx.can(user, 'accounting.view') ? null : user.id);
  const editor = (request: FastifyRequest): User => {
    const user = ctx.editor(request);
    ctx.requireFeature(FILEBOX_FEATURE);
    return user;
  };
  const refusing = <T>(fn: () => T): T => {
    try {
      return ctx.checked(fn);
    } catch (err) {
      if (err instanceof FileboxRefused) throw fileboxRefusal(err);
      throw err;
    }
  };

  const confirms = (user: User) => ctx.can(user, 'accounting.confirm');
  const ownOpen = (user: User, row: FileboxRow) => row.created_by === user.id && row.state !== 'attached';
  const mayEdit = (user: User, row: FileboxRow) => confirms(user) || ownOpen(user, row);

  const attachedOf = (row: FileboxRow): FileboxAttachedView | null => {
    if (row.state !== 'attached') return null;
    if (row.owner_kind === 'journal') {
      const j = store.journal(row.owner_id);
      if (!j) return null;
      const v = journalViews(store, ctx.books(), [j])[0]!;
      return { kind: 'journal', id: j.id, number: v.number, date: v.date, amountYen: v.amountYen, counterparty: v.counterparty, memo: v.memo };
    }
    if (row.owner_kind === 'tx') {
      const t = LedgerStore.of(store).tx(row.owner_id);
      if (!t) return null;
      return { kind: 'tx', id: t.id, number: t.number, date: t.date, amountYen: t.amountYen, counterparty: t.counterparty, memo: t.memo };
    }
    if (row.owner_kind === 'claim') {
      const c = claimsStore(store).claim(row.owner_id);
      if (!c) return null;
      return { kind: 'claim', id: c.id, number: claimNumber(c.fiscal_year, c.seq), date: c.spent_on, amountYen: c.amount_yen, counterparty: c.claimant_name, memo: c.purpose };
    }
    return null;
  };

  const itemFields = (row: FileboxRow) => ({
    id: row.id,
    no: row.no,
    state: row.state,
    removedFromBooks: row.file_removed_at !== null,
    kind: row.kind,
    docDate: row.doc_date,
    amountYen: row.amount_yen,
    partner: row.partner,
    memo: row.memo,
    file: { id: row.receipt_id, name: row.file_name, type: row.file_type, bytes: row.file_bytes },
    thumbUrl: row.thumb_type ? `/api/books/filebox/${row.id}/thumb` : null,
    pages: row.file_type === 'application/pdf' ? row.pages : null,
    splitFrom: files.splitFrom(row),
    splitInto: files.splitInto(row.id),
    uploadedAt: row.created_at,
    uploadedByName: ctx.nameOf(row.created_by),
    attached: attachedOf(row),
    ignoredAt: row.ignored_at,
    ignoredByName: row.ignored_by ? ctx.nameOf(row.ignored_by) : null,
    version: row.version,
  });

  // The file itself: once attached it is the books' (会計を見る).
  const mayOpenFile = (user: User, row: FileboxRow) => ctx.can(user, 'accounting.view') || (row.created_by === user.id && row.owner_kind === 'box');
  // The small picture of a PDF that has none (2026-12-05), drawn by the screen of someone who may open the file and
  // may write in the box (証憑を入れる or 会計の確定). Only those screens draw it: a viewer's phone does not fetch every PDF.
  const mayFillThumb = (user: User, row: FileboxRow) => row.file_type === 'application/pdf' && row.thumb_type === null && mayOpenFile(user, row) && (ctx.can(user, 'accounting.filebox') || confirms(user));

  /**
   * An open PDF of 2 to FILEBOX_LIMITS.splitPages pages not cut before, for whoever may change it (who put it in, 会計の
   * 確定). One cut before is open again only after the app was taken back to a version before 2026-12-14, which lets it
   * back to 未処理: it is set aside again, not cut twice.
   */
  const maySplit = (user: User, row: FileboxRow, cut: boolean) => row.file_type === 'application/pdf' && row.state === 'open' && !cut && row.pages !== null && row.pages >= 2 && row.pages <= FILEBOX_LIMITS.splitPages && mayEdit(user, row);

  const view = (row: FileboxRow, user: User): FileboxItemView => {
    const fields = itemFields(row);
    const cut = fields.splitInto.length > 0;
    return {
      ...fields,
      canEdit: mayEdit(user, row),
      // A PDF cut into files stays 対象外: its pages are on the books as those files.
      canIgnore: row.state === 'open' ? mayEdit(user, row) : row.state === 'ignored' ? !cut && (confirms(user) || row.created_by === user.id) : false,
      // Its pages are attached as the files made of them, not the PDF as a whole.
      canAttach: confirms(user) && row.state === 'open' && !cut,
      canOpenFile: mayOpenFile(user, row),
      canFillThumb: mayFillThumb(user, row),
      canSplit: maySplit(user, row, cut),
    };
  };

  /**
   * The page counts of the PDFs not read yet (put in before 2026-12-14, or by the import API), read now and kept: about
   * 10 ms a file (the committee's 57 PDFs of 証憑, measured), once each. A file that cannot be read keeps 0.
   */
  const withPages = async (rows: FileboxRow[]): Promise<FileboxRow[]> => {
    let read = false;
    for (const row of rows) {
      if (row.file_type !== 'application/pdf' || row.pages !== null) continue;
      const receipt = store.receipt(row.receipt_id);
      let pages = 0;
      try {
        if (receipt) pages = await fileboxPdfPages(store.receiptFile(receipt));
      } catch {
        pages = 0;
      }
      files.fillPages(row.id, pages);
      read = true;
    }
    return read ? rows.map((r) => files.item(r.id) ?? r) : rows;
  };

  /** A file this member may see (another member's file is 404 without 会計を見る). */
  const rowOr404 = (id: string, user: User): FileboxRow => {
    const row = files.item(id);
    if (!row) throw notFound();
    const own = onlyOwn(user);
    if (own && row.created_by !== own) throw notFound();
    return row;
  };

  app.get('/api/books/filebox', async (request): Promise<FileboxList> => {
    const user = viewer(request);
    const q = deps.parse(z.strictObject({ state: filterQuery, page: z.coerce.number().int().min(1).max(10_000).default(1) }), request.query);
    const own = onlyOwn(user);
    const counts = files.counts(own);
    const total = counts[q.state];
    const pageSize = FILEBOX_LIMITS.pageSize;
    const last = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(q.page, last);
    return {
      items: (await withPages(files.list(q.state, (page - 1) * pageSize, pageSize, own))).map((r) => view(r, user)),
      counts,
      total,
      page,
      pageSize,
      bookMode: bookMode(store) === 'ledger' ? '2' : '1',
      canAttach: confirms(user),
      canUpload: ctx.can(user, 'accounting.filebox'),
      onlyOwn: own !== null,
    };
  });

  app.get('/api/books/filebox/:fileboxId', async (request): Promise<{ item: FileboxItemView; previous: string | null; next: string | null; history: BooksHistoryView[] }> => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const q = deps.parse(z.strictObject({ state: filterQuery }), request.query);
    const [row] = await withPages([rowOr404(fileboxId, user)]);
    const around = files.around(fileboxId, q.state as FileboxFilter, onlyOwn(user));
    return { item: view(row!, user), ...around, history: store.history('box', fileboxId).map((h) => ctx.historyView(h)) };
  });

  void app.register(async (scope) => {
    // The file, and the small picture the screen made of a photo (thumb, optional).
    await scope.register(multipart, { limits: { fileSize: BOOKS_LIMITS.receiptBytes, files: 2, fields: 0, parts: 2 } });
    scope.post('/api/books/filebox', { bodyLimit: BOOKS_LIMITS.receiptBytes + FILEBOX_LIMITS.thumbBytes + 64 * 1024 }, async (request, reply) => {
      const user = uploader(request);
      if (!request.isMultipart()) throw new DomainError('validation', 'multipart/form-data の形式で送ってください。');
      let file: { name: string; data: Buffer } | null = null;
      let thumbData: Buffer | null = null;
      try {
        for await (const part of request.parts()) {
          if (part.type !== 'file') continue;
          if (part.fieldname === 'thumb' && !thumbData) thumbData = await part.toBuffer();
          else if (part.fieldname !== 'thumb' && !file) file = { name: part.filename ?? '', data: await part.toBuffer() };
          else await part.toBuffer();
        }
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === 'FST_REQ_FILE_TOO_LARGE' || code === 'FST_FILES_LIMIT' || code === 'FST_PARTS_LIMIT') throw new DomainError('validation', `ファイルが大きすぎます（${BOOKS_LIMITS.receiptBytes / 1024 / 1024} MB まで）。`, { field: 'file' });
        throw new DomainError('validation', 'ファイルを読み取れませんでした。もう一度選んでください。', { field: 'file' });
      }
      if (!file || file.data.length === 0) throw new DomainError('validation', 'ファイルを選んでください。', { field: 'file' });
      const type = sniffReceiptType(file.data);
      if (!type) throw new DomainError('validation', '証憑は写真（JPEG・PNG・WebP）か PDF にしてください。', { field: 'file' });
      let thumb: { data: Buffer; type: string } | null = null;
      if (thumbData && thumbData.length > 0) {
        const thumbType = sniffReceiptType(thumbData);
        if (!thumbType || thumbType === 'application/pdf' || thumbData.length > FILEBOX_LIMITS.thumbBytes) throw new DomainError('validation', '一覧用の小さい画像が読み取れませんでした。もう一度入力してください。', { field: 'file' });
        thumb = { data: thumbData, type: thumbType };
      }
      const pages = type === 'application/pdf' ? await fileboxPdfPages(file.data) : null;
      const row = refusing(() => files.add({ name: receiptName(file.name, type), type, data: file.data }, null, user.id, deps.clock(), thumb, null, pages));
      ctx.changed();
      return reply.code(201).send({ item: view(row, user) });
    });

    // The small picture of a PDF put in before the screens drew one (2026-12-05), or by the import API: filled in
    // once, where there is none, by a screen that drew the first page. Not a change of what the file is: no history,
    // no version, nothing for the master sheet. Another screen that filled it first wins ({ filled: false }).
    scope.put('/api/books/filebox/:fileboxId/thumb', { bodyLimit: FILEBOX_LIMITS.thumbBytes + 64 * 1024 }, async (request) => {
      const user = viewer(request);
      const { fileboxId } = deps.parse(fileboxParams, request.params);
      const row = rowOr404(fileboxId, user);
      if (!mayOpenFile(user, row) || !(ctx.can(user, 'accounting.filebox') || confirms(user))) throw new DomainError('forbidden', '一覧用の小さい画像を付けられるのは、このファイルを開けて「証憑を入れる」か「会計の確定」の権限がある人です。');
      if (row.file_type !== 'application/pdf') throw new DomainError('validation', '一覧用の小さい画像をあとから付けられるのは PDF だけです。');
      if (!request.isMultipart()) throw new DomainError('validation', 'multipart/form-data の形式で送ってください。');
      let data: Buffer | null = null;
      try {
        for await (const part of request.parts()) {
          if (part.type !== 'file') continue;
          if (part.fieldname === 'thumb' && !data) data = await part.toBuffer();
          else await part.toBuffer();
        }
      } catch {
        throw new DomainError('validation', '一覧用の小さい画像が読み取れませんでした。', { field: 'thumb' });
      }
      const type = data && data.length > 0 ? sniffReceiptType(data) : null;
      if (!data || !type || type === 'application/pdf' || data.length > FILEBOX_LIMITS.thumbBytes) throw new DomainError('validation', '一覧用の小さい画像が読み取れませんでした。', { field: 'thumb' });
      const filled = files.fillThumb(fileboxId, { data, type });
      return { filled, item: view(files.item(fileboxId)!, user) };
    });
  });

  /** The list's small picture (about 30 KB). Every API answer is no-store (http/app.ts); that stays as it is. */
  app.get('/api/books/filebox/:fileboxId/thumb', async (request, reply: FastifyReply) => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    rowOr404(fileboxId, user);
    const thumb = files.thumbOf(fileboxId);
    if (!thumb) throw notFound();
    reply.header('Content-Type', thumb.type);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    return reply.send(thumb.data);
  });

  app.put('/api/books/filebox/:fileboxId', async (request) => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, fields: z.unknown() }), request.body);
    const row = rowOr404(fileboxId, user);
    if (!mayEdit(user, row)) throw new DomainError('forbidden', '添付済みの証憑と、ほかの人がアップロードした証憑を変更できるのは「会計の確定」の権限がある人です。');
    const fields = refusing(() => validateFileboxFields(body.fields));
    const saved = refusing(() => files.update(fileboxId, body.expectedVersion, fields, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  app.post('/api/books/filebox/:fileboxId/ignore', async (request) => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version }), request.body);
    const row = rowOr404(fileboxId, user);
    if (!mayEdit(user, row)) throw new DomainError('forbidden', 'ほかの人がアップロードした証憑を「帳簿に付けない」にできるのは「会計の確定」の権限がある人です。');
    const saved = refusing(() => files.ignore(fileboxId, body.expectedVersion, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  app.post('/api/books/filebox/:fileboxId/restore', async (request) => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version }), request.body);
    const row = rowOr404(fileboxId, user);
    if (!confirms(user) && row.created_by !== user.id) throw new DomainError('forbidden', 'ほかの人がアップロードした証憑を未処理に戻せるのは「会計の確定」の権限がある人です。');
    const saved = refusing(() => files.restore(fileboxId, body.expectedVersion, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  /**
   * ページで分ける (2026-12-14): an open PDF cut into files of its own, by pages (`parts`: first to last, in page order,
   * every page once). Who put it in, or 会計の確定. The PDF is read and cut here first (pdf.ts, a few ms for a scan of
   * 5 receipts), each file written down as it is made, then the files and the rows go in in one transaction (store.ts
   * split); the same parts sent again answer what was made.
   */
  app.post('/api/books/filebox/:fileboxId/split', async (request): Promise<FileboxSplitResponse> => {
    const user = viewer(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const part = z.strictObject({ first: z.number().int().min(1).max(FILEBOX_LIMITS.splitPages), last: z.number().int().min(1).max(FILEBOX_LIMITS.splitPages) });
    const body = deps.parse(z.strictObject({ expectedVersion: version, parts: z.array(part).min(2).max(FILEBOX_LIMITS.splitPages) }), request.body);
    const row = rowOr404(fileboxId, user);
    if (!mayEdit(user, row)) throw new DomainError('forbidden', 'ほかの人がアップロードした証憑をページで分けられるのは「会計の確定」の権限がある人です。');
    if (row.file_type !== 'application/pdf') throw new DomainError('validation', 'ページで分けられるのは PDF だけです。');
    const answer = (saved: { row: FileboxRow; parts: FileboxRow[] } | null): FileboxSplitResponse => {
      if (!saved) throw notFound();
      return { item: view(saved.row, user), parts: saved.parts.map((p) => view(p, user)) };
    };
    // Sent again after it was done: what was made (before the version check, which the first answer moved on).
    const done = refusing(() => files.splitDone(fileboxId, body.parts));
    if (done) return answer(done);
    if (row.version !== body.expectedVersion) throw new DomainError('conflict', REFUSALS.version.message);
    if (row.state !== 'open') throw new DomainError('conflict', row.state === 'attached' ? 'この証憑は帳簿に添付されています。分けるときは、先に添付を解除して未処理に戻してください。' : REFUSALS.not_open.message);
    const receipt = store.receipt(row.receipt_id);
    if (!receipt) throw notFound();
    let data: Buffer;
    try {
      data = store.receiptFile(receipt);
    } catch {
      throw new DomainError('not_found', 'PDF のファイルが見つかりません。システム課に連絡してください。');
    }
    const stem = row.file_name.replace(/\.pdf$/i, '');
    const nameOf = (p: FileboxSplitPart) => {
      const suffix = `_p${pagesLabel(p).replace('〜', '-')}.pdf`;
      return receiptName(`${stem.slice(0, Math.max(1, BOOKS_LIMITS.receiptName - suffix.length))}${suffix}`, 'application/pdf');
    };
    const staged: StagedReceipt[] = [];
    try {
      const pdf = await openFileboxPdf(data);
      if (pdf.pageCount > FILEBOX_LIMITS.splitPages) throw new FileboxPdfError(`ページで分けられるのは ${FILEBOX_LIMITS.splitPages} ページまでの PDF です（この PDF は ${pdf.pageCount} ページ）。`);
      if (!checkSplitParts(body.parts, pdf.pageCount)) throw new DomainError('validation', `分け方が PDF のページ（1〜${pdf.pageCount}）と合いません。画面を再読み込みしてから、もう一度選んでください。`);
      for await (const part of pdf.cut(body.parts)) staged.push(files.stage(part));
      const saved = refusing(() => files.split(fileboxId, body.expectedVersion, body.parts.map((p, i) => ({ ...p, staged: staged[i]!, name: nameOf(p) })), user.id, deps.clock()));
      ctx.changed();
      return answer(saved);
    } catch (err) {
      if (err instanceof FileboxPdfError) throw new DomainError('validation', err.message);
      throw err;
    } finally {
      files.unstage(staged);
    }
  });

  /**
   * What a file may be attached to, in the book in use: the same amount first (or what the search names), the days
   * nearest the file's day first. Journals and transactions taken back are left out. The first `limit` of them and how
   * many there are; the screen asks again with a larger limit. `same`: those of the same amount only, all of them (none:
   * an empty list, not the nearest days), for the word about a record already in the books.
   */
  app.get('/api/books/filebox/:fileboxId/candidates', async (request): Promise<FileboxCandidates> => {
    editor(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const q = deps.parse(z.strictObject({ q: z.string().max(FILEBOX_LIMITS.query).optional(), limit: candidateLimit, same: z.literal('1').optional() }), request.query);
    return candidatesFor(rowOr404(fileboxId, ctx.editor(request)), { query: q.q, limit: q.limit, sameOnly: q.same === '1' });
  });

  /**
   * What several chosen files may be attached to together (まとめて既存に添付, 2026-12-19): the same as for one file,
   * with the sum of their amounts (when every file has one) and the latest of their days; a target counts as full
   * when it has no room for all of them. Each file as this member may see it (404 otherwise).
   */
  app.get('/api/books/filebox/bundle-candidates', async (request): Promise<FileboxCandidates> => {
    const user = editor(request);
    const q = deps.parse(
      z.strictObject({
        ids: z
          .string()
          .transform((v) => v.split(','))
          .pipe(z.array(z.string().regex(FILEBOX_ID)).min(1).max(BOOKS_LIMITS.receipts)),
        q: z.string().max(FILEBOX_LIMITS.query).optional(),
        limit: candidateLimit,
      }),
      request.query,
    );
    const rows = [...new Set(q.ids)].map((id) => rowOr404(id, user));
    const amounts = rows.map((r) => r.amount_yen);
    const days = rows.map((r) => r.doc_date).filter((d): d is string => d !== null).sort();
    const sum = amounts.every((a): a is number => a !== null) ? amounts.reduce((a, b) => a + b, 0) : null;
    return candidatesAround({ amountYen: sum, day: days.at(-1) ?? null, adding: rows.length }, { query: q.q, limit: q.limit });
  });

  /**
   * What a file may be attached to, in the book in use: the same amount first (or what the search names), the days
   * nearest the file's day first. Journals and transactions taken back are left out, and so are claims taken back.
   */
  function candidatesFor(row: FileboxRow, asked: CandidatesAsked): FileboxCandidates {
    return candidatesAround({ amountYen: row.amount_yen, day: row.doc_date, adding: 1 }, asked);
  }

  /** candidatesFor, around an amount and a day; `adding` files are to go on the one chosen. */
  function candidatesAround(around: { amountYen: number | null; day: string | null; adding: number }, { query, limit = FILEBOX_LIMITS.candidates, sameOnly = false, withClaims = true }: CandidatesAsked): FileboxCandidates {
    const day = around.day ?? ctx.today();
    const year = ctx.yearOf(day);
    const full = (n: number) => n + around.adding > BOOKS_LIMITS.receipts;
    const titles = new Map(ctx.accountViews().map((a) => [a.id, a.title]));
    let all: FileboxCandidate[];
    if (bookMode(store) === 'journals') {
      all = journalViews(store, ctx.books(), store.journalsOfYear(year, false)).map((v) => ({
        kind: 'journal',
        id: v.id,
        number: v.number,
        date: v.date,
        amountYen: v.amountYen,
        counterparty: v.counterparty,
        memo: v.memo,
        accountTitle: v.accountTitle,
        receipts: v.receipts.length,
        full: full(v.receipts.length),
      }));
    } else {
      const ledger = LedgerStore.of(store);
      all = ledger.txs('fiscal_year=? AND voided=0', year).map((t) => {
        const n = store.receipts('tx', t.id).length;
        return { kind: 'tx', id: t.id, number: t.number, date: t.date, amountYen: t.amountYen, counterparty: t.counterparty, memo: t.memo, accountTitle: t.categoryId ? (titles.get(t.categoryId) ?? null) : null, receipts: n, full: full(n) };
      });
    }
    // The year's claims still open (2026-12-19, design v1 §3-1): a receipt handed over on paper for a claim filed
    // without it, while it waits (確認待ち・差し戻し) or is owed (返金待ち). Claims paid back are left out: the past ones
    // (過去分) would stand beside the very spending they were booked from. The member's name is the 取引先. The intake
    // API (ingest-routes.ts) attaches to journals and transactions only, so it asks without them.
    const claimRows = withClaims ? claimsStore(store).claimsOfYear(year).filter((c) => c.state === 'submitted' || c.state === 'rejected' || c.state === 'approved') : [];
    const claimReceipts = store.receiptsOf('claim', claimRows.map((c) => c.id));
    for (const c of claimRows) {
      const n = claimReceipts.get(c.id)?.length ?? 0;
      all.push({ kind: 'claim', id: c.id, number: claimNumber(c.fiscal_year, c.seq), date: c.spent_on, amountYen: c.amount_yen, counterparty: c.claimant_name, memo: `立替精算（${CLAIM_STATE_LABELS[c.state]}）${c.purpose}`, accountTitle: c.account_id ? (titles.get(c.account_id) ?? null) : null, receipts: n, full: full(n) });
    }
    const words = fold(query?.trim() ?? '');
    let basis: FileboxCandidates['basis'] = 'recent';
    let chosen = all;
    if (words) {
      basis = 'query';
      chosen = all.filter((c) => fold(`${c.number} ${c.counterparty} ${c.memo} ${c.accountTitle ?? ''} ${c.amountYen}`).includes(words));
    } else if (around.amountYen !== null) {
      const same = all.filter((c) => c.amountYen === around.amountYen);
      if (same.length > 0 || sameOnly) {
        basis = 'amount';
        chosen = same;
      }
    } else if (sameOnly) chosen = [];
    const distance = (d: string) => Math.abs(Date.parse(`${d}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`));
    chosen = [...chosen].sort((a, b) => distance(a.date) - distance(b.date) || b.number.localeCompare(a.number));
    return { candidates: sameOnly ? chosen : chosen.slice(0, limit), total: chosen.length, basis };
  }

  app.post('/api/books/filebox/:fileboxId/attach', async (request) => {
    const user = editor(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, target }), request.body);
    const saved = refusing(() => files.attach(fileboxId, body.expectedVersion, body.target as FileboxTarget, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  /**
   * まとめて記帳 (2026-12-19): several files of 証憑 on one journal, transaction or claim, all or none (a shopping run's
   * receipts as one entry, as in 弥生). Each file with the version the screen read; the same request sent again changes
   * nothing. Refused as a whole, naming the file, when one cannot go on.
   */
  app.post('/api/books/filebox/attach-many', async (request) => {
    const user = editor(request);
    const body = deps.parse(
      z.strictObject({
        items: fileboxRefs,
        target,
      }),
      request.body,
    );
    const saved = refusing(() => files.attachMany(body.items, body.target as FileboxTarget, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { items: saved.map((row) => view(row, user)) };
  });

  app.post('/api/books/filebox/:fileboxId/detach', async (request) => {
    const user = editor(request);
    const { fileboxId } = deps.parse(fileboxParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version }), request.body);
    const saved = refusing(() => files.detach(fileboxId, body.expectedVersion, user.id, deps.clock()));
    if (!saved) throw notFound();
    ctx.changed();
    return { item: view(saved, user) };
  });

  registerFileboxFromMailRoutes(app, ctx, { files, refusing });
  registerFileboxIngestRoutes(app, ctx, { files, itemFields, view, mayEdit, candidatesFor, refusing });
}

/** Whether a member may open a file in the box: 会計を見る, or 証憑を入れる for the files they put in. */
export function canReadFileboxReceipt(ctx: BooksRouteContext, user: User, fileboxId: string): boolean {
  if (ctx.can(user, 'accounting.view')) return true;
  if (!ctx.can(user, 'accounting.filebox')) return false;
  return fileboxStore(ctx.store).item(fileboxId)?.created_by === user.id;
}

/**
 * A receipt taken off a journal or a transaction on the books' screens: one that came from the box goes back to it
 * (未処理) instead of being marked removed. Returns false for a receipt that did not come from the box.
 */
export function returnToFilebox(ctx: BooksRouteContext, receiptId: string, actor: string): boolean {
  const files = fileboxStore(ctx.store);
  const row = files.itemOfReceipt(receiptId);
  if (!row || row.state !== 'attached') return false;
  files.detach(row.id, null, actor, ctx.deps.clock());
  return true;
}
