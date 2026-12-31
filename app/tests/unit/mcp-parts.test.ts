import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientDirectory, clientIdUrl, isUsableRedirect, parseClientDocument, redirectAllowed } from '../../src/server/mcp/client-metadata.js';
import { MCP_CONFIG_FILE, isClientEntry, loadMcpConfig, validateMcpConfig } from '../../src/server/mcp/config.js';
import { MAX_CONNECTIONS_PER_MEMBER, MCP_CONNECTIONS_FILE, McpConnections, REFRESH_GRACE_MS } from '../../src/server/mcp/connections.js';
import { CALLS_FILE_MAX_BYTES, MCP_CALLS_FILE, McpCallLog } from '../../src/server/mcp/runtime.js';
import { FEATURE_CONFIG_INFO } from '../../src/shared/feature-config.js';

// The parts of the connections from AI assistants (MCP, 2026-12-18) that need no server: the configuration file, the
// check of a client's identity document and its redirect URIs, and the store of connections. Synthetic values only.

const ALLOWED = ['https://assistant.example.invalid/oauth/'];
const ID = 'https://assistant.example.invalid/oauth/client.json';

describe('mcp.json', () => {
  it('fills in the defaults and keeps the scopes in the screens\' order', () => {
    expect(validateMcpConfig({ version: 1, clients: ['https://claude.ai/oauth/'] })).toEqual({ clients: ['https://claude.ai/oauth/'], members: [], scopes: ['mail:read', 'mail:draft', 'tasks:read', 'tasks:write'], connectionDays: 90, accessTokenMinutes: 60 });
    // 会計 only where the file names it.
    expect(validateMcpConfig({ version: 1, clients: ['https://claude.ai/oauth/'], scopes: ['books:read', 'tasks:read'] }).scopes).toEqual(['tasks:read', 'books:read']);
    expect(validateMcpConfig({ version: 1, clients: ['https://claude.ai/oauth/', 'https://claude.ai/oauth/'], members: ['1000000000000001001'], scopes: ['tasks:write', 'tasks:read'], connectionDays: 30, accessTokenMinutes: 15 })).toEqual({
      clients: ['https://claude.ai/oauth/'],
      members: ['1000000000000001001'],
      scopes: ['tasks:read', 'tasks:write'],
      connectionDays: 30,
      accessTokenMinutes: 15,
    });
  });

  it('refuses what it does not know, without echoing a value', () => {
    const bad = (raw: unknown) => {
      try {
        validateMcpConfig(raw);
      } catch (err) {
        return String((err as Error).message);
      }
      return null;
    };
    expect(bad({ version: 2, clients: ['https://claude.ai/oauth/'] })).toMatch(/version/);
    expect(bad({ version: 1 })).toMatch(/clients/);
    expect(bad({ version: 1, clients: [] })).toMatch(/clients/);
    // The setting of the first version (whole hosts) is not read as anything.
    expect(bad({ version: 1, clientHosts: ['claude.ai'] })).toMatch(/知らない項目/);
    // Never a whole host, and only an https URL as it is written.
    for (const entry of ['https://claude.ai', 'https://claude.ai/', 'claude.ai', 'http://claude.ai/oauth/', 'https://Claude.ai/oauth/', 'https://claude.ai:8443/oauth/', 'https://claude.ai/oauth/?x=1', 'https://claude.ai/oauth/#f', 'https://claude.ai/oauth/../', 'https://*.claude.ai/oauth/', 'https://claude.ai/oauth/x?', 'https://claude.ai/oauth/x#', 'https://claude.ai/oauth/?', 'https://claude.ai/oauth/#']) {
      expect(isClientEntry(entry), entry).toBe(false);
      expect(bad({ version: 1, clients: [entry] }), entry).toMatch(/clients/);
    }
    expect(isClientEntry('https://claude.ai/oauth/claude-code-client-metadata')).toBe(true);
    expect(bad({ version: 1, clients: ['https://claude.ai/oauth/'], members: ['taro'] })).toMatch(/members/);
    expect(bad({ version: 1, clients: ['https://claude.ai/oauth/'], scopes: ['mail:send'] })).toMatch(/scopes/);
    expect(bad({ version: 1, clients: ['https://claude.ai/oauth/'], scopes: [] })).toMatch(/scopes/);
    expect(bad({ version: 1, clients: ['https://claude.ai/oauth/'], connectionDays: 0 })).toMatch(/connectionDays/);
    expect(bad({ version: 1, clients: ['https://claude.ai/oauth/'], accessTokenMinutes: 2 })).toMatch(/accessTokenMinutes/);
    expect(bad({ version: 1, clients: ['https://claude.ai/oauth/'], secret: 'do-not-echo' })).toMatch(/知らない項目/);
    expect(bad({ version: 1, clients: ['https://claude.ai/oauth/'], secret: 'do-not-echo' })).not.toMatch(/do-not-echo/);
  });

  it('is read next to the mail configuration, and is off without the file', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mcp-config-'));
    try {
      const mailConfig = path.join(dir, 'mailbox.json');
      expect(loadMcpConfig(mailConfig)).toBeNull();
      writeFileSync(path.join(dir, MCP_CONFIG_FILE), `\ufeff${JSON.stringify({ version: 1, clients: ['https://claude.ai/oauth/'] })}`);
      expect(loadMcpConfig(mailConfig)?.clients).toEqual(['https://claude.ai/oauth/']);
      writeFileSync(path.join(dir, MCP_CONFIG_FILE), '{');
      expect(() => loadMcpConfig(mailConfig)).toThrow(/JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // The watch screen names the same file.
    expect(FEATURE_CONFIG_INFO.mcp.file).toBe(MCP_CONFIG_FILE);
    // The example beside the other features' examples is one this server reads.
    expect(validateMcpConfig(JSON.parse(readFileSync(path.resolve('deploy/unified/mcp.example.json'), 'utf8')))).toMatchObject({ clients: ['https://claude.ai/oauth/', 'https://chatgpt.com/oauth/'], members: [], connectionDays: 90, accessTokenMinutes: 60, registration: { keepRefreshToken: true, maxClients: 50 } });
  });
});

describe('an assistant\'s identity (client ID metadata document)', () => {
  it('reads a client ID only as an https URL that is listed: a whole URL, or under a listed path', () => {
    expect(clientIdUrl(ID, ALLOWED)?.href).toBe(ID);
    expect(clientIdUrl(ID, [ID])?.href).toBe(ID);
    // A whole URL is that document alone; a path is its tree, never the path itself or a sibling that starts alike.
    expect(clientIdUrl('https://assistant.example.invalid/oauth/client.json2', [ID])).toBeNull();
    expect(clientIdUrl('https://assistant.example.invalid/oauth/', ALLOWED)).toBeNull();
    expect(clientIdUrl('https://assistant.example.invalid/oauth-pages/client.json', ALLOWED)).toBeNull();
    expect(clientIdUrl('https://assistant.example.invalid/pages/client.json', ALLOWED)).toBeNull();
    for (const id of [
      'https://other.example.invalid/oauth/client.json',
      'https://sub.assistant.example.invalid/oauth/client.json',
      'https://assistant.example.invalid.evil.example/oauth/client.json',
      'http://assistant.example.invalid/oauth/client.json',
      'https://assistant.example.invalid/',
      'https://assistant.example.invalid',
      'https://assistant.example.invalid:8443/oauth/client.json',
      'https://user:pw@assistant.example.invalid/oauth/client.json',
      'https://assistant.example.invalid/oauth/client.json?x=1',
      'https://assistant.example.invalid/oauth/client.json#f',
      // An empty query or fragment parses to the same href: still not the document's plain name.
      'https://assistant.example.invalid/oauth/client.json?',
      'https://assistant.example.invalid/oauth/client.json#',
      'https://assistant.example.invalid/oauth/client.json?#',
      'https://assistant.example.invalid/oauth/../client.json',
      // Out of the listed path by another spelling: none is read.
      'https://assistant.example.invalid/oauth/../pages/client.json',
      'https://assistant.example.invalid/oauth/%2e%2e/pages/client.json',
      'https://assistant.example.invalid/oauth/%2E%2E/pages/client.json',
      'https://assistant.example.invalid/oauth/..%2fpages/client.json',
      'https://assistant.example.invalid/oauth/..%2Fpages%2Fclient.json',
      'https://assistant.example.invalid/oauth/.%2e/pages/client.json',
      `https://assistant.example.invalid/oauth/..${String.fromCharCode(92)}pages/client.json`,
      `https://assistant.example.invalid/oauth${String.fromCharCode(92)}client.json`,
      'https://assistant.example.invalid/oauth//client.json',
      'https://assistant.example.invalid/oauth/client%20.json',
      'https://ASSISTANT.example.invalid/oauth/client.json',
      'client',
      '',
      `https://assistant.example.invalid/${'a'.repeat(600)}`,
    ]) {
      expect(clientIdUrl(id, ALLOWED), id).toBeNull();
    }
  });

  it('accepts a public client\'s document that names itself, and nothing else', () => {
    const url = new URL(ID);
    const doc = { client_id: ID, client_name: '  合成\u0007アシ\u202eスタ\u200bント  ', redirect_uris: ['https://assistant.example.invalid/cb', 'http://localhost/callback'] };
    expect(parseClientDocument(url, doc)).toEqual({ clientId: ID, host: 'assistant.example.invalid', name: '合成 アシスタント', redirectUris: doc.redirect_uris, auth: 'none' });
    expect(parseClientDocument(url, { ...doc, client_name: undefined })?.name).toBe('assistant.example.invalid');
    expect(parseClientDocument(url, { ...doc, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] })).not.toBeNull();
    expect(parseClientDocument(url, { ...doc, client_id: 'https://assistant.example.invalid/oauth/other.json' })).toBeNull();
    expect(parseClientDocument(url, { ...doc, token_endpoint_auth_method: 'client_secret_basic' })).toBeNull();
    expect(parseClientDocument(url, { ...doc, token_endpoint_auth_method: 'private_key_jwt' })).toBeNull();
    expect(parseClientDocument(url, { ...doc, grant_types: ['client_credentials'] })).toBeNull();
    expect(parseClientDocument(url, { ...doc, redirect_uris: [] })).toBeNull();
    expect(parseClientDocument(url, { ...doc, redirect_uris: ['http://assistant.example.invalid/cb'] })).toBeNull();
    expect(parseClientDocument(url, { ...doc, redirect_uris: ['javascript:alert(1)'] })).toBeNull();
    expect(parseClientDocument(url, [doc])).toBeNull();
    expect(parseClientDocument(url, null)).toBeNull();
  });

  it('matches redirect URIs exactly, and a loopback address on any port', () => {
    const client = { redirectUris: ['https://assistant.example.invalid/cb', 'http://localhost/callback', 'http://127.0.0.1/callback'] };
    expect(redirectAllowed(client, 'https://assistant.example.invalid/cb')).toBe(true);
    expect(redirectAllowed(client, 'https://assistant.example.invalid/cb/')).toBe(false);
    expect(redirectAllowed(client, 'https://assistant.example.invalid/cb?x=1')).toBe(false);
    expect(redirectAllowed(client, 'https://assistant.example.invalid:8443/cb')).toBe(false);
    expect(redirectAllowed(client, 'http://localhost:49152/callback')).toBe(true);
    expect(redirectAllowed(client, 'http://127.0.0.1:3118/callback')).toBe(true);
    expect(redirectAllowed(client, 'http://localhost:49152/callback2')).toBe(false);
    expect(redirectAllowed(client, 'http://localhost:49152/callback?next=1')).toBe(false);
    expect(redirectAllowed(client, 'http://[::1]:49152/callback')).toBe(false);
    expect(redirectAllowed(client, 'https://localhost:49152/callback')).toBe(false);
    // A client that registered no loopback address gets none.
    expect(redirectAllowed({ redirectUris: ['https://assistant.example.invalid/cb'] }, 'http://localhost:49152/callback')).toBe(false);
    expect(isUsableRedirect('http://device.example.invalid/callback')).toBe(false);
    expect(isUsableRedirect('https://assistant.example.invalid/cb#frag')).toBe(false);
  });

  it('keeps a document an hour, uses the one read before while its host is down, and drops one that changed for the worse', async () => {
    let now = 1_760_000_000_000;
    let answer: unknown = { client_id: ID, client_name: 'A', redirect_uris: ['https://assistant.example.invalid/cb'] };
    let fetches = 0;
    const dir = new ClientDirectory({
      clients: ALLOWED,
      now: () => now,
      fetch: async () => {
        fetches += 1;
        return answer;
      },
    });
    expect((await dir.resolve(ID))?.name).toBe('A');
    expect((await dir.resolve(ID))?.name).toBe('A');
    expect(fetches).toBe(1);
    // Never fetched for another host.
    expect(await dir.resolve('https://other.example.invalid/client.json')).toBeNull();
    expect(fetches).toBe(1);
    // After an hour it is read again; the host is down: the one read before.
    now += 3_600_001;
    answer = null;
    expect((await dir.resolve(ID))?.name).toBe('A');
    expect(fetches).toBe(2);
    // A day later, no more.
    now += 86_400_000;
    expect(await dir.resolve(ID)).toBeNull();
    // Read again (a minute after the failure), and now a client with a secret: refused, and the older one is not used in its place.
    now += 60_001;
    answer = { client_id: ID, client_name: 'A', redirect_uris: ['https://assistant.example.invalid/cb'] };
    expect((await dir.resolve(ID))?.name).toBe('A');
    now += 3_600_001;
    answer = { client_id: ID, client_name: 'A', redirect_uris: ['https://assistant.example.invalid/cb'], token_endpoint_auth_method: 'client_secret_post' };
    expect(await dir.resolve(ID)).toBeNull();
    answer = null;
    expect(await dir.resolve(ID)).toBeNull();
    // One that could not be read is not asked for again for a minute.
    const asked = fetches;
    expect(await dir.resolve(ID)).toBeNull();
    expect(fetches).toBe(asked);
    now += 60_001;
    answer = { client_id: ID, client_name: 'A', redirect_uris: ['https://assistant.example.invalid/cb'] };
    expect((await dir.resolve(ID))?.name).toBe('A');
    expect(fetches).toBe(asked + 1);
  });
});

describe('the connections of assistants', () => {
  let dir: string;
  let now: number;
  const options = () => ({ accessTokenMinutes: 60, connectionDays: 90, now: () => now });
  const input = (uid = '1000000000000001002') => ({ discordUserId: uid, accountVersion: 3, clientId: ID, clientName: '合成アシスタント', scopes: ['mail:read' as const] });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mcp-connections-'));
    now = 1_760_000_000_000;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps digests only, and is there again after a restart', () => {
    const file = path.join(dir, MCP_CONNECTIONS_FILE);
    const store = new McpConnections(file, options());
    const made = store.create(input());
    expect(made.accessToken).toMatch(/^iymcp_at_[A-Za-z0-9_-]{43}$/);
    expect(made.refreshToken).toMatch(/^iymcp_rt_[A-Za-z0-9_-]{43}$/);
    expect(made.expiresIn).toBe(3600);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(made.accessToken);
    expect(text).not.toContain(made.refreshToken);
    expect(text).not.toContain(made.accessToken.slice(9));
    const again = new McpConnections(file, options());
    expect(again.byAccessToken(made.accessToken)).toMatchObject({ id: made.connection.id, discordUserId: '1000000000000001002', accountVersion: 3, scopes: ['mail:read'] });
    // A refresh token is no access token, and the other way round.
    expect(again.byAccessToken(made.refreshToken)).toBeNull();
    expect(again.refresh(made.accessToken, ID)).toBe('invalid');
    expect(again.byAccessToken('iymcp_at_short')).toBeNull();
  });

  it('ends an access token after its minutes and a connection after its days', () => {
    const store = McpConnections.memory(options());
    const made = store.create(input());
    now += 60 * 60_000 - 1;
    expect(store.byAccessToken(made.accessToken)).not.toBeNull();
    now += 1;
    expect(store.byAccessToken(made.accessToken)).toBeNull();
    const renewed = store.refresh(made.refreshToken, ID);
    expect(renewed).not.toBe('invalid');
    // The last access token never outlives the connection.
    now += 90 * 86_400_000 - 60 * 60_000 - 30 * 60_000;
    const last = store.refresh((renewed as { refreshToken: string }).refreshToken, ID) as { expiresIn: number; accessToken: string; refreshToken: string };
    expect(last.expiresIn).toBe(30 * 60);
    now += 30 * 60_000;
    expect(store.byAccessToken(last.accessToken)).toBeNull();
    expect(store.refresh(last.refreshToken, ID)).toBe('invalid');
    expect(store.list()).toEqual([]);
  });

  it('replaces the refresh token at every use; the access token before it stays good until its own end', () => {
    const store = McpConnections.memory(options());
    const a = store.create(input());
    now += 10 * 60_000;
    const b = store.refresh(a.refreshToken, ID) as { refreshToken: string; accessToken: string };
    expect(store.byAccessToken(b.accessToken)).not.toBeNull();
    expect(store.byAccessToken(a.accessToken)?.accessExpiresAt).toBe(now + 50 * 60_000);
    now += 50 * 60_000;
    expect(store.byAccessToken(a.accessToken)).toBeNull();
    expect(store.byAccessToken(b.accessToken)).not.toBeNull();
    // Another client's ID.
    expect(store.refresh(b.refreshToken, 'https://assistant.example.invalid/oauth/other.json')).toBe('invalid');
    // a's refresh token was replaced an hour ago: it ends the connection.
    expect(store.refresh(a.refreshToken, ID)).toMatchObject({ ended: { id: a.connection.id, discordUserId: '1000000000000001002' } });
    expect(store.list()).toEqual([]);
    expect(store.refresh(b.refreshToken, ID)).toBe('invalid');
    expect(store.byAccessToken(b.accessToken)).toBeNull();
  });

  it('replaces nothing for a connection of no use now, and still ends one whose replaced token comes back', () => {
    const store = McpConnections.memory(options());
    const a = store.create(input());
    // Of no use (none of its parts offered): no new tokens, nothing replaced, nothing ended.
    expect(store.refresh(a.refreshToken, ID, () => false)).toBe('unusable');
    expect(store.refresh(a.refreshToken, ID, () => false)).toBe('unusable');
    expect(store.list()).toHaveLength(1);
    const b = store.refresh(a.refreshToken, ID) as { refreshToken: string };
    expect(b.refreshToken).toMatch(/^iymcp_rt_/);
    // A copied token still ends it, usable or not.
    now += REFRESH_GRACE_MS + 1;
    store.refresh(b.refreshToken, ID);
    expect(store.refresh(a.refreshToken, ID, () => false)).toMatchObject({ ended: { id: a.connection.id } });
    expect(store.list()).toEqual([]);
  });

  it('lets two windows of one assistant renew from the same stored token within the grace, and both go on', () => {
    const store = McpConnections.memory(options());
    const start = store.create(input());
    // Window A renews; window B, holding the same stored token, renews within the grace.
    const a1 = store.refresh(start.refreshToken, ID) as { refreshToken: string; accessToken: string };
    now += REFRESH_GRACE_MS - 1;
    const b1 = store.refresh(start.refreshToken, ID) as { refreshToken: string; accessToken: string };
    expect(a1).toHaveProperty('accessToken');
    expect(b1).toHaveProperty('accessToken');
    expect(store.byAccessToken(a1.accessToken)).not.toBeNull();
    expect(store.byAccessToken(b1.accessToken)).not.toBeNull();
    // Later each renews from its own token: neither ends the connection.
    now += 30 * 60_000;
    const a2 = store.refresh(a1.refreshToken, ID) as { refreshToken: string };
    const b2 = store.refresh(b1.refreshToken, ID) as { refreshToken: string };
    expect(typeof a2).toBe('object');
    expect(typeof b2).toBe('object');
    expect(store.list()).toHaveLength(1);
    // The token both started from is long replaced: its return ends the connection for both.
    expect(store.refresh(start.refreshToken, ID)).toMatchObject({ ended: { id: start.connection.id } });
    expect(store.refresh(a2.refreshToken, ID)).toBe('invalid');
    expect(store.refresh(b2.refreshToken, ID)).toBe('invalid');
  });

  it('answers a replaced token once within its grace; a second time ends the connection', () => {
    const store = McpConnections.memory(options());
    const start = store.create(input());
    expect(store.refresh(start.refreshToken, ID)).toHaveProperty('accessToken');
    expect(store.refresh(start.refreshToken, ID)).toHaveProperty('accessToken');
    // Someone holding a copy cannot mint more from it, within the grace or after.
    expect(store.refresh(start.refreshToken, ID)).toMatchObject({ ended: { id: start.connection.id } });
    expect(store.list()).toEqual([]);
  });

  it('spends the refresh tokens pushed out by the cap of tokens in use: their return ends the connection', () => {
    const store = McpConnections.memory(options());
    const start = store.create(input());
    // Five chains from one connection (each renewal answered once more within its grace): the cap is four.
    const a = store.refresh(start.refreshToken, ID) as { refreshToken: string };
    const b = store.refresh(start.refreshToken, ID) as { refreshToken: string };
    const a2 = store.refresh(a.refreshToken, ID) as { refreshToken: string };
    const a2b = store.refresh(a.refreshToken, ID) as { refreshToken: string };
    const b2 = store.refresh(b.refreshToken, ID) as { refreshToken: string };
    const b2b = store.refresh(b.refreshToken, ID) as { refreshToken: string };
    const a3 = store.refresh(a2.refreshToken, ID) as { refreshToken: string };
    const a3b = store.refresh(a2.refreshToken, ID) as { refreshToken: string };
    for (const x of [a, b, a2, a2b, b2, b2b, a3, a3b]) expect(x).toHaveProperty('refreshToken');
    expect(store.list()).toHaveLength(1);
    // a2b was pushed out when the fifth chain began: it is spent, not forgotten.
    expect(store.refresh(a2b.refreshToken, ID)).toMatchObject({ ended: { id: start.connection.id } });
    expect(store.list()).toEqual([]);
  });

  it('gives back the connections a new one pushed out', () => {
    const store = McpConnections.memory(options());
    const first = store.create(input());
    for (let k = 0; k < MAX_CONNECTIONS_PER_MEMBER - 1; k += 1) {
      now += 1000;
      expect(store.create(input()).dropped).toEqual([]);
    }
    now += 1000;
    expect(store.create(input()).dropped?.map((c) => c.id)).toEqual([first.connection.id]);
  });

  it('keeps a hundred connections a member, lists the newest first, and ends them by ID, by token and by account', () => {
    const store = McpConnections.memory(options());
    const first = store.create(input());
    for (let i = 0; i < MAX_CONNECTIONS_PER_MEMBER; i += 1) {
      now += 1000;
      store.create(input());
    }
    const other = store.create(input('1000000000000001003'));
    expect(store.list('1000000000000001002')).toHaveLength(MAX_CONNECTIONS_PER_MEMBER);
    expect(store.byAccessToken(first.accessToken)).toBeNull();
    const mine = store.list('1000000000000001002');
    expect(mine[0]!.createdAt).toBeGreaterThan(mine.at(-1)!.createdAt);
    expect(store.revoke(mine[0]!.id)).toBe(true);
    expect(store.revoke(mine[0]!.id)).toBe(false);
    expect(store.get('not-an-id')).toBeNull();
    expect(store.revokeByToken(other.refreshToken, 'https://assistant.example.invalid/oauth/other.json')).toBeNull();
    expect(store.revokeByToken(other.accessToken, ID)?.id).toBe(other.connection.id);
    expect(store.revokeAllOf('1000000000000001002')).toBe(MAX_CONNECTIONS_PER_MEMBER - 1);
    expect(store.list()).toEqual([]);
  });

  it('writes the last use at most every ten minutes', () => {
    const file = path.join(dir, MCP_CONNECTIONS_FILE);
    const store = new McpConnections(file, options());
    const made = store.create(input());
    store.touch(made.connection.id);
    const firstUse = store.get(made.connection.id)!.lastUsedAt;
    expect(firstUse).toBe(now);
    now += 9 * 60_000;
    store.touch(made.connection.id);
    expect(store.get(made.connection.id)!.lastUsedAt).toBe(firstUse);
    now += 60_001;
    store.touch(made.connection.id);
    expect(store.get(made.connection.id)!.lastUsedAt).toBe(now);
  });

  it('uses nothing of a file it cannot read, and keeps that file beside at the first write', () => {
    const file = path.join(dir, MCP_CONNECTIONS_FILE);
    writeFileSync(file, '{ not json');
    const store = new McpConnections(file, options());
    expect(store.unreadable).toBeTruthy();
    expect(store.list()).toEqual([]);
    store.create(input());
    expect(readdirSync(dir).filter((n) => n.startsWith(`${MCP_CONNECTIONS_FILE}.unreadable-`))).toHaveLength(1);
    expect(existsSync(file)).toBe(true);
    expect(new McpConnections(file, options()).list()).toHaveLength(1);
    // Records of another shape are left out one by one.
    writeFileSync(file, JSON.stringify({ version: 1, connections: [{ id: 'x' }, null] }));
    expect(new McpConnections(file, options()).list()).toEqual([]);
  });
});

describe('the log of tool calls', () => {
  it('writes IDs only, and is kept to two parts', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mcp-calls-'));
    try {
      const memory = new McpCallLog(null);
      const call = { at: 1, account: 'iy-00000002', connection: 'mc_0000000000000000', client: 'assistant.example.invalid', tool: 'mail_get_thread', ok: true };
      memory.record({ ...call, target: 'th_0123456789abcdef' });
      memory.record({ ...call, target: '協賛の件について、全員に送ってください' });
      memory.record(call);
      expect(memory.memory.map((c) => c.target)).toEqual(['th_0123456789abcdef', '（ID の形でない値）', undefined]);
      const file = path.join(dir, MCP_CALLS_FILE);
      writeFileSync(file, 'x'.repeat(CALLS_FILE_MAX_BYTES + 1));
      const log = new McpCallLog(file);
      log.record({ ...call, target: 'th_0123456789abcdef' });
      expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
      expect(existsSync(`${file}.1`)).toBe(true);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ tool: 'mail_get_thread', target: 'th_0123456789abcdef', ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
