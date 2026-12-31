// A trial by hand (not part of the test runs): the MCP endpoint on a real loopback port, a real browser for the member's
// sign-in and consent, and the MCP SDK's client doing the OAuth flow itself, naming itself with the client ID Claude Code
// publishes. What the tests in tests/mailbox/mcp.test.ts cannot see: real sockets, the browser's cookies on the consent
// page, the fetch of a real client metadata document, and the assistant's draft opened on the screen. Synthetic people,
// mail and tasks only; nothing is sent.
//
//   npm run build && npx tsx tests/manual/mcp-loopback-trial.ts      (from app/; needs https to claude.ai and Chromium)
//
// It uses ports 5391 and 5392 on this computer and leaves nothing behind. SHOTS=<folder> keeps screenshots there.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/client';
import { chromium } from '@playwright/test';
import { base32Decode, hotp, totpStep } from '../../src/server/discord-auth/mfa/totp.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { ClientDirectory } from '../../src/server/mcp/client-metadata.js';
import { validateMcpConfig } from '../../src/server/mcp/config.js';
import { MCP_CONNECTIONS_FILE, McpConnections } from '../../src/server/mcp/connections.js';
import { McpCallLog } from '../../src/server/mcp/runtime.js';
import { McpProposals } from '../../src/server/mcp/proposals.js';
import { InProcessTaskBackend } from '../../src/server/tasks/in-process.js';
import { emptyLinkState, TaskLinkStore } from '../../src/server/tasks/links.js';
import { TaskService } from '../../src/task-service/server/domain/taskService.js';
import { FaultInjector } from '../../src/task-service/server/storage/faults.js';
import { MemoryStore } from '../../src/task-service/server/storage/memoryStore.js';
import { CHAIR, MEMBER, PASSWORD, register, setup } from '../discord-auth/helpers.js';
import { freshMember } from '../discord-auth/oidc-helpers.js';
import { seedState } from '../helpers.js';
import { COLLECTOR, CONTACT, ingest, OUTSIDE, rawMail, testMailboxConfig } from '../mailbox/helpers.js';

const PORT = 5391;
const CALLBACK_PORT = 5392;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://${HOST}`;
const ENDPOINT = `${ORIGIN}/mcp`;
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
const REDIRECT = `http://localhost:${CALLBACK_PORT}/callback`;
const SHOTS = process.env.SHOTS ?? tmpdir();
const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = '') => {
  results.push([name, ok, detail]);
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mcp-trial-'));
const ctx = setup({ emailLogin: true });
// The service's clock follows the real one from here (tokens and cookies are real).
let offset = 0;
Object.defineProperty(ctx.clock, 'now', { get: () => Date.now() + offset, set: (v: number) => (offset = v - Date.now()) });

writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎' } }));
const key = randomBytes(32);
const config = testMailboxConfig(path.join(dir, 'mail'), { draftBccAddress: 'archive@committee.example', send: { smtpHost: 'smtp.example.invalid', smtpPort: 465, smtpUser: COLLECTOR, smtpPasswordFile: '/not/read', fromName: '合成 医学薬学祭実行委員会', mailboxes: ['contact', 'sponsorship'] } }, key, 'abcdabcdabcdabcd');
const mail = new MailboxStore(config.dataDir);
const sent: Buffer[] = [];
const mcpConfig = validateMcpConfig({ version: 1, clients: ['https://claude.ai/oauth/'] });
const connectionsFile = path.join(dir, MCP_CONNECTIONS_FILE);
const runtime = {
  origin: ORIGIN,
  config: mcpConfig,
  connections: new McpConnections(connectionsFile, { accessTokenMinutes: mcpConfig.accessTokenMinutes, connectionDays: mcpConfig.connectionDays, now: () => ctx.clock.now }),
  // The real fetch of the client's metadata document, from claude.ai.
  clients: new ClientDirectory({ clients: mcpConfig.clients, now: () => ctx.clock.now }),
  calls: new McpCallLog(path.join(dir, 'mcp-calls.jsonl')),
  proposals: McpProposals.memory(),
};
const taskService = await TaskService.open({ store: new MemoryStore(), faults: new FaultInjector() });
const app = await buildApp({
  store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
  listenPort: PORT,
  staticDir: path.resolve('dist/client'),
  clock: () => new Date(ctx.clock.now).toISOString(),
  auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
  discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
  mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), transport: { async send(_e, raw) { sent.push(raw); } } },
  tasks: { client: new InProcessTaskBackend(taskService), bridge: { taskUserFor: () => 'user-member-a1', taskUsers: () => ['user-member-a1'] }, links: new TaskLinkStore(emptyLinkState(), null) },
  mcp: runtime,
});

let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
let callbackServer: ReturnType<typeof createServer> | null = null;
try {
  await register(ctx, CHAIR, '21110001');
  const member = await register(ctx, MEMBER, '21110002');
  ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: 'member@example.invalid' }], true);
  const { secret } = await freshMember({ ctx, member } as never);
  const chair = (await ctx.service.login({ loginId: '21110001', password: PASSWORD })).sessionToken;
  await app.listen({ port: PORT, host: '127.0.0.1' });
  const at = ctx.clock.now;
  await ingest(app, key, HOST, rawMail({ from: `取引先 担当 <${OUTSIDE}>`, to: CONTACT, subject: '協賛の件', text: '協賛について相談です。', messageId: '<trial1@partner.example>', deliveredTo: CONTACT }), { at, now: at });
  const grant = await fetch(`${ORIGIN}/api/mail/admin/access`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-smm-csrf': '1', cookie: `__Host-iy_session=${chair}` }, body: JSON.stringify({ userId: member.initialLoginId, mailboxId: 'contact', send: true }) });
  check('the member is given the send grant (setup)', grant.status === 200, String(grant.status));

  // ---- 1. Over a real socket: 401 with the pointer, as a program sees it.
  const bare = await fetch(ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  check('POST /mcp without a token is 401 with resource_metadata', bare.status === 401 && (bare.headers.get('www-authenticate') ?? '').includes('resource_metadata='), bare.headers.get('www-authenticate') ?? '');

  // ---- 2. The SDK's client runs the OAuth flow itself, naming itself as Claude Code does.
  let authorizationUrl: URL | null = null;
  const stored: { info?: unknown; tokens?: unknown; verifier?: string } = {};
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return REDIRECT;
    },
    clientMetadataUrl: CLAUDE_CODE,
    get clientMetadata() {
      return { client_name: 'Claude Code', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
    },
    clientInformation: () => stored.info as never,
    saveClientInformation: (info) => void (stored.info = info),
    tokens: () => stored.tokens as never,
    saveTokens: (tokens) => void (stored.tokens = tokens),
    redirectToAuthorization: (url) => void (authorizationUrl = url),
    saveCodeVerifier: (v) => void (stored.verifier = v),
    codeVerifier: () => stored.verifier!,
  };
  const first = new StreamableHTTPClientTransport(new URL(ENDPOINT), { authProvider: provider });
  const firstClient = new Client({ name: 'trial', version: '0.0.1' }, { versionNegotiation: { mode: 'auto' } });
  let unauthorized = false;
  try {
    await firstClient.connect(first);
  } catch (err) {
    unauthorized = err instanceof UnauthorizedError;
    if (!unauthorized) console.log('connect error:', err);
  }
  const url = authorizationUrl as URL | null;
  check('the client finds the authorization server and asks the member to sign in', unauthorized && !!url, url ? `${url.origin}${url.pathname}` : 'no URL');
  check('it names itself with its metadata document URL (CIMD) and this resource', url?.searchParams.get('client_id') === CLAUDE_CODE && url?.searchParams.get('resource') === ENDPOINT, `client_id=${url?.searchParams.get('client_id')} scope=${url?.searchParams.get('scope')}`);

  // ---- 3. The member's browser: sign in (password, then the authenticator app), the consent page, approve.
  const callback = new Promise<URLSearchParams>((resolve) => {
    callbackServer = createServer((req, res) => {
      const u = new URL(req.url ?? '/', REDIRECT);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>callback</title><p>接続できました</p>');
      if (u.pathname === '/callback') resolve(u.searchParams);
    }).listen(CALLBACK_PORT, 'localhost');
  });
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ja-JP' });
  const page = await context.newPage();
  await page.goto(url!.href);
  await page.waitForURL(/\/mcp-auth\/consent#ma_/);
  await page.getByTestId('discord-login').waitFor();
  await page.locator('input[autocomplete="username"]').fill('21110002');
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.locator('button[type="submit"]').click();
  // A code of a later step than the one the setup used.
  ctx.clock.now += 90_000;
  await page.getByTestId('login-second-factor-code').fill(hotp(base32Decode(secret)!, totpStep(ctx.clock.now)));
  await page.getByTestId('login-second-factor').locator('button[type="submit"]').click();
  await page.getByTestId('mcp-approve').waitFor();
  const cookies = await context.cookies(ORIGIN);
  check('the browser keeps the __Host- cookies on http loopback (session and request)', ['__Host-iy_session', '__Host-iy_mcp'].every((n) => cookies.some((c) => c.name === n)), cookies.map((c) => c.name).join(', '));
  const consentText = await page.getByTestId('mcp-consent').innerText();
  check('the consent page names the client as claude.ai publishes it, and warns about the loopback return', consentText.includes('Claude Code') && consentText.includes('claude.ai が公開している名前') && consentText.includes('このパソコンで動いているプログラム'), '');
  await page.screenshot({ path: path.join(SHOTS, 'mcp-trial-consent.png'), fullPage: true });
  await page.getByTestId('mcp-scope-tasks:write').uncheck();
  await page.getByTestId('mcp-approve').click();
  const params = await callback;
  check('the browser comes back to the loopback callback with a code and iss', !!params.get('code') && params.get('iss') === `${ORIGIN}/mcp-auth`, [...params.keys()].join(', '));

  // ---- 4. The client redeems the code and works, over real sockets, in both eras.
  await first.finishAuth(params);
  const tokens = stored.tokens as { access_token: string; refresh_token: string; scope: string } | undefined;
  check('the client redeems the code (PKCE, no secret) and holds tokens', !!tokens?.access_token && !!tokens?.refresh_token, `scope=${tokens?.scope}`);
  check('the connection is stored as digests only', !readFileSync(connectionsFile, 'utf8').includes(tokens!.access_token.slice(9)) && !readFileSync(connectionsFile, 'utf8').includes(tokens!.refresh_token.slice(9)));
  const json = (r: { content?: unknown }) => JSON.parse((r.content as { text: string }[])[0]!.text);
  for (const mode of ['auto', 'legacy'] as const) {
    const client = new Client({ name: 'trial', version: '0.0.1' }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(ENDPOINT), { authProvider: provider }));
    const tools = (await client.listTools()).tools.map((t) => t.name);
    check(`[${mode}] tools over a real socket (no tasks_create: the member left that part out)`, tools.includes('mail_create_draft') && tools.includes('tasks_list') && !tools.includes('tasks_create'), `${tools.length} tools`);
    const who = json(await client.callTool({ name: 'whoami' }));
    check(`[${mode}] whoami`, who.name === '合成 太郎' && who.client === 'claude.ai', JSON.stringify(who));
    const found = json(await client.callTool({ name: 'mail_search_threads', arguments: { query: '協賛' } }));
    const thread = json(await client.callTool({ name: 'mail_get_thread', arguments: { threadId: found.threads[0].threadId } }));
    const draft = json(await client.callTool({ name: 'mail_create_draft', arguments: { body: `取引先 ご担当者様\n\nご連絡ありがとうございます（${mode}）。`, replyTo: { receiptId: thread.messages[0].receiptId } } }));
    check(`[${mode}] a reply draft is made, nothing is sent`, draft.subject === 'Re: 協賛の件' && sent.length === 0, draft.draftId);
    const tasks = json(await client.callTool({ name: 'tasks_list', arguments: {} }));
    check(`[${mode}] tasks are listed`, tasks.total > 0, `${tasks.total} tasks`);
    await client.close();
  }

  // ---- 5. The member opens the assistant's draft on the screen and sends it.
  await page.goto(`${ORIGIN}/#/mail`);
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: path.join(SHOTS, 'mcp-trial-mail.png'), fullPage: false });
  const draftsButton = page.getByRole('button', { name: /下書き/ }).first();
  let opened = false;
  try {
    await draftsButton.click({ timeout: 5000 });
    await page.getByText('Re: 協賛の件').first().click({ timeout: 5000 });
    // The compose window: the draft's text in its body field.
    await page.waitForFunction(() => [...document.querySelectorAll('textarea')].some((x) => x.value.includes('ご連絡ありがとうございます') && x.value.includes('> 協賛について相談です。')), undefined, { timeout: 8000 });
    opened = true;
  } catch (err) {
    console.log('draft on screen:', String(err).split('\n')[0]);
  }
  await page.screenshot({ path: path.join(SHOTS, 'mcp-trial-draft.png'), fullPage: false });
  check('the member finds and opens the assistant\'s draft on the screen', opened);

  // ---- 6. The settings list it; the member revokes it; the client is refused from then on.
  const list = (await (await fetch(`${ORIGIN}/api/mcp/connections`, { headers: { cookie: (await context.cookies(ORIGIN)).map((c) => `${c.name}=${c.value}`).join('; ') } })).json()) as { connections: { id: string; clientName: string; clientHost: string; scopes: string[]; lastUsedAt: string | null }[] };
  check('the settings list the connection (name, host, the scopes left ticked, last use)', list.connections.length === 1 && list.connections[0]!.clientHost === 'claude.ai' && !list.connections[0]!.scopes.includes('tasks:write') && !!list.connections[0]!.lastUsedAt, JSON.stringify(list.connections[0]));
  await page.goto(`${ORIGIN}/#/settings/mcp`);
  page.once('dialog', (d) => void d.accept());
  await page.getByTestId(`mcp-revoke-${list.connections[0]!.id}`).click();
  await page.getByText('の接続を取り消しました。').waitFor();
  await page.screenshot({ path: path.join(SHOTS, 'mcp-trial-settings.png'), fullPage: true });
  const after = await fetch(ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tokens!.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  check('after the member revokes it on the screen, the token is refused', after.status === 401, String(after.status));
} catch (err) {
  check('the trial ran to its end', false, String(err).split('\n').slice(0, 3).join(' | '));
} finally {
  await browser?.close().catch(() => undefined);
  (callbackServer as ReturnType<typeof createServer> | null)?.close();
  await app.close().catch(() => undefined);
  mail.close();
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
