import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';

// The servers of the browser tests (2026-12-11): each worker of Playwright starts its own, on free loopback ports, with
// its own data under .tmp/e2e-w<slot>/ (the worker's parallel slot, 0 to workers − 1: a worker started again after a
// failure takes the slot and the folder of the one it replaces), when one of its tests first asks for that kind. The tests of a worker share
// them as the tests of a run shared the fixed ports 5179–5183 before; two workers never share one, so the files run in
// parallel, and two runs (another worktree, another session) no longer wait for each other's ports.
//
// demo    the demo (mock sign-in), 版 '1' of the books (the fixed port 5179 before)
// ledger  the demo after the switch to the single-entry book (版 '2', 5183)
// bank    the ledger demo with its full data: the mock bank (demo-extras/bank.ts) is there only then (2026-12-24)
// live    the demo with its full data and 設定 › みんなの画面, which the demo is otherwise without (2027-01-01)
// account the account sign-in, labelled loopback MOCK composition (5182)
// proxy   the synthetic authenticated proxy (tests/e2e/proxy-harness.mjs) in front of a trusted-proxy server (5181/5180)

export type ServerKind = 'demo' | 'ledger' | 'bank' | 'live' | 'account' | 'proxy';

// The browser tests count the demo's synthetic data: they run the demo as before, without its extra layer
// (SMM_DEMO_DATA=basic; `npm start` has the full data, 2026-12-16, src/server/demo-extras/).
const ENV: Record<Exclude<ServerKind, 'proxy'>, Record<string, string>> = {
  demo: { SMM_DEMO_DATA: 'basic' },
  ledger: { SMM_DEMO_BOOKS_VERSION: '2', SMM_DEMO_DATA: 'basic' },
  bank: { SMM_DEMO_BOOKS_VERSION: '2', SMM_DEMO_DATA: 'full' },
  live: { SMM_DEMO_LIVE_VIEW: 'on', SMM_DEMO_DATA: 'full' },
  account: { SMM_AUTH_MODE: 'account-mock' },
};

const STARTUP_MS = 60_000;

/** A port free on loopback now (the server takes it a moment later; a clash is seen as the server exiting, and retried). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      s.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

interface Started {
  url: string;
  proc: ChildProcess;
}

export class WorkerServers {
  private readonly started = new Map<ServerKind, Promise<Started>>();

  constructor(private readonly worker: number) {}

  /** The base URL of this worker's server of a kind, started on first use. */
  url(kind: ServerKind): Promise<string> {
    let s = this.started.get(kind);
    if (!s) {
      s = this.startWithRetry(kind);
      this.started.set(kind, s);
    }
    return s.then((x) => x.url);
  }

  async stop(): Promise<void> {
    const all = await Promise.allSettled([...this.started.values()]);
    for (const r of all) if (r.status === 'fulfilled') kill(r.value.proc);
    this.started.clear();
  }

  private async startWithRetry(kind: ServerKind): Promise<Started> {
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.start(kind);
      } catch (err) {
        last = err;
      }
    }
    throw last;
  }

  private async start(kind: ServerKind): Promise<Started> {
    const dir = `.tmp/e2e-w${this.worker}/${kind}`;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const port = await freePort();
    let proc: ChildProcess;
    if (kind === 'proxy') {
      const backend = await freePort();
      proc = spawn(process.execPath, ['tests/e2e/proxy-harness.mjs'], {
        env: { ...process.env, E2E_PROXY_PORT: String(port), E2E_PROXY_BACKEND_PORT: String(backend), E2E_PROXY_DATA_DIR: dir },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } else {
      proc = spawn(process.execPath, ['dist/server/main.js'], {
        env: { ...process.env, ...ENV[kind], SMM_PORT: String(port), SMM_DATA_FILE: `${dir}/state.json` },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    }
    let errors = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      errors = (errors + chunk.toString()).slice(-4000);
    });
    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + STARTUP_MS;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error(`the ${kind} server of worker ${this.worker} exited (${proc.exitCode}): ${errors}`);
      try {
        if ((await fetch(`${url}/api/health`)).ok) return { url, proc };
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    kill(proc);
    throw new Error(`the ${kind} server of worker ${this.worker} did not answer within ${STARTUP_MS / 1000}s: ${errors}`);
  }
}

/** Ends a server with what it started (the proxy harness starts its backend; Windows ends no child of a killed process). */
function kill(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  else proc.kill('SIGTERM');
}
