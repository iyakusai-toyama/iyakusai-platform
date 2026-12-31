import { randomBytes } from 'node:crypto';
import { constants, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { ACCOUNT_ID, CLAIM_ID } from '../../shared/books.js';
import { ITEM_ID, TX_ID, TX_KINDS } from '../../shared/books-ledger.js';
import { STATEMENT_LINE_ID } from '../../shared/books-statements.js';
import { MONTH } from '../../shared/books-month-close.js';
import { ACCOUNTING_PERMISSIONS } from '../../shared/payments.js';
import { MAIL_GRANTS, PROPOSALS_MAX, PROPOSAL_HOURS, PROPOSAL_ID, PROPOSAL_KINDS, PROPOSAL_OUTCOMES, type McpProposalBody, type McpProposalOutcome, type McpProposalView } from '../../shared/mcpProposals.js';
import { DomainError } from '../domain/types.js';
import { writeFileDurable } from '../durable-file.js';
import { RENTAL_PERMISSIONS } from '../rental/store.js';
import { movedOn, type VersionOf } from './proposal-targets.js';

// AI からの確認待ち (2027-01-01, ../../shared/mcpProposals.ts): mcp-proposals.json beside the account file. What an
// assistant prepared for its member, until the member presses, puts it away, or PROPOSAL_HOURS pass. Nothing here does
// what a proposal says: the press is the member's browser's own request, and this file then only notes how it ended.
//
// The text of a notice waits in the file for a day at most: what was settled or ran out keeps its ID, kind and end
// alone (for the assistant to ask how it went), and leaves the file with the next write after another day.

export const MCP_PROPOSALS_FILE = 'mcp-proposals.json';
const HOURS_MS = PROPOSAL_HOURS * 3_600_000;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const date = day.nullable();
const accountRef = z.string().regex(ACCOUNT_ID).nullable();
const approval = { approvalId: z.string().regex(/^ar_[0-9a-f]{16}$/), expectedVersion: z.number().int().min(1), comment: z.string().max(10_000) };
const claim = { claimId: z.string().regex(CLAIM_ID), expectedVersion: z.number().int().min(1) };
const invoiceRef = { invoiceId: z.string().regex(/^iv_[0-9a-f]{16}$/), expectedVersion: z.number().int().min(1) };
const invoice = z.strictObject({ orgId: z.string().regex(/^og_[0-9a-f]{16}$/), number: z.string(), amountYen: z.number().int().min(1), issuedOn: date, dueOn: date, payerKana: z.string(), memo: z.string() });
const line = z.strictObject({ lineId: z.string().regex(STATEMENT_LINE_ID), expectedVersion: z.number().int().min(1), accountId: z.string().regex(ACCOUNT_ID), date: day });
const depositId = z.string().regex(/^dp_[0-9a-f]{16}$/);
const userId = z.string().regex(/^[a-z0-9-]{1,40}$/);
const revision = z.number().int().min(0);
const holder = z.union([z.strictObject({ userId }), z.strictObject({ department: z.string().min(1).max(80) })]);
const numberOrFile = z.number().int().min(0).nullable();
const setting = z.discriminatedUnion('item', [
  z.strictObject({ item: z.literal('lineMonthlyLimit'), value: numberOrFile }),
  z.strictObject({ item: z.literal('minutesAudioRetentionDays'), value: numberOrFile }),
  z.strictObject({ item: z.literal('lineGroupSending'), stopped: z.boolean() }),
  z.strictObject({ item: z.literal('restrictedSenderDomains'), domain: z.string().min(1), add: z.boolean() }),
]);
const mailGrant = { holder, mailboxId: z.string().min(1).max(80), permission: z.enum(MAIL_GRANTS), on: z.boolean() };
const permission = z.discriminatedUnion('part', [
  z.strictObject({ part: z.literal('books'), holder, permission: z.enum(ACCOUNTING_PERMISSIONS), on: z.boolean(), expectedRevision: revision }),
  z.strictObject({ part: z.literal('mail'), ...mailGrant }),
  z.strictObject({ part: z.literal('line'), ...mailGrant }),
  z.strictObject({ part: z.literal('items'), userId, permissions: z.array(z.enum(RENTAL_PERMISSIONS)), expectedRevision: revision }),
]);
const bodySchema: z.ZodType<McpProposalBody> = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('board_post'), notice: z.strictObject({ title: z.string().min(1), body: z.string(), important: z.boolean(), departments: z.array(z.string()), startsOn: date, endsOn: date }) }),
  z.strictObject({ kind: z.literal('mail_approve'), ...approval, sendAt: z.string().nullable() }),
  z.strictObject({ kind: z.literal('mail_return'), ...approval }),
  z.strictObject({ kind: z.literal('claim_approve'), ...claim, accountId: z.string().regex(ACCOUNT_ID) }),
  z.strictObject({ kind: z.literal('claim_reject'), ...claim, note: z.string().min(1) }),
  z.strictObject({ kind: z.literal('claims_pay'), claims: z.array(z.strictObject({ id: claim.claimId, expectedVersion: claim.expectedVersion })).min(1), paidOn: day, moneyAccountId: z.string().regex(ACCOUNT_ID) }),
  z.strictObject({ kind: z.literal('claim_unapprove'), ...claim, note: z.string().min(1) }),
  z.strictObject({ kind: z.literal('claim_unpay'), ...claim, note: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('tx_update'),
    txId: z.string().regex(TX_ID),
    expectedVersion: z.number().int().min(1),
    tx: z.strictObject({ kind: z.enum(TX_KINDS), date: day, accrualDate: day, amountYen: z.number().int().min(1), accountId: accountRef, toAccountId: accountRef, categoryId: accountRef, toCategoryId: accountRef, counterparty: z.string(), memo: z.string(), department: z.string() }),
    reason: z.string().min(1),
  }),
  z.strictObject({ kind: z.literal('tx_void'), txId: z.string().regex(TX_ID), expectedVersion: z.number().int().min(1), reason: z.string().min(1) }),
  z.strictObject({ kind: z.literal('month_close'), month: z.string().regex(MONTH), expected: date }),
  z.strictObject({ kind: z.literal('month_reopen'), month: z.string().regex(MONTH), expected: day, reason: z.string().min(1) }),
  z.strictObject({ kind: z.literal('invoice_create'), invoice, another: z.boolean() }),
  z.strictObject({ kind: z.literal('invoice_update'), ...invoiceRef, invoice }),
  z.strictObject({ kind: z.literal('invoice_void'), ...invoiceRef, note: z.string().min(1) }),
  z.strictObject({ kind: z.literal('invoice_restore'), ...invoiceRef }),
  z.strictObject({ kind: z.literal('invoice_unreceive'), ...invoiceRef, depositId, voidBooked: z.boolean(), reason: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('line_invoice'),
    line,
    invoiceId: invoiceRef.invoiceId,
    invoiceVersion: z.number().int().min(1),
    categoryId: z.string().regex(ACCOUNT_ID),
    short: z.discriminatedUnion('as', [z.strictObject({ as: z.literal('partial') }), z.strictObject({ as: z.literal('accepted'), note: z.string(), fee: z.boolean() })]).nullable(),
  }),
  z.strictObject({ kind: z.literal('line_claims'), line, claims: z.array(z.strictObject({ id: claim.claimId, expectedVersion: claim.expectedVersion })).min(1) }),
  z.strictObject({ kind: z.literal('line_item'), line, itemId: z.string().regex(ITEM_ID), itemVersion: z.number().int().min(1) }),
  z.strictObject({ kind: z.literal('line_planned'), line, txId: z.string().regex(TX_ID), txVersion: z.number().int().min(1) }),
  z.strictObject({ kind: z.literal('line_deposit'), line, depositId, categoryId: z.string().regex(ACCOUNT_ID), fee: z.boolean() }),
  z.strictObject({ kind: z.literal('line_unlink'), line, reason: z.string().min(1) }),
  z.strictObject({ kind: z.literal('org_assignment'), userId, unitIds: z.array(z.string().min(1)), positionIds: z.array(z.string().min(1)), expectedVersion: revision }),
  z.strictObject({ kind: z.literal('feature_setting'), change: setting, expectedVersion: revision }),
  z.strictObject({ kind: z.literal('permission_change'), change: permission }),
]);
const storedSchema = z.object({
  id: z.string().regex(PROPOSAL_ID),
  discordUserId: z.string().min(1),
  kind: z.enum(PROPOSAL_KINDS),
  body: bodySchema.nullable(),
  clientName: z.string(),
  createdAt: z.number(),
  endedAt: z.number().nullable(),
  outcome: z.enum(PROPOSAL_OUTCOMES).nullable(),
});
type Stored = z.infer<typeof storedSchema>;

/** `changed`: what it acts on was done or changed since, on the screen or by another assistant (proposal-targets.ts). */
export type McpProposalState = 'waiting' | 'changed' | 'expired' | McpProposalOutcome;

const iso = (ms: number) => new Date(ms).toISOString();

export class McpProposals {
  private items: Stored[] = [];
  /** Why the file could not be read (then nothing of it is used, and it is kept beside at the first write); else null. */
  readonly unreadable: string | null = null;
  private readonly now: () => number;
  /** Set by the routes, which know the stores of what a proposal acts on. */
  versionOf: VersionOf = () => undefined;

  constructor(
    private readonly file: string | null,
    o: { now?: () => number } = {},
  ) {
    this.now = o.now ?? Date.now;
    if (!file || !existsSync(file)) return;
    try {
      this.items = z.object({ version: z.literal(1), proposals: z.array(storedSchema) }).parse(JSON.parse(readFileSync(file, 'utf8'))).proposals;
    } catch (err) {
      this.unreadable = err instanceof Error ? err.name : 'error';
    }
  }

  static besideAccounts(accountsFile: string, o: { now?: () => number } = {}): McpProposals {
    return new McpProposals(join(dirname(accountsFile), MCP_PROPOSALS_FILE), o);
  }

  static memory(o: { now?: () => number } = {}): McpProposals {
    return new McpProposals(null, o);
  }

  /** Neither settled nor run out. */
  private open(p: Stored): boolean {
    return p.outcome === null && this.now() < p.createdAt + HOURS_MS;
  }

  private stateOf(p: Stored): McpProposalState {
    if (!this.open(p)) return p.outcome ?? 'expired';
    return p.body && movedOn(p.body, this.versionOf) ? 'changed' : 'waiting';
  }

  private save(next: Stored[]): void {
    const now = this.now();
    // What ended a day ago goes; what ended keeps no text.
    const kept = next.filter((p) => (p.endedAt ?? p.createdAt + HOURS_MS) + HOURS_MS > now).map((p) => (this.open(p) ? p : { ...p, body: null }));
    if (this.file) {
      if (this.unreadable && existsSync(this.file)) {
        const aside = `${this.file}.unreadable`;
        if (!existsSync(aside)) copyFileSync(this.file, aside, constants.COPYFILE_EXCL);
      }
      writeFileDurable(this.file, `${JSON.stringify({ version: 1, proposals: kept }, null, 2)}\n`);
    }
    this.items = kept;
  }

  private view(p: Stored & { body: McpProposalBody }): McpProposalView {
    return { id: p.id, body: p.body, clientName: p.clientName, createdAt: iso(p.createdAt), expiresAt: iso(p.createdAt + HOURS_MS) };
  }

  /** The member's own that wait, oldest first. */
  waiting(discordUserId: string): McpProposalView[] {
    return this.items.flatMap((p) => (p.discordUserId === discordUserId && p.body && this.stateOf(p) === 'waiting' ? [this.view({ ...p, body: p.body })] : []));
  }

  /** Every one of the member's of the last two days, newest first, with how it stands: no text. */
  states(discordUserId: string): { id: string; kind: Stored['kind']; state: McpProposalState; createdAt: string; endedAt: string | null }[] {
    return this.items
      .filter((p) => p.discordUserId === discordUserId)
      .map((p) => ({ id: p.id, kind: p.kind, state: this.stateOf(p), createdAt: iso(p.createdAt), endedAt: p.endedAt === null ? null : iso(p.endedAt) }))
      .reverse();
  }

  /** Puts one before the member. The same thing asked again while it waits is the same one. */
  add(discordUserId: string, body: McpProposalBody, clientName: string): McpProposalView {
    const parsed = bodySchema.parse(body);
    const same = this.waiting(discordUserId).find((p) => JSON.stringify(p.body) === JSON.stringify(parsed));
    if (same) return same;
    if (this.waiting(discordUserId).length >= PROPOSALS_MAX) throw new DomainError('conflict', `確認待ちが ${PROPOSALS_MAX} 件たまっています。委員がアプリのホームで確かめてから、もう一度頼んでください。`);
    const p = { id: `mp_${randomBytes(16).toString('hex')}`, discordUserId, kind: parsed.kind, body: parsed, clientName, createdAt: this.now(), endedAt: null, outcome: null };
    this.save([...this.items, p]);
    return this.view(p);
  }

  /**
   * The member pressed it (and the route accepted), or put it away. False: not theirs, or it ended before. The press
   * itself moved its target on, so one that is `changed` by now is settled like one that waits.
   */
  settle(discordUserId: string, id: string, outcome: McpProposalOutcome): boolean {
    return this.settleAll(discordUserId, [id], outcome) === 1;
  }

  /** Several at once, written once. How many of them were the member's and still open. */
  settleAll(discordUserId: string, ids: readonly string[], outcome: McpProposalOutcome): number {
    const asked = new Set(ids);
    const found = new Set(this.items.filter((p) => asked.has(p.id) && p.discordUserId === discordUserId && this.open(p)));
    if (found.size > 0) this.save(this.items.map((p) => (found.has(p) ? { ...p, body: null, outcome, endedAt: this.now() } : p)));
    return found.size;
  }
}
