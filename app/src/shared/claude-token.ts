import type { AppUpdateFile } from './app-update.js';

/**
 * 設定 › Bot の AI（Claude）(2026-12-11, ../../../docs/contracts/claude-token.md, claude-token v1): the long-lived token
 * the Bot, the task suggestions and the minutes' summaries use (env.CLAUDE_CODE_OAUTH_TOKEN of the Bot's Claude
 * settings) is replaced from the screen. The app never writes the token anywhere: it seals it with the host tool's
 * public key (RSA-OAEP, SHA-256 for both OAEP and MGF1) and writes the sealed request in the folder the host prepares
 * (/data/claude-token/ in the container). The host tool opens it, keeps the settings before, writes the token, asks
 * Claude a short question inside core and goes back to the settings before when that fails. The files:
 * - host.json     written by the host only: whether it takes requests (and why not), its public key and the key's
 *                 fingerprint, the token now in the settings (length and the first 8 digits of its SHA-256), when
 *                 the host tool last wrote it. Without it (or unreadable), the feature is neither shown nor used.
 * - request.json  written by the app only: the sealed token, its length and fingerprint, who and when.
 * - status.json   written by the host only: how the last request went.
 * Shown, logged or posted of a token: its length and the first 8 hex digits of its SHA-256, never more.
 */

/**
 * Who may replace the token (and open the part): one constant. 'master' = マスター管理者 (the default, decided
 * 2026-12-11); 'access' = 権限管理者, as plan v1 (2-3) wrote it — to be switched only once the chair has said so.
 * The server answers everyone else 404 (docs/contracts/claude-token.md §11).
 */
export type ClaudeTokenEditors = 'master' | 'access';
// 2026-12-12 委員長「権限管理者全員に変えましょう」（それまでは 'master'）。
export const CLAUDE_TOKEN_EDITORS: ClaudeTokenEditors = 'access';

/** The phases of status.json. The first two are a run going on (no new request then). */
export const CLAUDE_TOKEN_PHASES = ['accepted', 'verifying', 'done', 'failed', 'refused'] as const;
export type ClaudeTokenPhase = (typeof CLAUDE_TOKEN_PHASES)[number];

export const isActiveClaudeTokenPhase = (phase: ClaudeTokenPhase): boolean => phase === 'accepted' || phase === 'verifying';

/** The phases in words. Whether a failed run went back to the settings before is the host's message. */
export const CLAUDE_TOKEN_PHASE_LABELS: Record<ClaudeTokenPhase, string> = {
  accepted: '受け付けました',
  verifying: '確認中',
  done: '入れ替えました',
  failed: '失敗しました',
  refused: '断られました',
};

export const CLAUDE_TOKEN_LIMITS = {
  /** A token's length after trimming (docs/contracts/claude-token.md §6; the host's MIN/MAX_TOKEN_LENGTH). */
  minLength: 40,
  maxLength: 300,
  /** The host's key is RSA of at least this many bits (3072: up to 318 bytes sealed with OAEP-SHA256). */
  minKeyBits: 3072,
  /** The password typed again (POST /api/auth/reauth) counts for this long. */
  passwordFreshMs: 2 * 60_000,
  /** A request is written at most once in this long. */
  requestGapMs: 60_000,
  /** The screen asks again this often while a request waits or a run goes on. */
  pollMs: 5_000,
  /** host.json older than this is shown with a warning (the host tool rewrites it every hour)... */
  staleHours: 3,
  /** ...and older than this, no request is written (the tool has stopped: a request would only wait). */
  expiredHours: 24,
  /** The result of a run is posted to Discord while it is younger than this. */
  noticeDays: 7,
  /** A request waiting this long is said to be left (the host takes one within seconds). */
  pendingTooLongMs: 15 * 60_000,
  /** A withdrawn request is told to the other screens this long. */
  withdrawnShownMs: 15 * 60_000,
} as const;

/** What may be shown of a token: its length and the first 8 hex digits of its SHA-256. */
export interface ClaudeTokenPrint {
  length: number;
  sha256: string;
}

/** host.json as the screen sees it (the public key stays on the server). */
export interface ClaudeTokenHost {
  accepting: boolean;
  /** Why not, when not accepting (empty otherwise). */
  reason: string;
  keyFingerprint: string;
  keyCreatedAt: string | null;
  maxTokenLength: number;
  /** The token in the Bot's settings now, or null when there is none. */
  current: ClaudeTokenPrint | null;
  /** When the host tool last wrote host.json (every hour and after each run). */
  checkedAt: string;
  /** The host takes a request by one rename: one it has not taken may be withdrawn (§13). */
  cancellable: boolean;
}

/** status.json as read (its version field left out). */
export interface ClaudeTokenStatus {
  /** The request's id; null when the host refused a request whose id it could not read. */
  requestId: string | null;
  phase: ClaudeTokenPhase;
  message: string;
  token: ClaudeTokenPrint | null;
  /** The model that answered the trial question (done only). */
  model: string | null;
  requestedBy: { userId: string; name: string };
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/** request.json as the screen sees it (never the sealed token). */
export interface ClaudeTokenRequestView {
  id: string;
  token: ClaudeTokenPrint;
  requestedAt: string;
  requestedBy: { userId: string; name: string };
}

/** GET /api/claude-token (the editors only; 404 for everyone else and without the Discord login). */
export interface ClaudeTokenResponse {
  readAt: string;
  /** host.json is there and readable. false: the feature is not set up on this server (the part is not listed). */
  installed: boolean;
  editors: ClaudeTokenEditors;
  host: ClaudeTokenHost | null;
  /** host.json is older than staleHours. */
  stale: boolean;
  status: AppUpdateFile<ClaudeTokenStatus>;
  /** A request.json the host has not taken yet. */
  request: AppUpdateFile<ClaudeTokenRequestView>;
  /** The token may be replaced now (the password is asked on pressing). */
  canRequest: boolean;
  /** Why not, in one sentence (null when it may). */
  blocked: string | null;
  /** The token longest accepted now (the host's and the key's limit). */
  maxTokenLength: number;
  canCancel: boolean;
  cancelBlocked: string | null;
  /** The id of the request this server withdrew in the last withdrawnShownMs, else null. */
  withdrawnId: string | null;
}

/** POST /api/claude-token/replace: the token pasted (trimmed by the server too). */
export interface ClaudeTokenReplaceBody {
  token: string;
}

/** POST /api/claude-token/cancel: the id of the waiting request the screen showed. */
export interface ClaudeTokenCancelBody {
  id: string;
}

/** The error of POST /api/claude-token/replace when the password was not typed again just now (401). */
export const CLAUDE_TOKEN_REAUTH_REQUIRED = 'claude_token_reauth_required';

/**
 * Why a pasted token (already trimmed) is not of the shape the host takes, or null: 40 to `max` characters of
 * printable ASCII without spaces (§6). Loose on purpose: the exact shape of `claude setup-token`'s output is not
 * fixed here, so a future token is not refused by the screen; anything else fails the host's trial question and is
 * put back. Never says anything of the token itself.
 */
export function claudeTokenShapeProblem(token: string, max: number = CLAUDE_TOKEN_LIMITS.maxLength): string | null {
  if (token.length === 0) return 'トークンを貼り付けてください。';
  if (!/^[\x21-\x7e]+$/.test(token)) return 'トークンに空白や使えない文字が含まれています。`claude setup-token` が表示した文字列だけを貼り付けてください。';
  if (token.length < CLAUDE_TOKEN_LIMITS.minLength) return `トークンが短すぎます（${CLAUDE_TOKEN_LIMITS.minLength} 文字以上）。途中までしかコピーされていないかもしれません。`;
  if (token.length > max) return `トークンが長すぎます（${max} 文字まで）。ほかの文字も一緒にコピーされていないか確認してください。`;
  return null;
}

/** 「108 文字・0123abcd」 */
export const claudeTokenPrintText = (p: ClaudeTokenPrint): string => `${p.length} 文字・指紋 ${p.sha256}`;
