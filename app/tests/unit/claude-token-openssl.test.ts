import { spawnSync } from 'node:child_process';
import { constants, createHash, publicEncrypt } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeTokenService, tokenPrint } from '../../src/server/ops/claude-token.js';

// 設定 › Bot の AI（Claude）(2026-12-11, docs/contracts/claude-token.md §6): what the app seals, the host tool opens.
// The real host tool (ops/claude-token/claude_token.py: Python and the openssl CLI) makes the key and host.json in a
// synthetic home (keygen); the app's own ClaudeTokenService seals the token with that host.json and writes
// request.json; the tool's own opening (openssl pkeyutl, OAEP and MGF1 both SHA-256) and then its whole run (with the
// tool's fake core, ops/claude-token/fake_core.py) take it. A mismatch of the MGF1 hash (the usual pitfall) fails here.
// The tool runs on Linux only (fcntl): elsewhere this is skipped, but never in CI (CI=true), where it must run.
// Synthetic tokens (built at run time) only.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TOOL_DIR = path.join(REPO, 'ops', 'claude-token');
const VPS_DIR = path.join(REPO, 'ops', 'vps');
const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
const RUNNABLE = process.platform === 'linux' && has('python3', ['--version']) && has('openssl', ['version']);
const fakeToken = (marker: string, size = 108) => {
  const head = ['sk', 'ant', 'oat01', ''].join('-') + marker;
  return head + 'Q'.repeat(size - head.length);
};

let root: string;
let home: string;
let env: NodeJS.ProcessEnv;

/** The host tool's own function, called from Python: the opened token's length and SHA-256 (never the token). */
function openWithTool(sealed: string): { status: number | null; length?: number; sha256?: string } {
  const code = [
    'import hashlib, json, sys',
    'sys.path[:0] = [sys.argv[1], sys.argv[2]]',
    'import claude_token as ct',
    'try:',
    '    t = ct.open_sealed(sys.argv[3], sys.stdin.read())',
    'except ct.OpenError:',
    '    sys.exit(5)',
    "print(json.dumps({'length': len(t), 'sha256': hashlib.sha256(t.encode()).hexdigest()}))",
  ].join('\n');
  const p = spawnSync('python3', ['-B', '-c', code, TOOL_DIR, VPS_DIR, path.join(home, 'secrets', 'host', 'claude-token-intake.pem')], { input: sealed, env, encoding: 'utf8' });
  return p.status === 0 ? { status: 0, ...JSON.parse(p.stdout) } : { status: p.status };
}

function tool(...args: string[]) {
  return spawnSync('python3', ['-B', path.join(TOOL_DIR, 'claude_token.py'), ...args, '--lock-retry', '0.1', '--lock-patience', '5', '--verify-timeout', '20'], { env, encoding: 'utf8', timeout: 120_000 });
}

if (process.env.CI && !RUNNABLE) {
  it('runs in CI (python3 and openssl on Linux)', () => {
    throw new Error('CI では、この往復の試験を飛ばさない（Linux・python3・openssl が要る）');
  });
}

// The key (RSA 3072) is made for each test by the tool, and the tool runs as a process: more time than the default.
describe.skipIf(!RUNNABLE)('the app seals, the host tool opens (real openssl)', { timeout: 60_000 }, () => {
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'iyakusai-claude-token-openssl-'));
    home = path.join(root, 'home');
    // The production layout iyakusai_paths.py recognises, the app's state and the Bot's Claude folder.
    mkdirSync(path.join(home, 'core'), { recursive: true });
    writeFileSync(path.join(home, 'core', 'core-supervisor.conf'), '[supervisord]\n');
    mkdirSync(path.join(home, 'app', 'state'), { recursive: true });
    writeFileSync(path.join(home, 'app', 'compose.yaml'), 'services: {}\n');
    mkdirSync(path.join(home, '.iyakusai', 'claude-bot'), { recursive: true, mode: 0o700 });
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nexec python3 -B '${path.join(TOOL_DIR, 'fake_core.py')}' "$@"\n`);
    chmodSync(path.join(bin, 'docker'), 0o755);
    env = {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FAKE_CORE_SETTINGS: path.join(home, '.iyakusai', 'claude-bot', 'settings.json'),
      FAKE_CORE_LOG: path.join(root, 'core.jsonl'),
      FAKE_CORE_LOCK: path.join(home, 'app', '.iyakusai-app-deploy.lock'),
    };
    const keygen = tool('keygen');
    expect(keygen.status, keygen.stdout + keygen.stderr).toBe(0);
  }, 60_000);
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const service = () => new ClaudeTokenService({ dir: path.join(home, 'app', 'state', 'claude-token') });
  const by = { userId: 'iy-00000001', name: '合成 委員長' };

  it('opens what the app sealed with the host.json the tool wrote', () => {
    const s = service();
    expect(s.view()).toMatchObject({ installed: true, canRequest: true, host: { accepting: true } });
    for (const value of [fakeToken('good'), fakeToken('good', 300), 'x'.repeat(40)]) {
      const file = path.join(home, 'app', 'state', 'claude-token', 'request.json');
      rmSync(file, { force: true });
      const fresh = service();
      fresh.replace(value, by);
      const written = JSON.parse(readFileSync(file, 'utf8'));
      expect(openWithTool(written.sealed)).toEqual({ status: 0, length: value.length, sha256: createHash('sha256').update(value).digest('hex') });
      expect(written.token).toEqual(tokenPrint(value));
    }
  });

  it('does not open a token sealed with SHA-1 for OAEP and MGF1 (the parameters must agree)', () => {
    const host = JSON.parse(readFileSync(path.join(home, 'app', 'state', 'claude-token', 'host.json'), 'utf8'));
    const sealed = publicEncrypt({ key: host.publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, Buffer.from(fakeToken('good'))).toString('base64');
    expect(openWithTool(sealed).status).toBe(5);
  });

  it('runs the whole replacement on what the app wrote, and the token is nowhere but the Bot’s settings', () => {
    const value = fakeToken('good');
    const res = service().replace(value, by);
    const id = (res.request as { value: { id: string } }).value.id;
    const run = tool('run');
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout + run.stderr).not.toContain(value);
    const status = JSON.parse(readFileSync(path.join(home, 'app', 'state', 'claude-token', 'status.json'), 'utf8'));
    expect(status).toMatchObject({ requestId: id, phase: 'done', token: tokenPrint(value), model: 'claude-opus-5' });
    const settings = JSON.parse(readFileSync(path.join(home, '.iyakusai', 'claude-bot', 'settings.json'), 'utf8'));
    expect(settings.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(value);
    expect(existsSync(path.join(home, 'app', 'state', 'claude-token', 'request.json'))).toBe(false);
    // The app reads the host's answer as it is.
    expect(service().view()).toMatchObject({ status: { state: 'ok', value: { phase: 'done', requestId: id } }, host: { current: tokenPrint(value) } });
    const grep = spawnSync('grep', ['-rlF', '--', value, root], { encoding: 'utf8' });
    expect(grep.stdout.trim().split('\n').map((p) => path.relative(home, p)).sort()).toEqual([path.join('.iyakusai', 'claude-bot', 'settings.json')]);
  });
});
