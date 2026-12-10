import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { probeTls } from '../../src/server/ops/watch.js';

// 設定 › 期限と見張り's handshake with the Bot host's routes (2026-12-11): it reads the certificate's end even when the
// certificate is not trusted, sends nothing, and gives a reason instead of a date when there is no handshake. The
// certificate is made for the test (openssl, when the machine has it) and thrown away: no key is kept in the repository.

const servers: (Server | tls.Server)[] = [];
let dir: string | null = null;
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

const listen = async (server: Server | tls.Server) => {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return (server.address() as AddressInfo).port;
};

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

describe('probeTls', () => {
  it('says why when nothing answers', async () => {
    const port = await listen(createServer());
    await new Promise((done) => servers.pop()!.close(done));
    const r = await probeTls(new URL(`https://127.0.0.1:${port}`), 2000);
    expect(r).toMatchObject({ validTo: null, authorized: false });
    expect(r.error).toMatch(/^接続できない/);
  });

  it('says why when the other side does not speak TLS, and sends nothing', async () => {
    const received: Buffer[] = [];
    const port = await listen(
      createServer((socket) => {
        socket.on('data', (b) => received.push(b));
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      }),
    );
    const r = await probeTls(new URL(`https://127.0.0.1:${port}`), 2000);
    expect(r.validTo).toBeNull();
    expect(r.error).not.toBeNull();
    // Only the TLS hello went out (no HTTP request, no header, no key).
    expect(Buffer.concat(received).toString('latin1')).not.toMatch(/GET|POST|x-svc/i);
  });

  it.skipIf(!hasOpenssl)('reads the end of a certificate this process does not trust', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-watch-tls-'));
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'pipe' });
    const port = await listen(tls.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => socket.end()));
    const r = await probeTls(new URL(`https://localhost:${port}`), 5000);
    expect(r.error).toBeNull();
    expect(r.authorized).toBe(false);
    expect(r.authorizationError).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
    const days = (Date.parse(r.validTo!) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThan(31);
  });
});
