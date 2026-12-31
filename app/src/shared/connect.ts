// Sending to the people of a table (2026-12-31): a Google spreadsheet, or a table pasted from one. The rows fill the
// recipients of one mail (or of one official LINE message), or each row gets a mail of its own with the row's cells
// written into the subject and the text (差し込み送信). The rules here are shared by the screen, which shows every mail
// before it is asked for, and by the server, which writes them again from the same rows and keeps what it wrote.

import { parseRecipient, splitRecipients } from './mailbox.js';
import { CsvError, orgNameKey, parseCsvRecords } from './organizations.js';
import type { LinePublicDays } from './line.js';
import type { RowsFinding } from './mergeChecks.js';
import type { PickedAddress } from './recipientLabels.js';

export interface TableRow {
  /** The row's number in the sheet (from 1), or its line in the pasted text. */
  line: number;
  cells: string[];
}

/** Technical limits, far above a committee's list: more is refused with the number, never cut. */
export const TABLE_ROWS_MAX = 5000;
export const TABLE_COLUMNS_MAX = 200;
/** What one cell of a Google spreadsheet can hold. */
export const TABLE_CELL_MAX = 50_000;
export const COLUMN_NAME_MAX = 100;

// ---- reading a table

/** A table pasted from a spreadsheet (tabs between the cells) or as CSV. Empty lines are left out. */
export function parsePastedTable(text: string): TableRow[] {
  const separator = text.includes('\t') ? '\t' : ',';
  const rows = parseCsvRecords(text, separator).map((r) => ({ line: r.line, cells: r.cells.map((c) => c.trim()) }));
  if (rows.length > TABLE_ROWS_MAX + 1) throw new CsvError(`一度に読めるのは ${TABLE_ROWS_MAX.toLocaleString('ja-JP')} 行までです（いま ${rows.length.toLocaleString('ja-JP')} 行）。分けて貼り付けてください。`);
  return rows;
}

/** A, B, …, Z, AA: the column's letter in the sheet. */
export function columnLetter(index: number): string {
  let out = '';
  for (let i = index; i >= 0; i = Math.floor(i / 26) - 1) out = String.fromCharCode(65 + (i % 26)) + out;
  return out;
}

export const tableWidth = (rows: readonly TableRow[]) => rows.reduce((n, r) => Math.max(n, r.cells.length), 0);

/**
 * The names of the columns, as they are written between { and }: the header's cells on one line without braces, an
 * empty one by its letter (「C列」), a repeated one with its number. `header`: null when the table has none.
 */
export function columnNames(header: readonly string[] | null, width: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < width; i += 1) {
    const written = (header?.[i] ?? '').replace(/[{}｛｝]/g, '').replace(/\s+/g, ' ').trim().slice(0, COLUMN_NAME_MAX);
    const base = written || `${columnLetter(i)}列`;
    let name = base;
    for (let n = 2; seen.has(nameKey(name)); n += 1) name = `${base} (${n})`;
    seen.add(nameKey(name));
    out.push(name);
  }
  return out;
}

const hasAddress = (cell: string) => cell.includes('@') && addressesOfCell(cell).length > 0;

/**
 * Which row holds the columns' names (an index into `rows`), or null when the first one already is a recipient. A list
 * often has a title or a note above its header, so the first row that is about as full as the fullest one before the
 * first recipient is taken. A recipient is a row with a mail address, or with a name `isRecipient` knows (the official
 * LINE): it is never a header, since a header is not sent to.
 */
export function guessHeader(rows: readonly TableRow[], isRecipient: (cell: string) => boolean = () => false): number | null {
  if (rows.length === 0) return null;
  const first = rows.findIndex((r) => r.cells.some((c) => hasAddress(c) || isRecipient(c)));
  if (first === 0) return null;
  const head = rows.slice(0, Math.min(first === -1 ? 5 : first, 10));
  const filled = head.map((r) => r.cells.filter((c) => c.trim() !== '').length);
  return filled.findIndex((count) => count * 2 > Math.max(...filled));
}

const NAME_HEADERS = [/団体名|企業名|会社名|店名|貴社名|屋号/, /氏名|お名前|名前|宛名/, /団体|企業|会社|組織|名称/, /代表|担当/];

/** The columns that look like the mail addresses and the names; null when none does. The person can change both. */
export function guessColumns(rows: readonly TableRow[], header: number | null): { address: number | null; name: number | null } {
  const names = header === null ? [] : (rows[header]?.cells ?? []);
  const body = rows.slice(header === null ? 0 : header + 1, (header ?? -1) + 201);
  const width = tableWidth(rows);
  let address: number | null = null;
  let most = 0;
  for (let i = 0; i < width; i += 1) {
    const n = body.filter((r) => hasAddress(r.cells[i] ?? '')).length;
    if (n > most) {
      most = n;
      address = i;
    }
  }
  let name: number | null = null;
  for (const rule of NAME_HEADERS) {
    const at = names.findIndex((h, i) => i !== address && rule.test(h.normalize('NFKC')) && !/メール|mail|アドレス|電話|住所/i.test(h));
    if (at >= 0) {
      name = at;
      break;
    }
  }
  if (name === null) {
    // No header says so: the first column with words in it (not an address, a number or a date).
    for (let i = 0; i < width && name === null; i += 1) {
      if (i !== address && body.some((r) => /[^\d\s/.:\-,]/.test(r.cells[i] ?? '') && !hasAddress(r.cells[i] ?? ''))) name = i;
    }
  }
  return { address, name };
}

const LOOSE_ADDRESS = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+/g;

/** The addresses in one cell: as they are typed in a recipient field, or else those found among other words. */
export function addressesOfCell(cell: string): PickedAddress[] {
  const parts = splitRecipients(cell);
  const parsed = parts.map(parseRecipient);
  const found = parts.length > 0 && parsed.every((p) => p !== null) ? parsed.map((p) => ({ name: p!.name ?? '', address: p!.address })) : (cell.normalize('NFKC').match(LOOSE_ADDRESS) ?? []).flatMap((a) => (parseRecipient(a) ? [{ name: '', address: a }] : []));
  const seen = new Set<string>();
  return found.filter((a) => !seen.has(a.address.toLowerCase()) && !!seen.add(a.address.toLowerCase()));
}

/** One row as the screen lists it. */
export interface TablePerson {
  line: number;
  /** The name's cell, or what else tells the row apart. */
  title: string;
  cells: string[];
  /** Mail: whom the row is sent to, each with the row's name when the cell gives none. */
  addresses: PickedAddress[];
}

/** The rows below the header, with the name and the addresses of the chosen columns. */
export function tablePeople(rows: readonly TableRow[], header: number | null, columns: { address: number | null; name: number | null }): TablePerson[] {
  return rows.slice(header === null ? 0 : header + 1).map((r) => {
    const name = columns.name === null ? '' : (r.cells[columns.name] ?? '').replace(/\s+/g, ' ').trim();
    const addresses = columns.address === null ? [] : addressesOfCell(r.cells[columns.address] ?? '');
    // A name the address line cannot carry (brackets, quotes, too long) is left out of it, and kept in the list.
    const usable = /[<>"]/.test(name) || name.length > 100 ? '' : name;
    return { line: r.line, title: name || addresses[0]?.address || r.cells.find((c) => c.trim() !== '')?.trim() || `${r.line} 行目`, cells: r.cells, addresses: addresses.map((a) => ({ name: a.name || usable, address: a.address })) };
  });
}

// ---- writing a row into the text

const nameKey = (name: string) => name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
/** {列名}, or ｛列名｝ as a Japanese keyboard types it, or one of each. */
const PLACE = /([{｛])([^{}｛｝\r\n]{1,120})([}｝])/g;

export interface MergedText {
  text: string;
  /** Columns the text asks for whose cell is empty in this row. */
  empty: string[];
  /** {…} that is no column of the table. ｛…｝ that is none is the writer's own text. */
  unknown: string[];
}

/** The text with the row's cells written in. `oneLine`: the subject, where a line break becomes a space. */
export function mergeText(text: string, columns: readonly string[], cells: readonly string[], oneLine = false): MergedText {
  const at = new Map(columns.map((c, i) => [nameKey(c), i]));
  const empty = new Set<string>();
  const unknown = new Set<string>();
  const written = text.replace(PLACE, (whole: string, open: string, name: string, close: string) => {
    const i = at.get(nameKey(name));
    if (i === undefined) {
      if (open === '{' || close === '}') unknown.add(whole);
      return whole;
    }
    const value = (cells[i] ?? '').replace(/\r\n?/g, '\n').trim();
    if (value === '') empty.add(columns[i]!);
    return oneLine ? value.replace(/\s*\n\s*/g, ' ') : value;
  });
  return { text: written, empty: [...empty], unknown: [...unknown] };
}

/** How long the merged text gets at most, without writing it: one cell named many times over can be longer than memory. */
export function mergedLength(text: string, columns: readonly string[], cells: readonly string[]): number {
  const at = new Map(columns.map((c, i) => [nameKey(c), i]));
  let length = text.length;
  for (const m of text.matchAll(PLACE)) length += (cells[at.get(nameKey(m[2]!)) ?? -1] ?? '').length;
  return length;
}

/** The columns these texts ask for (indexes, in the table's order). */
export function mergedColumns(texts: readonly string[], columns: readonly string[]): number[] {
  const at = new Map(columns.map((c, i) => [nameKey(c), i]));
  const used = new Set<number>();
  for (const text of texts) {
    for (const m of text.matchAll(PLACE)) {
      const i = at.get(nameKey(m[2]!));
      if (i !== undefined) used.add(i);
    }
  }
  return [...used].sort((a, b) => a - b);
}

/** {…} written in a mail that is not merged: a row's cell was meant, and would go out as it is. */
export function leftPlaces(text: string): string[] {
  return [...new Set([...text.matchAll(/\{[^{}｛｝\r\n]{1,40}[}｝]|｛[^{}｛｝\r\n]{1,40}\}/g)].map((m) => m[0]))];
}

// ---- a row and the official LINE conversations

export interface LinePerson {
  conversationId: string;
  title: string;
  lineName?: string | null | undefined;
  labels?: readonly string[] | undefined;
}

const LEGAL_FORM = /株式会社|有限会社|合同会社|合資会社|合名会社|\((?:株|有|同|資|名)\)/g;
/** orgNameKey without the legal form: 「株式会社 合成商店」 in the sheet is 「合成商店」 in LINE. */
function lineNameKey(name: string): string {
  const key = orgNameKey(name);
  return key.replace(LEGAL_FORM, '') || key;
}

/**
 * The conversations a row's name means: those whose name, LINE name or label is that name (株式会社 and spaces do not
 * matter); several when several people of one group have it as their label. `near`: the ones whose name
 * only contains it (or the other way round), to be offered, never chosen by the app. The conversations' names are read
 * once for all the rows.
 */
export function lineMatcher(people: readonly LinePerson[]): (name: string) => { exact: string[]; near: string[] } {
  const known = people.map((p) => ({ id: p.conversationId, keys: [p.title, p.lineName ?? '', ...(p.labels ?? [])].map(lineNameKey).filter((k) => k !== '') }));
  return (name) => {
    const key = lineNameKey(name);
    const exact: string[] = [];
    const near: string[] = [];
    if (!key) return { exact, near };
    for (const p of known) {
      if (p.keys.includes(key)) exact.push(p.id);
      else if (key.length >= 2 && p.keys.some((k) => k.length >= 2 && (k.includes(key) || key.includes(k)))) near.push(p.id);
    }
    return { exact, near };
  };
}

export const matchLinePeople = (name: string, people: readonly LinePerson[]) => lineMatcher(people)(name);

// ---- what the screens ask for and what they show (/api/connect/…)

/** In the send options of the mail and of the official LINE; absent: the feature is off on this server. */
export interface ConnectView {
  /** The address a spreadsheet is shared with so that the app can read it; null: only pasted tables. */
  sheetAccount: string | null;
}

/** POST /api/connect/sheet */
export interface SheetReadRequest {
  url: string;
  /** The tab (its ID, the gid of the URL); absent: the one the URL names, or the first. */
  tab?: number | undefined;
}
export interface SheetReadResponse {
  /** The spreadsheet's name. */
  title: string;
  tabs: { id: number; title: string }[];
  tab: { id: number; title: string };
  rows: TableRow[];
}

export const BATCH_ID_PATTERN = /^cb_[0-9a-f]{16}$/;
export type BatchKind = 'mail' | 'line';

/**
 * pending: waits for a reviewer. returned: back with its author. withdrawn: taken back. sending: goes out one after
 * another. paused: stopped by a person, or by the app (`reason`). stopped: the rest is not sent. done: nothing is left.
 */
export type BatchState = 'pending' | 'returned' | 'withdrawn' | 'sending' | 'paused' | 'stopped' | 'done';
export const BATCH_STATE_LABELS: Record<BatchState, string> = {
  pending: '承認待ち',
  returned: '差し戻し',
  withdrawn: '取り下げ',
  sending: '送信中',
  paused: '一時停止中',
  stopped: '途中で終了',
  done: '完了',
};

/** waiting: not yet sent. unknown: it may have gone out (never sent again by the app). canceled: the rest was stopped. */
export type BatchItemStatus = 'waiting' | 'sending' | 'sent' | 'failed' | 'unknown' | 'canceled';
export const BATCH_ITEM_LABELS: Record<BatchItemStatus, string> = {
  waiting: '送信待ち',
  sending: '送信中',
  sent: '送信済み',
  failed: '送信できず',
  unknown: '結果不明',
  canceled: '送信しない',
};

/** A row that is not sent, for the people who read the batch later. */
export interface BatchSkipped {
  line: number;
  title: string;
  reason: string;
}

interface BatchRequestBase {
  /** Made by the screen once per batch: the same form again answers with the batch it made. */
  clientToken: string;
  /** Where the rows are from, for people: 「協賛先一覧 › シート1」 or 「貼り付けた表」. */
  source: string;
  /** The columns the texts use, and each row's cells of them in the same order. */
  columns: string[];
  skipped: BatchSkipped[];
}

/** The "message" part of POST /api/connect/batches/mail (multipart/form-data; the files are the "attachments" parts). */
export interface MailBatchRequest extends BatchRequestBase {
  mailboxId: string;
  rows: { line: number; title: string; to: string[]; cells: string[] }[];
  subject: string;
  body: string;
  cc: string[];
  bcc: string[];
  replyTo: string | null;
  replyDue: string | null;
  /** To the reviewer, when the batch waits for one. */
  note: string;
  /** PUT /api/connect/batches/:id/mail, a returned batch asked again. */
  expectedVersion?: number | undefined;
  keepAttachments?: number[] | undefined;
}

/** POST /api/connect/batches/line */
export interface LineBatchRequest extends BatchRequestBase {
  accountId: string;
  rows: { line: number; title: string; conversationId: string; cells: string[] }[];
  body: string;
  imageIds: string[];
  fileIds: string[];
  publicDays: LinePublicDays;
}

export type BatchCounts = Record<BatchItemStatus, number>;

export interface BatchSummary {
  id: string;
  kind: BatchKind;
  state: BatchState;
  version: number;
  /** The mailbox or the official LINE account it is sent from. */
  from: { id: string; name: string; address: string | null };
  /** The subject as written, with its {…}; the first words of the text for the official LINE. */
  title: string;
  source: string;
  count: number;
  counts: BatchCounts;
  authorName: string;
  mine: boolean;
  /** The one message of a connection's request (設定 › 外部との連携, 2027-01-01). */
  asked: boolean;
  /** This person may approve or return it. */
  canReview: boolean;
  createdAt: string;
  updatedAt: string;
  /** Why it waits or is paused; null: nothing is wrong. */
  reason: string | null;
  /** While sending: not before this time (the mail server refused for now). */
  retryAt: string | null;
}

export interface BatchItemView {
  idx: number;
  line: number;
  title: string;
  /** 「名前 <address>」, or the conversation's name. */
  to: string;
  status: BatchItemStatus;
  error: string | null;
  sentAt: string | null;
  /** The mail's thread, or the conversation. */
  threadId: string | null;
  conversationId: string | null;
}

export type BatchAction = 'submitted' | 'resubmitted' | 'approved' | 'returned' | 'withdrawn' | 'started' | 'paused' | 'paused_by_app' | 'resumed' | 'stopped' | 'retried' | 'finished' | 'given_back';

export interface BatchDetail extends BatchSummary {
  subject: string;
  body: string;
  columns: string[];
  cc: string[];
  bcc: string[];
  replyTo: string | null;
  replyDue: string | null;
  note: string;
  returnComment: string | null;
  /** What the reviewer wrote to the author with the approval. */
  approvalComment: string | null;
  decidedByName: string | null;
  /** This person may stop it, go on with it or send the failed ones again. */
  canControl: boolean;
  attachments: { idx: number; filename: string; size: number }[];
  /** The official LINE: pictures and linked files that go with every message. */
  attached: { images: number; files: number } | null;
  skipped: BatchSkipped[];
  items: BatchItemView[];
  /** The rows as they were asked for, to its author while it is returned: the form opens with them again. */
  form: Pick<MailBatchRequest, 'rows'> | null;
  history: { at: string; actorName: string; action: BatchAction; detail: string | null }[];
}

/** GET /api/connect/batches/:id/items/:idx: one mail as it is (or was) sent. */
export interface BatchMessage {
  to: string;
  subject: string | null;
  body: string;
}

/** GET /api/connect/batches/:id/checks: the checks before sending over every message, for its reviewer. */
export interface BatchChecksResponse {
  findings: RowsFinding[];
}

/** Finished batches one step of 「続きを読む」 adds. */
export const BATCHES_DONE_STEP = 30;

/** GET /api/connect/batches?kind=…&done=N (N: how many of the finished ones; absent: BATCHES_DONE_STEP). */
export interface BatchListResponse {
  /** Waiting for this person's approval, the oldest first. */
  review: BatchSummary[];
  /** Theirs (or approved by them) that is not finished: being sent, paused, waiting or returned. */
  open: BatchSummary[];
  /** Finished, the newest first: as many as were asked for. */
  done: BatchSummary[];
  doneMore: boolean;
}

/** GET /api/connect/line/:accountId/usage: LINE's own count of the month, read just before the last check. */
export interface LineUsageResponse {
  used: number | null;
  limit: number | null;
}

/** The details of a 409: this form already made that batch, and what was changed in it since is not sent. */
export interface AlreadyMadeDetails {
  batchId: string;
}

export const emptyCounts = (): BatchCounts => ({ waiting: 0, sending: 0, sent: 0, failed: 0, unknown: 0, canceled: 0 });
export const batchLeft = (c: BatchCounts) => c.waiting + c.sending;
