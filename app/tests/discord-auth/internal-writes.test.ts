import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installDiscordAuth, INTERNAL_TICKET_HEADER, type StandingMember } from '../../src/server/discord-auth/http.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { isAllowedHost } from '../../src/server/http/app.js';
import { MCP_WRITE_ROUTES } from '../../src/server/mcp/tools.js';
import { TEST_HOST, TEST_PORT } from '../helpers.js';
import { freshMember } from './oidc-helpers.js';
import { CHAIR, MEMBER, register, setup } from './helpers.js';

// The gate of the in-process requests as a member (2026-12-21, the writing tools of the AI connections): a ticket opens
// GET routes under /api/, and for a write only the routes of `internalWrites` (here the AI connections' own list, the
// one the app gives the gate), by the route's pattern as matched. A ticket is good for one request. Probe routes stand
// for the app's: each notes who it ran as. Synthetic people only.

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const ORIGIN = `http://${TEST_HOST}`;

let dir: string;
let app: FastifyInstance;
let api: ReturnType<typeof installDiscordAuth>;
let who: StandingMember;
let session: string;
/** Each probe that ran: its route, method, the member it ran as, and the ticket it came with. */
let ran: { route: string; method: string; user: string | null; ticket: string | undefined }[];
/** What a probe saw when it sent its own ticket again inside its call: method, address and the status. */
let again: string[];
/** A probe resends once (were the ticket good twice, the resent request would resend again). */
let resending: boolean;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-internal-writes-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎' } }));
  const ctx = setup({ emailLogin: true });
  app = Fastify({ logger: false });
  await app.register(cookie);
  api = installDiscordAuth(
    app,
    { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    { listenPort: TEST_PORT, isAllowedLoopbackHost: isAllowedHost, sessionUser: (u) => ({ id: u.id, displayName: u.displayName, roleLabel: u.roleLabel, canManageAccess: u.canManageAccess }), internalWrites: MCP_WRITE_ROUTES },
  );
  ran = [];
  again = [];
  resending = false;
  const probe = (method: 'GET' | 'POST' | 'PUT', url: string, opts: { resend?: ['GET' | 'POST', string][] } = {}) =>
    app.route({
      method,
      url,
      handler: async (request) => {
        const ticket = request.headers[INTERNAL_TICKET_HEADER] as string | undefined;
        ran.push({ route: url, method, user: api.currentUser(request)?.id ?? null, ticket });
        if (opts.resend && ticket && !resending) {
          resending = true;
          for (const [m, u] of opts.resend) {
            const res = await app.inject({ method: m, url: u, headers: { [INTERNAL_TICKET_HEADER]: ticket, ...(m === 'POST' ? { 'content-type': 'application/json' } : {}) }, ...(m === 'POST' ? { payload: '{}' } : {}) });
            again.push(`${m} ${u} ${res.statusCode}`);
          }
          resending = false;
        }
        return { ok: true };
      },
    });
  // The AI connections' write routes (MCP_WRITE_ROUTES) …
  probe('POST', '/api/books/ledger/tx', { resend: [['POST', '/api/books/ledger/tx'], ['POST', '/api/books/ledger/statements/match']] });
  probe('POST', '/api/books/ledger/statements/register');
  probe('POST', '/api/books/ledger/statements/match');
  probe('POST', '/api/books/ledger/statements/exclude');
  probe('POST', '/api/books/filebox/:fileboxId/attach');
  // … and writes beside them that no tool sends to.
  probe('POST', '/api/books/claims/:claimId/approve');
  probe('PUT', '/api/books/ledger/tx/:txId');
  probe('POST', '/api/books/ledger/tx/:txId/void');
  probe('POST', '/api/books/ledger/statements/unlink');
  probe('POST', '/api/books/filebox/attach-many');
  probe('PUT', '/api/books/ledger/statements/register');
  // A read, whose ticket is tried again for a write inside its call.
  probe('GET', '/api/books/ledger/report', { resend: [['GET', '/api/books/ledger/report'], ['POST', '/api/books/ledger/tx']] });
  await register(ctx, CHAIR, '21110001');
  const member = await register(ctx, MEMBER, '21110002');
  ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: 'member@example.invalid' }], true);
  const fresh = await freshMember({ ctx, member } as never);
  session = `__Host-iy_session=${fresh.sessionToken}`;
  const grant = ctx.service.standingGrantOf(await ctx.service.authenticate(fresh.sessionToken))!;
  who = (await api.standingMember(grant.discordUserId, grant.accountVersion, ctx.clock.now))!;
  expect(who.user.id).toBe(member.initialLoginId);
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the gate of the in-process writes as a member', () => {
  it('lets a write reach the listed routes alone, as the member, without the browser checks', async () => {
    for (const [route, url] of [
      ['/api/books/ledger/statements/register', '/api/books/ledger/statements/register'],
      ['/api/books/ledger/statements/match', '/api/books/ledger/statements/match'],
      ['/api/books/ledger/statements/exclude', '/api/books/ledger/statements/exclude'],
      ['/api/books/filebox/:fileboxId/attach', '/api/books/filebox/fb_0123456789abcdef/attach'],
    ] as const) {
      ran = [];
      const res = await api.writeAs(who, 'POST', url, { a: 1 });
      expect(res, url).toEqual({ status: 200, body: { ok: true } });
      expect(ran.map((r) => [r.route, r.user]), url).toEqual([[route, who.user.id]]);
    }
    // The same route from a browser without the same-origin headers is refused as before (the ticket alone skips them).
    expect((await app.inject({ method: 'POST', url: '/api/books/ledger/statements/match', headers: { host: TEST_HOST, cookie: session, 'content-type': 'application/json' }, payload: '{}' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/books/ledger/statements/match', headers: { host: TEST_HOST, cookie: session, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: '{}' })).statusCode).toBe(200);
  });

  it('refuses every other write: approving a claim, changing or withdrawing a transaction, untying a line, another method', async () => {
    for (const [method, url] of [
      ['POST', '/api/books/claims/cl_0123456789abcdef/approve'],
      ['PUT', '/api/books/ledger/tx/tx_0123456789abcdef'],
      ['POST', '/api/books/ledger/tx/tx_0123456789abcdef/void'],
      ['POST', '/api/books/ledger/statements/unlink'],
      ['POST', '/api/books/filebox/attach-many'],
      ['PUT', '/api/books/ledger/statements/register'],
      // A route that is not there.
      ['POST', '/api/books/nothing-here'],
    ] as const) {
      const res = await api.writeAs(who, method, url, {});
      expect(res.status, `${method} ${url}`).toBe(403);
    }
    expect(ran).toEqual([]);
  });

  it('compares the route as matched: a percent-escape reaches no other route', async () => {
    const escaped = ['/api/books/ledger/tx/tx_0123456789abcdef/%76oid', '/api/books/claims/cl_0123456789abcdef/%61pprove', '/api/books/ledger/statements/%75nlink'];
    for (const url of escaped) expect((await api.writeAs(who, 'POST', url, {})).status, url).toBe(403);
    expect(ran).toEqual([]);
    // The router does take each escape for its route: from the member's browser the same addresses reach those routes.
    for (const url of escaped) {
      expect((await app.inject({ method: 'POST', url, headers: { host: TEST_HOST, cookie: session, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: '{}' })).statusCode, url).toBe(200);
    }
    expect(ran.map((r) => r.route)).toEqual(['/api/books/ledger/tx/:txId/void', '/api/books/claims/:claimId/approve', '/api/books/ledger/statements/unlink']);
  });

  it('writes under /api/ only', async () => {
    await expect(api.writeAs(who, 'POST', '/outside/api/books/ledger/tx', {})).rejects.toThrow(/\/api\/ only/);
    await expect(api.readAs(who, '/outside/api/books/ledger/tx')).rejects.toThrow(/\/api\/ only/);
    expect(ran).toEqual([]);
  });

  it('takes a ticket at the gate: it is good for one request, inside its call or after it', async () => {
    // Inside the call: the same request again, another listed route, and a read's ticket sent for a write.
    expect((await api.writeAs(who, 'POST', '/api/books/ledger/tx', {})).status).toBe(200);
    expect((await api.readAs(who, '/api/books/ledger/report')).status).toBe(200);
    expect(again).toEqual(['POST /api/books/ledger/tx 403', 'POST /api/books/ledger/statements/match 403', 'GET /api/books/ledger/report 403', 'POST /api/books/ledger/tx 403']);
    expect(ran.map((r) => r.route)).toEqual(['/api/books/ledger/tx', '/api/books/ledger/report']);
    // After the call: neither ticket opens anything, with or without a sign-in.
    for (const r of ran) {
      for (const [method, url] of [
        ['POST', '/api/books/ledger/tx'],
        ['GET', '/api/books/ledger/report'],
      ] as const) {
        const res = await app.inject({ method, url, headers: { host: TEST_HOST, cookie: session, origin: ORIGIN, 'x-smm-csrf': '1', [INTERNAL_TICKET_HEADER]: r.ticket!, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, ...(method === 'POST' ? { payload: '{}' } : {}) });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
      }
    }
    expect(ran).toHaveLength(2);
  });

  it('reads as before: GET under /api/, as the member', async () => {
    expect(await api.readAs(who, '/api/books/ledger/report?fiscalYear=2026&q=%E5%90%88%E6%88%90+x%26y')).toEqual({ status: 200, body: { ok: true } });
    expect(ran.map((r) => [r.route, r.user])).toEqual([['/api/books/ledger/report', who.user.id]]);
  });
});
