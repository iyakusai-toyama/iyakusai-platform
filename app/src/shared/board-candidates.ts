import { bulletinPhase } from './bulletin.js';

// 掲示板の候補 (2026-12-28, ../../docs/bulletin.md): what the Bot found in the committee's Discord and mail that the members
// should be told, as a draft of a notice. Someone presses 今すぐ抽出する, the Bot reads what came in since the last time and
// hands the drafts in; a member corrects one and puts it on the board, or marks it as not needed. Nothing goes on the
// board by itself. Shared by the server and the screen.

export const BOARD_CANDIDATE_ID = /^bc_[0-9a-f]{16}$/;
export const BOARD_CANDIDATES_HREF = '#/board/candidates';
/** The form of a new notice, filled in from a candidate. */
export const boardFromCandidateHref = (id: string) => `#/board?new=1&from=${encodeURIComponent(id)}`;

export const BOARD_CANDIDATE_LIMITS = {
  /** Drafts one search may give. */
  items: 12,
  title: 80,
  body: 1500,
  reason: 120,
  /** Messages and mails a draft names as what it is from. */
  sources: 4,
  excerpt: 600,
  /** A draft nobody dealt with is taken off the list after these days. */
  openDays: 30,
  /** 処理済み shows at most this many. */
  handled: 100,
} as const;

/** open: to be dealt with; posted: a notice was made of it; dismissed: 不要; replaced: a later search gave a newer draft. */
export type BoardCandidateState = 'open' | 'posted' | 'dismissed' | 'replaced';
/** As the screen tells it: an open one whose day has passed, or that is too old, is 期限切れ. */
export type BoardCandidateStatus = BoardCandidateState | 'expired';
export const BOARD_CANDIDATE_STATUS_LABELS: Record<BoardCandidateStatus, string> = { open: '未処理', posted: '掲載済み', dismissed: '不要', replaced: '新しい候補あり', expired: '期限切れ' };

export const BOARD_CANDIDATE_LISTS = ['open', 'handled'] as const;
export type BoardCandidateList = (typeof BOARD_CANDIDATE_LISTS)[number];
export const BOARD_CANDIDATE_LIST_LABELS: Record<BoardCandidateList, string> = { open: '未処理', handled: '処理済み' };

export interface BoardCandidateSource {
  kind: 'discord' | 'mail';
  /** The channel (`#…`), or 委員会メール. */
  label: string;
  author: string;
  at: string;
  excerpt: string;
  /** The message in Discord; null for a mail. */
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

export interface BoardCandidate extends BoardCandidateDraft {
  id: string;
  status: BoardCandidateStatus;
  foundAt: string;
  /** Who made the notice or marked it 不要, and when; null while nobody has. */
  decidedAt: string | null;
  decidedByName: string | null;
  /** The notice made of it, for a person who may open that notice. */
  postId: string | null;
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

export function boardCandidateStatus(c: { state: BoardCandidateState; endsOn: string | null; foundAt: string }, today: string, now: string): BoardCandidateStatus {
  if (c.state !== 'open') return c.state;
  const old = Date.parse(now) - Date.parse(c.foundAt) > BOARD_CANDIDATE_LIMITS.openDays * 86_400_000;
  return old || bulletinPhase({ status: 'open', startsOn: null, endsOn: c.endsOn }, today) === 'ended' ? 'expired' : 'open';
}
