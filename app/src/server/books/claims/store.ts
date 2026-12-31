import { accountTitle, BOOKS_LIMITS, yen, type ClaimInput, type ClaimState } from '../../../shared/books.js';
import type { Item, ItemInput, LineRef, Tx } from '../../../shared/books-ledger.js';
import { LedgerStore, openItem, settleItems, voidItem, voidTx } from '../ledger/index.js';
import { BooksRefused, newId, type BooksStore, type NewJournal } from '../store.js';

// Reimbursement claims (立替精算) in books.sqlite3, moved here from store.ts unchanged (2026-12-03, P0a): the same
// table, the same SQL, the same history and refusals. They share the book's file and transactions (BooksStore.tx), so
// an approval and its journal still go in together. The table itself is created when the books open (schema.ts).
// - The single-entry book (版 '2', 2026-12-04, A-2): an approval puts the claim on the list of 未払 (an item of owner
//   'claim' whose record is the claim's id; no transaction), a payment back makes one 支出 from it (its 発生日 the day
//   spent, its day the day paid back), and taking either back withdraws that item or transaction with its reason. The
//   claim's own row changes as in version '1', in the same SQLite transaction. A claim approved or paid back before the
//   switch is moved by the switch itself (A-3, switch-step.ts: the same item, and its payment back as the same 支出),
//   so it goes on in version '2' like any other; one without an item still refuses to change (ClaimNotMoved).

export interface ClaimRow {
  id: string;
  seq: number;
  client_token: string | null;
  fiscal_year: number;
  claimant_id: string;
  claimant_name: string;
  spent_on: string;
  amount_yen: number;
  payee: string;
  purpose: string;
  department: string;
  account_id: string | null;
  preapproval: string;
  state: ClaimState;
  note: string;
  accrual_journal_id: string | null;
  payment_journal_id: string | null;
  approved_at: string | null;
  approved_by: string | null;
  paid_on: string | null;
  paid_from: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  updated_by: string;
}

const claimRow = (raw: unknown): ClaimRow => {
  const r = raw as Record<string, unknown>;
  for (const k of ['seq', 'fiscal_year', 'amount_yen', 'version']) if (r[k] !== null && r[k] !== undefined) r[k] = Number(r[k]);
  return r as unknown as ClaimRow;
};

/** A claim recorded for its member (claim_recorders, 2026-12-19). */
export interface ClaimRecordRow {
  claim_id: string;
  recorded_by: string;
  recorded_at: string;
  /** Recorded and paid back at once by the recorder (cash handed over on the spot): checked afterwards by another. */
  paid_on_spot: boolean;
  checked_by: string | null;
  checked_at: string | null;
}

const recordRow = (r: Record<string, unknown>): ClaimRecordRow => ({
  claim_id: String(r.claim_id),
  recorded_by: String(r.recorded_by),
  recorded_at: String(r.recorded_at),
  paid_on_spot: Number(r.paid_on_spot ?? 0) === 1,
  checked_by: r.checked_by === null || r.checked_by === undefined ? null : String(r.checked_by),
  checked_at: r.checked_at === null || r.checked_at === undefined ? null : String(r.checked_at),
});

export const claimNumber = (year: number, seq: number) => `TK-${year}-${String(seq).padStart(3, '0')}`;

/**
 * A claim's 摘要 in the books: its number, use and payee, and the member (the same words as the journal of version '1').
 * Never cut: what a claim's own fields may hold (BOOKS_LIMITS.purpose, counterparty) fits in a memo with room to spare.
 */
export const claimMemo = (c: Pick<ClaimRow, 'fiscal_year' | 'seq' | 'purpose' | 'payee' | 'claimant_name'>) =>
  `立替精算 ${claimNumber(c.fiscal_year, c.seq)} ${c.purpose}${c.payee ? `（${c.payee}）` : ''} ${c.claimant_name}`;

/** What a change of a claim changed, for its history: each field by the form's name, as it was and as it is. */
export interface ClaimChange {
  label: string;
  from: string;
  to: string;
}
export function claimChanges(before: ClaimRow, input: ClaimInput, titleOf: (accountId: string | null) => string): ClaimChange[] {
  const fields: ClaimChange[] = [
    { label: '金額', from: yen(before.amount_yen), to: yen(input.amountYen) },
    { label: '払った日', from: before.spent_on, to: input.spentOn },
    { label: '払った先', from: before.payee, to: input.payee },
    { label: '何を、何のために', from: before.purpose, to: input.purpose },
    { label: '部局', from: before.department, to: input.department },
    { label: '科目', from: titleOf(before.account_id), to: titleOf(input.accountId) },
    { label: '事前の承認', from: before.preapproval, to: input.preapproval },
  ];
  return fields.filter((f) => f.from !== f.to);
}

/** The record a claim's payment back is made from in the single-entry book (one live transaction per claim). */
export const claimPaymentRef = (claimId: string) => `${claimId}:payment`;

/**
 * A claim on the list of 未払 (its item): what an approval in the single-entry book writes (A-2), and what the switch
 * writes for a claim approved before it (A-3, switch-step.ts). 発生日 is the day spent, the 科目 the one approved.
 */
export const claimItemInput = (c: ClaimRow, accountId: string): ItemInput => ({
  kind: 'payable',
  owner: 'claim',
  ownerRef: c.id,
  accrualDate: c.spent_on,
  dueDate: null,
  amountYen: c.amount_yen,
  categoryId: accountId,
  counterparty: c.claimant_name.slice(0, BOOKS_LIMITS.counterparty),
  memo: claimMemo(c),
  department: c.department.slice(0, BOOKS_LIMITS.department),
});

/**
 * A claim approved or paid back in version '1' with no item in the single-entry book. The switch moves every such
 * claim (A-3), so this is left only for a book set to '2' without the switch (a test, a hand-made file).
 */
export class ClaimNotMoved extends Error {
  constructor() {
    super('claim_not_moved');
  }
}

/** A claim recorded afterwards from the books (過去分・claims/import.ts): the journals it stands for, by number. */
export interface ClaimImportRow {
  claim_id: string;
  /** The spending already in the books (費用／立替金), e.g. J-000123. */
  accrual_ref: string;
  /** The payment back already in the books (立替金／口座). */
  payment_ref: string;
  batch: string;
  imported_at: string;
  imported_by: string;
}

/**
 * A claim recorded afterwards from the books cannot be taken back here: its journals are the books' own (弥生から・
 * 手入力), and they are put right in the books (記帳), not through the claim.
 */
export class ClaimImported extends Error {
  constructor() {
    super('claim_imported');
  }
}

export class ClaimsStore {
  constructor(readonly books: BooksStore) {}

  private get db() {
    return this.books.db;
  }

  /** The record of a claim recorded afterwards from the books, or null (filed in the app). */
  importOf(id: string): ClaimImportRow | null {
    const raw = this.db.prepare('SELECT * FROM claim_imports WHERE claim_id=?').get(id);
    return raw ? (raw as unknown as ClaimImportRow) : null;
  }

  /** The claims recorded afterwards from the books, by claim id (all of them when no ids are given). */
  importsOf(ids?: string[]): Map<string, ClaimImportRow> {
    const out = new Map<string, ClaimImportRow>();
    if (ids && ids.length === 0) return out;
    const wanted = ids ? new Set(ids) : null;
    for (const raw of this.db.prepare('SELECT * FROM claim_imports ORDER BY accrual_ref').all()) {
      const r = raw as unknown as ClaimImportRow;
      if (!wanted || wanted.has(r.claim_id)) out.set(r.claim_id, r);
    }
    return out;
  }

  private notImported(id: string): void {
    if (this.importOf(id)) throw new ClaimImported();
  }

  claim(id: string): ClaimRow | null {
    const raw = this.db.prepare('SELECT * FROM claims WHERE id=?').get(id);
    return raw ? claimRow(raw) : null;
  }

  claimByToken(token: string): ClaimRow | null {
    const raw = this.db.prepare('SELECT * FROM claims WHERE client_token=?').get(token);
    return raw ? claimRow(raw) : null;
  }

  claimsOfYear(fiscalYear: number): ClaimRow[] {
    return this.db.prepare('SELECT * FROM claims WHERE fiscal_year=? ORDER BY seq DESC').all(fiscalYear).map(claimRow);
  }

  /**
   * A member's own list: the claims of the year, and those of other years not finished yet (2026-12-26: one filed in
   * December and paid back in January was on neither year's list when the year turned).
   */
  ownClaims(claimantId: string, fiscalYear: number): ClaimRow[] {
    return this.db
      .prepare("SELECT * FROM claims WHERE claimant_id=? AND (fiscal_year=? OR state IN ('submitted','approved','rejected')) ORDER BY fiscal_year DESC, seq DESC")
      .all(claimantId, fiscalYear)
      .map(claimRow);
  }

  /** How many of a member's claims are not finished, by state, any year (the app's home). */
  openCountsOf(claimantId: string): { submitted: number; approved: number; rejected: number } {
    const n = (state: ClaimState) => Number((this.db.prepare('SELECT COUNT(*) AS n FROM claims WHERE claimant_id=? AND state=?').get(claimantId, state) as { n: number }).n);
    return { submitted: n('submitted'), approved: n('approved'), rejected: n('rejected') };
  }

  /** The claims waiting for a check, any year. */
  waitingCount(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM claims WHERE state='submitted'").get() as { n: number }).n);
  }

  allClaims(): ClaimRow[] {
    return this.db.prepare('SELECT * FROM claims ORDER BY fiscal_year, seq').all().map(claimRow);
  }

  /** Approved claims not yet paid back, any year (a claim of December is paid in January). */
  owedClaims(): ClaimRow[] {
    return this.db.prepare("SELECT * FROM claims WHERE state='approved' ORDER BY claimant_name, spent_on, seq").all().map(claimRow);
  }

  createClaim(input: ClaimInput, fiscalYear: number, claimant: { id: string; name: string }, clientToken: string, now: string): ClaimRow {
    return this.books.tx(() => this.createClaimIn(input, fiscalYear, claimant, clientToken, now, null));
  }

  /**
   * A new claim, inside a transaction the caller holds. `recorder`: the member of 会計の確定 who records it for the
   * claimant (代わりに登録, claims/on-behalf.ts), kept in claim_recorders; null when the claimant files it. The same
   * clientToken sent again answers the claim it made.
   */
  createClaimIn(input: ClaimInput, fiscalYear: number, claimant: { id: string; name: string }, clientToken: string, now: string, recorder: string | null): ClaimRow {
    const again = this.claimByToken(clientToken);
    if (again) return again;
    const id = newId('cl');
    const by = recorder ?? claimant.id;
    const seq = Number((this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM claims WHERE fiscal_year=?').get(fiscalYear) as { n: number }).n);
    this.db
      .prepare(
        `INSERT INTO claims(id,seq,client_token,fiscal_year,claimant_id,claimant_name,spent_on,amount_yen,payee,purpose,department,account_id,preapproval,state,version,created_at,updated_at,updated_by)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'submitted',1,?,?,?)`,
      )
      .run(id, seq, clientToken, fiscalYear, claimant.id, claimant.name, input.spentOn, input.amountYen, input.payee, input.purpose, input.department, input.accountId, input.preapproval, now, now, by);
    if (recorder) this.db.prepare('INSERT INTO claim_recorders(claim_id,recorded_by,recorded_at) VALUES(?,?,?)').run(id, recorder, now);
    this.books.addHistory('claim', id, by, now, recorder ? 'claim_recorded' : 'claim_submitted', { amountYen: input.amountYen });
    this.books.bumpRevision();
    return this.claim(id)!;
  }

  /** A claim recorded for its member: who, whether it was paid back on the spot, and who checked that afterwards. */
  recordOf(id: string): ClaimRecordRow | null {
    const raw = this.db.prepare('SELECT * FROM claim_recorders WHERE claim_id=?').get(id) as Record<string, unknown> | undefined;
    return raw ? recordRow(raw) : null;
  }

  /** The records of claims recorded for their members, by claim id. */
  recordsOf(ids: string[]): Map<string, ClaimRecordRow> {
    const out = new Map<string, ClaimRecordRow>();
    if (ids.length === 0) return out;
    const wanted = new Set(ids);
    for (const raw of this.db.prepare('SELECT * FROM claim_recorders').all()) {
      const r = recordRow(raw as Record<string, unknown>);
      if (wanted.has(r.claim_id)) out.set(r.claim_id, r);
    }
    return out;
  }

  /** Marks a claim just recorded as paid back on the spot (inside the caller's transaction). */
  markPaidOnSpotIn(id: string): void {
    this.db.prepare('UPDATE claim_recorders SET paid_on_spot=1 WHERE claim_id=?').run(id);
  }

  /** The claims paid back on the spot that nobody else has checked yet, any year. */
  spotUnchecked(): ClaimRow[] {
    return this.db
      .prepare('SELECT c.* FROM claims c JOIN claim_recorders r ON r.claim_id=c.id WHERE r.paid_on_spot=1 AND r.checked_by IS NULL ORDER BY c.paid_on, c.seq')
      .all()
      .map(claimRow);
  }

  /**
   * Another member with 会計の確定 checks a claim recorded and paid back on the spot by one member (2026-12-19). The
   * same check sent again changes nothing. Returns null for a claim not paid back on the spot.
   */
  checkSpot(id: string, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      const rec = this.recordOf(id);
      if (!rec || !rec.paid_on_spot) return null;
      if (rec.checked_by) return this.claim(id);
      this.db.prepare('UPDATE claim_recorders SET checked_by=?, checked_at=? WHERE claim_id=?').run(actor, now, id);
      this.db.prepare('UPDATE claims SET version=version+1, updated_at=?, updated_by=? WHERE id=?').run(now, actor, id);
      this.books.addHistory('claim', id, actor, now, 'claim_spot_approved', null);
      this.books.bumpRevision();
      return this.claim(id);
    });
  }

  /** Who recorded a claim for its claimant (代わりに登録), or null: the claimant filed it. */
  recorderOf(id: string): string | null {
    const raw = this.db.prepare('SELECT recorded_by FROM claim_recorders WHERE claim_id=?').get(id) as { recorded_by: string } | undefined;
    return raw ? raw.recorded_by : null;
  }

  private checkedClaim(id: string, expectedVersion: number): ClaimRow {
    const row = this.claim(id);
    if (!row || row.version !== expectedVersion) throw new BooksRefused('conflict');
    return row;
  }

  /**
   * A claim is changed while it waits (確認待ち) or after it was turned down (差し戻し: it waits again), by its member, or
   * by 会計課 when it was recorded for them (claims/routes.ts). The history keeps what was changed, from what to what.
   */
  updateClaim(id: string, expectedVersion: number, input: ClaimInput, fiscalYear: number, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (before.state !== 'submitted' && before.state !== 'rejected') throw new BooksRefused('claim_state');
      const titleOf = (accountId: string | null) => {
        const a = accountId ? this.books.account(accountId) : null;
        return a ? accountTitle(a) : '';
      };
      let seq = before.seq;
      if (fiscalYear !== before.fiscal_year) seq = Number((this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM claims WHERE fiscal_year=?').get(fiscalYear) as { n: number }).n);
      this.db
        .prepare(
          `UPDATE claims SET fiscal_year=?,seq=?,spent_on=?,amount_yen=?,payee=?,purpose=?,department=?,account_id=?,preapproval=?,state='submitted',note='',version=version+1,updated_at=?,updated_by=? WHERE id=?`,
        )
        .run(fiscalYear, seq, input.spentOn, input.amountYen, input.payee, input.purpose, input.department, input.accountId, input.preapproval, now, actor, id);
      this.books.addHistory('claim', id, actor, now, before.state === 'rejected' ? 'claim_resubmitted' : 'claim_updated', { amountYen: input.amountYen, changes: claimChanges(before, input, titleOf) });
      this.books.bumpRevision();
      return this.claim(id);
    });
  }

  setClaimState(id: string, expectedVersion: number, from: ClaimState[], to: ClaimState, note: string, actor: string, now: string, action: string): ClaimRow | null {
    return this.books.tx(() => this.setClaimStateIn(id, expectedVersion, from, to, note, actor, now, action));
  }

  /** setClaimState inside a transaction the caller holds. */
  setClaimStateIn(id: string, expectedVersion: number, from: ClaimState[], to: ClaimState, note: string, actor: string, now: string, action: string): ClaimRow | null {
    if (!this.claim(id)) return null;
    const before = this.checkedClaim(id, expectedVersion);
    if (!from.includes(before.state)) throw new BooksRefused('claim_state');
    this.db.prepare('UPDATE claims SET state=?, note=?, version=version+1, updated_at=?, updated_by=? WHERE id=?').run(to, note, now, actor, id);
    this.books.addHistory('claim', id, actor, now, action, note ? { note } : null);
    this.books.bumpRevision();
    return this.claim(id);
  }

  /** Approves a claim: its spending goes into the books (the account against the claim account) in one transaction. */
  approveClaim(id: string, expectedVersion: number, accountId: string, journal: (claim: ClaimRow) => NewJournal, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => this.approveClaimIn(id, expectedVersion, accountId, journal, actor, now));
  }

  /** approveClaim inside a transaction the caller holds (claims/on-behalf.ts: paid back on the spot). */
  approveClaimIn(id: string, expectedVersion: number, accountId: string, journal: (claim: ClaimRow) => NewJournal, actor: string, now: string, action = 'claim_approved'): ClaimRow | null {
    if (!this.claim(id)) return null;
    const before = this.checkedClaim(id, expectedVersion);
    if (before.state !== 'submitted') throw new BooksRefused('claim_state');
    const j = this.books.insertJournal(journal({ ...before, account_id: accountId }), null, actor, now);
    this.db
      .prepare("UPDATE claims SET state='approved', account_id=?, accrual_journal_id=?, approved_at=?, approved_by=?, note='', version=version+1, updated_at=?, updated_by=? WHERE id=?")
      .run(accountId, j.id, now, actor, now, actor, id);
    this.books.addHistory('claim', id, actor, now, action, { journal: j.seq });
    return this.claim(id);
  }

  /** Takes an approval back (承認を取り消す): its journal is withdrawn and the claim waits again. Not after it was paid. */
  unapproveClaim(id: string, expectedVersion: number, note: string, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (before.state !== 'approved') throw new BooksRefused('claim_state');
      this.notImported(id);
      if (before.accrual_journal_id) this.books.voidJournalIn(before.accrual_journal_id, note || '承認の取り消し', actor, now);
      this.db.prepare("UPDATE claims SET state='submitted', accrual_journal_id=NULL, approved_at=NULL, approved_by=NULL, version=version+1, updated_at=?, updated_by=? WHERE id=?").run(now, actor, id);
      this.books.addHistory('claim', id, actor, now, 'claim_unapproved', note ? { note } : null);
      return this.claim(id);
    });
  }

  /** Pays approved claims back (返金): one journal each, the same day and account. All or nothing. */
  payClaims(items: { id: string; expectedVersion: number }[], paidOn: string, moneyAccountId: string, journal: (claim: ClaimRow) => NewJournal, actor: string, now: string): ClaimRow[] {
    return this.books.tx(() => this.payClaimsIn(items, paidOn, moneyAccountId, journal, actor, now));
  }

  /** payClaims inside a transaction the caller holds. */
  payClaimsIn(items: { id: string; expectedVersion: number }[], paidOn: string, moneyAccountId: string, journal: (claim: ClaimRow) => NewJournal, actor: string, now: string): ClaimRow[] {
    const out: ClaimRow[] = [];
    for (const item of items) {
      const before = this.checkedClaim(item.id, item.expectedVersion);
      if (before.state !== 'approved') throw new BooksRefused('claim_state');
      const j = this.books.insertJournal(journal(before), null, actor, now);
      this.db
        .prepare("UPDATE claims SET state='paid', payment_journal_id=?, paid_on=?, paid_from=?, version=version+1, updated_at=?, updated_by=? WHERE id=?")
        .run(j.id, paidOn, moneyAccountId, now, actor, item.id);
      this.books.addHistory('claim', item.id, actor, now, 'claim_paid', { journal: j.seq, paidOn });
      out.push(this.claim(item.id)!);
    }
    return out;
  }

  /** Takes a payment back (返金を取り消す): its journal is withdrawn and the claim is owed again. */
  unpayClaim(id: string, expectedVersion: number, note: string, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (before.state !== 'paid') throw new BooksRefused('claim_state');
      this.notImported(id);
      if (before.payment_journal_id) this.books.voidJournalIn(before.payment_journal_id, note || '返金の取り消し', actor, now);
      this.db.prepare("UPDATE claims SET state='approved', payment_journal_id=NULL, paid_on=NULL, paid_from=NULL, version=version+1, updated_at=?, updated_by=? WHERE id=?").run(now, actor, id);
      this.books.addHistory('claim', id, actor, now, 'claim_unpaid', note ? { note } : null);
      return this.claim(id);
    });
  }

  // ---- the single-entry book (版 '2')

  private get ledger(): LedgerStore {
    return LedgerStore.of(this.books);
  }

  /** The claim's live item on the list of 未払, or null (not approved, or approved before the switch). */
  owedItem(id: string): Item | null {
    return this.ledger.itemByOwner('claim', id);
  }

  private movedItem(id: string): Item {
    const item = this.owedItem(id);
    if (!item) throw new ClaimNotMoved();
    return item;
  }

  /** Approves a claim in the single-entry book: it goes on the list of 未払 with the 科目 chosen. */
  approveClaimInLedger(id: string, expectedVersion: number, accountId: string, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => this.approveClaimInLedgerIn(id, expectedVersion, accountId, actor, now));
  }

  /** approveClaimInLedger inside a transaction the caller holds. */
  approveClaimInLedgerIn(id: string, expectedVersion: number, accountId: string, actor: string, now: string, action = 'claim_approved'): ClaimRow | null {
    if (!this.claim(id)) return null;
    const before = this.checkedClaim(id, expectedVersion);
    if (before.state !== 'submitted') throw new BooksRefused('claim_state');
    openItem(this.ledger, claimItemInput(before, accountId), { actor, now });
    this.db
      .prepare("UPDATE claims SET state='approved', account_id=?, approved_at=?, approved_by=?, note='', version=version+1, updated_at=?, updated_by=? WHERE id=?")
      .run(accountId, now, actor, now, actor, id);
    this.books.addHistory('claim', id, actor, now, action, { owed: true });
    return this.claim(id);
  }

  /** Takes an approval back in the single-entry book: its item leaves the list of 未払, with the reason. */
  unapproveClaimInLedger(id: string, expectedVersion: number, reason: string, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (before.state !== 'approved') throw new BooksRefused('claim_state');
      this.notImported(id);
      const item = this.movedItem(id);
      voidItem(this.ledger, item.id, item.version, reason, { actor, now });
      this.db.prepare("UPDATE claims SET state='submitted', approved_at=NULL, approved_by=NULL, version=version+1, updated_at=?, updated_by=? WHERE id=?").run(now, actor, id);
      this.books.addHistory('claim', id, actor, now, 'claim_unapproved', { note: reason });
      return this.claim(id);
    });
  }

  /**
   * Pays approved claims back in the single-entry book: one 支出 each, the same day and account. All or nothing.
   * `statement` (口座：明細から記帳 A-2b): the statement line the money left on — the 支出 are tied to it in the same write
   * (their total must be the line's), and `within` runs in that write after them (the line's own record). Without it,
   * as before.
   */
  payClaimsInLedger(
    items: { id: string; expectedVersion: number }[],
    paidOn: string,
    moneyAccountId: string,
    actor: string,
    now: string,
    statement: { line: LineRef; within?: (txs: Tx[]) => void } | null = null,
  ): { claims: ClaimRow[]; txs: Tx[] } {
    return this.books.tx(() => this.payClaimsInLedgerIn(items, paidOn, moneyAccountId, actor, now, statement));
  }

  /** payClaimsInLedger inside a transaction the caller holds. */
  payClaimsInLedgerIn(
    items: { id: string; expectedVersion: number }[],
    paidOn: string,
    moneyAccountId: string,
    actor: string,
    now: string,
    statement: { line: LineRef; within?: (txs: Tx[]) => void } | null = null,
  ): { claims: ClaimRow[]; txs: Tx[] } {
    const rows = items.map((item) => {
      const before = this.checkedClaim(item.id, item.expectedVersion);
      if (before.state !== 'approved') throw new BooksRefused('claim_state');
      return { before, owed: this.movedItem(item.id) };
    });
    const txs = settleItems(
      this.ledger,
      rows.map((r) => ({ itemId: r.owed.id, expectedVersion: r.owed.version, sourceRef: claimPaymentRef(r.before.id) })),
      { date: paidOn, accountId: moneyAccountId, ...(statement ? { line: statement.line } : {}) },
      { by: 'claim', actor, now },
    );
    const out = rows.map((r, i) => {
      this.db
        .prepare("UPDATE claims SET state='paid', paid_on=?, paid_from=?, version=version+1, updated_at=?, updated_by=? WHERE id=?")
        .run(paidOn, moneyAccountId, now, actor, r.before.id);
      this.books.addHistory('claim', r.before.id, actor, now, 'claim_paid', { tx: txs[i]!.number, paidOn });
      return this.claim(r.before.id)!;
    });
    statement?.within?.(txs);
    return { claims: out, txs };
  }

  /** Takes a payment back in the single-entry book: its 支出 is withdrawn with the reason, and the claim is owed again. */
  unpayClaimInLedger(id: string, expectedVersion: number, reason: string, actor: string, now: string): ClaimRow | null {
    return this.books.tx(() => {
      if (!this.claim(id)) return null;
      const before = this.checkedClaim(id, expectedVersion);
      if (before.state !== 'paid') throw new BooksRefused('claim_state');
      this.notImported(id);
      const item = this.movedItem(id);
      const paid =this.ledger.txsOfItem(item.id).filter((t) => t.source === 'claim');
      if (paid.length === 0) throw new ClaimNotMoved();
      for (const t of paid) voidTx(this.ledger, t.id, t.version, reason, { by: 'claim', actor, now });
      this.db.prepare("UPDATE claims SET state='approved', paid_on=NULL, paid_from=NULL, version=version+1, updated_at=?, updated_by=? WHERE id=?").run(now, actor, id);
      this.books.addHistory('claim', id, actor, now, 'claim_unpaid', { note: reason });
      return this.claim(id);
    });
  }
}

const opened = new WeakMap<BooksStore, ClaimsStore>();

/** The claims of an open book (one ClaimsStore per BooksStore). */
export function claimsStore(books: BooksStore): ClaimsStore {
  let store = opened.get(books);
  if (!store) opened.set(books, (store = new ClaimsStore(books)));
  return store;
}
