import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, CLAIM_ID, type ClaimInput, type ClaimView } from '../../../shared/books.js';
import type { ClaimantChoice } from '../../../shared/books-claims.js';
import { FILEBOX_FEATURE, FILEBOX_ID } from '../../../shared/books-filebox.js';
import { departmentsOfLabel, TEMPORARY_STAFF_DEPARTMENT } from '../../../shared/mailbox.js';
import { isTemporaryStaffLoginId } from '../../discord-auth/temporary-staff.js';
import { DomainError, notFound, type User } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { fileboxRefusal } from '../filebox/routes.js';
import { fileboxStore, FileboxRefused } from '../filebox/store.js';
import type { BooksStore } from '../store.js';
import { claimsStore, type ClaimRow } from './store.js';

// 代わりに登録 (2026-12-19, the chair: "receipts handed over without a claim should be booked too"): 会計の確定 records a
// claim for the member who spent, from a file of 証憑 or with photos, when no claim was filed (a receipt handed over on
// paper). The claim then goes the usual way (確認待ち → 承認 → 返金待ち → 返金済み), with these differences:
// - who recorded it is kept (claim_recorders) and shown; that member may not approve it (the chair's decision (a),
//   2026-12-19: someone else with 会計の確定 checks it, as nobody but 会計課 saw the receipt).
// - until it is approved, its member and 会計の確定 both may change it, withdraw it and add or take off its receipts
//   (2026-12-31, claims/routes.ts); taken back, the files of 証憑 on it go back to the box (withdrawClaim).
// - paid back on the spot (2026-12-19): recorded, approved and paid back at once by the recorder, then checked by
//   another member with 会計の確定 (承認する, spot-approve); 月の締め waits for that (month-close/checks.ts).
// - one's own (2026-12-31): recorded from a file of 証憑 like anyone's, it is an ordinary claim of one's own (nobody
//   recorded it for them), approved and paid back by another member. Not on the spot: nobody pays themselves back.
//   The chair (2026-12-19): that later look is called 承認 on the screens, not 確認.
// What is not here (AI's choices, design v1 §6): someone who is not a committee member, a message to the member.

/** Takes a claim back (取り下げ); the files of 証憑 on it go back to the box (未処理) in the same transaction. */
export function withdrawClaim(store: BooksStore, id: string, expectedVersion: number, actor: string, now: string): ClaimRow | null {
  const claims = claimsStore(store);
  const files = fileboxStore(store);
  return store.tx(() => {
    const row = claims.setClaimStateIn(id, expectedVersion, ['submitted', 'rejected'], 'withdrawn', '', actor, now, 'claim_withdrawn');
    if (row) for (const f of files.itemsOn('claim', id)) files.detachIn(f.id, null, actor, now);
    return row;
  });
}

/** The committee members a claim, or an account to pay back to, may be recorded for (not temporary staff, not disabled). */
export function claimantChoices(ctx: BooksRouteContext, asking: User): ClaimantChoice[] {
  const isMember = (u: User) =>
    !u.disabled && !isTemporaryStaffLoginId(u.id) && ctx.deps.discordUserIdOf(u.id) !== null && !departmentsOfLabel(u.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT);
  return ctx.deps.people
    .list()
    .filter(isMember)
    .map((u) => ({ id: u.id, name: u.displayName, departments: departmentsOfLabel(u.roleLabel).filter((d) => d !== TEMPORARY_STAFF_DEPARTMENT), ...(u.id === asking.id ? { self: true } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
}

const token = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const fileboxRef = z.strictObject({ id: z.string().regex(FILEBOX_ID), expectedVersion: z.number().int().min(1) });
const OWN_SPOT = 'ご自身の立替は「その場で返金した」では登録できません。返金はほかの「会計の確定」の権限がある人がします。';

export function registerClaimsOnBehalfRoutes(
  app: FastifyInstance,
  ctx: BooksRouteContext,
  h: {
    claimInput: (raw: unknown) => ClaimInput;
    claimOf: (row: ClaimRow, viewerId: string) => ClaimView;
    /** Approves and pays back a claim inside the caller's transaction (claims/routes.ts, either book). */
    settleOnSpot: (claim: ClaimRow, accountId: string, paidOn: string, moneyAccountId: string, actor: string, now: string) => ClaimRow;
    /** ctx.checked, with the claims' own refusals. */
    checked: <T>(fn: () => T) => T;
  },
): void {
  const { store, deps } = ctx;
  const claims = claimsStore(store);
  const files = fileboxStore(store);

  /** Whom a claim may be recorded for (会計の確定). */
  app.get('/api/books/claims/claimants', async (request) => {
    const user = ctx.editor(request);
    return { claimants: claimantChoices(ctx, user) };
  });

  /**
   * Records a claim for a member (会計の確定). With `filebox`, that file of 証憑 goes on it in the same transaction (the
   * file's version as the screen read it); without, the screen sends photos after it (the claim's receipts route).
   * The same clientToken sent again answers the same claim, its file attached once.
   * With `paidOnTheSpot` (2026-12-19, the chair: "作る"): the cash was handed back when the receipt was handed over, so
   * the claim is approved and paid back at once by the one recording it (the one case one member does both; the 科目 is
   * required then). Another member with 会計の確定 approves it afterwards (POST …/spot-approve), and 月の締め waits for that.
   */
  app.post('/api/books/claims/on-behalf', async (request, reply) => {
    const user = ctx.editor(request);
    const body = deps.parse(
      z.strictObject({
        clientToken: token,
        claimantId: z.string().min(1).max(128),
        claim: z.unknown(),
        filebox: fileboxRef.optional(),
        // まとめて (2026-12-19): several files of 証憑 on the claim, all or none.
        fileboxItems: z
          .array(fileboxRef)
          .min(1)
          .refine((items) => new Set(items.map((i) => i.id)).size === items.length, '同じ証憑が 2 回入っています。')
          .optional(),
        paidOnTheSpot: z
          .strictObject({ paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), moneyAccountId: z.string().regex(ACCOUNT_ID), accountId: z.string().regex(ACCOUNT_ID) })
          .optional(),
      }),
      request.body,
    );
    const own = body.claimantId === user.id;
    if (own && body.paidOnTheSpot) throw new DomainError('forbidden', OWN_SPOT);
    const claimant = claimantChoices(ctx, user).find((c) => c.id === body.claimantId);
    if (!claimant) throw new DomainError('validation', '立て替えた人を選び直してください（委員だけを選べます）。', { field: 'claimantId' });
    const input = h.claimInput(body.claim);
    if (body.filebox && body.fileboxItems) throw new DomainError('validation', '証憑は filebox か fileboxItems のどちらかで送ってください。');
    const fileItems = body.fileboxItems ?? (body.filebox ? [body.filebox] : []);
    if (fileItems.length > 0) ctx.requireFeature(FILEBOX_FEATURE);
    const now = deps.clock();
    const spot = body.paidOnTheSpot ?? null;
    const row = h.checked(() => {
      try {
        return store.tx(() => {
          // The same click sent again: the claim it made, as it is now (paid back already, its file on it).
          const again = claims.claimByToken(body.clientToken);
          if (again) return again;
          const made = claims.createClaimIn(input, ctx.yearOf(input.spentOn), { id: claimant.id, name: claimant.name }, body.clientToken, now, own ? null : user.id);
          if (fileItems.length > 0 && !files.attachManyIn(fileItems, { kind: 'claim', id: made.id }, user.id, now)) throw notFound();
          if (!spot) return made;
          const paid = h.settleOnSpot(made, spot.accountId, spot.paidOn, spot.moneyAccountId, user.id, now);
          claims.markPaidOnSpotIn(made.id);
          store.addHistory('claim', made.id, user.id, now, 'claim_paid_on_spot', { paidOn: spot.paidOn });
          return paid;
        });
      } catch (err) {
        if (err instanceof FileboxRefused) throw fileboxRefusal(err);
        throw err;
      }
    });
    ctx.changed();
    return reply.code(201).send({ claim: h.claimOf(row, user.id) });
  });

  /**
   * 承認する on a claim recorded and paid back on the spot (2026-12-19): another member with 会計の確定 — not the one
   * who recorded it, not its member — approves it afterwards. 月の締め waits for it.
   */
  app.post('/api/books/claims/:claimId/spot-approve', async (request) => {
    const user = ctx.editor(request);
    const { claimId } = deps.parse(z.strictObject({ claimId: z.string().regex(CLAIM_ID) }), request.params);
    const rec = claims.recordOf(claimId);
    const claim = claims.claim(claimId);
    if (!claim) throw notFound();
    if (!rec || !rec.paid_on_spot) throw new DomainError('conflict', 'この立替は、その場で返金した立替ではありません。');
    if (rec.recorded_by === user.id) throw new DomainError('forbidden', 'ご自身が登録して返金した立替は承認できません。ほかの「会計の確定」の権限がある人に頼んでください。');
    if (claim.claimant_id === user.id) throw new DomainError('forbidden', 'ご自身の立替は承認できません。ほかの「会計の確定」の権限がある人に頼んでください。');
    const row = claims.checkSpot(claimId, user.id, deps.clock());
    if (!row) throw notFound();
    ctx.changed();
    return { claim: h.claimOf(row, user.id) };
  });
}
