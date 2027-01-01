import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { McpConnectionView, McpConnectionsResponse, McpRedirect, McpScope } from '../../shared/mcp.js';
import { PROPOSAL_ID, PROPOSAL_OUTCOMES, type McpProposalOutcome, type McpProposalsDismissed, type McpProposalsResponse } from '../../shared/mcpProposals.js';
import type { LoginAudit } from '../discord-auth/audit.js';
import { AttemptLimiter, FailureLimiter, type InternalWriteRoute, type StandingMember } from '../discord-auth/http.js';
import { AccountError, type SessionIdentity } from '../discord-auth/service.js';
import type { MailForAssistants } from '../mailbox/routes.js';
import type { TaskRuntime } from '../tasks/routes.js';
import { MCP_ENDPOINT_PATH, MCP_ISSUER_PATH, MCP_REGISTER_PATH, McpAuthorization, McpRequestError } from './authorization.js';
import { TOKEN_FORM_MAX_BYTES } from './client-auth.js';
import type { McpConnection } from './connections.js';
import type { VersionOf } from './proposal-targets.js';
import type { McpRuntime } from './runtime.js';
import { buildMcpServer, type McpMember } from './tools.js';

// HTTP of the connections from AI assistants (2026-12-18, ../../../docs/mcp.md). Everything answers 404 while mcp.json
// is not there, except GET /api/mcp/connections, which then says `enabled: false` (the settings screen hides the part).
//
// - POST /mcp: the MCP endpoint (Streamable HTTP). A program sends no browser Origin, so the path is on the gate's list
//   of server-to-server paths and checks for itself: an Origin that is not this app's is refused, and every request
//   needs a Bearer access token of a connection whose member still stands (checked at each request, like a session).
// - /mcp-auth/…: the authorization server for that endpoint (authorization.ts). The token and revocation POSTs come
//   from the assistant without an Origin too, and so does the registration (only with mcp.json's `registration`;
//   registrations.ts), which refuses a foreign Origin like /mcp.
// - /api/mcp/…: the consent page's calls and the member's list of connections; ordinary /api/ routes (same origin,
//   X-SMM-CSRF, signed in).

export const MCP_TOKEN_PATH = `${MCP_ISSUER_PATH}/token`;
export const MCP_REVOKE_PATH = `${MCP_ISSUER_PATH}/revoke`;
/** The POSTs that come from a program (no browser Origin): each authenticates itself (the registration limits itself). */
export const MCP_SERVER_PATHS = [MCP_ENDPOINT_PATH, MCP_TOKEN_PATH, MCP_REVOKE_PATH, MCP_REGISTER_PATH] as const;
/** The consent page (index.html). The request's ID goes in its fragment, never in a URL a server or proxy logs. */
export const MCP_CONSENT_PATH = `${MCP_ISSUER_PATH}/consent`;
/** Ties an authorization request to the browser that started it. */
export const MCP_REQUEST_COOKIE = '__Host-iy_mcp';

/** A tool call's arguments and a draft's text fit; the app's default is 64 KB. */
const ENDPOINT_BODY_LIMIT = 1024 * 1024;
const REGISTER_BODY_LIMIT = 16 * 1024;
/** Registrations of every address together: at most this many per REGISTER_ALL_WINDOW_MS. */
export const REGISTER_ALL_LIMIT = 30;
export const REGISTER_ALL_WINDOW_MS = 60 * 60_000;

export interface McpRouteDeps {
  runtime: McpRuntime | null;
  /** This request's sign-in (the consent page and the settings screen). */
  identityOf: (request: FastifyRequest) => SessionIdentity | null;
  /** The account and version a new connection is tied to. */
  standingGrantOf: (identity: SessionIdentity) => { discordUserId: string; accountVersion: number } | null;
  /** The member behind a connection, checked now; null when the connection no longer stands. */
  standingMember: (discordUserId: string, accountVersion: number, grantedAt: number) => Promise<StandingMember | null>;
  /** One of this app's GET routes under /api/, read as that member (the read tools of the parts that have no service of their own to call). */
  readAs: (who: StandingMember, url: string) => Promise<{ status: number; body: unknown }>;
  /** One of this app's write routes the gate lets an in-process write reach (internalWrites), written as that member (会計's writing tools). */
  writeAs: (who: StandingMember, method: InternalWriteRoute['method'], url: string, body: unknown) => Promise<{ status: number; body: unknown }>;
  nameOf: (discordUserId: string) => string | null;
  /** The iy- ID of an account, for the log (stored data, never for authorization); absent: the log names no account. */
  accountOf?: (discordUserId: string) => string | null;
  clientKey: (request: FastifyRequest) => string | null;
  singleCookie: (request: FastifyRequest, name: string) => string | null;
  /** The mailbox and the task gateway, each null when the server has none. */
  mail: () => MailForAssistants | null;
  /** 会計 is on this server (its routes come with the committee mailbox). */
  books: () => boolean;
  /** The version now of what an AI からの確認待ち acts on. */
  versionOf: VersionOf;
  tasks: TaskRuntime | null;
  clock: () => string;
  audit?: LoginAudit;
  now?: () => number;
  serverVersion?: string;
}

const COOKIE = { path: '/', secure: true, httpOnly: true, sameSite: 'strict' } as const;
const fail = (error: string, message: string) => ({ error, message });
const iso = (ms: number) => new Date(ms).toISOString();
const hostOf = (clientId: string) => {
  try {
    return new URL(clientId).hostname;
  } catch {
    return clientId;
  }
};
/** The host shown for a connection: a registered client's way back, else the host of its metadata document. */
const hostOfConnection = (c: Pick<McpConnection, 'clientId' | 'clientHost'>) => c.clientHost ?? hostOf(c.clientId);

/**
 * The client ID fit for a log line: the address of its document when it is a plain https URL (what to add to mcp.json's
 * `clients` when the assistant should be let in), else nothing of what was sent.
 */
const safeClientId = (clientId: string): string => (/^https:\/\/[a-z0-9.-]{1,253}\/[A-Za-z0-9._~/-]{1,200}$/.test(clientId) || /^mcpc_[a-f0-9]{24}$/.test(clientId) ? clientId : '不明');

/** What the rest of the app may ask of the routes: null while MCP is off. */
export interface McpRoutesHandle {
  /** 「すべての端末からログアウト」: the member's codes not exchanged yet are dropped (the connections end apart). */
  dropCodesOf: (discordUserId: string) => number;
}

export function registerMcpRoutes(app: FastifyInstance, d: McpRouteDeps): McpRoutesHandle | null {
  const rt = d.runtime;
  const now = d.now ?? Date.now;
  const off = (reply: FastifyReply) => reply.code(404).header('Cache-Control', 'no-store').send(fail('not_found', 'AI の接続（MCP）は使えません。'));
  const authorization = rt ? new McpAuthorization({ origin: rt.origin, config: rt.config, clients: rt.clients, connections: rt.connections, standingGrantOf: d.standingGrantOf, now }) : null;
  const authorizeLimiter = new AttemptLimiter(30, 60_000);
  const tokenLimiter = new AttemptLimiter(60, 60_000);
  // /mcp: requests without a token that works are counted by address, in a small bucket of their own (an assistant's
  // service sends many people's requests from few addresses: they must not use up the members' share); requests of a
  // connection are counted by connection.
  const anonymousLimiter = new AttemptLimiter(120, 60_000);
  // Registrations by address: an assistant's service registers once per member who adds it. And all of them together,
  // whatever the address: a full registry makes room by pushing out the oldest never used, and this bounds how fast
  // that can be made to happen (a registration is pushed out only after `maxClients` newer ones: with the defaults, 50
  // at 30 an hour, more than an hour and a half; once its member approves, its code holds it, and its first tokens make
  // it used).
  const registerLimiter = new AttemptLimiter(10, 10 * 60_000);
  const registerAllLimiter = new AttemptLimiter(REGISTER_ALL_LIMIT, REGISTER_ALL_WINDOW_MS);
  const connectionLimiter = new AttemptLimiter(600, 60_000);
  // Unknown tokens per address. Generous: an assistant's service sends every member's requests from a few addresses, and
  // an access token that ended is "unknown" once more before its refresh. A token cannot be guessed either way.
  const bearerFailures = new FailureLimiter(300, 15 * 60_000);

  // A registered assistant's whole way back: the one its connection was made with, or (a connection made before it was
  // kept) the registration's own when it has just one.
  const returnUriOf = (c: McpConnection): string | null => {
    if (c.redirectUri) return c.redirectUri;
    if (!c.clientHost) return null;
    const uris = rt?.clients.registry?.get(c.clientId)?.redirectUris ?? [];
    return uris.length === 1 ? uris[0]! : null;
  };
  const view = (c: McpConnection, withMember: boolean): McpConnectionView => {
    const returnUri = returnUriOf(c);
    return {
      id: c.id,
      clientName: c.clientName,
      clientHost: hostOfConnection(c),
      ...(returnUri ? { returnUri } : {}),
      scopes: c.scopes,
      createdAt: iso(c.createdAt),
      lastUsedAt: c.lastUsedAt === null ? null : iso(c.lastUsedAt),
      expiresAt: iso(c.expiresAt),
      ...(withMember ? { memberName: d.nameOf(c.discordUserId) ?? '（名簿にない委員）' } : {}),
    };
  };

  // ---- The member's connections (the settings screen). Answers while MCP is off too.
  app.get('/api/mcp/connections', async (request, reply) => {
    const identity = d.identityOf(request);
    if (!identity) return reply.code(401).send(fail('unauthenticated', 'ログインしてください。'));
    reply.header('Cache-Control', 'no-store');
    if (!rt || !authorization) {
      const response: McpConnectionsResponse = { enabled: false, endpoint: null, refused: null, scopes: [], connectionDays: 0, connections: [] };
      return response;
    }
    const staff = identity.temporaryStaff === true;
    const response: McpConnectionsResponse = {
      enabled: true,
      endpoint: authorization.resource,
      refused: authorization.refusalOf(identity),
      scopes: authorization.scopes,
      connectionDays: rt.config.connectionDays,
      connections: staff ? [] : rt.connections.list(identity.discordUserId).map((c) => view(c, false)),
      ...(identity.admin && !staff ? { all: rt.connections.list().map((c) => view(c, true)) } : {}),
    };
    return response;
  });

  if (!rt || !authorization) {
    // Nothing else exists: the same 404 as any unknown path, whatever the method.
    for (const path of [MCP_ENDPOINT_PATH, `${MCP_ISSUER_PATH}/*`, '/.well-known/oauth-protected-resource', `/.well-known/oauth-protected-resource${MCP_ENDPOINT_PATH}`, `/.well-known/oauth-authorization-server${MCP_ISSUER_PATH}`, `/.well-known/openid-configuration${MCP_ISSUER_PATH}`, '/api/mcp/*']) {
      app.all(path, async (_request, reply) => off(reply));
    }
    // The token routes take forms: read here too, so they answer 404 and not "unsupported media type".
    void app.register(async (scope) => {
      scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: TOKEN_FORM_MAX_BYTES }, (_request, _body, done) => done(null, null));
      for (const path of [MCP_TOKEN_PATH, MCP_REVOKE_PATH]) scope.post(path, async (_request, reply) => off(reply));
    });
    return null;
  }

  const revoked = (c: McpConnection, reason: 'by_member' | 'by_admin' | 'by_client' | 'token_reused' | 'rotation_not_followed' | 'not_active' | 'connection_limit', request: FastifyRequest | null) =>
    d.audit?.record({ at: now(), kind: 'mcp_revoked', loginId: null, account: d.accountOf?.(c.discordUserId) ?? null, client: request ? d.clientKey(request) : null, site: hostOfConnection(c), reason });

  app.post('/api/mcp/connections/:id/revoke', async (request, reply) => {
    const identity = d.identityOf(request);
    if (!identity) return reply.code(401).send(fail('unauthenticated', 'ログインしてください。'));
    const connection = rt.connections.get(String((request.params as { id?: string }).id ?? ''));
    const own = !!connection && connection.discordUserId === identity.discordUserId;
    // Another member's connection: access administrators only; for anyone else it does not exist.
    if (!connection || identity.temporaryStaff || (!own && !identity.admin)) return reply.code(404).send(fail('not_found', '接続が見つかりません。'));
    rt.connections.revoke(connection.id);
    revoked(connection, own ? 'by_member' : 'by_admin', request);
    return { revoked: true };
  });

  // ---- AI からの確認待ち (2027-01-01): the signed-in member's own. The press itself is not here: their browser sends it to
  // the screen's own route (shared/mcpProposals.ts), then says here how it ended.
  rt.proposals.versionOf = d.versionOf;
  app.get('/api/mcp/proposals', async (request, reply) => {
    const identity = d.identityOf(request);
    if (!identity) return reply.code(401).send(fail('unauthenticated', 'ログインしてください。'));
    const response: McpProposalsResponse = { proposals: identity.temporaryStaff ? [] : rt.proposals.waiting(identity.discordUserId) };
    return reply.header('Cache-Control', 'no-store').send(response);
  });
  app.post('/api/mcp/proposals/:id/settle', async (request, reply) => {
    const identity = d.identityOf(request);
    if (!identity) return reply.code(401).send(fail('unauthenticated', 'ログインしてください。'));
    const outcome = (request.body as { outcome?: unknown } | null)?.outcome;
    if (!(PROPOSAL_OUTCOMES as readonly unknown[]).includes(outcome)) return reply.code(400).send(fail('validation', '操作を指定してください。'));
    if (identity.temporaryStaff || !rt.proposals.settle(identity.discordUserId, String((request.params as { id?: string }).id ?? ''), outcome as McpProposalOutcome)) return reply.code(404).send(fail('not_found', 'この確認待ちは、もうありません（済んだか、時間切れです）。'));
    return { settled: true };
  });
  // Put away together: the ones the member had on the screen, by their IDs, so none that came since goes unseen.
  app.post('/api/mcp/proposals/dismiss', async (request, reply) => {
    const identity = d.identityOf(request);
    if (!identity) return reply.code(401).send(fail('unauthenticated', 'ログインしてください。'));
    const ids = (request.body as { ids?: unknown } | null)?.ids;
    if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string' && PROPOSAL_ID.test(id))) return reply.code(400).send(fail('validation', '取りやめる確認待ちを指定してください。'));
    const response: McpProposalsDismissed = { dismissed: identity.temporaryStaff ? 0 : rt.proposals.settleAll(identity.discordUserId, ids, 'dismissed') };
    return response;
  });

  // ---- Discovery (public documents)
  const resourceMetadata = async (_request: FastifyRequest, reply: FastifyReply) => reply.header('Cache-Control', 'public, max-age=300').send(authorization.resourceMetadata());
  app.get(`/.well-known/oauth-protected-resource${MCP_ENDPOINT_PATH}`, resourceMetadata);
  app.get('/.well-known/oauth-protected-resource', resourceMetadata);
  const serverMetadata = async (_request: FastifyRequest, reply: FastifyReply) => reply.header('Cache-Control', 'public, max-age=300').send(authorization.metadata());
  // RFC 8414 puts the well-known part before the issuer's path; some clients append it instead.
  app.get(`/.well-known/oauth-authorization-server${MCP_ISSUER_PATH}`, serverMetadata);
  app.get(`${MCP_ISSUER_PATH}/.well-known/oauth-authorization-server`, serverMetadata);
  // The two places MCP's discovery tries after it (OpenID Connect Discovery, with the issuer's path inserted or appended),
  // for a client that looks there only. Never the origin's own /.well-known/openid-configuration: that one is the sign-in
  // provider for other sites (../oidc/), another issuer.
  app.get(`/.well-known/openid-configuration${MCP_ISSUER_PATH}`, serverMetadata);
  app.get(`${MCP_ISSUER_PATH}/.well-known/openid-configuration`, serverMetadata);

  // ---- Authorization (the member's browser)
  app.get(`${MCP_ISSUER_PATH}/authorize`, async (request, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    if (!authorizeLimiter.allow(d.clientKey(request))) return reply.redirect(`${MCP_CONSENT_PATH}#error=busy`, 302);
    const outcome = await authorization.authorize((request.query ?? {}) as Record<string, unknown>, d.clientKey(request));
    if (outcome.kind === 'error_page') {
      // One line to look at when "my assistant cannot connect": why, and the host that asked (never the whole URL or a name).
      const asked = (request.query as { client_id?: unknown } | null)?.client_id;
      console.warn(`AI の接続を受け付けませんでした（${outcome.reason}・名乗った client_id ${typeof asked === 'string' ? safeClientId(asked) : '不明'}）`);
      return reply.redirect(`${MCP_CONSENT_PATH}#error=${outcome.reason}`, 302);
    }
    if (outcome.kind === 'redirect') return reply.redirect(outcome.url, 302);
    reply.setCookie(MCP_REQUEST_COOKIE, outcome.binding, { ...COOKIE, maxAge: 600 });
    return reply.redirect(`${MCP_CONSENT_PATH}#${outcome.requestId}`, 302);
  });

  // The token and revocation endpoints read form bodies.
  void app.register(async (scope) => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: TOKEN_FORM_MAX_BYTES }, (_request, body, done) => done(null, new URLSearchParams(String(body))));
    const answer = (reply: FastifyReply, a: { status: number; body: Record<string, unknown>; headers?: Record<string, string> }) => {
      for (const [name, value] of Object.entries(a.headers ?? {})) reply.header(name, value);
      return reply.code(a.status).header('Cache-Control', 'no-store').header('Pragma', 'no-cache').send(a.body);
    };
    const form = (request: FastifyRequest, reply: FastifyReply): URLSearchParams | null => {
      if (!tokenLimiter.allow(d.clientKey(request))) {
        void answer(reply, { status: 429, body: { error: 'temporarily_unavailable', error_description: 'Too many requests.' } });
        return null;
      }
      if (!(request.body instanceof URLSearchParams)) {
        void answer(reply, { status: 400, body: { error: 'invalid_request', error_description: 'Send application/x-www-form-urlencoded.' } });
        return null;
      }
      return request.body;
    };
    scope.post(MCP_TOKEN_PATH, async (request, reply) => {
      const body = form(request, reply);
      if (!body) return reply;
      const result = await authorization.token(body, request.headers.authorization);
      // A new connection over the member's limit ended their oldest.
      for (const gone of result.dropped ?? []) revoked(gone, 'connection_limit', request);
      if (result.event === 'refresh_reused') d.audit?.record({ at: now(), kind: 'mcp_revoked', loginId: null, account: result.connection ? (d.accountOf?.(result.connection.discordUserId) ?? null) : null, client: d.clientKey(request), site: result.connection ? hostOfConnection(result.connection) : hostOf(body.get('client_id') ?? ''), reason: result.endedWhy ?? 'token_reused' });
      return answer(reply, result);
    });
    scope.post(MCP_REVOKE_PATH, async (request, reply) => {
      const body = form(request, reply);
      if (!body) return reply;
      const result = await authorization.revoke(body, request.headers.authorization);
      if (result.connection) revoked(result.connection, 'by_client', request);
      return answer(reply, result);
    });
  });

  // ---- The registration endpoint (RFC 7591; only with mcp.json's `registration`, else 404 like every unknown path)
  const registry = rt.clients.registry;
  if (!registry) {
    app.post(MCP_REGISTER_PATH, { onRequest: async (_request, reply) => off(reply) }, async (_request, reply) => off(reply));
  } else {
    // Settled before the body is read: a page of another origin, or an address registering too often, costs no parsing.
    const admitRegistration = async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== rt.origin) return reply.code(403).send({ error: 'access_denied', error_description: 'Requests from this origin are not accepted.' });
      if (!registerLimiter.allow(d.clientKey(request))) return reply.code(429).send({ error: 'temporarily_unavailable', error_description: 'Too many registrations.' });
      // Counted only for what passed the address's own limit: one address over its share uses none of everyone's.
      if (!registerAllLimiter.allow('all')) return reply.code(429).send({ error: 'temporarily_unavailable', error_description: 'Too many registrations.' });
    };
    // A registration is held (never makes room) while it has a connection, or a code its member approved and the
    // assistant has not exchanged yet.
    const held = (clientId: string) => rt.connections.hasClient(clientId) || authorization.hasCodeOf(clientId);
    const dropWhy = { unused: '30 日使われていない', left: '一度も使われないまま 1 日たった', pushed_out: '満杯のため、一度も使われていない登録のうち最も古いもの' } as const;
    app.post(MCP_REGISTER_PATH, { bodyLimit: REGISTER_BODY_LIMIT, onRequest: admitRegistration }, async (request, reply) => {
      const result = registry.register(request.body, held);
      for (const gone of result.dropped ?? []) console.info(`AI の登録を消しました（${gone.clientId}・${dropWhy[gone.why]}・登録 ${iso(gone.createdAt)}）`);
      // The ways back whole: what this server checked of a registered assistant (checked plain URLs: no secret in them).
      if (result.client) console.info(`AI の登録を受け付けました（${result.client.clientId}・戻り先 ${result.client.redirectUris.join(' ')}）`);
      else console.warn(`AI の登録を受け付けませんでした（${String(result.body.error)}）`);
      return reply.code(result.status).send(result.body);
    });
  }

  // ---- The consent page's calls (same origin, signed in)
  const member = (request: FastifyRequest, reply: FastifyReply): SessionIdentity | null => {
    const identity = d.identityOf(request);
    if (!identity) void reply.code(401).send(fail('unauthenticated', 'ログインしてください。'));
    return identity;
  };
  const requestError = (reply: FastifyReply, err: unknown) => {
    if (!(err instanceof McpRequestError)) throw err;
    const answers = {
      no_request: [404, 'not_found', 'この接続の手続きは見つからないか、期限が切れました（10 分）。AI の側から、もう一度接続をやり直してください。'],
      refused: [403, 'forbidden', 'このアカウントでは、AI を接続できません。'],
      stale: [409, 'mcp_reauth', 'パスワードと 2 段目を入れ直してから、もう一度押してください。'],
      no_scope: [422, 'validation', '許可する範囲を 1 つ以上選んでください。'],
    } as const;
    const [status, code, message] = answers[err.code];
    return reply.code(status).send(fail(code, message));
  };
  const bodyOf = (request: FastifyRequest) => {
    const body = request.body as { requestId?: unknown; scopes?: unknown } | null;
    // `scopes` absent is the whole request (approve). Sent, it is the member's choice, whatever its length (2027-01-01:
    // a list of more than 20 was taken for absent, so unticking one of 22 parts allowed all of them); what cannot be
    // read allows nothing.
    const chosen = body?.scopes;
    return {
      requestId: typeof body?.requestId === 'string' && body.requestId.length <= 64 ? body.requestId : '',
      scopes: chosen === undefined ? undefined : Array.isArray(chosen) ? chosen.filter((s): s is string => typeof s === 'string') : [],
    };
  };

  app.post('/api/mcp/request/view', async (request, reply) => {
    const identity = member(request, reply);
    if (!identity) return reply;
    try {
      return reply.header('Cache-Control', 'no-store').send(authorization.view(bodyOf(request).requestId, d.singleCookie(request, MCP_REQUEST_COOKIE), identity));
    } catch (err) {
      return requestError(reply, err);
    }
  });

  app.post('/api/mcp/request/approve', async (request, reply) => {
    const identity = member(request, reply);
    if (!identity) return reply;
    const { requestId, scopes } = bodyOf(request);
    try {
      const { redirect, clientHost } = authorization.approve(requestId, d.singleCookie(request, MCP_REQUEST_COOKIE), identity, scopes);
      reply.clearCookie(MCP_REQUEST_COOKIE, COOKIE);
      d.audit?.record({ at: now(), kind: 'mcp_connected', loginId: null, account: identity.initialLoginId, client: d.clientKey(request), site: clientHost });
      const response: McpRedirect = { redirect };
      return reply.header('Cache-Control', 'no-store').send(response);
    } catch (err) {
      if (err instanceof McpRequestError && err.code === 'refused') d.audit?.record({ at: now(), kind: 'mcp_refused', loginId: null, account: identity.initialLoginId, client: d.clientKey(request), ...(err.clientHost ? { site: err.clientHost } : {}) });
      return requestError(reply, err);
    }
  });

  app.post('/api/mcp/request/deny', async (request, reply) => {
    if (!member(request, reply)) return reply;
    try {
      const response: McpRedirect = authorization.deny(bodyOf(request).requestId, d.singleCookie(request, MCP_REQUEST_COOKIE));
      reply.clearCookie(MCP_REQUEST_COOKIE, COOKIE);
      return reply.header('Cache-Control', 'no-store').send(response);
    } catch (err) {
      return requestError(reply, err);
    }
  });

  // ---- The MCP endpoint
  const handler = createMcpHandler((ctx) => {
    const m = ctx.authInfo?.extra?.member as McpMember | undefined;
    // Never reached without the gate below; a server with no tools if it ever were.
    if (!m) throw new Error('mcp: no member');
    return buildMcpServer(m, {
      mail: d.mail(),
      books: d.books(),
      tasks: d.tasks,
      clock: d.clock,
      origin: rt.origin,
      serverVersion: d.serverVersion ?? '1',
      proposals: rt.proposals,
      record: (entry) => rt.calls.record({ at: now(), account: m.user.id, connection: m.connectionId, client: m.clientName, ...entry }),
    });
  });
  app.addHook('onClose', async () => handler.close());

  const rpcError = (reply: FastifyReply, status: number, message: string) => reply.code(status).send({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
  const challenge = (reply: FastifyReply, invalid: boolean) =>
    reply
      .code(401)
      .header('WWW-Authenticate', `Bearer resource_metadata="${authorization.resourceMetadataUrl}", scope="${authorization.scopes.join(' ')}"${invalid ? ', error="invalid_token", error_description="The access token is unknown, expired or revoked."' : ''}`)
      .send({ error: invalid ? 'invalid_token' : 'unauthorized', error_description: invalid ? 'The access token is unknown, expired or revoked.' : 'Sign in to connect.' });

  // Who a request to /mcp is from, settled before its body is read (onRequest): a request without a token that works
  // costs no parsing.
  const callers = new WeakMap<FastifyRequest, { token: string; connection: McpConnection & { accessExpiresAt: number }; who: StandingMember; scopes: McpScope[] }>();
  const admit = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    // A browser page of another origin never reaches the endpoint (MCP's transport rule against DNS rebinding); a
    // program sends no Origin at all.
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== rt.origin) return rpcError(reply, 403, 'Requests from this origin are not accepted.');
    const client = d.clientKey(request);
    if (bearerFailures.blocked(client)) return rpcError(reply, 429, 'Too many requests.');
    const bearer = /^Bearer ([A-Za-z0-9_-]{1,200})$/.exec(request.headers.authorization ?? '');
    const connection = bearer ? authorization.verify(bearer[1]!) : null;
    if (!bearer || !connection) {
      if (!anonymousLimiter.allow(client)) return rpcError(reply, 429, 'Too many requests.');
      if (bearer) bearerFailures.fail(client);
      return challenge(reply, request.headers.authorization !== undefined);
    }
    if (!connectionLimiter.allow(connection.id)) return rpcError(reply, 429, 'Too many requests.');
    // The assistant, as mcp.json lets it in now (nothing fetched): taken off `clients`, or a registration gone or no
    // longer under `registration.redirectPrefixes` (or `registration` gone), and its connection is of no use. Not ended:
    // it works again when the assistant is put back, like a part of mcp.json's `scopes`.
    if (!rt.clients.listed(connection.clientId)) return challenge(reply, true);
    // The member, checked now like a session: retired, a new password, the second factor removed, or off the trial
    // list, and the connection is over.
    let standing: StandingMember | null;
    try {
      standing = await d.standingMember(connection.discordUserId, connection.accountVersion, connection.createdAt);
    } catch (err) {
      if (err instanceof AccountError && err.code === 'DEPENDENCY_UNAVAILABLE') return rpcError(reply, 503, 'The membership check is unavailable for now. Try again later.');
      throw err;
    }
    if (!standing || authorization.refusalOf({ temporaryStaff: false, discordUserId: connection.discordUserId, mfaEnrolled: true })) {
      rt.connections.revoke(connection.id);
      revoked(connection, 'not_active', request);
      return challenge(reply, true);
    }
    // The parts it was given that mcp.json offers now (looked at again at every request, like the trial list). With none
    // left the connection is of no use (not ended: it works again if the part is put back).
    const scopes = authorization.scopesInUse(connection.scopes);
    if (scopes.length === 0) return challenge(reply, true);
    callers.set(request, { token: bearer[1]!, connection, who: standing, scopes });
  };

  app.post(MCP_ENDPOINT_PATH, { bodyLimit: ENDPOINT_BODY_LIMIT, onRequest: admit }, async (request, reply) => {
    const caller = callers.get(request);
    // Never without the hook above having let it in.
    if (!caller) return challenge(reply, false);
    const { connection, who, scopes } = caller;
    rt.connections.touch(connection.id);
    const mcpMember: McpMember = { user: who.user, discordUserId: who.discordUserId, scopes, connectionId: connection.id, clientName: hostOfConnection(connection), read: (url) => d.readAs(who, url), write: (method, url, body) => d.writeAs(who, method, url, body) };
    const authInfo: AuthInfo = { token: caller.token, clientId: connection.clientId, scopes: [...scopes], expiresAt: Math.floor(connection.accessExpiresAt / 1000), resource: new URL(authorization.resource), extra: { member: mcpMember } };
    // The handler is web-standard: the headers MCP reads, and the body Fastify parsed already.
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === 'string' && /^(accept|content-type|mcp-[a-z-]+)$/.test(name)) headers.set(name, value);
    }
    const response = await handler.fetch(new Request(authorization.resource, { method: 'POST', headers }), { authInfo, parsedBody: request.body });
    reply.code(response.status);
    response.headers.forEach((value, name) => {
      if (name !== 'content-length' && name !== 'transfer-encoding' && name !== 'connection') reply.header(name, value);
    });
    if (!response.body) return reply.send();
    // A stream of events is passed on as it comes; a single JSON answer in one piece.
    if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) return reply.send(Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>));
    return reply.send(Buffer.from(await response.arrayBuffer()));
  });
  // The 2025 revisions' stream and session routes: this endpoint keeps no session (stateless), as 2026-07-28 has it.
  for (const method of ['GET', 'DELETE'] as const) app.route({ method, url: MCP_ENDPOINT_PATH, handler: async (_request, reply) => reply.code(405).header('Allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }) });

  return { dropCodesOf: (discordUserId) => authorization.dropCodesOf(discordUserId) };
}
