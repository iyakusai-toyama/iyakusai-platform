import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { HANDLING_STATUSES, LIMITS, type ApiError, type FaultState, type SessionResponse, type SessionStartup, type SessionUser } from '../../shared/api.js';
import { BANK_CALLBACK_PATH } from '../../shared/bank.js';
import { departmentOrderFromAssignments } from '../../shared/departments.js';
import { departmentsOfLabel, TEMPORARY_STAFF_DEPARTMENT } from '../../shared/mailbox.js';
import { installAccount, type AccountRuntime } from '../account/http.js';
import { registerDepartmentRoleRoutes } from '../discord-auth/department-roles-routes.js';
import { registerMemberNameRoutes } from '../discord-auth/member-names-routes.js';
import { registerAuthSettingsRoutes } from '../discord-auth/auth-settings-routes.js';
import { installDiscordAuth, singleCookie, type DiscordAuthRuntime } from '../discord-auth/http.js';
import { OIDC_CONSENT_PATH, OIDC_SERVER_PATHS, registerOidcRoutes } from '../oidc/routes.js';
import { MCP_CONSENT_PATH, MCP_SERVER_PATHS, registerMcpRoutes, type McpRoutesHandle } from '../mcp/routes.js';
import type { McpRuntime } from '../mcp/runtime.js';
import { mcpWriteRoutes } from '../mcp/tools.js';
import { isTemporaryStaffLoginId } from '../discord-auth/temporary-staff.js';
import { followDepartmentOrder } from '../assignments/order.js';
import { registerAssignmentsRoutes } from '../assignments/routes.js';
import type { AssignmentsStore } from '../assignments/store.js';
import { boardDepartments, registerBulletinRoutes } from '../bulletin/routes.js';
import type { ClaimNotifier } from '../books/claims/notice.js';
import type { BulletinStore } from '../bulletin/store.js';
import type { BoardCandidates } from '../bulletin/candidates.js';
import type { NewsService } from '../news/service.js';
import { registerVaultRoutes, type VaultRuntime } from '../vault/routes.js';
import { registerArchiveRoutes } from '../archives/routes.js';
import type { GchatArchive } from '../archives/gchat.js';
import type { ArchivesAccessStore } from '../archives/access.js';
import { registerSiteEditorRoutes, type SiteEditorRuntime } from '../site-editor/routes.js';
import { registerDecisionRoutes } from '../decisions/routes.js';
import type { DecisionsStore } from '../decisions/store.js';
import { registerDemoBooks, type DemoBooks } from '../payments/demo.js';
import { registerDayOfRoutes } from '../dayof/routes.js';
import type { DayOfStore } from '../dayof/store.js';
import { assertMappedUsers, ConfigError, IDENTITY_HEADER, isValidIdentity, normalizeAddress, type AuthConfig, type TrustedProxyAuth } from '../auth.js';
import { MockInboundConnector, type MockConnectorOptions } from '../connector/mock.js';
import type { InboundConnector } from '../connector/types.js';
import { findUser } from '../domain/access.js';
import { isVerifiedCommitteeReader, syntheticCommitteeReader } from '../domain/shared-mail-policy.js';
import { accessMatrix, auditLog, releaseMockBatch, setGrant } from '../domain/admin.js';
import { getAttachment, getReceipt, getThread, labelFacets, listThreads, mailboxSummaries } from '../domain/queries.js';
import { inboxLabels, listInbox } from '../domain/inbox.js';
import { createSeedState } from '../domain/seed.js';
import type { StateStore } from '../domain/store.js';
import { applyBatches, fetchAll } from '../domain/sync.js';
import { addNote, assigneeCandidates, updateTriage } from '../domain/triage.js';
import { DomainError, type AppState, type User } from '../domain/types.js';
import { attachBotDatasource, BOT_DATASOURCE_PATH } from '../datasource/bot-datasource.js';
import { WORKER_PATHS as MINUTES_WORKER_PATHS } from '../minutes/routes.js';
import { INGEST_PATH } from '../mailbox/ingest.js';
import { APPROVAL_NOTICE_MAX_TARGETS, approvalNoticeText, type ApprovalNotifier } from '../mailbox/approval-notice.js';
import { registerMailboxRoutes, type MailboxRuntime } from '../mailbox/routes.js';
import { registerDemoMailSend, type DemoMailSend } from '../demo-extras/mail-send.js';
import { registerDemoMinutes, type DemoMinutes } from '../demo-extras/minutes.js';
import { registerDemoSiteLaunchers } from '../demo-extras/site-launchers.js';
import { attachRentalDriveSync, SYNC_ACK_PATH } from '../rental/drive-sync.js';
import { registerRentalRoutes, type RentalRuntime } from '../rental/routes.js';
import { registerPwaRoutes } from '../pwa/routes.js';
import { registerPushRoutes } from '../push/routes.js';
import { availableKinds, type PushService } from '../push/service.js';
import { approvalPush, bulletinPush, claimPush, linePush } from '../push/messages.js';
import { registerTaskRoutes, type TaskRuntime } from '../tasks/routes.js';
import { AssistantServiceError } from '../assistant/client.js';
import { registerAssistantRoutes, type AssistantRuntime } from '../assistant/routes.js';
import { attachmentDisposition } from './content-disposition.js';
import { registerAvailabilityRoutes, type AvailabilityOptions, type AvailabilityRuntime } from '../availability/routes.js';
import { AvailabilityService } from '../availability/service.js';
import { registerCalendarRoutes, type CalendarRuntime } from '../calendar/routes.js';
import { HttpError } from './http-error.js';
import { registerLineRoutes, type LineRuntime } from './line-routes.js';
import { discordPeople, rolloverRuntime, statePeople } from '../rollover/compose.js';
import { registerRolloverRoutes } from '../rollover/routes.js';
import type { RolloverStore } from '../rollover/store.js';
import { registerSystemStatusRoutes, type SystemStatus } from '../ops/system-status.js';
import { registerWatchRoutes, type WatchService } from '../ops/watch.js';
import type { FeatureSettings } from '../ops/feature-settings.js';
import { registerFeatureSettingsRoutes } from '../ops/feature-settings-routes.js';
import { registerAppUpdateRoutes, type AppUpdateService } from '../ops/app-update.js';
import { registerUpdateLogRoutes, type UpdateLogService } from '../ops/update-log.js';
import { registerClaudeTokenRoutes, type ClaudeTokenService } from '../ops/claude-token.js';
import { BOT_BOARD_PATH } from '../datasource/bot-board.js';
import { BOT_NEWS_PATH } from '../datasource/bot-news.js';
import { BOT_WATCH_PATH } from '../datasource/bot-watch.js';
import type { OrganizationsStore } from '../organizations/store.js';
import type { MailFiles } from '../books/filebox/from-mail.js';
import { FILEBOX_INGEST_PATH_LIST } from '../books/filebox/ingest-routes.js';
import { canReplyLine } from '../line/access.js';
import { DISCORD_LINE_PATHS } from '../line/discord.js';
import { GAS_SEND_PATHS } from '../connect/gas-routes.js';
import { registerGatchanRoutes } from '../gatchan/routes.js';
import { registerEnvelopeRoutes } from '../envelope/routes.js';
import { registerPassUseRoutes } from '../pass-uses/routes.js';
import type { PassUseStore } from '../pass-uses/store.js';
import { printFormMembers } from '../print-forms/members.js';
import { registerPrintFormRoutes } from '../print-forms/routes.js';
import type { ToolAccess } from '../bundled-tool/routes.js';
import { APP_CSP } from './csp.js';
import { confirmLeft, installConfirmGate } from './confirm-gate.js';
import { registerSiteStatsRoutes } from '../site-stats/routes.js';
import type { SiteStatsService } from '../site-stats/service.js';
import type { TagManagerConfig } from '../tag-manager/config.js';
import { registerTagManagerRoute, withTagManager } from '../tag-manager/routes.js';
import type { SessionLiveView } from '../../shared/live-view.js';
import type { LiveOwner } from '../live-view/pages.js';
import { registerLiveViewRoutes } from '../live-view/routes.js';

export const SESSION_COOKIE = 'smm_demo_persona';

export interface AppOptions {
  store: StateStore;
  clock?: () => string;
  staticDir?: string | null;
  /** GATCHAN, the poster tool (印刷 tab, 2026-11-30): its built files. Absent or missing: /gatchan/ explains it is not here. */
  gatchanDir?: string | null;
  /** The envelope tool (印刷 tab, 2026-11-30): its files. Absent or missing: /envelope/ explains it is not here. */
  envelopeDir?: string | null;
  /** The blank forms of 印刷 › 申請用紙 (2026-12-25): their folder. Absent or missing: the screen shows nothing about them. */
  printFormsDir?: string | null;
  /** Port the server listens on; the Host header must name a loopback host with exactly this port. */
  listenPort: number;
  /** Test seam: replaces the explicit mock connector (e.g. with a delayed one). */
  createConnector?: (options: MockConnectorOptions) => InboundConnector;
  /**
   * The demo's 「サンプルをリセット」: the fresh synthetic state (2026-12-16). Absent: createSeedState. The demo's full
   * data (SMM_DEMO_DATA=full) gives the state with its extra layer, so a reset keeps the persona with every permission.
   */
  reseed?: (now: string) => Promise<AppState>;
  /** Defaults to the loopback demo persona mode. */
  auth?: AuthConfig;
  /** LINE inbox (mock connector only). Absent: no LINE routes exist. */
  line?: LineRuntime;
  /** Task gateway to the separate Task service. Absent: the task API answers "not configured". */
  tasks?: TaskRuntime | null;
  /** Bot tab (IyakusaiBot). Absent: the assistant API answers ASSISTANT_DISABLED (404). */
  assistant?: AssistantRuntime | null;
  /** Required with auth mode "account": the login service and its composition. */
  account?: AccountRuntime;
  /** Rental ledger and phone screen. Absent: the rental API answers "not configured". */
  rental?: RentalRuntime | null;
  /** Required with auth mode "discord": the Discord account login. */
  discord?: DiscordAuthRuntime;
  /** Discord login only: the committee mailbox (SQLite). Replaces the synthetic inbox routes. */
  mailbox?: MailboxRuntime | null;
  /** The committee calendar (SQLite beside the mail, or the demo's). Absent: the calendar API answers 404. */
  calendar?: CalendarRuntime | null;
  /** Free/busy from members' Google calendars (availability.sqlite3 and Google, or the demo's). Absent: off (enabled: false). */
  availability?: AvailabilityOptions | null;
  /** The server's state for access administrators (設定 › サーバーの状態). Absent: GET /api/system/status answers 404. */
  systemStatus?: SystemStatus | null;
  /** 設定 › 期限と見張り (2026-12-11, ops/watch.ts). Absent: its routes and POST /v1/bot/watch do not exist (404). */
  watch?: WatchService | null;
  /** 設定 › 機能の設定 (2026-12-11): the values saved on the screen; absent without the mail configuration. */
  featureSettings?: FeatureSettings | null;
  /**
   * 設定 › システムの更新 (2026-12-11, ops/app-update.ts): the host's update folder. Used with the Discord login only
   * (the password typed again); absent: its routes do not exist (404) and no update notice is given.
   */
  appUpdate?: AppUpdateService | null;
  /**
   * ログ › システムの更新 (2026-12-12, ops/update-log.ts): the record of changes and the button's runs. Absent: its route
   * does not exist (404).
   */
  updateLog?: UpdateLogService | null;
  /**
   * ログ › Webサイトの閲覧数 (2026-12-25, site-stats/): the website's figures from Google Analytics. Absent: its meta says
   * it is off, and ログ does not offer it.
   */
  siteStats?: SiteStatsService | null;
  /**
   * 設定 › Bot の AI（Claude）(2026-12-11, ops/claude-token.ts): the host tool's folder. Used with the Discord login only
   * (the password typed again); absent: its routes do not exist (404) and no notice is given.
   */
  claudeToken?: ClaudeTokenService | null;
  /** Discord login only: key of the Bot's read-only data source (POST /v1/bot/datasource, and GET /v1/bot/org with 部署の割り振り). Absent: the routes do not exist. */
  botDatasourceKey?: Buffer | null;
  /** The decision register (decisions.sqlite3). Absent: the register is off (its meta route answers enabled: false). */
  decisions?: DecisionsStore | null;
  /** Demo only: contacts, organizations and payments on synthetic data (2026-11-03). Absent: those routes do not exist. */
  demoBooks?: DemoBooks | null;
  /**
   * Demo only, its full data (2026-12-16, demo-extras/mail-send.ts): sending, drafts, approvals, signatures and the 送信箱
   * on a mail folder of its own, for the synthetic current members; nothing goes out. Absent: those routes do not exist.
   */
  demoMail?: DemoMailSend | null;
  /**
   * Demo only, its full data (2026-12-16, demo-extras/minutes.ts): the Bot tab's minutes on a folder of their own, with a
   * mock worker in this process (fixed synthetic text, nothing goes out), for the synthetic current members. Absent: the
   * minutes routes do not exist (404).
   */
  demoMinutes?: DemoMinutes | null;
  /**
   * Demo only, its full data (2026-12-16, demo-extras/site-launchers.ts): the Webサイト tab's answers (its role and the
   * page in place of WebGenEngine) and 設定 › Webサイト's roles, in memory. Absent: those routes do not exist (404).
   */
  demoSite?: boolean;
  /** The notice board (bulletin.sqlite3). Absent: the board is off (its meta route answers enabled: false). */
  bulletin?: BulletinStore | null;
  /** 白パスの使用報告 (pass-uses.sqlite3). Absent: the reports cannot be used, and the rest of the app is as it is. */
  passUses?: PassUseStore | null;
  /** 事務 › News (2026-12-28, news/): the board shows it and the Bot writes it. Absent: the board without News. */
  news?: NewsService | null;
  /** お知らせの候補 (2026-12-28, bulletin/candidates.ts): the board shows them and the Bot finds them. Absent: the board without them. */
  boardCandidates?: BoardCandidates | null;
  /**
   * The ログ tab's past chat logs (2026-12-08): the imported logs (null before the import) and who may read them
   * (archives-access.json). Absent: the logs are off (meta answers imported: false) and the readers cannot be chosen.
   */
  archives?: { gchat: GchatArchive | null; access: ArchivesAccessStore | null } | null;
  /** 部署の割り振り (assignments.sqlite3). Absent: its routes do not exist (404) and the settings part is not listed. */
  assignments?: AssignmentsStore | null;
  /** Push notifications (push.sqlite3 and the key of push.json, 2026-12-04). Absent: off (meta answers enabled: false). */
  push?: PushService | null;
  /**
   * パスワード帳 (vault.sqlite3 and the key of vault.json). Absent: off (its meta route answers enabled: false). Used with
   * the Discord login (the sign-in's password time) or the demo, whose persona has always just typed the password unless
   * `demoPasswordAt` (tests) says when it did.
   */
  vault?: (VaultRuntime & { demoPasswordAt?: (userId: string) => number }) | null;
  /**
   * The website editor (site-editor.json: WebGenEngine's server and the key shared with it). Absent: off (its meta route
   * answers enabled: false, /site-editor/ does not exist). Used with the Discord login or the demo.
   */
  siteEditor?: SiteEditorRuntime | null;
  /** The festival-day board (dayof.sqlite3). Absent: its routes do not exist (404). */
  dayof?: DayOfStore | null;
  /** The year rollover (rollover.sqlite3 beside the mail, or the demo's), with the demo's organizations file. Absent: no rollover routes. */
  rollover?: { store: RolloverStore; organizations: OrganizationsStore | null } | null;
  /**
   * Google Tag Manager on the app's pages (tag-manager.json, 2026-12-11). Absent: /tag-manager.js does nothing and the
   * policy is APP_CSP as it was; present: the pages load the container and the policy lets in Google Analytics 4.
   */
  tagManager?: TagManagerConfig | null;
  /**
   * Connections from AI assistants (MCP, 2026-12-18, mcp/): on with mcp.json next to the mail configuration, with the
   * Discord login only. Absent: /mcp and its sign-in do not exist (404).
   */
  mcp?: McpRuntime | null;
  /**
   * 設定 › みんなの画面 (2027-01-01, live-view/): on with the Discord login. The demo has it only when asked to (the browser
   * tests, SMM_DEMO_LIVE_VIEW=on): its pages would keep a request open for nothing.
   */
  demoLiveView?: boolean;
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * DNS-rebinding guard: accept only `<loopback name>:<listenPort>`. A hostile
 * name that resolves to 127.0.0.1 still carries its own name in Host and is rejected.
 */
export function isAllowedHost(host: string | undefined, listenPort: number): boolean {
  if (!host) return false;
  const match = /^(\[::1\]|[a-z0-9.]+):(\d{1,5})$/i.exec(host);
  if (!match) return false;
  return LOOPBACK_HOSTNAMES.has(match[1]!.toLowerCase()) && Number(match[2]) === listenPort;
}

const STATUS_CODE: Record<DomainError['code'], number> = {
  not_found: 404,
  forbidden: 403,
  validation: 422,
  conflict: 409,
  unauthenticated: 401,
};

// The app's policy lives in csp.ts (with the website editor's, 2026-12-05); kept here for those that import it from app.
export { APP_CSP };

const idParam = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[0-9a-f]{16}$`));
const receiptParams = z.strictObject({ receiptId: idParam('rc') });
const threadParams = z.strictObject({ threadId: idParam('th') });
const attachmentParams = z.strictObject({ receiptId: idParam('rc'), attachmentId: z.string().regex(/^att\d{1,2}$/) });
const shortId = z.string().min(1).max(40).regex(/^[a-z0-9-]+$/);

// The deadline filter and order of the mail list (2026-11-03), with the same keys as the committee mailbox, so the
// list's 期限 and 並べ順 work here too instead of failing with 400 (the demo state has no deadlines: domain/queries.ts).
const dueQuery = {
  due: z.enum(['awaiting', 'overdue']).optional(),
  sort: z.enum(['latest', 'due']).default('latest'),
};

const threadQuery = z.strictObject({
  mailboxId: shortId.optional(),
  q: z.string().max(LIMITS.queryMaxLength).optional(),
  status: z.enum(HANDLING_STATUSES).optional(),
  hide: z.enum(['not_needed']).optional(),
  label: z.string().min(1).max(LIMITS.labelMaxLength).optional(),
  assignee: shortId.optional(),
  ...dueQuery,
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(LIMITS.pageSizeMax).default(20),
});

const triageBody = z
  .strictObject({
    expectedVersion: z.number().int().min(1),
    status: z.enum(HANDLING_STATUSES).optional(),
    assigneeId: shortId.nullable().optional(),
    labels: z.array(z.string().max(LIMITS.labelMaxLength * 2)).optional(),
  })
  .refine((b) => b.status !== undefined || b.assigneeId !== undefined || b.labels !== undefined, { message: '変更内容がありません' });

const inboxQuery = z
  .strictObject({
    source: z.enum(['all', 'email', 'line']).default('all'),
    mailboxId: shortId.optional(),
    lineAccountId: shortId.optional(),
    q: z.string().max(LIMITS.queryMaxLength).optional(),
    status: z.enum(HANDLING_STATUSES).optional(),
    // 対応不要 out of the mail list (2026-12-19), as in the committee mailbox (mailbox/routes.ts).
    hide: z.enum(['not_needed']).optional(),
    label: z.string().min(1).max(LIMITS.labelMaxLength).optional(),
    assignee: shortId.optional(),
    ...dueQuery,
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(LIMITS.pageSizeMax).default(20),
  })
  .refine((q) => q.mailboxId === undefined || q.lineAccountId === undefined, { message: '受信箱と LINE アカウントは同時に指定できません' });
const inboxLabelQuery = z
  .strictObject({ source: z.enum(['all', 'email', 'line']).default('all'), mailboxId: shortId.optional(), lineAccountId: shortId.optional() })
  .refine((q) => q.mailboxId === undefined || q.lineAccountId === undefined, { message: '受信箱と LINE アカウントは同時に指定できません' });

const noteBody = z.strictObject({ body: z.string().max(LIMITS.noteMaxLength * 2) });
const sessionBody = z.strictObject({ userId: shortId });
const grantBody = z.strictObject({
  userId: shortId,
  mailboxId: shortId,
  level: z.enum(['none', 'read', 'edit']),
  expectedVersion: z.number().int().min(1),
});
const syncBody = z.strictObject({ mode: z.enum(['incremental', 'full']).default('incremental') });
const faultBody = z.strictObject({
  failNextRequests: z.number().int().min(0).max(10),
  delayNextRequests: z.number().int().min(0).max(10),
  delayMs: z.number().int().min(0).max(10_000),
  connectorFailMailboxId: shortId.nullable(),
});

class RequestError extends Error {
  readonly details: unknown;
  constructor(details: unknown) {
    super('リクエストの形式が正しくありません。');
    this.details = details;
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) throw new RequestError(result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return result.data;
}

const NO_FAULT_PATHS = [/^\/api\/health$/, /^\/api\/demo\//, /^\/api\/session$/, /^\/api\/personas$/, /^\/api\/tasks\/context$/];

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

function rawHeaderValues(request: FastifyRequest, name: string): string[] {
  const raw = request.raw.rawHeaders;
  const values: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) if (raw[i]!.toLowerCase() === name) values.push(raw[i + 1]!);
  return values;
}

/**
 * API classification shared by the trusted-proxy gate and the response cache policy.
 * The router decodes percent-escapes, so the matched route (e.g. for /%61pi/...) counts too.
 */
function isApiRequest(request: FastifyRequest): boolean {
  const path = request.url.split('?')[0] ?? '';
  return path.startsWith('/api/') || (request.routeOptions.url ?? '').startsWith('/api/');
}

/**
 * The built client's files named after their contents (2026-12-18, Issue #315): Vite writes the bundle as
 * assets/<name>-<8 characters of hash>.<ext>, so a browser may keep one for a year without asking again. Only files
 * directly in assets/ and of that shape; anything else there (and index.html, the service worker, the manifest, the
 * icons, /pdfjs/) keeps @fastify/static's own header, so a release still reaches the next page load.
 */
const HASHED_ASSET_NAME = /^[^/\\]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;
const HASHED_ASSET_CACHE = 'public, max-age=31536000, immutable';

function isHashedAsset(staticDir: string, file: string): boolean {
  return dirname(resolve(file)) === join(resolve(staticDir), 'assets') && HASHED_ASSET_NAME.test(basename(file));
}

type ProxyCheck = { ok: true; user: User | null } | { ok: false; status: number; body: ApiError };

const reject = (status: number, error: string, message: string): ProxyCheck => ({ ok: false, status, body: { error, message } });

/**
 * Trusted-proxy gate. The socket address (never a forwarded header) must be an
 * allowlisted proxy, Host must be the canonical public host, browser writes must
 * carry the exact public Origin, and exactly one valid identity header must map
 * to an active user. Cookies, X-Forwarded-* and Forwarded are never consulted.
 */
function checkProxyRequest(request: FastifyRequest, proxy: TrustedProxyAuth, lookup: (userId: string) => User | undefined): ProxyCheck {
  const remote = normalizeAddress(request.raw.socket.remoteAddress);
  const trusted = remote !== null && proxy.trustedProxies.has(remote);
  const path = request.url.split('?')[0] ?? '';
  const isApi = isApiRequest(request);
  // Liveness only (body is a constant): allowed from the proxy or a local container probe.
  if (path === '/api/health' && (request.method === 'GET' || request.method === 'HEAD') && (trusted || remote === '127.0.0.1' || remote === '::1')) {
    return { ok: true, user: null };
  }
  if (!trusted) return reject(403, 'untrusted_proxy', '許可されたリバースプロキシを経由しない要求は受け付けません。');

  const hosts = rawHeaderValues(request, 'host');
  if (hosts.length !== 1 || hosts[0]!.toLowerCase() !== proxy.publicHost) {
    return reject(421, 'invalid_host', '公開用ホスト名以外への要求は受け付けません。');
  }

  const origins = rawHeaderValues(request, 'origin');
  const fetchSite = rawHeaderValues(request, 'sec-fetch-site');
  const originOk = origins.length === 1 && origins[0] === proxy.publicOrigin;
  const siteIs = (...allowed: string[]) => fetchSite.length === 0 || (fetchSite.length === 1 && allowed.includes(fetchSite[0]!));
  if (!SAFE_METHODS.includes(request.method)) {
    // Ambient proxy credentials (e.g. Basic auth) are sent cross-site, so every write must prove the public Origin.
    if (!originOk || !siteIs('same-origin')) return reject(403, 'forbidden', '公開オリジン以外からの変更要求は受け付けません。');
  } else if (isApi && ((origins.length > 0 && !originOk) || !siteIs('same-origin', 'none'))) {
    return reject(403, 'forbidden', '別オリジンからの API 要求は受け付けません。');
  }

  // The static client bundle holds no data; serving it lets the UI explain an identity error.
  if (!isApi && (request.method === 'GET' || request.method === 'HEAD')) return { ok: true, user: null };

  const identities = rawHeaderValues(request, IDENTITY_HEADER);
  if (identities.length === 0 || identities.every((v) => v.trim() === '')) {
    return reject(401, 'unauthenticated', 'リバースプロキシで認証された利用者がありません。');
  }
  if (identities.length !== 1 || !isValidIdentity(identities[0]!)) {
    return reject(403, 'invalid_identity', '認証された利用者を一意に特定できません。');
  }
  const userId = proxy.identities.get(identities[0]!);
  const user = userId ? lookup(userId) : undefined;
  if (!user || user.disabled) return reject(403, 'unknown_identity', 'この利用者はアプリに登録されていないか、無効です。');
  return { ok: true, user };
}

// Every login's session (the Discord and account logins call this too) carries the order of departments while it
// comes from 部署の割り振り (2026-12-11); without it the browser keeps its built-in order, as before.
const sessionUser = (u: User): SessionUser => {
  const departmentOrder = departmentOrderFromAssignments();
  return { id: u.id, displayName: u.displayName, roleLabel: u.roleLabel, canManageAccess: u.canManageAccess, ...(departmentOrder ? { departmentOrder: [...departmentOrder] } : {}) };
};

/**
 * Approval notices (2026-11-11) go to the Bot with the acting person as the actor: one job for each
 * APPROVAL_NOTICE_MAX_TARGETS people, which is what the Bot takes at once (2026-12-31). The people are in a fixed order
 * and each job has an operation ID of its own, so a step told again reaches nobody twice. People without a Discord actor
 * are left out; a notice that cannot be handed over is dropped (the mail screens show the counts).
 */
export function approvalNotifierFor(assistant: Pick<AssistantRuntime, 'bridge' | 'client'>, publicOrigin: string | null): ApprovalNotifier {
  return (notice) => {
    const actor = assistant.bridge.taskUserFor(notice.actor.id);
    const targetIds = [...new Set(notice.targets.flatMap((u) => assistant.bridge.taskUserFor(u.id) ?? []).filter((id) => /^discord-\d{1,25}$/.test(id)))].sort();
    if (!actor || targetIds.length === 0) return;
    const operationId = `mail-approval:${notice.requestId}:${notice.kind}:${notice.version}`;
    const text = approvalNoticeText(notice, publicOrigin);
    const tell = async () => {
      for (let from = 0; from < targetIds.length; from += APPROVAL_NOTICE_MAX_TARGETS) {
        const group = from / APPROVAL_NOTICE_MAX_TARGETS + 1;
        const clientOperationId = group === 1 ? operationId : `${operationId}:${group}`;
        try {
          await assistant.client.createNotice(actor, { clientOperationId, targetIds: targetIds.slice(from, from + APPROVAL_NOTICE_MAX_TARGETS), text });
        } catch (err) {
          // One line to look at when "no DM came": the kind, the request and why. Never a name, an address or text.
          const why = err instanceof AssistantServiceError ? `${err.kind} ${err.status}${err.body ? ` ${err.body.code}` : ''}` : 'error';
          console.warn(`メールの承認の知らせを Bot に渡せませんでした（${notice.kind} ${notice.requestId}・${why}）`);
        }
      }
    };
    void tell();
  };
}

/** The Discord notice and the push notification of an approval step, each when it is on. */
function approvalNotifiers(...notifiers: (ApprovalNotifier | null)[]): ApprovalNotifier | null {
  const on = notifiers.filter((n): n is ApprovalNotifier => n !== null);
  return on.length === 0 ? null : (notice) => on.forEach((notify) => notify(notice));
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { store } = options;
  const auth: AuthConfig = options.auth ?? { mode: 'demo' };
  const proxy = auth.mode === 'trusted-proxy' ? auth : null;
  const demo = auth.mode === 'demo';
  // Fail closed: account mode never starts without its login runtime (and never falls back to the demo).
  if (auth.mode === 'account' && (!options.account || options.account.composition !== auth.composition)) {
    throw new ConfigError('account モードのログイン構成がありません。');
  }
  if (auth.mode === 'discord' && !options.discord) throw new ConfigError('discord モードのログイン構成がありません。');
  const mailbox = options.mailbox ?? null;
  const push = options.push ?? null;
  const tagManager = options.tagManager ?? null;
  // The app's policy, with Google Tag Manager's sources when its container is on (tag-manager/routes.ts).
  const appCsp = tagManager ? withTagManager(APP_CSP) : APP_CSP;
  // The demo's minutes (its full data, 2026-12-16) record in the browser too.
  const minutesOn = !!mailbox?.config.minutes || (demo && !!options.demoMinutes);
  if (mailbox && (auth.mode !== 'discord' || options.line)) throw new ConfigError('委員会の受信箱は discord モードでだけ使えます（LINE の模擬受信とは併用できません）。');
  const botDatasourceKey = options.botDatasourceKey ?? null;
  if (botDatasourceKey && auth.mode !== 'discord') throw new ConfigError('Bot のデータソースは discord モードでだけ使えます。');
  if (options.mcp && auth.mode !== 'discord') throw new ConfigError('AI の接続（MCP）は discord モードでだけ使えます。');
  let accountApi: ReturnType<typeof installAccount> | null = null;
  let discordApi: ReturnType<typeof installDiscordAuth> | null = null;
  // 設定 › みんなの画面's part of /api/session, set further down with its routes (it asks who a master administrator is).
  let sessionLiveView: (request: FastifyRequest, user: User) => SessionLiveView | null = () => null;
  // The MCP routes (registered further down, with the other routes); the sign-out below reaches them when it runs.
  let mcpRoutes: McpRoutesHandle | null = null;
  // Refuse to start with a map that names unknown or inactive users.
  if (proxy) assertMappedUsers(proxy.identities, store.current.users);
  const proxyUsers = new WeakMap<FastifyRequest, User>();
  const clock = options.clock ?? (() => new Date().toISOString());
  const faults: FaultState = { failNextRequests: 0, delayNextRequests: 0, delayMs: 0, connectorFailMailboxId: null };
  // Sync and reset are mutually exclusive: a sync awaits the connector before it
  // applies its batches, and a reset during that await would be overwritten by stale results.
  let syncInProgress = false;
  let resetInProgress = false;

  const connectorOptions: MockConnectorOptions = {
    releasedBatch: () => store.current.mockConnector.releasedBatch,
    failingSourceKey: () => store.current.mailboxes.find((m) => m.id === faults.connectorFailMailboxId)?.sourceKey ?? null,
  };
  const connector = options.createConnector ? options.createConnector(connectorOptions) : new MockInboundConnector(connectorOptions);

  // Logging is off: request bodies may contain synthetic mail or notes and must not reach logs.
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  await app.register(cookie);

  app.addHook('onSend', async (request, reply, payload) => {
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', appCsp);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    const pagePath = request.url.split('?')[0];
    if (pagePath === '/card' || pagePath === BANK_CALLBACK_PATH) reply.header('Cache-Control', 'no-store');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    // The rental phone screen sets its own policy (camera for QR scanning and photos).
    // With the meeting minutes (α 2026-11-02) the app's own pages may record: the microphone and a shared tab's sound.
    if (!reply.hasHeader('Permissions-Policy')) reply.header('Permissions-Policy', minutesOn ? 'camera=(), microphone=(self), display-capture=(self), geolocation=(), payment=()' : 'camera=(), microphone=(), geolocation=(), payment=()');
    // Same API recognition as the gate; error responses (including unmatched paths) are never cacheable either.
    if (isApiRequest(request) || reply.statusCode >= 400) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  if (proxy) {
    // Every request, including static files, passes the trusted-proxy gate.
    app.addHook('onRequest', async (request, reply) => {
      const result = checkProxyRequest(request, proxy, (userId) => findUser(store.current, userId));
      if (!result.ok) return reply.code(result.status).send(result.body);
      if (result.user) proxyUsers.set(request, result.user);
    });
  } else if (auth.mode === 'account') {
    accountApi = installAccount(app, options.account!, {
      listenPort: options.listenPort,
      isAllowedLoopbackHost: isAllowedHost,
      lookupUser: (principalId) => findUser(store.current, principalId),
      sessionUser,
    });
  } else if (auth.mode === 'discord') {
    // The Bot data source path is always exempt from the browser Origin gate, so that without a key it answers 404 (no such route) like any unknown path.
    const serverToServerPaths = [
      ...(mailbox ? [INGEST_PATH] : []),
      ...(options.rental?.driveSyncKey ? [SYNC_ACK_PATH] : []),
      BOT_DATASOURCE_PATH,
      // 期限と見張り (2026-12-11): the Bot's signed report, exempt like the data source (404 without the key).
      BOT_WATCH_PATH,
      // 事務 › News (2026-12-28): what the Bot writes, exempt like the data source (404 without the key).
      BOT_NEWS_PATH,
      // お知らせの候補 (2026-12-28): what the Bot found, exempt like the data source (404 without the key).
      BOT_BOARD_PATH,
      // The minutes worker (α 2026-11-02): exempt like the Bot data source, so without minutes.json it answers 404.
      ...Object.values(MINUTES_WORKER_PATHS),
      // The sign-in provider's token and userinfo (2026-12-12): from a client's server, authenticated there; 404 while off.
      ...OIDC_SERVER_PATHS,
      // AI assistants (MCP, 2026-12-18): the endpoint and its token routes, from a program; each checks its own token
      // (and refuses a foreign Origin itself); 404 while off.
      ...MCP_SERVER_PATHS,
      ...Object.values(GAS_SEND_PATHS),
    ];
    // The Bot's internal LINE routes (2026-11-02) and the 証憑 intake (2026-12-04): reached over the internal network
    // only, refused through the proxy.
    // The session's startup (2026-12-18, #314): the task identity and the mailbox's lock, from this process alone. The
    // committee mailbox is registered further down; it is looked up when a request comes.
    const sessionStartup = (request: FastifyRequest, user: User): SessionStartup | null => {
      const tasks = options.tasks ?? null;
      const access = committeeMail ? committeeMail.access(request) : null;
      if (committeeMail && !access) return null;
      const session = discordApi?.currentSession(request);
      return { tasks: { enabled: !!tasks, bound: !!tasks && tasks.bridge.taskUserFor(user.id) !== null }, mail: access ? { enabled: true, ...access } : null, ...(session ? { confirm: confirmLeft(session, Date.parse(clock())) } : {}) };
    };
    // 「すべての端末からログアウト」 ends the member's AI connections too (2026-12-18), and the codes given to an assistant
    // and not exchanged yet. Each connection ended is noted in the sign-in log, only once it is ended. It never throws:
    // the sign-out itself is done already and answers 200 (clearing the cookie) whatever happens here.
    const onSignOutEverywhere = (discordUserId: string, client: string | null) => {
      const mcp = options.mcp;
      if (!mcp) return;
      const ending = mcp.connections.list(discordUserId);
      try {
        // The codes first (in memory): dropped even when the file of connections cannot be written.
        mcpRoutes?.dropCodesOf(discordUserId);
        mcp.connections.revokeAllOf(discordUserId);
      } catch {
        // The connections stay (nothing was written); the member or an access administrator ends them in 設定 › AI の接続.
        console.error(`「すべての端末からログアウト」で、AI の接続 ${ending.length} 件を終えられませんでした（接続のファイルに書けません）。設定 › AI の接続 から取り消してください。`);
      }
      const ended = ending.filter((c) => mcp.connections.get(c.id) === null);
      if (ended.length === 0) return;
      try {
        const account = options.discord!.store.read((s) => s.accounts[discordUserId]?.initialLoginId ?? null);
        for (const c of ended) {
          // A registered client's host is kept with the connection; a metadata document's is the host of its ID.
          let site = c.clientHost ?? c.clientId;
          try {
            if (!c.clientHost) site = new URL(c.clientId).hostname;
          } catch {
            // as it is
          }
          options.discord!.audit?.record({ at: Date.parse(clock()), kind: 'mcp_revoked', loginId: null, account, client, site, reason: 'by_member' });
        }
      } catch {
        console.error(`「すべての端末からログアウト」で終えた AI の接続 ${ended.length} 件を、ログインの記録に残せませんでした。`);
      }
    };
    discordApi = installDiscordAuth(app, options.discord!, { listenPort: options.listenPort, isAllowedLoopbackHost: isAllowedHost, sessionUser, sessionStartup, sessionLiveView: (request, user) => sessionLiveView(request, user), serverToServerPaths, internalPaths: [...DISCORD_LINE_PATHS, ...FILEBOX_INGEST_PATH_LIST], internalWrites: options.mcp ? mcpWriteRoutes(options.mcp.config.scopes) : [], onSignOutEverywhere });
    const signIn = discordApi;
    installConfirmGate(app, {
      session: (request) => (signIn.inProcess(request) ? null : signIn.currentSession(request)),
      mailOpen: (request) => {
        const access = committeeMail?.access(request);
        return !!access?.canOpen && !access.reauthRequired;
      },
      now: () => Date.parse(clock()),
    });
    const oidc = options.discord!.oidc;
    if (oidc) {
      const api = discordApi;
      registerOidcRoutes(app, {
        ...oidc,
        service: options.discord!.service,
        nameOf: (uid) => options.discord!.names.nameOf(uid),
        identityOf: (request) => api.currentSession(request),
        sessionOf: (request) => api.optionalSession(request),
        clientKey: (request) => api.clientKey(request),
        singleCookie,
        audit: options.discord!.audit,
      });
    }
  } else {
    // Every request (including reads and static files) must address the loopback
    // server by a loopback name, so a DNS-rebinding origin cannot reach the API at all.
    app.addHook('onRequest', async (request, reply) => {
      if (!isAllowedHost(request.headers.host, options.listenPort)) {
        return reply.code(421).send({ error: 'invalid_host', message: 'ループバックのホスト名以外からの要求は受け付けません。' } satisfies ApiError);
      }
    });

    // Mock-auth CSRF guard: state-changing requests must be same-origin JSON.
    app.addHook('onRequest', async (request, reply) => {
      if (SAFE_METHODS.includes(request.method)) return;
      const origin = request.headers.origin;
      const fetchSite = request.headers['sec-fetch-site'];
      if ((origin && origin !== `http://${request.headers.host}`) || (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')) {
        return reply.code(403).send({ error: 'forbidden', message: '別オリジンからの変更要求は受け付けません。' } satisfies ApiError);
      }
    });

    // Demo fault injection (labelled in the UI). Applies before any handler runs,
    // so an injected failure never performs a partial mutation. Not installed in trusted-proxy mode.
    app.addHook('onRequest', async (request, reply) => {
      const path = request.url.split('?')[0] ?? '';
      if (!path.startsWith('/api/') || NO_FAULT_PATHS.some((re) => re.test(path))) return;
      if (faults.delayNextRequests > 0) {
        faults.delayNextRequests -= 1;
        await new Promise((resolve) => setTimeout(resolve, faults.delayMs));
      }
      if (faults.failNextRequests > 0) {
        faults.failNextRequests -= 1;
        return reply.code(503).send({ error: 'simulated_failure', message: '模擬障害: サーバーが一時的に応答できませんでした。再試行してください。' } satisfies ApiError);
      }
    });
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.code(error.status).send(error.body);
    if (error instanceof DomainError) {
      const body: ApiError = { error: error.code, message: error.message };
      if (error.code === 'conflict' && error.details && typeof error.details === 'object' && 'current' in error.details) {
        body.current = (error.details as { current: ApiError['current'] }).current;
      } else if (error.details !== undefined) {
        body.details = error.details;
      }
      return reply.code(STATUS_CODE[error.code]).send(body);
    }
    if (error instanceof RequestError) {
      return reply.code(400).send({ error: 'invalid_request', message: error.message, details: error.details } satisfies ApiError);
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: 'invalid_request', message: 'リクエストを処理できませんでした。形式を確認してください。' } satisfies ApiError);
    }
    return reply.code(500).send({ error: 'internal', message: 'サーバー内部でエラーが発生しました。' } satisfies ApiError);
  });

  function currentUser(request: FastifyRequest): User | null {
    // Trusted-proxy identity is resolved per request; the demo cookie is never read in that mode.
    if (proxy) return proxyUsers.get(request) ?? null;
    if (accountApi) return accountApi.currentUser(request);
    if (discordApi) return discordApi.currentUser(request);
    const id = request.cookies[SESSION_COOKIE];
    const user = id ? findUser(store.current, id) : undefined;
    return user ? syntheticCommitteeReader(store.current, user) : null;
  }

  function requireUser(request: FastifyRequest): User {
    const user = currentUser(request);
    if (!user) {
      throw new DomainError('unauthenticated', proxy ? 'リバースプロキシで認証された利用者がありません。' : accountApi || discordApi ? 'ログインしてください。' : 'デモ用ペルソナを選択してください。');
    }
    return user;
  }

  function requireDemoAdmin(request: FastifyRequest, action: string): User {
    const user = requireUser(request);
    if (!user.canManageAccess) throw new DomainError('forbidden', `${action}はデモ管理者だけが実行できます。`);
    return user;
  }

  function sendNotFoundForUnknownApi(reply: FastifyReply) {
    return reply.code(404).send({ error: 'not_found', message: 'API が見つかりません。' } satisfies ApiError);
  }

  const lineRoutes = options.line
    ? registerLineRoutes(app, { line: options.line, mail: store, clock, demo, parse, requireUser, requireDemoAdmin, connect: options.demoMail?.connect?.view ?? null })
    : null;

  const claimNotifier: ClaimNotifier | null = push ? (notice) => void push.notify([notice.claimantId], 'claim', claimPush(notice)) : null;
  const committeeMail = mailbox && discordApi
    ? registerMailboxRoutes(app, mailbox, {
        requireUser,
        session: (request) => discordApi!.currentSession(request),
        people: { lookup: (userId) => discordApi!.lookupUser(userId), list: () => discordApi!.listUsers() },
        discordUserIdOf: (userId) => discordApi!.discordUserIdOf(userId),
        memberStanding: (userId) => discordApi!.memberStanding(userId),
        inProcess: (request) => discordApi!.inProcess(request),
        clock,
        now: () => Date.parse(clock()),
        parse,
        publicOrigin: auth.mode === 'discord' ? auth.publicOrigin : null,
        fromTrustedProxy: (request) => discordApi!.fromTrustedProxy(request),
        decisions: options.decisions ?? null,
        approvalNotifier: approvalNotifiers(
          options.assistant ? approvalNotifierFor(options.assistant, auth.mode === 'discord' ? auth.publicOrigin : null) : null,
          push ? (notice) => void push.notify(notice.targets.map((u) => u.id), 'mail_approval', approvalPush(notice)) : null,
        ),
        lineNotifier: push ? (arrival) => void push.notify(arrival.recipients.map((u) => u.id), 'line', linePush(arrival)) : null,
        claimNotifier,
      })
    : null;

  const taskRoutes = registerTaskRoutes(app, { tasks: options.tasks ?? null, mail: store, mailCases: committeeMail?.cases ?? null, line: options.line, clock, parse, requireUser });
  // AI assistants (MCP, 2026-12-18): the member's own mail and tasks through the same services as the routes above.
  if (discordApi) {
    const api = discordApi;
    mcpRoutes = registerMcpRoutes(app, {
      runtime: options.mcp ?? null,
      identityOf: (request) => api.currentSession(request),
      standingGrantOf: (identity) => options.discord!.service.standingGrantOf(identity),
      standingMember: (discordUserId, accountVersion, grantedAt) => api.standingMember(discordUserId, accountVersion, grantedAt),
      readAs: (who, url) => api.readAs(who, url),
      writeAs: (who, method, url, body) => api.writeAs(who, method, url, body),
      books: () => committeeMail !== null,
      versionOf: (of, id) => committeeMail?.versionOf(of, id),
      nameOf: (uid) => options.discord!.names.nameOf(uid),
      accountOf: (uid) => options.discord!.store.read((s) => s.accounts[uid]?.initialLoginId ?? null),
      clientKey: (request) => api.clientKey(request),
      singleCookie,
      mail: () => committeeMail?.assistants ?? null,
      tasks: options.tasks ?? null,
      clock,
      now: () => Date.parse(clock()),
      audit: options.discord!.audit,
    });
  }
  registerAssistantRoutes(app, {
    assistant: options.assistant ?? null,
    mailDraftBcc: options.mailbox?.config.draftBccAddress ?? null,
    parse,
    requireUser,
    // Task drafting (2026-11-09): the Bot proposes assignees from the Task service's members and the people's departments.
    taskDraft: { tasks: options.tasks ?? null, listUsers: () => (discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled)), now: () => new Date(clock()), assignments: options.assignments ?? null },
  });
  // The committee calendar (2026-11-03): events, the yearly schedule, the home reminders, the personal iCal feed (see calendar/routes.ts).
  registerCalendarRoutes(app, options.calendar ?? null, {
    requireUser,
    isTemporary: (user, request) => !!discordApi && (departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) || (request !== null && discordApi.currentSession(request)?.temporaryStaff === true)),
    lookupUser: (userId) => (discordApi ? discordApi.lookupUser(userId) : findUser(store.current, userId)),
    listUsers: () => (discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled)),
    tasks: options.tasks ?? null,
    fromTrustedProxy: (request) => (discordApi ? discordApi.fromTrustedProxy(request) : false),
    clock,
    parse,
  });
  if (options.calendar) app.addHook('onClose', async () => options.calendar!.store.close());
  // Free/busy (2026-11-20): members' own Google calendars, busy periods only, seen by whom each member chose (see availability/routes.ts).
  const isTemporaryPerson = (user: User, request: FastifyRequest | null) =>
    isTemporaryStaffLoginId(user.id) || departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) || (!!discordApi && request !== null && discordApi.currentSession(request)?.temporaryStaff === true);
  const committeeUsers = () => (discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled));
  let availability: AvailabilityRuntime | null = null;
  if (options.availability) {
    const given = options.availability;
    const service = new AvailabilityService({
      store: given.store,
      source: given.source,
      refreshMinutes: given.refreshMinutes,
      horizonDays: given.horizonDays,
      serviceAccount: given.serviceAccount,
      clock,
      isActiveMember: (userId) => committeeUsers().some((u) => u.id === userId && !u.disabled && !isTemporaryPerson(u, null)),
    });
    availability = { store: given.store, service };
    given.onService?.(service);
    if (given.autoRefresh !== false) service.start();
    app.addHook('onClose', async () => service.stop());
  }
  registerAvailabilityRoutes(app, availability, {
    requireUser,
    isTemporary: isTemporaryPerson,
    lookupUser: (userId) => (discordApi ? discordApi.lookupUser(userId) : findUser(store.current, userId)),
    listUsers: committeeUsers,
    taskUserFor: (userId) => options.tasks?.bridge.taskUserFor(userId) ?? null,
    clock,
    parse,
  });

  // The app's one service worker (2026-12-04), for the common app and the rental screen alike: before the rental routes,
  // and whether or not the rental screen is configured.
  registerPwaRoutes(app, { staticDir: options.staticDir ?? null });
  // /tag-manager.js (2026-12-11): asked for by the common app's page and the rental screen's, with or without the container.
  registerTagManagerRoute(app, tagManager);
  await registerRentalRoutes(app, { rental: options.rental ?? null, tagManager: tagManager !== null, requireUser, lookupUser: (userId) => (discordApi ? discordApi.lookupUser(userId) : findUser(store.current, userId)), listUsers: () => discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled) });
  // Decision register (2026-11-03): committee members only. Temporary staff and a Discord-less account are refused, reads too.
  registerDecisionRoutes(app, options.decisions ?? null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (user.disabled || isTemporaryStaffLoginId(user.id) || departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT)) return null;
      if (discordApi && (discordApi.discordUserIdOf(user.id) === null || discordApi.currentSession(request)?.discordUserId.startsWith('staff:'))) return null;
      return user;
    },
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });
  // Notice board (2026-11-11): committee members as for the decision register. A notice for chosen departments is shown to their members only.
  const isBoardMember = (u: User) => !u.disabled && !isTemporaryStaffLoginId(u.id) && !departmentsOfLabel(u.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT);
  const boardMembers = () =>
    (discordApi ? discordApi.listUsers() : store.current.users)
      .filter((u) => isBoardMember(u) && (!discordApi || discordApi.discordUserIdOf(u.id) !== null))
      .map((u) => ({ id: u.id, departments: departmentsOfLabel(u.roleLabel) }));
  registerBulletinRoutes(app, options.bulletin ?? null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (!isBoardMember(user)) return null;
      const session = discordApi?.currentSession(request) ?? null;
      if (discordApi && (discordApi.discordUserIdOf(user.id) === null || session?.temporaryStaff === true || session?.discordUserId.startsWith('staff:'))) return null;
      return { user, departments: departmentsOfLabel(user.roleLabel) };
    },
    members: boardMembers,
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
    onAnnounced: push ? (row, recipientIds) => void push.notify(recipientIds, 'bulletin', bulletinPush(row)) : null,
    news: options.news ?? null,
    candidates: options.boardCandidates ?? null,
    botConnected: !!botDatasourceKey && !!discordApi,
  });
  // Push notifications (2026-12-04): committee members as for the notice board. The kinds a person can turn on are the
  // ones their permissions let them receive now. The service exists with the Discord login only (runtime.ts), or a test's.
  if (push && discordApi) {
    const api = discordApi;
    push.signInStands = (userId, signIn) => signIn !== null && api.signInStands(userId, signIn);
  }
  registerPushRoutes(app, push, {
    signInOf: (request) => discordApi?.currentSession(request)?.signInKey ?? null,
    viewer: (request) => {
      const user = requireUser(request);
      if (!isBoardMember(user)) return null;
      const session = discordApi?.currentSession(request) ?? null;
      if (discordApi && (discordApi.discordUserIdOf(user.id) === null || session?.temporaryStaff === true || session?.discordUserId.startsWith('staff:'))) return null;
      return user;
    },
    kindsOf: (user) =>
      availableKinds(
        (kind) =>
          ({
            mail_approval: committeeMail !== null,
            line: committeeMail?.lineReader?.(user) === true,
            bulletin: options.bulletin != null,
            claim: committeeMail?.booksOpen ?? (demo && options.demoBooks != null),
          })[kind],
      ),
    parse,
  });
  // 部署の割り振り (2026-12-04): the master administrators (マスター管理者) only keep which 部・課 each member is in; the
  // other access administrators are answered 404 like everyone else. Without the Discord login there are no masters,
  // and the demo's administrator stands in. The members listed are the notice board's. The roles are not changed.
  const isMasterManager = (user: User, request: FastifyRequest): boolean => {
    if (!user.canManageAccess || !isBoardMember(user)) return false;
    if (!discordApi) return true;
    const session = discordApi.currentSession(request);
    if (!session || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return false;
    return options.discord!.service.isMasterAccount(session.discordUserId);
  };
  // 設定 › みんなの画面 (2027-01-01): every committee member's open pages, looked at by the same master administrators.
  // Temporary staff use the rental screen only; a request of this process for an AI connection is no page.
  const liveMember = (request: FastifyRequest, user: User): LiveOwner | null => {
    if (!isBoardMember(user)) return null;
    if (!discordApi) return { userId: user.id, signIn: user.id };
    const session = discordApi.inProcess(request) ? null : discordApi.currentSession(request);
    if (!session || discordApi.discordUserIdOf(user.id) === null || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return null;
    return { userId: user.id, signIn: session.signInKey };
  };
  const liveView = !!discordApi || (demo && options.demoLiveView === true);
  sessionLiveView = (request, user) => (liveView && liveMember(request, user) ? { watch: isMasterManager(user, request) } : null);
  if (liveView) {
    registerLiveViewRoutes(app, {
      member: (request) => liveMember(request, requireUser(request)),
      mayWatch: (request) => isMasterManager(requireUser(request), request),
      nameOf: (userId) => {
        const user = discordApi ? discordApi.lookupUser(userId) : findUser(store.current, userId);
        return user ? { name: user.displayName, role: user.roleLabel } : null;
      },
      onSeen: (request, viewer, seenUserId) =>
        options.discord?.audit?.record({ at: Date.parse(clock()), kind: 'screen_viewed', loginId: null, account: viewer.userId, client: discordApi?.clientKey(request) ?? null, target: seenUserId }) ?? true,
      now: () => Date.parse(clock()),
      parse,
    });
  }
  // The order of departments (2026-12-11): 部署の割り振り's, kept up to date after every change; the built-in order
  // without it (set on every build, so an app built without it does not keep another app's order).
  const stopDepartmentOrder = followDepartmentOrder(options.assignments ?? null);
  app.addHook('onClose', async () => stopDepartmentOrder());
  registerAssignmentsRoutes(app, options.assignments ?? null, {
    requireUser,
    isManager: isMasterManager,
    members: () =>
      (discordApi ? discordApi.listUsers() : store.current.users)
        .filter((u) => isBoardMember(u) && (!discordApi || discordApi.discordUserIdOf(u.id) !== null))
        .map((u) => ({ id: u.id, name: u.displayName, departments: departmentsOfLabel(u.roleLabel) })),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });
  // ロールと部署 (2026-12-07): the table of roles and departments, for the same master administrators. Only with
  // the Discord login (no roles otherwise); the candidates are the departments 部署の割り振り uses.
  if (discordApi && options.discord) {
    const discord = options.discord;
    const sessions = discordApi;
    registerDepartmentRoleRoutes(app, {
      requireUser,
      isManager: isMasterManager,
      discordUserIdOf: (request) => sessions.currentSession(request)?.discordUserId ?? null,
      service: discord.service,
      rosterName: (uid) => discord.names.nameOf(uid),
      assignedDepartments: () => (options.assignments?.units() ?? []).filter((u) => !u.retired).map((u) => u.name),
      parse,
    });
    // 委員の氏名 (2026-12-07): the roster of names, for the same master administrators (names are personal data).
    registerMemberNameRoutes(app, {
      requireUser,
      isManager: isMasterManager,
      discordUserIdOf: (request) => sessions.currentSession(request)?.discordUserId ?? null,
      service: discord.service,
      names: discord.names,
      clock,
      parse,
    });
    // 登録と臨時スタッフ (2026-12-11): the bulk issue's window, the shared accounts and the staff range, for the same masters.
    registerAuthSettingsRoutes(app, {
      requireUser,
      isManager: isMasterManager,
      discordUserIdOf: (request) => sessions.currentSession(request)?.discordUserId ?? null,
      service: discord.service,
      rosterName: (uid) => discord.names.nameOf(uid),
      parse,
    });
  }
  // パスワード帳 (2026-11-23): committee members as for the notice board, with the time the password was last typed on
  // this device (see vault/routes.ts). Only with the Discord login or the demo: the other sign-ins have no such time.
  const vault = options.vault ?? null;
  registerVaultRoutes(app, vault && (discordApi || demo) ? vault : null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (!isBoardMember(user)) return null;
      const departments = departmentsOfLabel(user.roleLabel);
      if (discordApi) {
        const session = discordApi.currentSession(request);
        if (!session || discordApi.discordUserIdOf(user.id) === null || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return null;
        return { user, departments, confirmedAt: session.confirmedAt, secondFactor: { enrolled: session.mfaEnrolled, passedAt: session.mfaAt } };
      }
      if (!demo) return null;
      return { user, departments, confirmedAt: vault?.demoPasswordAt?.(user.id) ?? Date.parse(clock()), secondFactor: null };
    },
    members: () =>
      (discordApi ? discordApi.listUsers() : store.current.users)
        .filter((u) => isBoardMember(u) && (!discordApi || discordApi.discordUserIdOf(u.id) !== null))
        .map((u) => ({ id: u.id, name: u.displayName, departments: departmentsOfLabel(u.roleLabel) })),
    secondFactors: () => ({
      enrolled: discordApi ? discordApi.secondFactorAccounts() : new Set(),
      administrators: new Set((discordApi ? discordApi.listUsers() : store.current.users).filter((u) => u.canManageAccess).map((u) => u.id)),
    }),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });
  // ログ tab's past chat logs (2026-12-08): committee members as for the notice board; the access administrators read
  // them and choose who else may (archives/routes.ts). Temporary staff and a Discord-less account never.
  registerArchiveRoutes(app, options.archives?.gchat ?? null, options.archives?.access ?? null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (!isBoardMember(user)) return null;
      if (discordApi) {
        const session = discordApi.currentSession(request);
        if (!session || discordApi.discordUserIdOf(user.id) === null || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return null;
      }
      return { user, departments: departmentsOfLabel(user.roleLabel), manager: user.canManageAccess };
    },
    members: () =>
      (discordApi ? discordApi.listUsers() : store.current.users)
        .filter((u) => isBoardMember(u) && (!discordApi || discordApi.discordUserIdOf(u.id) !== null))
        .map((u) => ({ id: u.id, name: u.displayName })),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    parse,
  });
  // ログ › システムの更新 (2026-12-12): every committee member reads it (not temporary staff, and with the Discord login a
  // Discord-linked account), as the past chat logs' viewers before their departments are looked at. Read-only.
  const logViewer = (request: FastifyRequest): User | null => {
    const user = requireUser(request);
    if (!isBoardMember(user) || user.disabled) return null;
    if (discordApi) {
      const session = discordApi.currentSession(request);
      if (!session || discordApi.discordUserIdOf(user.id) === null || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return null;
    }
    return user;
  };
  registerUpdateLogRoutes(app, options.updateLog ?? null, { viewer: logViewer });
  // ログ › Webサイトの閲覧数 (2026-12-25): counts of the public website, for the same people. Read-only.
  registerSiteStatsRoutes(app, options.siteStats ?? null, { viewer: logViewer, parse });
  // The website editor (2026-11-23): committee members as for the notice board, then by site-editor.json's editors and
  // publishers (see site-editor/routes.ts). Only with the Discord login or the demo.
  const siteEditor = options.siteEditor ?? null;
  await registerSiteEditorRoutes(app, siteEditor && (discordApi || demo) ? siteEditor : null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (!isBoardMember(user)) return null;
      if (discordApi) {
        const session = discordApi.currentSession(request);
        if (!session || discordApi.discordUserIdOf(user.id) === null || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return null;
      } else if (!demo) return null;
      return { user, departments: departmentsOfLabel(user.roleLabel) };
    },
    members: () =>
      (discordApi ? discordApi.listUsers() : store.current.users)
        .filter((u) => isBoardMember(u) && (!discordApi || discordApi.discordUserIdOf(u.id) !== null))
        .map((u) => ({ id: u.id, name: u.displayName, departments: departmentsOfLabel(u.roleLabel) })),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });
  const demoMailFiles: MailFiles = {
    mail: (request, receiptId) => store.read((s) => getReceipt(s, requireUser(request), receiptId)),
    file: (request, receiptId, attachmentId) => store.read((s) => Buffer.from(getAttachment(s, requireUser(request), receiptId, attachmentId).content, 'utf8')),
  };
  if (demo && options.demoBooks) registerDemoBooks(app, options.demoBooks, { requireUser, lookupUser: (userId) => findUser(store.current, userId), listUsers: () => store.current.users.filter((u) => !u.disabled), clock, parse, claimNotifier, mailFiles: demoMailFiles });
  // The demo's sending (2026-12-16, its full data): the synthetic current members only (requireUser proves them, as for the
  // synthetic inbox); the access-only administrator is answered 404 (R13).
  if (demo && options.demoMail) {
    const lineState = options.line?.store ?? null;
    registerDemoMailSend(app, options.demoMail, {
      requireUser,
      // Also of someone looked up without a request (GAS に知らせる).
      isMember: (u) => isVerifiedCommitteeReader(store.current, syntheticCommitteeReader(store.current, u)),
      people: { lookup: (userId) => findUser(store.current, userId), list: () => store.current.users.filter((u) => !u.disabled) },
      linePort: lineRoutes?.batchPort() ?? null,
      mayReplyLine: (u) => lineState !== null && lineState.current.accounts.some((a) => canReplyLine(lineState.current, u, a.id)),
      clock,
      parse,
    });
  }
  if (demo && options.demoSite) registerDemoSiteLaunchers(app, { requireUser, listUsers: () => store.current.users });
  // The demo's minutes (2026-12-16, its full data): the same synthetic current members as the demo's sending; the
  // access-only administrator is answered 404. Retention as saved on the demo's 設定 › 機能の設定.
  if (demo && options.demoMinutes) {
    registerDemoMinutes(app, options.demoMinutes, {
      requireUser,
      isMember: (u) => isVerifiedCommitteeReader(store.current, syntheticCommitteeReader(store.current, u)),
      listUsers: () => store.current.users,
      sessionCookie: SESSION_COOKIE,
      settings: options.featureSettings ?? null,
      decisions: options.decisions ?? null,
      parse,
      clock,
    });
  }
  // Festival-day board (2026-11-03, dayof/routes.ts). Members as for the decision register above; temporary staff read the notices marked for them.
  registerDayOfRoutes(app, options.dayof ?? null, {
    viewer: (request) => {
      const user = requireUser(request);
      if (user.disabled) return null;
      const session = discordApi?.currentSession(request) ?? null;
      if (isTemporaryStaffLoginId(user.id) || departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) || session?.temporaryStaff === true || session?.discordUserId.startsWith('staff:')) return { user, staff: true };
      return discordApi && discordApi.discordUserIdOf(user.id) === null ? null : { user, staff: false };
    },
    listUsers: () => (discordApi ? discordApi.listUsers() : store.current.users.filter((u) => !u.disabled)),
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    decisions: options.decisions ?? null,
    calendar: options.calendar?.store ?? null,
    rental: options.rental ?? null,
    clock,
    parse,
  });
  // Year rollover (2026-11-04): access administrators only, on the settings screen (see rollover/routes.ts).
  if (options.rollover) {
    const people = discordApi ? discordPeople(discordApi) : statePeople(store);
    registerRolloverRoutes(app, rolloverRuntime({
      store: options.rollover.store,
      organizations: committeeMail?.organizations ?? (demo ? options.demoBooks?.organizations : null) ?? options.rollover.organizations,
      calendar: options.calendar?.store ?? null,
      decisions: options.decisions ?? null,
      tasks: options.tasks ?? null,
      people,
      mail: committeeMail && mailbox ? { kind: 'committee', store: mailbox.store, mailboxes: mailbox.config.mailboxes } : { kind: 'synthetic', store },
      line: committeeMail?.line && discordApi ? { kind: 'committee', store: committeeMail.line, people: () => discordApi!.listUsers() } : options.line ? { kind: 'synthetic', store: options.line.store, mail: store } : null,
      rental: options.rental ? { store: options.rental.store, allMembersAdmin: options.rental.allMembersAdmin ?? false } : null,
    }), {
      requireUser,
      isTemporary: (user, request) => isTemporaryStaffLoginId(user.id) || departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) || (!!discordApi && discordApi.currentSession(request)?.temporaryStaff === true),
      clock,
      parse,
    });
  }
  // The server's state (2026-11-21): every member but the festival day's temporary staff, on the settings screen and
  // in the header of a PC (see ops/system-status.ts).
  if (options.systemStatus) {
    registerSystemStatusRoutes(app, options.systemStatus, {
      viewer: (request) => {
        const user = requireUser(request);
        const temporary =
          isTemporaryStaffLoginId(user.id) ||
          departmentsOfLabel(user.roleLabel).includes(TEMPORARY_STAFF_DEPARTMENT) ||
          (!!discordApi && discordApi.currentSession(request)?.temporaryStaff === true);
        return user.disabled || temporary ? null : user;
      },
    });
  }
  // システムの更新 (2026-12-11): the master administrators only, with the Discord login (the password typed again on
  // the session); everyone else and the other sign-ins are answered 404. Its finished runs go out with 期限と見張り's notices.
  const appUpdate = discordApi ? (options.appUpdate ?? null) : null;
  if (discordApi) {
    const sessions = discordApi;
    registerAppUpdateRoutes(app, appUpdate, {
      viewer: (request) => {
        const user = requireUser(request);
        return isMasterManager(user, request) ? user : null;
      },
      passwordAt: (request) => sessions.currentSession(request)?.passwordAt ?? null,
      clock,
      parse,
    });
  }
  // Bot の AI（Claude）(2026-12-11): who may replace the token is one constant (CLAUDE_TOKEN_EDITORS, the service's
  // editors): the master administrators, or the access administrators (not temporary staff); everyone else and the
  // other sign-ins are answered 404. Its finished runs go out with 期限と見張り's notices, as システムの更新's.
  const claudeToken = discordApi ? (options.claudeToken ?? null) : null;
  if (discordApi) {
    const sessions = discordApi;
    const mayReplace = (user: User, request: FastifyRequest): boolean => {
      if (claudeToken?.editors !== 'access') return isMasterManager(user, request);
      if (!user.canManageAccess || !isBoardMember(user)) return false;
      const session = sessions.currentSession(request);
      return !!session && session.temporaryStaff !== true && !session.discordUserId.startsWith('staff:');
    };
    registerClaudeTokenRoutes(app, claudeToken, {
      viewer: (request) => {
        const user = requireUser(request);
        return mayReplace(user, request) ? user : null;
      },
      passwordAt: (request) => sessions.currentSession(request)?.passwordAt ?? null,
      clock,
    });
  }
  // 期限と見張り (2026-12-11): the access administrators see it and keep the outside deadlines (not the temporary
  // staff). It reads the mail intake, the bank and the official LINE of this server.
  const watch = options.watch ?? null;
  if (watch) {
    watch.sources = {
      mail: mailbox ? () => mailbox.store.lastCollectedAt() : null,
      bank: committeeMail?.bank ? () => committeeMail.bank!.status() : null,
      line: committeeMail?.lineFeed && committeeMail.line
        ? () => {
            let lastInboundAt: string | null = null;
            for (const m of committeeMail.line!.current.messages) {
              if (m.direction === 'inbound' && m.provenance.source === 'event_feed' && (lastInboundAt === null || m.importedAt > lastInboundAt)) lastInboundAt = m.importedAt;
            }
            const feed = committeeMail.lineFeed!;
            return { lastPollAt: feed.lastPollAt, lastSuccessAt: feed.lastSuccessAt, lastError: feed.lastError, lastInboundAt };
          }
        : null,
      // The finished run is also added to ログ › システムの更新 here (every Bot report), not only when the log is opened.
      update: appUpdate
        ? () => {
            const status = appUpdate.status();
            options.updateLog?.observe(status);
            return status;
          }
        : null,
      claudeToken: claudeToken ? () => claudeToken.status() : null,
    };
  }
  /** An access administrator who is a committee member and not temporary staff (期限と見張り and 機能の設定). */
  const opsViewer = (request: FastifyRequest): User | null => {
    const user = requireUser(request);
    if (!user.canManageAccess || !isBoardMember(user)) return null;
    if (discordApi) {
      const session = discordApi.currentSession(request);
      if (!session || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return null;
    }
    return user;
  };
  registerWatchRoutes(app, watch, {
    viewer: opsViewer,
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });
  // 機能の設定 (2026-12-11, ops/feature-settings-routes.ts): the access administrators see and change the values (the
  // chair's choice of 2026-12-12). To leave the changes to the master administrators only, `canEdit` becomes
  // isMasterManager. Not behind the mail's password re-entry (the grants' screen is not either). The calendar check
  // uses スケジュールの共有's own source.
  registerFeatureSettingsRoutes(app, options.featureSettings ?? null, {
    viewer: opsViewer,
    canEdit: (user) => user.canManageAccess,
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
    mailFromDomain: mailbox ? (domain) => mailbox.store.countFromDomain(domain) : null,
    availability: options.availability ? { source: options.availability.source, serviceAccount: options.availability.serviceAccount } : null,
  });
  // Copy to Google Drive: signed requests of the committee's Apps Script, Discord login only (the gate lets its report through).
  if (options.rental?.driveSyncKey) {
    if (auth.mode !== 'discord') throw new ConfigError('物品の Drive 同期は discord モードでだけ使えます。');
    attachRentalDriveSync(app, { store: options.rental.store, key: options.rental.driveSyncKey });
  }

  if (botDatasourceKey && discordApi) {
    attachBotDatasource(app, {
      key: botDatasourceKey,
      rental: options.rental ?? null,
      mailbox,
      tasks: options.tasks ?? null,
      decisions: options.decisions ?? null,
      origin: auth.mode === 'discord' ? auth.publicOrigin : null,
      displayName: (userId) => discordApi!.rosterNameOf(userId),
      // GET /v1/bot/org (2026-12-10): the departments of 部署の割り振り for the Bot's task tags; none without it (404).
      assignments: options.assignments ?? null,
      // POST /v1/bot/watch (2026-12-11): the Bot's AI health and the notices of 期限と見張り; none without it (404).
      watch: options.watch ?? null,
      // POST /v1/bot/news (2026-12-28): what the Bot writes for 事務 › News; none without it (404).
      news: options.news ?? null,
      // POST /v1/bot/board (2026-12-28): what the Bot found for お知らせの候補; none without them (404).
      board: options.boardCandidates ? { candidates: options.boardCandidates, departments: () => boardDepartments(boardMembers()), nameOf: (userId) => discordApi!.rosterNameOf(userId) ?? '委員' } : null,
      now: () => Date.parse(clock()),
    });
  }

  // ---- public
  app.get('/api/health', async () => ({ ok: true }));

  if (proxy) {
    // No persona list, login or logout: identity comes only from the trusted proxy.
    app.get('/api/session', async (request): Promise<SessionResponse> => ({
      demoAuthentication: false,
      authMode: 'trusted-proxy',
      user: sessionUser(requireUser(request)),
    }));
  } else if (demo) {
    app.get('/api/personas', async () =>
      store.current.users.map((u) => ({ id: u.id, displayName: u.displayName, roleLabel: u.roleLabel })),
    );

    // The persona with every permission (2026-12-16, demo-extras/context.ts): an access administrator who is also one of
    // the synthetic current members reads the shared mailboxes; the screen is told so (SessionUser.sharedMailReader).
    // The demo's sending (2026-12-16, its full data) is for the same synthetic current members (SessionUser.demoMail).
    const demoSessionUser = (u: User): SessionUser => {
      const member = isVerifiedCommitteeReader(store.current, syntheticCommitteeReader(store.current, u));
      const reader = u.canManageAccess && member;
      return { ...sessionUser(u), ...(reader ? { sharedMailReader: true } : {}), ...(options.demoMail && member ? { demoMail: true as const } : {}) };
    };

    app.get('/api/session', async (request): Promise<SessionResponse> => {
      const user = currentUser(request);
      const live = user ? sessionLiveView(request, user) : null;
      return { demoAuthentication: true, user: user ? demoSessionUser(user) : null, ...(live ? { liveView: live } : {}) };
    });

    app.post('/api/session', async (request, reply): Promise<SessionResponse> => {
      const { userId } = parse(sessionBody, request.body);
      const user = findUser(store.current, userId);
      if (!user) throw new DomainError('validation', '存在しないペルソナです。');
      reply.setCookie(SESSION_COOKIE, user.id, { path: '/', httpOnly: true, sameSite: 'strict' });
      const live = sessionLiveView(request, user);
      return { demoAuthentication: true, user: demoSessionUser(user), ...(live ? { liveView: live } : {}) };
    });

    app.delete('/api/session', async (_request, reply) => {
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return { demoAuthentication: true, user: null };
    });
  }

  // ---- mail (all reads/mutations derive from the current user's grants). The committee mailbox
  // (Discord login with SMM_MAIL_DIR) serves these paths itself.
  if (!committeeMail) {
    app.get('/api/mailboxes', async (request) => {
      const user = requireUser(request);
      return store.read((s) => mailboxSummaries(s, user));
    });

    app.get('/api/threads', async (request) => {
      const user = requireUser(request);
      const query = parse(threadQuery, request.query);
      return store.read((s) => listThreads(s, user, query));
    });

    app.get('/api/threads/:threadId', async (request) => {
      const user = requireUser(request);
      const { threadId } = parse(threadParams, request.params);
      return store.read((s) => getThread(s, user, threadId));
    });

    app.get('/api/receipts/:receiptId', async (request) => {
      const user = requireUser(request);
      const { receiptId } = parse(receiptParams, request.params);
      return store.read((s) => getReceipt(s, user, receiptId));
    });

    app.get('/api/receipts/:receiptId/attachments/:attachmentId', async (request, reply) => {
      const user = requireUser(request);
      const { receiptId, attachmentId } = parse(attachmentParams, request.params);
      const attachment = store.read((s) => getAttachment(s, user, receiptId, attachmentId));
      // Always a download, never rendered inline by the app origin.
      reply.header('Content-Type', 'application/octet-stream');
      reply.header('Content-Disposition', attachmentDisposition(attachment.filename, 'attachment.bin'));
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
      return reply.send(Buffer.from(attachment.content, 'utf8'));
    });

    app.get('/api/receipts/:receiptId/assignees', async (request) => {
      const user = requireUser(request);
      const { receiptId } = parse(receiptParams, request.params);
      return store.read((s) => assigneeCandidates(s, user, receiptId));
    });

    app.patch('/api/receipts/:receiptId/triage', async (request) => {
      const user = requireUser(request);
      const { receiptId } = parse(receiptParams, request.params);
      const body = parse(triageBody, request.body);
      return store.transact((s) => updateTriage(s, user, receiptId, body, clock()));
    });

    app.post('/api/receipts/:receiptId/notes', async (request, reply) => {
      const user = requireUser(request);
      const { receiptId } = parse(receiptParams, request.params);
      const { body } = parse(noteBody, request.body);
      const note = store.transact((s) => addNote(s, user, receiptId, body, clock()));
      return reply.code(201).send(note);
    });

    // ---- integrated inbox (email + LINE, each under its own ACL)
    app.get('/api/inbox', async (request) => {
      const user = requireUser(request);
      const query = parse(inboxQuery, request.query);
      const reads = lineRoutes ? (options.line!.reads ?? null) : null;
      return listInbox(store.current, lineRoutes ? options.line!.store.current : null, user, query, reads ? { places: reads.placesOf(user.id), since: reads.since } : null);
    });

    app.get('/api/inbox/labels', async (request) => {
      const user = requireUser(request);
      const scope = parse(inboxLabelQuery, request.query);
      return inboxLabels(store.current, lineRoutes ? options.line!.store.current : null, user, scope);
    });

    app.get('/api/labels', async (request) => {
      const user = requireUser(request);
      const { mailboxId } = parse(z.strictObject({ mailboxId: shortId.optional() }), request.query);
      return store.read((s) => labelFacets(s, user, mailboxId));
    });

    // ---- demo administration (grants, mock connector)
    app.get('/api/admin/access', async (request) => {
      const user = requireUser(request);
      return store.read((s) => accessMatrix(s, user));
    });

    app.put('/api/admin/access', async (request) => {
      const user = requireUser(request);
      const body = parse(grantBody, request.body);
      return store.transact((s) => setGrant(s, user, body, clock()));
    });

    app.get('/api/admin/audit', async (request) => {
      const user = requireUser(request);
      return store.read((s) => auditLog(s, user));
    });

    app.post('/api/admin/mock/release', async (request) => {
      const user = requireUser(request);
      const releasedBatch = store.transact((s) => releaseMockBatch(s, user, clock()));
      return { releasedBatch };
    });

    app.post('/api/admin/sync', async (request) => {
      const user = requireUser(request);
      if (!user.canManageAccess) throw new DomainError('forbidden', 'モック同期はデモ管理者だけが実行できます。');
      const { mode } = parse(syncBody, request.body);
      if (syncInProgress) throw new DomainError('conflict', '同期を実行中です。完了を待ってから再実行してください。');
      if (resetInProgress) throw new DomainError('conflict', 'サンプルを初期化中です。完了を待ってから再実行してください。');
      syncInProgress = true;
      try {
        const batches = await fetchAll(store.current, connector, mode);
        return store.transact((s) => applyBatches(s, connector.id, batches, user.id, clock()));
      } finally {
        syncInProgress = false;
      }
    });
  }

  // ---- demo controls (clearly labelled as demo-only in the UI). Not registered in
  // trusted-proxy or account mode, so they answer 404 there even for an administrator.
  if (demo) {
    app.get('/api/demo/faults', async (request) => {
      requireDemoAdmin(request, '障害シミュレーション');
      return faults;
    });

    app.put('/api/demo/faults', async (request) => {
      requireDemoAdmin(request, '障害シミュレーション');
      const body = parse(faultBody, request.body);
      if (body.connectorFailMailboxId !== null && !store.current.mailboxes.some((m) => m.id === body.connectorFailMailboxId)) {
        throw new DomainError('validation', '存在しない受信箱です。');
      }
      Object.assign(faults, body);
      return faults;
    });

    app.post('/api/demo/reset', async (request) => {
      requireDemoAdmin(request, 'サンプルのリセット');
      if (syncInProgress) throw new DomainError('conflict', 'モック同期を実行中のためリセットできません。同期の完了後に再実行してください。');
      if (resetInProgress) throw new DomainError('conflict', 'サンプルを初期化中です。');
      if (lineRoutes?.busy()) throw new DomainError('conflict', 'LINE の模擬送信を処理中のためリセットできません。完了後に再実行してください。');
      resetInProgress = true;
      try {
        store.replace(await (options.reseed ?? createSeedState)(clock()));
        lineRoutes?.reset(clock());
        taskRoutes.reset();
        // The demo's sending: sent mail, drafts and approvals go, and the seed is put back (signatures stay).
        await options.demoMail?.reset(clock());
        Object.assign(faults, { failNextRequests: 0, delayNextRequests: 0, delayMs: 0, connectorFailMailboxId: null });
        return { ok: true };
      } finally {
        resetInProgress = false;
      }
    });
  }

  app.all('/api/*', async (_request, reply) => sendNotFoundForUnknownApi(reply));

  // The tools of 印刷 served as files (2026-11-30), GATCHAN and the envelope tool: committee members as for the notice
  // board (no temporary staff, a Discord account). Behind the trusted proxy a page request carries no identity here
  // (checkProxyRequest), so it is refused there.
  const memberToolAccess = (request: FastifyRequest): ToolAccess => {
    const user = currentUser(request);
    if (!user) return 'signed_out';
    if (user.disabled || isTemporaryPerson(user, request)) return 'not_member';
    if (discordApi) {
      const session = discordApi.currentSession(request);
      if (!session) return 'signed_out';
      if (discordApi.discordUserIdOf(user.id) === null || session.temporaryStaff === true || session.discordUserId.startsWith('staff:')) return 'not_member';
    }
    return 'member';
  };
  registerGatchanRoutes(app, { dir: options.gatchanDir ?? null, access: memberToolAccess });
  registerEnvelopeRoutes(app, { dir: options.envelopeDir ?? null, access: memberToolAccess });
  registerPrintFormRoutes(app, {
    dir: options.printFormsDir ?? null,
    access: memberToolAccess,
    members: () => (options.discord ? printFormMembers(options.discord.service.committeeAccounts(), options.discord.names.current().names) : []),
  });
  // 白パスの使用報告 (2026-12-28): the same people as the forms. Without the Discord login nobody has a student ID.
  registerPassUseRoutes(app, options.passUses ?? null, {
    access: memberToolAccess,
    userOf: requireUser,
    personOf: (user) => {
      if (!options.discord || !discordApi) return { name: user.displayName, studentId: null, departments: [] };
      const discordUserId = discordApi.discordUserIdOf(user.id);
      const accounts = options.discord.service.committeeAccounts().filter((a) => a.discordUserId === discordUserId);
      return printFormMembers(accounts, options.discord.names.current().names)[0] ?? null;
    },
    nameOf: (userId) => (discordApi ? discordApi.lookupUser(userId)?.displayName : findUser(store.current, userId)?.displayName) ?? '（不明な利用者）',
    clock,
    parse,
  });

  if (options.staticDir && existsSync(options.staticDir)) {
    const staticDir = options.staticDir;
    // setHeaders runs only for a file that is sent (200, 206, 304, and HEAD); a miss or an error keeps no-store (onSend).
    await app.register(fastifyStatic, {
      root: staticDir,
      index: 'index.html',
      setHeaders: (reply, file) => {
        if (isHashedAsset(staticDir, file)) reply.header('Cache-Control', HASHED_ASSET_CACHE);
      },
    });
    // Sign-in and first registration (the link in the registration DM) open the same screen. The bank sends the browser
    // back to /bank/callback with the one-time code in the query: the same screen, never stored (bank/routes.ts).
    // The sign-in provider's consent page (2026-12-12) opens the same screen too.
    for (const path of ['/register', '/login', '/card', BANK_CALLBACK_PATH, OIDC_CONSENT_PATH, ...(options.mcp ? [MCP_CONSENT_PATH] : [])]) app.get(path, async (_request, reply) => {
      if (path === '/card' || path === BANK_CALLBACK_PATH || path === OIDC_CONSENT_PATH || path === MCP_CONSENT_PATH) reply.header('Cache-Control', 'no-store');
      // The consent page keeps its no-store (the static files' own header would replace it).
      return path === OIDC_CONSENT_PATH || path === MCP_CONSENT_PATH ? reply.sendFile('index.html', { cacheControl: false }) : reply.sendFile('index.html');
    });
  }

  return app;
}
