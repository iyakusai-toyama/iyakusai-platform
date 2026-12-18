import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ClaimInput, ClaimView } from '../../../shared/books.js';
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
//   2026-12-19: someone else with 会計の確定 checks it, as nobody but 会計課 saw the receipt). Its own member may not
//   record it either (it would be their own claim approved by nobody else's eyes but the approver's).
// - its member sees it among their own claims but does not change or withdraw it; 会計の確定 withdraws it, and the
//   files of 証憑 on it go back to the box (as for any claim taken back: withdrawClaim).
// - a claim is not edited after it was recorded: withdraw it and record it again (the form fills itself from the file).
// What is not here (AI's choices, design v1 §6): a claim recorded and paid back at once (cash handed over on the spot),
// someone who is not a committee member, a message to the member.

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

/** The committee members a claim may be recorded for (not temporary staff, not disabled), the person asking left out. */
export function claimantChoices(ctx: BooksRouteContext, asking: User): ClaimantChoice[] {
  const isMember = (u: User) =>
    !u.disabled && !isTemporaryStaffLoginId(u.id) && ctx.deps.discordUserIdOf(u.id) !== null && !departmentsOfLabel(u.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT);
  return ctx.deps.people
    .list()
    .filter((u) => u.id !== asking.id && isMember(u))
    .map((u) => ({ id: u.id, name: u.displayName, departments: departmentsOfLabel(u.roleLabel).filter((d) => d !== TEMPORARY_STAFF_DEPARTMENT) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
}

const token = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const OWN = 'ご自身の立替は、代わりに登録できません。「立替精算を申請する」から申請してください（承認はほかの人がします）。';

export function registerClaimsOnBehalfRoutes(
  app: FastifyInstance,
  ctx: BooksRouteContext,
  h: { claimInput: (raw: unknown) => ClaimInput; claimOf: (row: ClaimRow, viewerId: string) => ClaimView },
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
   */
  app.post('/api/books/claims/on-behalf', async (request, reply) => {
    const user = ctx.editor(request);
    const body = deps.parse(
      z.strictObject({
        clientToken: token,
        claimantId: z.string().min(1).max(128),
        claim: z.unknown(),
        filebox: z.strictObject({ id: z.string().regex(FILEBOX_ID), expectedVersion: z.number().int().min(1) }).optional(),
      }),
      request.body,
    );
    if (body.claimantId === user.id) throw new DomainError('forbidden', OWN);
    const claimant = claimantChoices(ctx, user).find((c) => c.id === body.claimantId);
    if (!claimant) throw new DomainError('validation', '立て替えた人を選び直してください（委員だけを選べます）。', { field: 'claimantId' });
    const input = h.claimInput(body.claim);
    if (body.filebox) ctx.requireFeature(FILEBOX_FEATURE);
    const now = deps.clock();
    const row = ctx.checked(() => {
      try {
        return store.tx(() => {
          const made = claims.createClaimIn(input, ctx.yearOf(input.spentOn), { id: claimant.id, name: claimant.name }, body.clientToken, now, user.id);
          if (body.filebox && !files.attachIn(body.filebox.id, body.filebox.expectedVersion, { kind: 'claim', id: made.id }, user.id, now)) throw notFound();
          return made;
        });
      } catch (err) {
        if (err instanceof FileboxRefused) throw fileboxRefusal(err.reason);
        throw err;
      }
    });
    ctx.changed();
    return reply.code(201).send({ claim: h.claimOf(row, user.id) });
  });
}
