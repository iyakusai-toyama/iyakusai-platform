import { constants, generateKeyPairSync, privateDecrypt, randomBytes, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_TOKEN_REAUTH_REQUIRED, type ClaudeTokenEditors } from '../../src/shared/claude-token.js';
import { BOT_WATCH_PATH } from '../../src/server/datasource/bot-watch.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CLAUDE_TOKEN_FILES, ClaudeTokenService, keyFingerprint } from '../../src/server/ops/claude-token.js';
import { WatchService } from '../../src/server/ops/watch.js';
import { signRequest } from '../../src/server/tasks/signing.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, makeSetters, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';

// 設定 › Bot の AI（Claude）(2026-12-11) over HTTP: only those CLAUDE_TOKEN_EDITORS names (access administrators by
// default since 2026-12-12; master administrators when switched) see it, the others get 404; without host.json the feature is not
// there (GET says installed: false, every write 409); the password is typed again just before; the token is never in
// an answer, an error, a file of the app, the console, or a notice (its length and the first 8 digits of its SHA-256
// only), whatever the body; and a finished run is posted once through the Bot's report. Synthetic IDs, names, keys and
// tokens (built at run time) only.

const CLIENT = 'iyakusai-bot-datasource';
const BOT_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const REQUEST_ID = '0123456789abcdef0123456789abcdef';
const fakeToken = (marker: string, size = 108) => {
  const head = ['sk', 'ant', 'oat01', ''].join('-') + marker;
  return head + 'Q'.repeat(size - head.length);
};

let pair: { publicKey: KeyObject; privateKey: KeyObject };
let root: string;
let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any; text: string; cookie: string | null };

async function call(token: string, method: 'GET' | 'POST', url: string, body?: unknown, raw?: string): Promise<Res> {
  const payload = raw ?? (body !== undefined ? JSON.stringify(body) : undefined);
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      cookie: `__Host-iy_session=${token}`,
      ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}),
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(payload !== undefined ? { payload } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  const set = res.headers['set-cookie'];
  const first = Array.isArray(set) ? set[0] : set;
  const cookie = first ? (/^__Host-iy_session=([^;]+)/.exec(first)?.[1] ?? null) : null;
  return { status: res.statusCode, json, text: res.body, cookie };
}

async function bot(delivered: string[] = []): Promise<Res> {
  const text = JSON.stringify({ ai: null, posting: true, delivered });
  const timestamp = String(ctx.clock.now);
  const nonce = randomBytes(18).toString('base64url');
  const signature = signRequest(BOT_KEY, { client: CLIENT, method: 'POST', path: BOT_WATCH_PATH, timestamp, nonce, actor: '', body: text });
  const res = await app.inject({
    method: 'POST',
    url: BOT_WATCH_PATH,
    headers: { host: TEST_HOST, 'content-type': 'application/json', 'x-svc-client': CLIENT, 'x-svc-timestamp': timestamp, 'x-svc-nonce': nonce, 'x-svc-signature': signature },
    payload: text,
  });
  return { status: res.statusCode, json: res.json(), text: res.body, cookie: null };
}

async function start(o: { service?: boolean; editors?: ClaudeTokenEditors } = {}) {
  ctx = setup();
  const watch = new WatchService({ dir: root, tlsTargets: [], backupDir: path.join(root, 'backups'), link: null, claudeTokenLink: 'https://app.example.invalid/#/settings/claude', now: () => ctx.clock.now });
  app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(root, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    botDatasourceKey: BOT_KEY,
    watch,
    ...(o.service === false ? {} : { claudeToken: new ClaudeTokenService({ dir, editors: o.editors, now: () => ctx.clock.now }) }),
  });
}

const iso = (offsetMs: number) => new Date(ctx.clock.now + offsetMs).toISOString();
const put = (name: keyof typeof CLAUDE_TOKEN_FILES, value: unknown) => writeFileSync(path.join(dir, CLAUDE_TOKEN_FILES[name]), JSON.stringify(value));
const host = (changes: Record<string, unknown> = {}) => ({
  version: 1,
  accepting: true,
  reason: '',
  publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  keyFingerprint: keyFingerprint(pair.publicKey),
  keyCreatedAt: iso(-86_400_000),
  maxTokenLength: 300,
  current: { length: 108, sha256: '0123abcd' },
  checkedAt: iso(-60_000),
  cancellable: true,
  ...changes,
});
const requestFile = () => path.join(dir, CLAUDE_TOKEN_FILES.request);
/** Every file under the test's root (the app's folders, the watch state, the account store). */
const everyFile = (): string[] =>
  readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map((n) => path.join(root, n))
    .filter((p) => statSync(p).isFile());

beforeAll(() => {
  pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
});
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'iyakusai-claude-token-http-'));
  dir = path.join(root, 'claude-token');
  writeFileSync(path.join(root, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画' } }));
});
afterEach(async () => {
  await app?.close();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('who may use it', () => {
  it('is for the master administrators when the constant says so: an access administrator who is not one and a member get 404', async () => {
    await start({ editors: 'master' });
    mkdirSync(dir);
    put('host', host());
    const chair = await register(ctx, CHAIR, '21000001');
    const setter = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    makeSetters(ctx, MEMBER);
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);
    const seen = await call(chair.sessionToken, 'GET', '/api/claude-token');
    expect(seen.status).toBe(200);
    expect(seen.json).toMatchObject({ installed: true, editors: 'master', canRequest: true, host: { accepting: true, current: { length: 108, sha256: '0123abcd' } } });
    expect(seen.text).not.toContain('BEGIN PUBLIC KEY'); // the key stays on the server
    for (const who of [setter, member]) {
      expect((await call(who.sessionToken, 'GET', '/api/claude-token')).status).toBe(404);
      expect((await call(who.sessionToken, 'POST', '/api/claude-token/replace', { token: fakeToken('good') })).status).toBe(404);
      expect((await call(who.sessionToken, 'POST', '/api/claude-token/cancel', { id: REQUEST_ID })).status).toBe(404);
    }
    expect(existsSync(requestFile())).toBe(false);
  });

  it('is for the access administrators by default (2026-12-12, the chair), not for members', async () => {
    await start();
    mkdirSync(dir);
    put('host', host());
    await register(ctx, CHAIR, '21000001');
    const setter = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    makeSetters(ctx, MEMBER);
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);
    expect((await call(setter.sessionToken, 'GET', '/api/claude-token')).json).toMatchObject({ editors: 'access', canRequest: true });
    expect((await call(setter.sessionToken, 'POST', '/api/claude-token/replace', { token: fakeToken('good') })).status).toBe(200);
    expect((await call(member.sessionToken, 'GET', '/api/claude-token')).status).toBe(404);
  });

  it('does not exist without the service', async () => {
    await start({ service: false });
    const chair = await register(ctx, CHAIR, '21000001');
    expect((await call(chair.sessionToken, 'GET', '/api/claude-token')).status).toBe(404);
  });
});

describe('the replacement', () => {
  it('is not there without host.json: GET says so, every write is 409, the folder is never created', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const res = await call(chair.sessionToken, 'GET', '/api/claude-token');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ installed: false, canRequest: false, host: null });
    expect((await call(chair.sessionToken, 'POST', '/api/claude-token/replace', { token: fakeToken('good') })).status).toBe(409);
    expect((await call(chair.sessionToken, 'POST', '/api/claude-token/cancel', { id: REQUEST_ID })).status).toBe(409);
    expect(existsSync(dir)).toBe(false);
    // An unreadable host.json is the same.
    mkdirSync(dir);
    writeFileSync(path.join(dir, CLAUDE_TOKEN_FILES.host), '{"version":1}');
    expect((await call(chair.sessionToken, 'GET', '/api/claude-token')).json).toMatchObject({ installed: false });
    expect((await call(chair.sessionToken, 'POST', '/api/claude-token/replace', { token: fakeToken('good') })).status).toBe(409);
    expect(existsSync(requestFile())).toBe(false);
  });

  it('needs the password typed again just before, then writes the sealed token once', async () => {
    await start();
    mkdirSync(dir);
    const chair = await register(ctx, CHAIR, '21000001');
    ctx.clock.now += 10 * 60_000; // the sign-in was a while ago
    put('host', host());
    const value = fakeToken('good');
    const stale = await call(chair.sessionToken, 'POST', '/api/claude-token/replace', { token: value });
    expect(stale.status).toBe(401);
    expect(stale.json.error).toBe(CLAUDE_TOKEN_REAUTH_REQUIRED);
    expect(stale.text).not.toContain(value);
    expect(existsSync(requestFile())).toBe(false);

    const again = await call(chair.sessionToken, 'POST', '/api/auth/reauth', { password: PASSWORD });
    expect(again.status).toBe(200);
    const session = again.cookie!;
    // Pasted with the line break and spaces of a terminal: trimmed.
    const ok = await call(session, 'POST', '/api/claude-token/replace', { token: `  ${value}\n` });
    expect(ok.status).toBe(200);
    expect(ok.text).not.toContain(value);
    const written = JSON.parse(readFileSync(requestFile(), 'utf8'));
    expect(written).toMatchObject({ version: 1, kind: 'replace', token: { length: value.length }, requestedBy: { name: '合成 委員長' } });
    expect(written.requestedBy.userId).toMatch(/^iy-/);
    const opened = privateDecrypt({ key: pair.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(written.sealed, 'base64'));
    expect(opened.toString('utf8')).toBe(value);
    expect(ok.json).toMatchObject({ canRequest: false, request: { state: 'ok', value: { id: written.id, token: written.token } } });
    expect(ok.text).not.toContain(written.sealed);

    const second = await call(session, 'POST', '/api/claude-token/replace', { token: fakeToken('good2') });
    expect(second.status).toBe(409);
    expect(JSON.parse(readFileSync(requestFile(), 'utf8')).id).toBe(written.id);
    // Nothing of the app's (account store, watch state, the folder) holds the token in clear.
    for (const file of everyFile()) expect(readFileSync(file, 'utf8'), file).not.toContain(value);
  });

  it('never returns, logs or keeps the token, whatever the body', async () => {
    const logged: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (logged.push(String(chunk)), true));
    await start();
    mkdirSync(dir);
    put('host', host());
    const chair = await register(ctx, CHAIR, '21000001');
    const value = fakeToken('secret');
    const bodies: [string | undefined, unknown][] = [
      // Broken JSON with the token in it (the JSON parser's own error quotes the text).
      [`{"token": "${value}`, undefined],
      [`{"token": "${value}", }`, undefined],
      [undefined, { token: value, extra: value }],
      [undefined, { [value]: value }],
      [undefined, { token: [value] }],
      [undefined, { token: { value } }],
      [undefined, { token: `${value} ${value}` }],
      [undefined, { token: value.slice(0, 30) }],
      [undefined, { token: value.repeat(3) }],
      [undefined, { token: value.repeat(100) }],
      [undefined, [value]],
      [undefined, value],
    ];
    for (const [raw, body] of bodies) {
      const res = await call(chair.sessionToken, 'POST', '/api/claude-token/replace', body, raw);
      expect(res.status, raw ?? JSON.stringify(body).slice(0, 40)).toBeGreaterThanOrEqual(400);
      expect(res.text).not.toContain(value);
      expect(res.text).not.toContain(value.slice(0, 20));
    }
    // A body far over the limit.
    const big = await call(chair.sessionToken, 'POST', '/api/claude-token/replace', { token: value.repeat(1000) });
    expect(big.status).toBe(413);
    expect(big.text).not.toContain(value);
    expect(existsSync(requestFile())).toBe(false);
    // And a good one.
    expect((await call(chair.sessionToken, 'POST', '/api/claude-token/replace', { token: value })).status).toBe(200);
    expect((await call(chair.sessionToken, 'GET', '/api/claude-token')).text).not.toContain(value);
    stdout.mockRestore();
    for (const line of logged) expect(line).not.toContain(value);
    for (const file of everyFile()) expect(readFileSync(file, 'utf8'), file).not.toContain(value);
  });

  it('is refused while the host does not accept or a run goes on', async () => {
    await start();
    mkdirSync(dir);
    const chair = await register(ctx, CHAIR, '21000001');
    put('host', host({ accepting: false, reason: '合成：Bot の設定に ANTHROPIC_* が残っています', publicKey: '', keyFingerprint: '' }));
    const refused = await call(chair.sessionToken, 'POST', '/api/claude-token/replace', { token: fakeToken('good') });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toBe('合成：Bot の設定に ANTHROPIC_* が残っています');
    put('host', host());
    put('status', {
      version: 1,
      requestId: REQUEST_ID,
      phase: 'verifying',
      message: '合成：確認しています。',
      token: { length: 108, sha256: '89abcdef' },
      model: null,
      requestedBy: { userId: 'iy-00000001', name: '合成 委員長' },
      startedAt: iso(-30_000),
      updatedAt: iso(0),
      finishedAt: null,
    });
    const running = await call(chair.sessionToken, 'POST', '/api/claude-token/replace', { token: fakeToken('good') });
    expect(running.status).toBe(409);
    expect(running.json.message).toContain('入れ替えが進んでいます');
    expect(existsSync(requestFile())).toBe(false);
  });

  it('withdraws a waiting request without the password typed again', async () => {
    await start();
    mkdirSync(dir);
    put('host', host());
    const chair = await register(ctx, CHAIR, '21000001');
    const ok = await call(chair.sessionToken, 'POST', '/api/claude-token/replace', { token: fakeToken('good') });
    const id = ok.json.request.value.id;
    ctx.clock.now += 10 * 60_000;
    expect((await call(chair.sessionToken, 'POST', '/api/claude-token/cancel', { id, extra: 1 })).status).toBe(422);
    const res = await call(chair.sessionToken, 'POST', '/api/claude-token/cancel', { id });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ request: { state: 'missing' }, withdrawnId: id });
    expect(existsSync(requestFile())).toBe(false);
  });
});

describe('the notice', () => {
  it('posts a finished run once through the Bot’s report, with the print only', async () => {
    await start();
    mkdirSync(dir);
    put('host', host());
    put('status', {
      version: 1,
      requestId: REQUEST_ID,
      phase: 'failed',
      message: '試しの問い合わせで Claude が認証を受け付けなかった（トークンが正しくない・期限が切れているなど）ので、前の設定に戻しました。Bot は前のトークンのままです。',
      token: { length: 108, sha256: '89abcdef' },
      model: null,
      requestedBy: { userId: 'iy-00000001', name: '合成 委員長' },
      startedAt: iso(-60_000),
      updatedAt: iso(-10_000),
      finishedAt: iso(-10_000),
    });
    const first = await bot();
    expect(first.status).toBe(200);
    const notice = (first.json.notices as { id: string; text: string; level: string }[]).find((n) => n.id.startsWith('ctk:'));
    expect(notice).toMatchObject({ id: `ctk:${REQUEST_ID}:failed`, level: 'alert' });
    expect(notice!.text).toContain('前の設定に戻しました');
    expect(notice!.text).toContain('指紋 89abcdef');
    expect(notice!.text).toContain('https://app.example.invalid/#/settings/claude');
    const after = await bot([notice!.id]);
    expect((after.json.notices as { id: string }[]).some((n) => n.id.startsWith('ctk:'))).toBe(false);
  });

  it('says nothing without host.json', async () => {
    await start();
    mkdirSync(dir);
    put('status', { version: 1, requestId: REQUEST_ID, phase: 'done', message: '合成', token: null, model: null, requestedBy: { userId: 'x', name: 'x' }, startedAt: iso(-1), updatedAt: iso(-1), finishedAt: iso(-1) });
    const res = await bot();
    expect((res.json.notices as { id: string }[]).some((n) => n.id.startsWith('ctk:'))).toBe(false);
  });
});
