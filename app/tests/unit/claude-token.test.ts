import { constants, createHash, generateKeyPairSync, privateDecrypt, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_TOKEN_LIMITS, claudeTokenShapeProblem } from '../../src/shared/claude-token.js';
import { DomainError } from '../../src/server/domain/types.js';
import {
  CLAUDE_TOKEN_FILES,
  ClaudeTokenService,
  claudeTokenNotices,
  keyFingerprint,
  maskSecrets,
  parseHost,
  parseStatus,
  sealToken,
  tokenPrint,
} from '../../src/server/ops/claude-token.js';

// 設定 › Bot の AI（Claude）(2026-12-11, docs/contracts/claude-token.md): host.json read strictly (no key of the declared
// fingerprint, no feature), every condition checked before request.json is written, the token sealed for the host's
// key and never written, shown or posted (its length and the first 8 digits of its SHA-256 only), and the notice of
// a finished run given once. Synthetic tokens (built at run time), keys, names and times only.

const NOW = Date.parse('2026-12-11T03:00:00.000Z');
const HOUR = 3_600_000;
const REQUEST_ID = '0123456789abcdef0123456789abcdef';
/** A synthetic token: not written in one piece in the source (a push's secret scanning reads it). */
const fakeToken = (marker: string, size = 108) => {
  const head = ['sk', 'ant', 'oat01', ''].join('-') + marker;
  return head + 'Q'.repeat(size - head.length);
};

let pair: { publicKey: KeyObject; privateKey: KeyObject };
let root: string;
let dir: string;
let clock: number;

const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const pem = () => pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();

function host(changes: Record<string, unknown> = {}) {
  return {
    version: 1,
    accepting: true,
    reason: '',
    publicKey: pem(),
    keyFingerprint: keyFingerprint(pair.publicKey),
    keyCreatedAt: iso(-24 * HOUR),
    maxTokenLength: 300,
    current: { length: 108, sha256: '0123abcd' },
    checkedAt: iso(-10 * 60_000),
    cancellable: true,
    ...changes,
  };
}

function status(changes: Record<string, unknown> = {}) {
  return {
    version: 1,
    requestId: REQUEST_ID,
    phase: 'done',
    message: '新しい長期トークンに入れ替え、試しの問い合わせで確認しました（答えたモデル：claude-opus-5）。',
    token: { length: 108, sha256: '89abcdef' },
    model: 'claude-opus-5',
    requestedBy: { userId: 'iy-00000001', name: '合成 委員長' },
    startedAt: iso(-HOUR),
    updatedAt: iso(-50 * 60_000),
    finishedAt: iso(-50 * 60_000),
    ...changes,
  };
}

const put = (name: keyof typeof CLAUDE_TOKEN_FILES, value: unknown) => writeFileSync(path.join(dir, CLAUDE_TOKEN_FILES[name]), typeof value === 'string' ? value : JSON.stringify(value));
const service = () => new ClaudeTokenService({ dir, now: () => clock });
const by = { userId: 'iy-00000001', name: '合成 委員長' };
const allFiles = (folder: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' }).map((n) => path.join(folder, n)).filter((p) => statSync(p).isFile());

beforeAll(() => {
  pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
});
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'iyakusai-claude-token-'));
  dir = path.join(root, 'claude-token');
  clock = NOW;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('host.json', () => {
  it('is read with its key when the fingerprint is the SHA-256 of the key’s SPKI DER', () => {
    const parsed = parseHost(host());
    expect(parsed.host).toMatchObject({ accepting: true, cancellable: true, current: { length: 108, sha256: '0123abcd' } });
    expect(parsed.key).not.toBeNull();
    // 3072 bits seal at most 384 - 66 = 318 bytes; the host takes 300.
    expect(parsed.maxTokenLength).toBe(300);
    expect(keyFingerprint(pair.publicKey)).toBe(createHash('sha256').update(pair.publicKey.export({ type: 'spki', format: 'der' })).digest('hex'));
  });

  it('is refused for another fingerprint, a short key, a private key or a broken key', () => {
    expect(() => parseHost(host({ keyFingerprint: '0'.repeat(64) }))).toThrow('keyFingerprint');
    const small = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
    expect(() => parseHost(host({ publicKey: small.export({ type: 'spki', format: 'pem' }), keyFingerprint: keyFingerprint(small) }))).toThrow('publicKey');
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey;
    expect(() => parseHost(host({ publicKey: ec.export({ type: 'spki', format: 'pem' }), keyFingerprint: keyFingerprint(ec) }))).toThrow('publicKey');
    expect(() => parseHost(host({ publicKey: '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n' }))).toThrow('publicKey');
    expect(() => parseHost(host({ version: 2 }))).toThrow('version');
    expect(() => parseHost(host({ accepting: 'yes' }))).toThrow('accepting');
    expect(() => parseHost(host({ maxTokenLength: 10 }))).toThrow('maxTokenLength');
  });

  it('may say it does not accept, without a key', () => {
    const parsed = parseHost(host({ accepting: false, reason: 'Bot の設定に ANTHROPIC_* が残っています', publicKey: '', keyFingerprint: '' }));
    expect(parsed.host).toMatchObject({ accepting: false, reason: 'Bot の設定に ANTHROPIC_* が残っています' });
    expect(parsed.key).toBeNull();
  });

  it('masks anything like a token in the texts of the host', () => {
    const value = fakeToken('leak');
    expect(parseHost(host({ accepting: false, reason: `誤り ${value}`, publicKey: '', keyFingerprint: '' })).host.reason).not.toContain(value);
    expect(parseStatus(status({ message: `誤り ${value} です` })).message).toBe('誤り sk-ant-… です');
    expect(maskSecrets(`a ${value} b`)).toBe('a sk-ant-… b');
  });
});

describe('the token’s shape', () => {
  it('is loose: 40 to 300 printable characters without spaces', () => {
    expect(claudeTokenShapeProblem(fakeToken('good'))).toBeNull();
    expect(claudeTokenShapeProblem('x'.repeat(40))).toBeNull();
    expect(claudeTokenShapeProblem('')).toContain('貼り付けて');
    expect(claudeTokenShapeProblem('x'.repeat(39))).toContain('短すぎます');
    expect(claudeTokenShapeProblem('x'.repeat(301))).toContain('長すぎます');
    expect(claudeTokenShapeProblem(`${fakeToken('good')} extra`)).toContain('空白');
    expect(claudeTokenShapeProblem('ｘ'.repeat(50))).toContain('使えない文字');
    // Never says anything of the token itself.
    const value = fakeToken('bad') + ' tail';
    expect(claudeTokenShapeProblem(value)).not.toContain(value.slice(0, 20));
    expect(CLAUDE_TOKEN_LIMITS.maxLength).toBe(300);
  });
});

describe('the request', () => {
  it('is not written without host.json, and the folder is never created', () => {
    const s = service();
    expect(s.view()).toMatchObject({ installed: false, canRequest: false, host: null });
    expect(() => s.replace(fakeToken('good'), by)).toThrow(DomainError);
    expect(existsSync(dir)).toBe(false);
  });

  it('counts a broken host.json as not set up', () => {
    // A folder with a host.json of another shape.
    const s = service();
    mkdirSync(dir);
    put('host', host({ keyFingerprint: 'f'.repeat(64) }));
    expect(s.view()).toMatchObject({ installed: false });
    let error: unknown;
    try {
      s.replace(fakeToken('good'), by);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('conflict');
    expect(existsSync(path.join(dir, CLAUDE_TOKEN_FILES.request))).toBe(false);
  });

  it('seals the token for the host’s key and writes only its length and fingerprint beside', () => {
    mkdirSync(dir);
    put('host', host());
    const value = fakeToken('good');
    const res = service().replace(value, by);
    const file = path.join(dir, CLAUDE_TOKEN_FILES.request);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(value);
    expect(text).not.toContain(createHash('sha256').update(value).digest('hex'));
    const written = JSON.parse(text);
    expect(Object.keys(written).sort()).toEqual(['id', 'keyFingerprint', 'kind', 'requestedAt', 'requestedBy', 'sealed', 'token', 'version']);
    expect(written).toMatchObject({ version: 1, kind: 'replace', keyFingerprint: keyFingerprint(pair.publicKey), token: tokenPrint(value), requestedBy: by });
    expect(written.id).toMatch(/^[0-9a-f]{32}$/);
    expect(written.sealed.length).toBeLessThanOrEqual(1024);
    // Opened with OAEP-SHA256 (the host opens it with openssl: tests/unit/claude-token-openssl.test.ts).
    const opened = privateDecrypt({ key: pair.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(written.sealed, 'base64'));
    expect(opened.toString('utf8')).toBe(value);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    // The answer says the request waits, with its print only.
    expect(JSON.stringify(res)).not.toContain(value);
    expect(res).toMatchObject({ canRequest: false, request: { state: 'ok', value: { id: written.id, token: tokenPrint(value) } } });
    expect(JSON.stringify(res)).not.toContain(written.sealed);
    // No temporary file left; nothing else in the folder has the token.
    expect(readdirSync(dir).sort()).toEqual(['host.json', 'request.json']);
    for (const f of allFiles(root)) expect(readFileSync(f, 'utf8')).not.toContain(value);
  });

  it('seals differently each time (OAEP is randomised)', () => {
    const value = fakeToken('good');
    expect(sealToken(pair.publicKey, value)).not.toBe(sealToken(pair.publicKey, value));
  });

  it('refuses a token of the wrong shape without quoting it, and writes nothing', () => {
    mkdirSync(dir);
    put('host', host());
    for (const value of ['short', `${fakeToken('good')} more`, 'x'.repeat(301)]) {
      let error: unknown;
      try {
        service().replace(value, by);
      } catch (err) {
        error = err;
      }
      expect((error as DomainError).code).toBe('validation');
      expect((error as DomainError).message).not.toContain(value.slice(0, 12));
    }
    expect(existsSync(path.join(dir, CLAUDE_TOKEN_FILES.request))).toBe(false);
  });

  it('is not written while the host does not accept, a request waits, a run goes on, or the host tool has stopped', () => {
    mkdirSync(dir);
    const s = service();
    const cases: [() => void, string][] = [
      [() => put('host', host({ accepting: false, reason: '合成：Bot の設定に ANTHROPIC_* が残っています', publicKey: '', keyFingerprint: '' })), 'ANTHROPIC_'],
      [() => (put('host', host()), put('status', status({ phase: 'verifying', finishedAt: null }))), '入れ替えが進んでいます'],
      [() => put('status', '{"version":1,"phase":"done"}'), 'status.json'],
      [() => (put('status', status()), put('host', host({ checkedAt: iso(-25 * HOUR) }))), '24 時間以上動いていません'],
    ];
    for (const [arrange, words] of cases) {
      arrange();
      expect(() => s.replace(fakeToken('good'), by)).toThrow(words);
    }
    put('host', host());
    s.replace(fakeToken('good'), by);
    expect(() => s.replace(fakeToken('good'), by)).toThrow('まだ受け付けていません');
  });

  it('waits for the host after a request, then one a minute', () => {
    mkdirSync(dir);
    put('host', host());
    const s = service();
    const res = s.replace(fakeToken('good'), by);
    const id = (res.request as { value: { id: string } }).value.id;
    // The host took it (renamed away) but has not written its state yet.
    rmSync(path.join(dir, CLAUDE_TOKEN_FILES.request));
    expect(s.view().blocked).toContain('受け付けるのを待っています');
    put('status', status({ requestId: id, phase: 'done', updatedAt: iso(0), finishedAt: iso(0) }));
    expect(s.view().blocked).toContain('1 分に 1 回');
    clock += 61_000;
    expect(s.view()).toMatchObject({ canRequest: true, blocked: null });
  });

  it('warns when host.json is old', () => {
    mkdirSync(dir);
    put('host', host({ checkedAt: iso(-4 * HOUR) }));
    expect(service().view()).toMatchObject({ stale: true, canRequest: true });
  });
});

describe('the withdrawal', () => {
  it('removes the waiting request, or says the host took it first', () => {
    mkdirSync(dir);
    put('host', host());
    const s = service();
    const res = s.replace(fakeToken('good'), by);
    const id = (res.request as { value: { id: string } }).value.id;
    expect(res.canCancel).toBe(true);
    expect(() => s.cancel('f'.repeat(32))).toThrow('待っている依頼が変わりました');
    expect(s.cancel(id)).toMatchObject({ request: { state: 'missing' }, withdrawnId: id, canRequest: true });
    expect(existsSync(path.join(dir, CLAUDE_TOKEN_FILES.request))).toBe(false);

    // The host takes it between the reading and the removal.
    const raced = new ClaudeTokenService({
      dir,
      now: () => clock,
      remove: (folder, name) => {
        renameSync(path.join(folder, name), path.join(folder, '.request.json.taken-0000'));
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    });
    clock += 61_000;
    const second = raced.replace(fakeToken('good'), by);
    expect(() => raced.cancel((second.request as { value: { id: string } }).value.id)).toThrow('すでに受け付けた');
  });

  it('is not offered by a host that does not say cancellable', () => {
    mkdirSync(dir);
    put('host', host({ cancellable: false }));
    const s = service();
    const res = s.replace(fakeToken('good'), by);
    expect(res).toMatchObject({ canCancel: false, cancelBlocked: 'サーバーの道具が取り消しに対応していません。' });
    expect(() => s.cancel((res.request as { value: { id: string } }).value.id)).toThrow('対応していません');
  });
});

describe('the notice', () => {
  const link = 'https://app.example.invalid/#/settings/claude';
  it('says a finished run once, with the print only', () => {
    const done = claudeTokenNotices({ state: 'ok', value: parseStatus(status()) }, {}, NOW, link);
    expect(done).toEqual([{ id: `ctk:${REQUEST_ID}:done`, level: 'ok', text: expect.stringContaining('指紋 89abcdef・claude-opus-5・合成 委員長') }]);
    expect(done[0]!.text).toContain(link);
    expect(claudeTokenNotices({ state: 'ok', value: parseStatus(status()) }, { [`ctk:${REQUEST_ID}:done`]: iso(0) }, NOW, link)).toEqual([]);
    const failed = claudeTokenNotices({ state: 'ok', value: parseStatus(status({ phase: 'failed', model: null, message: '試しの問い合わせが通らなかったので、前の設定に戻しました。' })) }, {}, NOW, null);
    expect(failed[0]).toMatchObject({ level: 'alert', text: expect.stringContaining('前の設定に戻しました') });
    const refused = claudeTokenNotices({ state: 'ok', value: parseStatus(status({ phase: 'refused', model: null, message: '依頼を断りました。' })) }, {}, NOW, null);
    expect(refused[0]).toMatchObject({ level: 'warn' });
  });

  it('says nothing of a run going on, an old run or an unreadable file', () => {
    expect(claudeTokenNotices({ state: 'ok', value: parseStatus(status({ phase: 'verifying', finishedAt: null })) }, {}, NOW, null)).toEqual([]);
    expect(claudeTokenNotices({ state: 'ok', value: parseStatus(status({ finishedAt: iso(-8 * 24 * HOUR) })) }, {}, NOW, null)).toEqual([]);
    expect(claudeTokenNotices({ state: 'unreadable', reason: 'x' }, {}, NOW, null)).toEqual([]);
  });
});
