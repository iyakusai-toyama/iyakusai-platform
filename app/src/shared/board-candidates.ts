// お知らせの候補 (2026-12-28, ../../docs/bulletin.md): what the Bot found in the committee's Discord and mail that the members
// should be told, as a draft of a notice. Someone presses 今すぐ抽出する, the Bot reads what came in since the last time and
// hands the drafts in; a member corrects one and puts it on the board, or marks it as not needed. Nothing goes on the
// board by itself. A member may also give a draft back with a comment: the Bot then corrects it by what the comment says,
// in its place on the list. Both times the Bot may look things up in the committee's files, as /ask does (2027-01-01).
// Shared by the server and the screen.

export const BOARD_CANDIDATE_ID = /^bc_[0-9a-f]{16}$/;
export const BOARD_CANDIDATES_HREF = '#/board/candidates';
/** The form of a new notice, filled in from a candidate. */
export const boardFromCandidateHref = (id: string) => `#/board?new=1&from=${encodeURIComponent(id)}`;

export const BOARD_CANDIDATE_LIMITS = {
  /** Drafts one search may give: more than one comes to, only so that an answer has an end. The Bot leaves what does not fit for the next search. */
  items: 1000,
  /** The title, and the reason: how long the Bot is asked to write them. */
  title: 80,
  body: 4000,
  reason: 120,
  /** Messages and mails a draft names as what it is from. */
  sources: 100,
  excerpt: 4000,
  /** 処理済み shows at most this many. */
  handled: 100,
  /** The comment a draft is given back with, and what the Bot says it did with it. */
  comment: 10_000,
  note: 4000,
} as const;

/** open: to be dealt with; posted: a notice was made of it; dismissed: 不要; replaced: a later search gave a newer draft. */
export type BoardCandidateState = 'open' | 'posted' | 'dismissed' | 'replaced';
/** As the screen tells it: an open one whose day has passed is 期限切れ. */
export type BoardCandidateStatus = BoardCandidateState | 'expired';
export const BOARD_CANDIDATE_STATUS_LABELS: Record<BoardCandidateStatus, string> = { open: '未処理', posted: '掲載済み', dismissed: '不要', replaced: '新しい候補あり', expired: '期限切れ' };

export const BOARD_CANDIDATE_LISTS = ['open', 'handled'] as const;
export type BoardCandidateList = (typeof BOARD_CANDIDATE_LISTS)[number];
export const BOARD_CANDIDATE_LIST_LABELS: Record<BoardCandidateList, string> = { open: '未処理', handled: '処理済み' };

/** file: a document of the shared drive (or another record) the Bot looked up for the draft (2027-01-01). */
export const BOARD_CANDIDATE_SOURCE_KINDS = ['discord', 'mail', 'file'] as const;

export interface BoardCandidateSource {
  kind: (typeof BOARD_CANDIDATE_SOURCE_KINDS)[number];
  /** The channel (`#…`), 委員会メール, or where the file is in the shared drive. */
  label: string;
  /** Empty for a file. */
  author: string;
  /** When it was written; for a file, the day it was last changed, null when that is not known. */
  at: string | null;
  /** Empty for a file of which no single passage was copied. */
  excerpt: string;
  /** The message in Discord, or the file in Google Drive; null for a mail. */
  url: string | null;
}

/** What the Bot hands in for one draft (the fields of a notice, and where it is from). */
export interface BoardCandidateDraft {
  title: string;
  body: string;
  important: boolean;
  departments: string[];
  endsOn: string | null;
  reason: string;
  sources: BoardCandidateSource[];
}

/** What a draft was before the Bot corrected it. */
export type BoardCandidateBefore = Pick<BoardCandidateDraft, 'title' | 'body' | 'important' | 'departments' | 'endsOn'>;

/**
 * waiting: the Bot has not taken it yet; stalled: it has not for too long (it can be given back again); running: the Bot is
 * writing; done / failed: how it ended.
 */
export type BoardReturnState = 'waiting' | 'stalled' | 'running' | 'done' | 'failed';

/** The last time a draft was given back with a comment (差し戻し). */
export interface BoardCandidateReturn {
  state: BoardReturnState;
  comment: string;
  byName: string;
  /** When it ended, or was given back while it has not. */
  at: string;
  /** What the Bot says it did, or could not do. */
  note: string | null;
  problem: string | null;
  /** The draft before this correction; null while there is none, or when nothing changed. */
  before: BoardCandidateBefore | null;
}

export const isBoardReturnPending = (r: BoardCandidateReturn | null): boolean => r?.state === 'waiting' || r?.state === 'running';

export interface BoardCandidate extends BoardCandidateDraft {
  id: string;
  status: BoardCandidateStatus;
  foundAt: string;
  /** Who made the notice or marked it 不要, and when; null while nobody has. */
  decidedAt: string | null;
  decidedByName: string | null;
  /** The notice made of it, for a person who may open that notice. */
  postId: string | null;
  returned: BoardCandidateReturn | null;
}

/**
 * none: never searched; waiting: the Bot has not taken it yet; stalled: it has not for too long (the button works
 * again); running: the Bot is reading; done / failed: how the last one ended.
 */
export type BoardSearchState = 'none' | 'waiting' | 'stalled' | 'running' | 'done' | 'failed';

export interface BoardSearchStatus {
  /** False where no Bot is connected (the demo): the button is not offered. */
  available: boolean;
  state: BoardSearchState;
  /** When it ended, or was asked for while it has not. */
  at: string | null;
  byName: string | null;
  /** New messages and mails read, drafts found, and what was left for the next search. */
  messages: number;
  found: number;
  backlog: number;
  problem: string | null;
}

export interface BoardCandidatesResponse {
  list: BoardCandidateList;
  items: BoardCandidate[];
  openTotal: number;
  search: BoardSearchStatus;
}

export interface BoardCandidateResponse {
  candidate: BoardCandidate;
}

export function boardCandidateStatus(c: { state: BoardCandidateState; endsOn: string | null }, today: string): BoardCandidateStatus {
  return c.state === 'open' && c.endsOn !== null && c.endsOn < today ? 'expired' : c.state;
}
