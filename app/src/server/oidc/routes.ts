import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { OIDC_CLIENT_ID, SITE_ROLES, type OidcClientsResponse, type OidcLaunchersResponse, type OidcRedirect, type SiteRolesResponse } from '../../shared/oidc.js';
import type { LoginAudit } from '../discord-auth/audit.js';
import { AttemptLimiter, FailureLimiter } from '../discord-auth/http.js';
import type { DiscordAccountService, SessionIdentity } from '../discord-auth/service.js';
import { OidcRequestError, type OidcProvider } from './provider.js';
import { ClientInputError, StateConflict, type ClientRegistry, type SiteRoleTable } from './state.js';

// HTTP of the provider (2026-12-12). The public parts — discovery, keys, authorization, token, userinfo — answer 404
// while the provider is off (no SMM_OIDC_DIR). The token and userinfo POSTs come from the client's server without a
// browser Origin: they are on the gate's list of server-to-server paths and authenticate themselves. The consent page's
// calls are ordinary /api/ routes (same origin, X-SMM-CSRF). The registration of clients (masters) and the website's
// roles (access administrators) work with the provider off too, so both can be ready before it is turned on.

export const OIDC_TOKEN_PATH = '/oidc/token';
export const OIDC_USERINFO_PATH = '/oidc/userinfo';
/** The provider's POSTs from a client's server (no browser Origin). */
export const OIDC_SERVER_PATHS = [OIDC_TOKEN_PATH, OIDC_USERINFO_PATH] as const;
/**
 * The consent page (index.html). The request's ID goes in its fragment and, from the page, in request bodies: never in a
 * URL a server or proxy logs.
 */
export const OIDC_CONSENT_PATH = '/oidc/consent';
/** Ties an authorization request to the browser that started it. */
export const OIDC_REQUEST_COOKIE = '__Host-iy_oidc';

export interface OidcRouteDeps {
  provider: OidcProvider | null;
  clients: ClientRegistry;
  siteRoles: SiteRoleTable;
  /** The client's secret file is in place (null while the provider is off). */
  secretReady: ((clientId: string) => boolean) | null;
  service: DiscordAccountService;
  nameOf: (discordUserId: string) => string | null;
  identityOf: (request: FastifyRequest) => SessionIdentity | null;
  /**
   * This browser's sign-in at the authorization endpoint (outside /api/, where the request hooks do not read it): null
   * when there is none or it cannot be read now. Only for leaving the consent page out; never a refusal by itself.
   */
  sessionOf?: (request: FastifyRequest) => Promise<SessionIdentity | null>;
  clientKey: (request: FastifyRequest) => string | null;
  singleCookie: (request: FastifyRequest, name: string) => string | null;
  audit?: LoginAudit;
  now?: () => number;
}

const COOKIE = { path: '/', secure: true, httpOnly: true, sameSite: 'strict' } as const;
const fail = (error: string, message: string) => ({ error, message });

const clientBody = z.strictObject({
  name: z.string().max(80),
  redirectUris: z.array(z.string().max(600)).max(10),
  roles: z.enum(['site', 'none']),
  roleClaim: z.string().max(40),
  roleValues: z.strictObject({ admin: z.string().max(60), editor: z.string().max(60), writer: z.string().max(60) }),
  enabled: z.boolean(),
  skipConsent: z.boolean(),
  launchUrl: z.string().max(600).nullable(),
  // The public site's address (2026-12-16). Left out by a screen from before it: none.
  siteUrl: z.string().max(600).nullable().optional(),
  expectedVersion: z.number().int().min(0),
});
const deleteBody = z.strictObject({ expectedVersion: z.number().int().min(0) });
const roleBody = z.strictObject({ account: z.string().regex(/^iy-\d{8}$/), role: z.enum(SITE_ROLES).nullable(), expectedVersion: z.number().int().min(0) });

export function registerOidcRoutes(app: FastifyInstance, d: OidcRouteDeps) {
  const now = d.now ?? Date.now;
  const authorizeLimiter = new AttemptLimiter(30, 60_000);
  const tokenFailures = new FailureLimiter(20, 15 * 60_000);
  const nameOrId = (uid: string, fallback: string) => d.nameOf(uid) ?? fallback;
  const off = (reply: FastifyReply) => reply.code(404).header('Cache-Control', 'no-store').send(fail('not_found', 'ほかのサイトのログイン（発行元）は使えません。'));

  // ---- Public parts of the provider
  app.get('/.well-known/openid-configuration', async (_request, reply) => {
    if (!d.provider) return off(reply);
    return reply.header('Cache-Control', 'public, max-age=300').send(d.provider.discovery());
  });

  app.get('/oidc/jwks', async (_request, reply) => {
    if (!d.provider) return off(reply);
    return reply.header('Cache-Control', 'public, max-age=300').send(d.provider.jwks());
  });

  app.get('/oidc/authorize', async (request, reply) => {
    if (!d.provider) return off(reply);
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    if (!authorizeLimiter.allow(d.clientKey(request))) return reply.redirect(`${OIDC_CONSENT_PATH}#error=busy`, 302);
    // The sign-in is read only for a client that may leave the consent page out (2026-12-13), and only on the browser's
    // own top-level navigation (review): a frame, a fetch or an image of another page of the same site gets the page,
    // where nothing goes on without the member; so does a prefetch or prerender (Sec-Purpose, or the older Purpose),
    // which the member never asked for. For any other, and when it cannot be read, the page as before.
    const query = (request.query ?? {}) as Record<string, unknown>;
    const asked = typeof query.client_id === 'string' ? d.clients.enabled(query.client_id) : null;
    const topLevel = request.headers['sec-fetch-dest'] === 'document' && request.headers['sec-fetch-mode'] === 'navigate' && request.headers['sec-purpose'] === undefined && request.headers.purpose === undefined;
    const identity = asked?.skipConsent && topLevel && d.sessionOf ? await d.sessionOf(request).catch(() => null) : null;
    const outcome = d.provider.authorize(query, d.clientKey(request), identity);
    if (outcome.kind === 'error_page') return reply.redirect(`${OIDC_CONSENT_PATH}#error=${outcome.reason}`, 302);
    if (outcome.kind === 'redirect') return reply.redirect(outcome.url, 302);
    if (outcome.kind === 'signed_in') {
      d.audit?.record({ at: now(), kind: 'oidc_ok', loginId: null, account: identity!.initialLoginId, client: d.clientKey(request), site: outcome.clientId, reason: 'consent_skipped' });
      return reply.redirect(outcome.url, 302);
    }
    reply.setCookie(OIDC_REQUEST_COOKIE, outcome.binding, { ...COOKIE, maxAge: 600 });
    return reply.redirect(`${OIDC_CONSENT_PATH}#${outcome.requestId}`, 302);
  });

  // The token and userinfo endpoints read form bodies (only here: the rest of the app takes JSON).
  void app.register(async (scope) => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 8192 }, (_request, body, done) => done(null, new URLSearchParams(String(body))));
    const answer = (reply: FastifyReply, a: { status: number; body: Record<string, unknown>; challenge?: string }) => {
      reply.code(a.status).header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      if (a.challenge) reply.header('WWW-Authenticate', a.challenge);
      return reply.send(a.body);
    };
    scope.post(OIDC_TOKEN_PATH, async (request, reply) => {
      if (!d.provider) return off(reply);
      const client = d.clientKey(request);
      if (tokenFailures.blocked(client)) return answer(reply, { status: 429, body: { error: 'temporarily_unavailable', error_description: 'Too many failed token requests.' } });
      if (!(request.body instanceof URLSearchParams)) return answer(reply, { status: 400, body: { error: 'invalid_request', error_description: 'Send application/x-www-form-urlencoded.' } });
      const result = d.provider.token(request.body, request.headers.authorization);
      // Only a failed client authentication counts against the address (review): a right client's own retries (a code
      // sent twice, one past its 60 seconds) never lock its server out.
      if (result.status === 401) tokenFailures.fail(client);
      return answer(reply, result);
    });
    const userinfo = async (request: FastifyRequest, reply: FastifyReply) => {
      if (!d.provider) return off(reply);
      return answer(reply, d.provider.userinfo(request.headers.authorization));
    };
    scope.get(OIDC_USERINFO_PATH, userinfo);
    scope.post(OIDC_USERINFO_PATH, userinfo);
  });

  // ---- The consent page's calls (same origin, signed in)
  const member = (request: FastifyRequest, reply: FastifyReply): SessionIdentity | null => {
    const identity = d.identityOf(request);
    if (!identity) void reply.code(401).send(fail('unauthenticated', 'ログインしてください。'));
    return identity;
  };
  const requestError = (reply: FastifyReply, err: unknown) => {
    if (!(err instanceof OidcRequestError)) throw err;
    const answers = {
      no_request: [404, 'not_found', 'このログインの手続きは見つからないか、期限が切れました（10 分）。ログインを始めたサイトに戻って、もう一度やり直してください。'],
      forbidden: [403, 'forbidden', 'このサイトにはログインできません。'],
      refused: [403, 'forbidden', 'このサイトに入る条件を満たしていません。'],
      stale: [409, 'oidc_reauth', 'パスワードと 2 段目を入れ直してから、もう一度押してください。'],
    } as const;
    const [status, code, message] = answers[err.code];
    return reply.code(status).send(fail(code, message));
  };
  const requestId = (request: FastifyRequest) => {
    const body = request.body as { requestId?: unknown } | null;
    return typeof body?.requestId === 'string' && body.requestId.length <= 64 ? body.requestId : '';
  };

  app.post('/api/oidc/request/view', async (request, reply) => {
    if (!d.provider) return off(reply);
    const identity = member(request, reply);
    if (!identity) return reply;
    try {
      return reply.header('Cache-Control', 'no-store').send(d.provider.view(requestId(request), d.singleCookie(request, OIDC_REQUEST_COOKIE), identity));
    } catch (err) {
      return requestError(reply, err);
    }
  });

  app.post('/api/oidc/request/approve', async (request, reply) => {
    if (!d.provider) return off(reply);
    const identity = member(request, reply);
    if (!identity) return reply;
    try {
      const { redirect, clientId } = d.provider.approve(requestId(request), d.singleCookie(request, OIDC_REQUEST_COOKIE), identity);
      reply.clearCookie(OIDC_REQUEST_COOKIE, COOKIE);
      d.audit?.record({ at: now(), kind: 'oidc_ok', loginId: null, account: identity.initialLoginId, client: d.clientKey(request), site: clientId });
      const response: OidcRedirect = { redirect };
      return reply.header('Cache-Control', 'no-store').send(response);
    } catch (err) {
      if (err instanceof OidcRequestError && err.code === 'refused') d.audit?.record({ at: now(), kind: 'oidc_refused', loginId: null, account: identity.initialLoginId, client: d.clientKey(request), ...(err.clientId ? { site: err.clientId } : {}) });
      return requestError(reply, err);
    }
  });

  app.post('/api/oidc/request/deny', async (request, reply) => {
    if (!d.provider) return off(reply);
    if (!member(request, reply)) return reply;
    try {
      const response: OidcRedirect = d.provider.deny(requestId(request), d.singleCookie(request, OIDC_REQUEST_COOKIE));
      reply.clearCookie(OIDC_REQUEST_COOKIE, COOKIE);
      return reply.header('Cache-Control', 'no-store').send(response);
    } catch (err) {
      return requestError(reply, err);
    }
  });

  // ---- The sites this member may open from the app (2026-12-13): a client with a launch URL and a role for them
  app.get('/api/oidc/launchers', async (request, reply) => {
    const identity = member(request, reply);
    if (!identity) return reply;
    reply.header('Cache-Control', 'no-store');
    // Temporary staff never sign in elsewhere (provider.ts refusalOf): no role, no site, whatever the table says.
    const staff = identity.temporaryStaff || identity.discordUserId.startsWith('staff:');
    const role = staff ? null : d.siteRoles.roleOf(identity.discordUserId);
    // Nothing while the provider is off (the sign-in would not work), for temporary staff, or without a role; nor a site
    // whose secret is not in place yet (it could not finish the sign-in).
    const launchers = !d.provider || !role
      ? []
      : d.clients
          .current()
          .clients.filter((c) => c.enabled && c.roles === 'site' && c.launchUrl && (d.secretReady?.(c.id) ?? false))
          .map((c) => ({ id: c.id, name: c.name, url: c.launchUrl!, siteUrl: c.siteUrl }));
    // What the Webサイト tab (2026-12-16) says about this member: the role, whether a site would refuse for want of a
    // second factor, and the two ways on (giving roles: access administrators; registering sites: masters).
    const response: OidcLaunchersResponse = {
      launchers,
      role,
      mfaEnrolled: identity.mfaEnrolled,
      manageRoles: identity.admin && !staff,
      registerSites: !staff && d.service.isMasterAccount(identity.discordUserId),
    };
    return response;
  });

  // ---- Registered clients (master administrators; others are answered 404 and never see the part)
  const master = (request: FastifyRequest, reply: FastifyReply): SessionIdentity | null => {
    const identity = d.identityOf(request);
    if (!identity || identity.temporaryStaff || !d.service.isMasterAccount(identity.discordUserId)) {
      void reply.code(404).send(fail('not_found', 'API が見つかりません。'));
      return null;
    }
    return identity;
  };
  /** The client's ID in the path of the registration's routes. */
  const paramId = (request: FastifyRequest) => String((request.params as { id?: string }).id ?? '');
  const clientsView = (): OidcClientsResponse => {
    const state = d.clients.current();
    return {
      version: state.version,
      issuer: d.provider?.issuer ?? null,
      discovery: d.provider ? `${d.provider.issuer}/.well-known/openid-configuration` : null,
      clients: state.clients.map((c) => ({
        id: c.id,
        name: c.name,
        redirectUris: c.redirectUris,
        roles: c.roles,
        roleClaim: c.roleClaim,
        roleValues: c.roleValues,
        enabled: c.enabled,
        skipConsent: c.skipConsent,
        launchUrl: c.launchUrl,
        siteUrl: c.siteUrl,
        updatedAt: c.updatedAt,
        updatedByName: c.updatedBy ? d.nameOf(c.updatedBy) : null,
        secretReady: d.secretReady?.(c.id) ?? false,
      })),
    };
  };
  const stateError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof StateConflict) return reply.code(409).send(fail('conflict', '別の操作で変わりました。再読み込みしてからやり直してください。'));
    if (err instanceof ClientInputError) return reply.code(422).send(fail('validation', err.message));
    throw err;
  };

  app.get('/api/oidc/clients', async (request, reply) => {
    if (!master(request, reply)) return reply;
    return clientsView();
  });

  app.put('/api/oidc/clients/:id', async (request, reply) => {
    const identity = master(request, reply);
    if (!identity) return reply;
    const id = paramId(request);
    const body = clientBody.safeParse(request.body);
    if (!OIDC_CLIENT_ID.test(id) || !body.success) return reply.code(400).send(fail('validation', '入力の形が正しくありません。'));
    const { expectedVersion, ...client } = body.data;
    try {
      d.clients.save({ id, ...client }, identity.discordUserId, new Date(now()).toISOString(), expectedVersion);
    } catch (err) {
      return stateError(reply, err);
    }
    return clientsView();
  });

  app.post('/api/oidc/clients/:id/delete', async (request, reply) => {
    const identity = master(request, reply);
    if (!identity) return reply;
    const body = deleteBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send(fail('validation', '入力の形が正しくありません。'));
    try {
      d.clients.remove(paramId(request), identity.discordUserId, new Date(now()).toISOString(), body.data.expectedVersion);
    } catch (err) {
      return stateError(reply, err);
    }
    return clientsView();
  });

  // ---- The website's roles (access administrators: masters and setters)
  const admin = (request: FastifyRequest, reply: FastifyReply): SessionIdentity | null => {
    const identity = d.identityOf(request);
    if (!identity) {
      void reply.code(401).send(fail('unauthenticated', 'ログインしてください。'));
      return null;
    }
    if (!identity.admin || identity.temporaryStaff) {
      void reply.code(403).send(fail('forbidden', 'Web サイトの役割は権限設定者だけが扱えます。'));
      return null;
    }
    return identity;
  };
  const rolesView = (viewer: SessionIdentity): SiteRolesResponse => {
    const state = d.siteRoles.current();
    const people = d.service.departmentRoleHolders();
    const byUid = new Map(people.map((p) => [p.discordUserId, nameOrId(p.discordUserId, p.studentId ?? p.initialLoginId)]));
    const label = (uid: string) => byUid.get(uid) ?? d.nameOf(uid) ?? '（登録のない委員）';
    return {
      version: state.version,
      canEdit: true,
      people: people
        .map((p) => ({ account: p.initialLoginId, name: label(p.discordUserId), studentId: p.studentId, departments: p.departments, role: state.roles[p.discordUserId] ?? null, self: p.discordUserId === viewer.discordUserId }))
        .sort((x, y) => x.name.localeCompare(y.name, 'ja')),
      history: [...state.history].reverse().map((h) => ({ at: h.at, actorName: label(h.actor), targetName: label(h.target), before: h.before, after: h.after })),
    };
  };

  app.get('/api/oidc/site-roles', async (request, reply) => {
    const identity = admin(request, reply);
    if (!identity) return reply;
    if (d.siteRoles.unreadable) return reply.code(503).send(fail('unavailable', `site-roles.json を読めません（${d.siteRoles.unreadable}）。保存し直すと、読めなかったファイルを残して置き換えます。`));
    return rolesView(identity);
  });

  app.put('/api/oidc/site-roles', async (request, reply) => {
    const identity = admin(request, reply);
    if (!identity) return reply;
    const body = roleBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send(fail('validation', '入力の形が正しくありません。'));
    const target = d.service.departmentRoleHolders().find((p) => p.initialLoginId === body.data.account);
    if (!target) return reply.code(404).send(fail('not_found', 'その委員のアカウントが見つかりません（利用登録が済んだ委員だけに付けられます）。'));
    try {
      d.siteRoles.set(target.discordUserId, body.data.role, identity.discordUserId, new Date(now()).toISOString(), body.data.expectedVersion);
    } catch (err) {
      return stateError(reply, err);
    }
    return rolesView(identity);
  });
}
