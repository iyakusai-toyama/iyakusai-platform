import { constants, createHash, createPublicKey, publicEncrypt, randomBytes, type KeyObject } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppUpdateFile } from '../../shared/app-update.js';
import {
  CLAUDE_TOKEN_EDITORS,
  CLAUDE_TOKEN_LIMITS,
  CLAUDE_TOKEN_PHASE_LABELS,
  CLAUDE_TOKEN_PHASES,
  CLAUDE_TOKEN_REAUTH_REQUIRED,
  claudeTokenShapeProblem,
  isActiveClaudeTokenPhase,
  type ClaudeTokenEditors,
  type ClaudeTokenHost,
  type ClaudeTokenPhase,
  type ClaudeTokenPrint,
  type ClaudeTokenRequestView,
  type ClaudeTokenResponse,
  type ClaudeTokenStatus,
} from '../../shared/claude-token.js';
import { DomainError, type User } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import { removeInFolder, writeInFolder } from './app-update.js';
import type { WatchNotice } from './watch-checks.js';

// 設定 › Bot の AI（Claude）(2026-12-11, ../../../../docs/contracts/claude-token.md, claude-token v1). The app reads the
// host tool's folder (SMM_CLAUDE_TOKEN_DIR, /data/claude-token/ in the container) and writes request.json there,
// nothing else: it never creates the folder, never writes status.json or host.json, and never writes or keeps the token
// itself. The token is sealed with the public key of host.json (RSA-OAEP with SHA-256 for both OAEP and MGF1, as the
// host opens it with `openssl pkeyutl`), and only its length and the first 8 hex digits of its SHA-256 are written,
// shown or posted. Without a readable host.json the feature does not exist for the screen and every write is refused
// (409), so the app may go out before the host tool. Every condition is checked again on the server from the files read
// at that moment, and the files are read and the request written without a pause in between (no await). As
// システムの更新: the result is posted once to #システム課only through the Bot (ops/watch.ts), and a request the host
// has not taken may be withdrawn (the host takes one by one rename).

export const CLAUDE_TOKEN_FILES = { host: 'host.json', request: 'request.json', status: 'status.json' } as const;

/** The default folder in the container (the host's ~/app/state/claude-token/). */
export const DEFAULT_CLAUDE_TOKEN_DIR = '/data/claude-token';

const MAX_FILE_BYTES = 64 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX8 = /^[0-9a-f]{8}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** OAEP with SHA-256 seals at most the key's bytes less 2 × 32 + 2. */
const OAEP_SHA256_OVERHEAD = 66;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** Anything that looks like an Anthropic token, in a text from the host (never expected there: a second guard). */
const SECRET = /sk-ant-[A-Za-z0-9_-]+/g;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isIso = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));
/** A string of at most `max` characters, its controls made spaces and anything like a token masked. */
const cleanText = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? maskSecrets(v.replace(CONTROLS, ' ')).trim() : null);

/** Masks anything that looks like a token (a text from the host shown or posted as it is). */
export const maskSecrets = (text: string): string => text.replace(SECRET, 'sk-ant-…');

class ShapeError extends Error {}
const shape = (what: string): never => {
  throw new ShapeError(what);
};

/** What may be shown of a token: its length and the first 8 hex digits of its SHA-256. */
export function tokenPrint(token: string): ClaudeTokenPrint {
  return { length: token.length, sha256: createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 8) };
}

function print(v: unknown, what: string): ClaudeTokenPrint {
  if (!isObject(v) || typeof v.length !== 'number' || !Number.isInteger(v.length) || v.length < 1 || v.length > 10_000) return shape(what);
  if (typeof v.sha256 !== 'string' || !HEX8.test(v.sha256)) return shape(what);
  return { length: v.length, sha256: v.sha256 };
}

function person(v: unknown, required: boolean): { userId: string; name: string } {
  if (!isObject(v)) return shape('requestedBy');
  const userId = cleanText(v.userId, 200);
  const name = cleanText(v.name, 200);
  if (userId === null || name === null || (required && !userId)) return shape('requestedBy');
  return { userId, name };
}

/** The fingerprint of a public key: the SHA-256 of its SPKI DER, 64 hex digits (§3). */
export function keyFingerprint(key: KeyObject): string {
  return createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
}

/** host.json read and checked (§3), with the key to seal with (null when the host does not accept requests). */
export interface ParsedHost {
  host: ClaudeTokenHost;
  key: KeyObject | null;
  /** The longest token the key can seal and the host takes. */
  maxTokenLength: number;
}

export function parseHost(raw: unknown): ParsedHost {
  if (!isObject(raw) || raw.version !== 1) return shape('version');
  if (typeof raw.accepting !== 'boolean') return shape('accepting');
  const reason = raw.reason === undefined || raw.reason === null ? '' : cleanText(raw.reason, 500);
  if (reason === null) return shape('reason');
  if (!isIso(raw.checkedAt)) return shape('checkedAt');
  if (raw.keyCreatedAt !== undefined && raw.keyCreatedAt !== null && !isIso(raw.keyCreatedAt)) return shape('keyCreatedAt');
  const maxTokenLength = raw.maxTokenLength;
  if (typeof maxTokenLength !== 'number' || !Number.isInteger(maxTokenLength) || maxTokenLength < CLAUDE_TOKEN_LIMITS.minLength) return shape('maxTokenLength');
  const current = raw.current === null || raw.current === undefined ? null : print(raw.current, 'current');
  if (raw.cancellable !== undefined && typeof raw.cancellable !== 'boolean') return shape('cancellable');
  let key: KeyObject | null = null;
  let limit = Math.min(maxTokenLength, CLAUDE_TOKEN_LIMITS.maxLength);
  const fingerprint = typeof raw.keyFingerprint === 'string' ? raw.keyFingerprint : '';
  if (raw.accepting || raw.publicKey) {
    // The key must be a public RSA key of at least 3072 bits, and its fingerprint the one declared.
    if (typeof raw.publicKey !== 'string' || raw.publicKey.length > 8192 || !HEX64.test(fingerprint)) return shape('publicKey・keyFingerprint');
    try {
      key = createPublicKey({ key: raw.publicKey, format: 'pem' });
    } catch {
      return shape('publicKey');
    }
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (key.asymmetricKeyType !== 'rsa' || bits < CLAUDE_TOKEN_LIMITS.minKeyBits) return shape('publicKey');
    if (keyFingerprint(key) !== fingerprint) return shape('keyFingerprint');
    limit = Math.min(limit, bits / 8 - OAEP_SHA256_OVERHEAD);
  }
  return {
    host: {
      accepting: raw.accepting && key !== null,
      reason,
      keyFingerprint: fingerprint,
      keyCreatedAt: typeof raw.keyCreatedAt === 'string' ? raw.keyCreatedAt : null,
      maxTokenLength: limit,
      current,
      checkedAt: raw.checkedAt,
      cancellable: raw.cancellable === true,
    },
    key,
    maxTokenLength: limit,
  };
}

export function parseStatus(raw: unknown): ClaudeTokenStatus {
  if (!isObject(raw) || raw.version !== 1) return shape('version');
  if (!CLAUDE_TOKEN_PHASES.includes(raw.phase as ClaudeTokenPhase)) return shape('phase');
  const requestId = raw.requestId === null && raw.phase === 'refused' ? null : typeof raw.requestId === 'string' && HEX32.test(raw.requestId) ? raw.requestId : undefined;
  if (requestId === undefined) return shape('requestId');
  const message = cleanText(raw.message, 500);
  if (message === null) return shape('message');
  const token = raw.token === null || raw.token === undefined ? null : print(raw.token, 'token');
  const model = raw.model === null || raw.model === undefined ? null : typeof raw.model === 'string' && MODEL.test(raw.model) ? raw.model : undefined;
  if (model === undefined) return shape('model');
  if (!isIso(raw.startedAt) || !isIso(raw.updatedAt)) return shape('startedAt・updatedAt');
  if (raw.finishedAt !== undefined && raw.finishedAt !== null && !isIso(raw.finishedAt)) return shape('finishedAt');
  return {
    requestId,
    phase: raw.phase as ClaudeTokenPhase,
    message,
    token,
    model,
    requestedBy: person(raw.requestedBy, false),
    startedAt: raw.startedAt,
    updatedAt: raw.updatedAt,
    finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : null,
  };
}

/** request.json as the screen sees it: never the sealed token. */
export function parseRequest(raw: unknown): ClaudeTokenRequestView {
  if (!isObject(raw) || raw.version !== 1 || raw.kind !== 'replace') return shape('version・kind');
  if (typeof raw.id !== 'string' || !HEX32.test(raw.id)) return shape('id');
  if (typeof raw.sealed !== 'string') return shape('sealed');
  if (!isIso(raw.requestedAt)) return shape('requestedAt');
  return { id: raw.id, token: print(raw.token, 'token'), requestedAt: raw.requestedAt, requestedBy: person(raw.requestedBy, true) };
}

/** One file of the folder, read as the contract says; never throws. */
function readFile<T>(file: string, parse: (raw: unknown) => T): AppUpdateFile<T> {
  let buf: Buffer;
  try {
    if (statSync(file).size > MAX_FILE_BYTES) return { state: 'unreadable', reason: 'ファイルが大きすぎます。' };
    buf = readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable', reason: 'ファイルを開けません。' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(buf.toString('utf8'));
  } catch {
    return { state: 'unreadable', reason: 'JSON として読めません。' };
  }
  try {
    return { state: 'ok', value: parse(raw) };
  } catch (err) {
    if (err instanceof ShapeError) return { state: 'unreadable', reason: `中身の形が取り決めと違います（${err.message}）。` };
    return { state: 'unreadable', reason: '中身を読めません。' };
  }
}

/**
 * Seals `token` for the host (§6): RSA-OAEP with SHA-256 (Node uses the OAEP hash for MGF1 too), an empty label,
 * base64. The host opens it with `openssl pkeyutl -decrypt -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256
 * -pkeyopt rsa_mgf1_md:sha256` (app/tests/unit/claude-token-openssl.test.ts runs the host tool on it).
 */
export function sealToken(key: KeyObject, token: string): string {
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(token, 'utf8')).toString('base64');
}

function jstClock(iso: string): string {
  const d = new Date(Date.parse(iso) + 9 * HOUR_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

interface Snapshot {
  host: AppUpdateFile<ParsedHost>;
  status: AppUpdateFile<ClaudeTokenStatus>;
  request: AppUpdateFile<ClaudeTokenRequestView>;
}

const NOT_INSTALLED = 'この機能はサーバーに置かれていません（サーバーの道具の申告 host.json がありません）。';

/** Why no request may be written now, or null (host.json readable). */
export function blockedReason(s: Snapshot, now: number, sent: { id: string; at: number } | null): string | null {
  if (s.host.state !== 'ok') return NOT_INSTALLED;
  const host = s.host.value.host;
  if (s.request.state === 'ok') return '前の依頼を、サーバーの道具がまだ受け付けていません。';
  if (s.request.state === 'unreadable') return `依頼のファイル（request.json）が残っていて読めません（${s.request.reason}）。サーバーの道具を確認してください。`;
  if (s.status.state === 'unreadable') return `状態（status.json）を読めないため、今は入れ替えられません（${s.status.reason}）。`;
  if (s.status.state === 'ok' && isActiveClaudeTokenPhase(s.status.value.phase)) return `入れ替えが進んでいます（${CLAUDE_TOKEN_PHASE_LABELS[s.status.value.phase]}）。終わってから依頼できます。`;
  if (sent && now - sent.at < 10 * 60_000 && !answered(s.status, sent)) return 'サーバーの道具が依頼を受け付けるのを待っています。';
  if (!host.accepting) return host.reason || 'サーバーの道具が、今は受け付けていません。';
  if (now - Date.parse(host.checkedAt) > CLAUDE_TOKEN_LIMITS.expiredHours * HOUR_MS) {
    return `サーバーの道具が ${CLAUDE_TOKEN_LIMITS.expiredHours} 時間以上動いていません（最後の確認 ${jstClock(host.checkedAt)}）。サーバーの道具を確認してください。`;
  }
  if (sent && now - sent.at < CLAUDE_TOKEN_LIMITS.requestGapMs) return '依頼は 1 分に 1 回までです。少し待ってから再読み込みしてください。';
  return null;
}

/** Why the waiting request cannot be withdrawn now, or null (also when none waits). */
export function cancelBlockedReason(s: Snapshot): string | null {
  if (s.host.state !== 'ok' || s.request.state === 'missing') return null;
  if (s.request.state === 'unreadable') return '依頼のファイル（request.json）を読めないため、取り消せません。サーバーの道具を確認してください。';
  if (s.status.state === 'unreadable') return `状態（status.json）を読めないため、取り消せません（${s.status.reason}）。`;
  if (s.status.state === 'ok' && isActiveClaudeTokenPhase(s.status.value.phase)) return '入れ替えが進んでいるため、取り消せません。';
  if (!s.host.value.host.cancellable) return 'サーバーの道具が取り消しに対応していません。';
  return null;
}

function answered(status: AppUpdateFile<ClaudeTokenStatus>, sent: { id: string; at: number }): boolean {
  if (status.state !== 'ok') return false;
  const s = status.value;
  return s.requestId === sent.id || (s.requestId === null && Date.parse(s.updatedAt) >= sent.at - 1000);
}

export interface ClaudeTokenServiceOptions {
  /** The host tool's folder (SMM_CLAUDE_TOKEN_DIR, else /data/claude-token). */
  dir: string;
  /** Who may replace the token (CLAUDE_TOKEN_EDITORS unless a test says otherwise). */
  editors?: ClaudeTokenEditors;
  now?: () => number;
  /** Removes a file of the folder (removeInFolder; the tests take the request as the host would, just before). */
  remove?: (dir: string, name: string) => void;
}

export class ClaudeTokenService {
  readonly dir: string;
  readonly editors: ClaudeTokenEditors;
  private readonly now: () => number;
  private readonly remove: (dir: string, name: string) => void;
  private sent: { id: string; at: number } | null = null;
  private withdrawn: { id: string; at: number } | null = null;

  constructor(options: ClaudeTokenServiceOptions) {
    this.dir = options.dir;
    this.editors = options.editors ?? CLAUDE_TOKEN_EDITORS;
    this.now = options.now ?? Date.now;
    this.remove = options.remove ?? removeInFolder;
  }

  private file(name: keyof typeof CLAUDE_TOKEN_FILES): string {
    return join(this.dir, CLAUDE_TOKEN_FILES[name]);
  }

  private snapshot(): Snapshot {
    const host = readFile(this.file('host'), parseHost);
    if (host.state !== 'ok') return { host, status: { state: 'missing' }, request: { state: 'missing' } };
    return { host, status: readFile(this.file('status'), parseStatus), request: readFile(this.file('request'), parseRequest) };
  }

  private respond(s: Snapshot, now: number): ClaudeTokenResponse {
    const blocked = blockedReason(s, now, this.sent);
    const cancelBlocked = cancelBlockedReason(s);
    const parsed = s.host.state === 'ok' ? s.host.value : null;
    return {
      readAt: new Date(now).toISOString(),
      installed: parsed !== null,
      editors: this.editors,
      host: parsed?.host ?? null,
      stale: parsed !== null && now - Date.parse(parsed.host.checkedAt) > CLAUDE_TOKEN_LIMITS.staleHours * HOUR_MS,
      status: s.status,
      request: s.request,
      canRequest: blocked === null,
      blocked,
      maxTokenLength: parsed?.maxTokenLength ?? CLAUDE_TOKEN_LIMITS.maxLength,
      canCancel: s.request.state === 'ok' && cancelBlocked === null,
      cancelBlocked,
      withdrawnId: this.withdrawn && now - this.withdrawn.at < CLAUDE_TOKEN_LIMITS.withdrawnShownMs ? this.withdrawn.id : null,
    };
  }

  view(): ClaudeTokenResponse {
    return this.respond(this.snapshot(), this.now());
  }

  /** status.json for the notices (missing without a readable host.json: the feature is not there). */
  status(): AppUpdateFile<ClaudeTokenStatus> {
    return this.snapshot().status;
  }

  /**
   * Seals `token` (trimmed) and writes request.json by `by`, after checking every condition on the files as they are
   * now. Throws a DomainError (409, or 400 for a token of the wrong shape) whose message never contains the token.
   * Synchronous from the reading to the rename.
   */
  replace(token: string, by: { userId: string; name: string }): ClaudeTokenResponse {
    const now = this.now();
    const s = this.snapshot();
    if (s.host.state !== 'ok') throw new DomainError('conflict', NOT_INSTALLED);
    const problem = claudeTokenShapeProblem(token, s.host.value.maxTokenLength);
    if (problem) throw new DomainError('validation', problem);
    const blocked = blockedReason(s, now, this.sent);
    if (blocked) throw new DomainError('conflict', blocked);
    const { host, key } = s.host.value;
    if (!key) throw new DomainError('conflict', host.reason || 'サーバーの道具が、今は受け付けていません。');
    const id = randomBytes(16).toString('hex');
    const body = {
      version: 1,
      id,
      kind: 'replace',
      keyFingerprint: host.keyFingerprint,
      sealed: sealToken(key, token),
      token: tokenPrint(token),
      requestedAt: new Date(now).toISOString(),
      requestedBy: by,
    };
    try {
      writeInFolder(this.dir, CLAUDE_TOKEN_FILES.request, `${JSON.stringify(body, null, 2)}\n`);
    } catch {
      throw new HttpError(503, { error: 'unavailable', message: '依頼のファイルを書けませんでした。サーバーの道具の置き場（権限）を確認してください。' });
    }
    this.sent = { id, at: now };
    return this.respond(this.snapshot(), now);
  }

  /** Withdraws the waiting request `id` (§13): removes request.json in one operation, as app-update's cancel. */
  cancel(id: string): ClaudeTokenResponse {
    const now = this.now();
    const s = this.snapshot();
    if (s.host.state !== 'ok') throw new DomainError('conflict', NOT_INSTALLED);
    if (s.request.state === 'missing') {
      throw new DomainError('conflict', '取り消す依頼がありません。サーバーの道具がすでに受け付けたか、取り消し済みです。再読み込みしてください。');
    }
    const blocked = cancelBlockedReason(s);
    if (blocked) throw new DomainError('conflict', blocked);
    if (s.request.state !== 'ok' || s.request.value.id !== id) {
      throw new DomainError('conflict', '待っている依頼が変わりました。再読み込みしてから、取り消すか確認してください。');
    }
    try {
      this.remove(this.dir, CLAUDE_TOKEN_FILES.request);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new DomainError('conflict', 'サーバーの道具がすでに受け付けたため、取り消せませんでした。進み具合を確認してください。');
      }
      throw new HttpError(503, { error: 'unavailable', message: '依頼のファイルを削除できませんでした。サーバーの道具の置き場（権限）を確認してください。' });
    }
    if (this.sent?.id === id) this.sent = null;
    this.withdrawn = { id, at: now };
    return this.respond(this.snapshot(), now);
  }
}

// ---- the notices (to #システム課only through the Bot, with those of 期限と見張り)

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The notice of a finished run: once per request, while the run is younger than noticeDays. */
export function claudeTokenNotices(status: AppUpdateFile<ClaudeTokenStatus>, delivered: Readonly<Record<string, string>>, now: number, link: string | null): WatchNotice[] {
  if (status.state !== 'ok') return [];
  const s = status.value;
  if (isActiveClaudeTokenPhase(s.phase)) return [];
  const ended = Date.parse(s.finishedAt ?? s.updatedAt);
  if (!Number.isFinite(ended) || now - ended > CLAUDE_TOKEN_LIMITS.noticeDays * DAY_MS) return [];
  const id = `ctk:${s.requestId ?? `t${ended}`}:${s.phase}`;
  if (delivered[id]) return [];
  const name = clip(s.requestedBy.name, 40) || '不明';
  const why = clip(maskSecrets(s.message), 200) || '理由は書かれていません';
  const print = s.token ? `指紋 ${s.token.sha256}・` : '';
  const tail = link ? ` 画面：${link}` : '';
  if (s.phase === 'done') {
    return [{ id, level: 'ok', text: `【Bot の AI】Claude の長期トークンを入れ替え、試しの問い合わせで確認しました（${print}${s.model ?? 'モデル不明'}・${name}）。${tail}` }];
  }
  if (s.phase === 'failed') {
    return [{ id, level: 'alert', text: `【Bot の AI の入れ替えに失敗】${why}（${print}${name}）${tail}` }];
  }
  return [{ id, level: 'warn', text: `【Bot の AI】長期トークンの入れ替えの依頼は断られました（${why}・${name}）。${tail}` }];
}

// ---- routes

export interface ClaudeTokenRouteDeps {
  /** One who may replace the token (CLAUDE_TOKEN_EDITORS), or null: everyone else is answered 404. */
  viewer: (request: FastifyRequest) => User | null;
  /** When the password was last typed on this session (epoch ms), or null. */
  passwordAt: (request: FastifyRequest) => number | null;
  clock: () => string;
}

/**
 * The body of POST /api/claude-token/replace, checked by hand: a wrong body is refused with a fixed sentence, never
 * with what was sent (a validation library's message or details might quote the token).
 */
function tokenOf(body: unknown): string {
  if (!isObject(body) || Object.keys(body).length !== 1 || typeof body.token !== 'string' || body.token.length > 4096) {
    throw new DomainError('validation', 'トークンを貼り付けてから、もう一度お試しください。');
  }
  return body.token.trim();
}

function idOf(body: unknown): string {
  if (!isObject(body) || Object.keys(body).length !== 1 || typeof body.id !== 'string' || !HEX32.test(body.id)) {
    throw new DomainError('validation', '依頼の ID の形が正しくありません。再読み込みしてからやり直してください。');
  }
  return body.id;
}

/** GET /api/claude-token, POST /api/claude-token/replace and /cancel. Without the service, none exists (404). */
export function registerClaudeTokenRoutes(app: FastifyInstance, service: ClaudeTokenService | null, deps: ClaudeTokenRouteDeps): void {
  if (!service) return;
  const viewer = (request: FastifyRequest): User => {
    const user = deps.viewer(request);
    if (!user) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    return user;
  };

  app.get('/api/claude-token', async (request): Promise<ClaudeTokenResponse> => {
    viewer(request);
    return service.view();
  });

  app.post('/api/claude-token/replace', async (request): Promise<ClaudeTokenResponse> => {
    const user = viewer(request);
    const token = tokenOf(request.body);
    // The password typed again just now (POST /api/auth/reauth): the screen asks for it on every replacement.
    const typedAt = deps.passwordAt(request);
    if (typedAt === null || Date.parse(deps.clock()) - typedAt > CLAUDE_TOKEN_LIMITS.passwordFreshMs) {
      throw new HttpError(401, { error: CLAUDE_TOKEN_REAUTH_REQUIRED, message: '入れ替えるには、パスワードをもう一度入力してください。' });
    }
    return service.replace(token, { userId: user.id.slice(0, 200), name: user.displayName.slice(0, 200) });
  });

  // 取り消し (§13): withdrawing changes nothing of the Bot's settings, so the password is not asked again.
  app.post('/api/claude-token/cancel', async (request): Promise<ClaudeTokenResponse> => {
    viewer(request);
    return service.cancel(idOf(request.body));
  });
}
