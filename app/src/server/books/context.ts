import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MailFiles } from './filebox/from-mail.js';
import type { FileboxIngestConfig } from './filebox/ingest-config.js';
import type { AccountView, BooksHistoryView } from '../../shared/books.js';
import type { CloseCheckKey, CloseCheckResult } from '../../shared/books-month-close.js';
import type { AccountingPermission } from '../../shared/payments.js';
import type { BankService } from '../bank/service.js';
import type { ContactRouteDeps } from '../contacts/routes.js';
import type { User } from '../domain/types.js';
import type { OrganizationsStore } from '../organizations/store.js';
import type { PaymentsStore } from '../payments/store.js';
import type { ClaimNotifier } from './claims/notice.js';
import type { MasterSync } from './master/sync.js';
import type { SheetsSync } from './sheets.js';
import type { BooksStore, HistoryRow } from './store.js';
import type { Books } from './views.js';

// What each part of 会計 gets to add its own API (2026-12-03, P0a). registerBooksRoutes (routes.ts) checks who is
// asking and opens the book once, then calls every part's register<Part>Routes with this context: a part writes its
// routes in its own folder (claims/, cash/, statements/…) and adds one line to the list in routes.ts.

export interface BooksRouteDeps extends ContactRouteDeps {
  payments: PaymentsStore | null;
  organizations: OrganizationsStore | null;
  now: () => number;
  /** The one spreadsheet's writer, when books-sheets.json is set up for it (version 1). */
  sheets: SheetsSync | null;
  /** The writer of 会計帳簿（原本・控え） (master/), when books-sheets.json is for it (version 2). */
  master?: MasterSync | null;
  /** The spreadsheet's address, for the link on the settings screen (only shown to the accounting section). */
  sheetsUrl?: string | null;
  /** The accounting permissions of a person (the payments' grants); none when the payments are off. */
  permissionsOf: (user: User) => AccountingPermission[];
  /** The key of the members' refund accounts (books-refund.json, 立替精算 A); absent or null: they cannot be saved or read. */
  refundKey?: Buffer | null;
  /** The keys of the 証憑 intake (books-filebox-ingest.json, 2026-12-04); absent or null: its routes do not exist. */
  fileboxIngest?: FileboxIngestConfig | null;
  /** The mail of this server, for 会計に渡す on its attachments (filebox/from-mail.ts); absent: no mail here. */
  mailFiles?: MailFiles | null;
  /** The bank connection (bank.json), when there is one: 口座 can then read an account's statement from the bank (2026-12-24). */
  bank?: BankService | null;
  /** Tells a member that their 立替 was sent back or paid back (push notifications, 2026-12-26); absent: the screens only. */
  claimNotifier?: ClaimNotifier | null;
  /** The request came through the trusted reverse proxy (from the internet): the internal routes answer 404. */
  fromTrustedProxy?: (request: FastifyRequest) => boolean;
}

export interface BooksRouteContext {
  readonly store: BooksStore;
  readonly deps: BooksRouteDeps;
  /** A committee member (not temporary staff): every member may use the parts meant for members. */
  member(request: FastifyRequest): User;
  /** A member with 会計を見る (403 otherwise). */
  viewer(request: FastifyRequest): User;
  /** A member with 会計の確定 (403 otherwise). */
  editor(request: FastifyRequest): User;
  can(user: User, permission: AccountingPermission): boolean;
  /** Runs a write and turns input errors and refused writes (BooksValidationError, BooksRefused…) into 422 / 409. */
  checked<T>(fn: () => T): T;
  /** A person's name as the screens show it. */
  nameOf(userId: string): string;
  /** A person's departments (部局), without 臨時スタッフ. */
  departmentsOf(user: User): string[];
  /** Today in Japan, YYYY-MM-DD. */
  today(): string;
  thisYear(): number;
  /** The fiscal year of a day (the settings' first month). */
  yearOf(day: string): number;
  /** The accounts and the names, read once for a list. */
  books(): Books;
  /** After every write: the spreadsheet is written again (after its pause). */
  changed(): void;
  accountViews(): AccountView[];
  historyView(h: HistoryRow): BooksHistoryView;
  /** Whether a part is switched on (BOOKS_FEATURES; off by default). */
  featureOn(key: string): boolean;
  /** 404 while a part is switched off, so its API is not there for anyone. */
  requireFeature(key: string): void;
  /** The words for this part's history entries; null for an action that is not its own. */
  addHistoryText(text: (h: HistoryRow) => string | null): void;
  /**
   * A count on this section's switch (BooksSummary.sectionCounts[key]), for the members who see the summary. It gets the
   * member who asks too (2026-12-21: 現金の立ち会い確認 counts what waits for this member's own check).
   */
  addSummaryCount(key: string, count: (fiscalYear: number, member: User) => number): void;
  /** The count a part added for a key (home.ts reads it). */
  summaryCount(key: string): ((fiscalYear: number, member: User) => number) | undefined;
  /**
   * A part's own check of a month for 月の締め (month-close/, 2026-12-12), in place of the default one: e.g. 残高の一致
   * (`balances`), which says "まだ確かめられない" until 担当 A's 残高照合 adds its check here. It gets the month's first
   * and last day and answers its state (null: the default check). It runs inside the close's transaction: read only.
   */
  addCloseCheck(key: CloseCheckKey, check: (month: { from: string; to: string }) => CloseCheckResult | null): void;
  /** The check a part added for a key (month-close/ reads it). */
  closeCheck(key: CloseCheckKey): ((month: { from: string; to: string }) => CloseCheckResult | null) | undefined;
}

/** A part's routes: register<Part>Routes(app, ctx). */
export type BooksRouteModule = (app: FastifyInstance, ctx: BooksRouteContext) => void;

/** The numbers and texts of a history entry's detail, for its words. */
export function historyDetail(h: HistoryRow) {
  const d = h.detail ?? {};
  const n = (k: string) => (typeof d[k] === 'number' ? (d[k] as number) : 0);
  const s = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : '');
  const withNote = (text: string) => (s('note') ? `${text}（${s('note')}）` : text);
  return { d, n, s, withNote };
}
