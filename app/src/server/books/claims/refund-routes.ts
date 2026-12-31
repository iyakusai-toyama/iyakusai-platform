import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BOOKS_LIMITS, CLAIM_ID, overAtOnce, tokyoDate } from '../../../shared/books.js';
import {
  CLAIMS_REFUND_FEATURE,
  EMPTY_REFUND_FIELDS,
  hasRefundAccount,
  hasRefundCodes,
  refundLine,
  transferFileLine,
  validateRefundAccount,
  type RefundAccountFields,
  type RefundAccountForResponse,
  type RefundAccountResponse,
  type RefundSetBy,
  type RefundSummary,
} from '../../../shared/books-claims.js';
import { DomainError, notFound, type User } from '../../domain/types.js';
import { attachmentDisposition } from '../../http/content-disposition.js';
import { HttpError } from '../../http/http-error.js';
import type { BooksRouteContext } from '../context.js';
import { encodeShiftJis } from '../yayoi.js';
import { claimantChoices } from './on-behalf.js';
import { RefundCipher } from './refund-cipher.js';
import { refundAccountsStore, type RefundAccountRow } from './refund-store.js';
import { claimNumber, claimsStore, type ClaimRow } from './store.js';

// 立替精算の返金先と総合振込 (2026-12-03, 担当 A), switched on one by one (CLAIMS_REFUND_FEATURE, off by default: 404).
// - Every member keeps their own account (GET/PUT /api/books/refund-account): transfer to an account, or cash.
// - A claim's screens show the claimant's account to the claimant and to 会計の確定; 会計を見る sees whether there is
//   one and the way of taking the money (refundSummaries, used by claims/routes.ts).
// - 会計の確定 makes GMO あおぞらネット銀行's bulk transfer file (総合振込) for chosen claims waiting to be paid back,
//   one line a member. Making the file changes nothing: the claims are marked paid back after the transfer.
// Without books-refund.json (no key) the part answers 503 for saving and for the file, and says so on the screen.
// Accounts never go to the history, the logs, the spreadsheet or a demo.
// 会計課が代わりに登録 (2026-12-20, 記帳テスト K2: a member who cannot or does not enter it left the accounting
// stuck): 会計の確定 saves another member's account (GET/PUT /api/books/refund-accounts/:memberId), for any member of
// the committee (2026-12-31; only for one with a claim before), and for one who left but has a claim. Who saved it is
// kept and shown to the member ("違っていたら直してください"). As with 代わりに登録 of a
// claim (the chair's decision (a)), whoever saved a member's account pays that member back no more — 返金済みにする,
// the transfer file, 明細の照合 — until the member saves it themselves (refund-store.ts keeps who).
// コード未入力 (2026-12-20): an account without its bank or branch code is kept (the names given); the transfer file
// leaves such a member out, by name, until the codes are entered.

const UNAVAILABLE = '今は返金先を扱えません。システム課に連絡してください。';
const NOT_FOR_SELF = 'ご自身の返金先は、立替精算の［返金先］から登録してください。';
/** Said after the claims refused for 代わりに登録 of the account (the same rule as not-self.ts, in its words). */
export const NOT_PROXY_PAYMENT = '返金はほかの「会計の確定」の権限がある人に頼んでください（本人が返金先を登録し直すと、この制限はなくなります）。';

/** The cipher of the accounts, or null when the server has no key (books-refund.json). */
export function refundCipherOf(ctx: BooksRouteContext): RefundCipher | null {
  const key = ctx.deps.refundKey ?? null;
  return key ? new RefundCipher(key) : null;
}

/** Who saved a member's account for them, when it was not the member (the last save). */
function setByOf(ctx: BooksRouteContext, row: RefundAccountRow): RefundSetBy | null {
  return row.updated_by !== row.user_id ? { name: ctx.nameOf(row.updated_by), at: row.updated_at } : null;
}

/** What a claim's screens show of a claimant's account to this viewer. */
export function refundSummary(ctx: BooksRouteContext, cipher: RefundCipher | null, claimantId: string, viewer: User): RefundSummary {
  const store = refundAccountsStore(ctx.store);
  const saved = store.row(claimantId);
  if (!saved) return { method: null, registered: false, unreadable: false, line: null, codesMissing: false, setBy: null, setByYou: false };
  // Without the key nothing opens: the way of taking the money is still known (it is kept in clear).
  const fields = cipher ? (store.opened(claimantId, cipher)?.fields ?? null) : null;
  const line = fields ? refundLine(fields) : null;
  const seesLine = claimantId === viewer.id || ctx.can(viewer, 'accounting.confirm');
  return {
    method: saved.method,
    registered: line !== null,
    unreadable: fields === null,
    line: seesLine ? line : null,
    codesMissing: fields !== null && hasRefundAccount(fields) && !hasRefundCodes(fields),
    setBy: setByOf(ctx, saved),
    setByYou: store.proxiesOf(claimantId).includes(viewer.id),
  };
}

export function refundSummaries(ctx: BooksRouteContext, claimantIds: Iterable<string>, viewer: User): Record<string, RefundSummary> {
  const cipher = refundCipherOf(ctx);
  return Object.fromEntries([...new Set(claimantIds)].map((id) => [id, refundSummary(ctx, cipher, id, viewer)]));
}

/**
 * Refuses (403) paying back the claims of members whose account the person asking saved for them (代わりに登録), while
 * the part is switched on: 返金済みにする (claims/routes.ts) and 明細の照合 (statements/settle-routes.ts).
 */
export function requireNotRefundProxy(ctx: BooksRouteContext, user: User, rows: readonly (ClaimRow | null | undefined)[]): void {
  if (!ctx.featureOn(CLAIMS_REFUND_FEATURE)) return;
  const store = refundAccountsStore(ctx.store);
  const hit = rows.filter((c): c is ClaimRow => !!c && store.proxiesOf(c.claimant_id).includes(user.id));
  if (hit.length === 0) return;
  const names = [...new Set(hit.map((c) => `${c.claimant_name}さん`))].join('・');
  throw new DomainError('forbidden', `${hit.map((c) => claimNumber(c.fiscal_year, c.seq)).join('・')} は、あなたが返金先を代わりに登録した人（${names}）の申請です。${NOT_PROXY_PAYMENT}`);
}

export function registerClaimRefundRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;
  ctx.addHistoryText((h) => {
    if (h.action !== 'refund_account_set' && h.action !== 'refund_account_changed') return null;
    const how = h.detail?.method === 'cash' ? '現金' : '振込';
    const done = h.detail?.forMember === true ? (h.action === 'refund_account_set' ? '代わりに登録しました' : '代わりに変更しました') : h.action === 'refund_account_set' ? '登録しました' : '変えました';
    return `返金先を${done}（${how}）`;
  });

  const cipherOrUnavailable = (): RefundCipher => {
    const cipher = refundCipherOf(ctx);
    if (!cipher) throw new HttpError(503, { error: 'refund_unavailable', message: UNAVAILABLE });
    return cipher;
  };

  /** A member's account as GET answers it (the member's own, or another member's for 会計の確定). */
  const accountOf = (userId: string): RefundAccountResponse => {
    const store = refundAccountsStore(ctx.store);
    const cipher = refundCipherOf(ctx);
    const row = store.row(userId);
    const setBy = row ? setByOf(ctx, row) : null;
    const by = setBy ? { setBy } : {};
    if (!cipher) return { account: null, available: false, unreadable: row !== null, version: row?.version ?? 0, ...by };
    const r = store.opened(userId, cipher);
    if (!r) return { account: null, available: true, unreadable: false, version: 0 };
    if (!r.fields) return { account: null, available: true, unreadable: true, version: r.version, ...by };
    return { account: { method: r.method, ...r.fields, version: r.version, updatedAt: r.updatedAt }, available: true, unreadable: false, version: r.version, ...by };
  };

  const saveBody = z.strictObject({ expectedVersion: z.number().int().min(0), account: z.unknown() });
  /** Saves a member's account (actor: the member, or 会計の確定 for them). */
  const save = (userId: string, raw: unknown, actor: string): RefundAccountResponse => {
    const body = deps.parse(saveBody, raw);
    const cipher = cipherOrUnavailable();
    const input = ctx.checked(() => validateRefundAccount(body.account));
    const { method, ...fields } = input;
    ctx.checked(() => refundAccountsStore(ctx.store).set(userId, body.expectedVersion, method, method === 'cash' && !hasRefundAccount(fields) ? EMPTY_REFUND_FIELDS : fields, cipher, actor, deps.clock()));
    return accountOf(userId);
  };

  app.get('/api/books/refund-account', async (request): Promise<RefundAccountResponse> => {
    const user = ctx.member(request);
    ctx.requireFeature(CLAIMS_REFUND_FEATURE);
    return accountOf(user.id);
  });

  app.put('/api/books/refund-account', async (request): Promise<RefundAccountResponse> => {
    const user = ctx.member(request);
    ctx.requireFeature(CLAIMS_REFUND_FEATURE);
    return save(user.id, request.body, user.id);
  });

  // ---- 代わりに登録 (会計の確定): another member's account

  const memberParams = z.strictObject({ memberId: z.string().min(1).max(128) });
  const memberFor = (request: FastifyRequest, user: User): { id: string; name: string } => {
    const { memberId } = deps.parse(memberParams, request.params);
    if (memberId === user.id) throw new DomainError('forbidden', NOT_FOR_SELF);
    const person = deps.people.lookup(memberId);
    if (!person || !(claimantChoices(ctx, user).some((m) => m.id === memberId) || claimsStore(ctx.store).allClaims().some((c) => c.claimant_id === memberId))) throw notFound();
    return { id: memberId, name: person.displayName };
  };

  app.get('/api/books/refund-accounts/:memberId', async (request): Promise<RefundAccountForResponse> => {
    const user = ctx.editor(request);
    ctx.requireFeature(CLAIMS_REFUND_FEATURE);
    const member = memberFor(request, user);
    return { ...accountOf(member.id), member };
  });

  app.put('/api/books/refund-accounts/:memberId', async (request): Promise<RefundAccountForResponse> => {
    const user = ctx.editor(request);
    ctx.requireFeature(CLAIMS_REFUND_FEATURE);
    const member = memberFor(request, user);
    return { ...save(member.id, request.body, user.id), member };
  });

  /**
   * GMO あおぞらネット銀行's bulk transfer file (総合振込, CSV 当社所定: Shift_JIS, no header, one line a transfer) for
   * claims waiting to be paid back, one line a member (their claims added up). Every claim must be waiting (返金待ち),
   * not the caller's own nor of a member whose account the caller saved for them, and its member must take the money
   * by transfer to an account the key opens, with both codes; otherwise nothing is made, and the reason names the
   * claims (the screen leaves such members out of the file and names them beside it). Making the file changes nothing;
   * new clients send a POST because the claims chosen may be more than an address can carry.
   */
  const transferClaims = z.array(z.string().regex(CLAIM_ID)).min(1);
  const transferBody = z.strictObject({ claims: transferClaims });
  const transferQuery = z.strictObject({
    claims: z.string().max(2000).transform((ids) => ids.split(',').filter(Boolean)).pipe(transferClaims),
  });
  const transferFile = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = ctx.editor(request);
    ctx.requireFeature(CLAIMS_REFUND_FEATURE);
    const selected = request.method === 'POST'
      ? deps.parse(transferBody, request.body)
      : deps.parse(transferQuery, request.query);
    const ids = [...new Set(selected.claims)];
    if (ids.length > BOOKS_LIMITS.settleMax) throw new DomainError('validation', overAtOnce('振込のファイルに入れられる', BOOKS_LIMITS.settleMax, ids.length));
    const cipher = cipherOrUnavailable();
    const claims = claimsStore(ctx.store);
    const accounts = refundAccountsStore(ctx.store);
    const problems: string[] = [];
    const byMember = new Map<string, { fields: RefundAccountFields; amountYen: number }>();
    for (const id of ids) {
      const c = claims.claim(id);
      if (!c) throw notFound();
      const number = claimNumber(c.fiscal_year, c.seq);
      // One's own claim is paid back by another member (not-self.ts), whatever its state.
      if (c.claimant_id === user.id) {
        problems.push(`${number}（ご自身の申請）`);
        continue;
      }
      if (c.state !== 'approved') {
        problems.push(`${number}（返金待ちではない）`);
        continue;
      }
      const a = accounts.opened(c.claimant_id, cipher);
      if (!a || a.method !== 'transfer' || !a.fields || !hasRefundAccount(a.fields)) {
        const why = !a ? '返金先が未登録' : a.method === 'cash' ? '現金で受け取る' : a.fields === null ? '返金先を読めない。登録し直しが要る' : '返金先が未登録';
        problems.push(`${number}（${c.claimant_name}さんは${why}）`);
        continue;
      }
      if (!hasRefundCodes(a.fields)) {
        problems.push(`${number}（${c.claimant_name}さんは金融機関コードか支店コードが未入力）`);
        continue;
      }
      if (accounts.proxiesOf(c.claimant_id).includes(user.id)) {
        problems.push(`${number}（${c.claimant_name}さんの返金先は、あなたが代わりに登録した）`);
        continue;
      }
      const o = byMember.get(c.claimant_id) ?? { fields: a.fields, amountYen: 0 };
      o.amountYen += c.amount_yen;
      byMember.set(c.claimant_id, o);
    }
    if (problems.length > 0) throw new DomainError('validation', `次の申請は振込のファイルに入れられません：${problems.join('、')}`);
    const lines = [...byMember.values()].map(({ fields, amountYen }) => transferFileLine(fields, amountYen));
    const stamp = tokyoDate(deps.now()).replace(/-/g, '');
    reply.header('Content-Type', 'text/csv; charset=shift_jis');
    reply.header('Content-Disposition', attachmentDisposition(`総合振込_立替精算_${stamp}.csv`, `transfer_${stamp}.csv`));
    reply.header('Cache-Control', 'no-store');
    return reply.send(encodeShiftJis(lines.map((l) => `${l}\r\n`).join('')));
  };
  app.get('/api/books/claims/transfer-file', transferFile);
  app.post('/api/books/claims/transfer-file', transferFile);
}
