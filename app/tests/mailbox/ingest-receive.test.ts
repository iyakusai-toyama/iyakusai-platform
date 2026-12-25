import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { attachMailIngest } from '../../src/server/mailbox/ingest.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { CONTACT, ingestHeaders, ingestPath, rawMail, testMailboxConfig } from './helpers.js';

// How the ingest route receives a body, over a real connection: what is refused before the body is read, how many
// bodies are received at the same time, and how long one may take.

const AT = Date.parse('2026-10-13T01:00:00.000Z');
let dir: string;
let key: Buffer;
let mail: MailboxStore;
let app: FastifyInstance;
let open: ClientRequest[];

async function build(receiveMs?: number) {
  key = randomBytes(32);
  const config = testMailboxConfig(path.join(dir, 'mail'), {}, key);
  mail = new MailboxStore(config.dataDir, config.restrictedSenderDomains);
  app = Fastify();
  attachMailIngest(app, { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), ...(receiveMs ? { receiveMs } : {}) });
  await app.listen({ port: 0, host: '127.0.0.1' });
}

/** A request whose body is announced; what of it is sent is up to the test. */
function start(id: string, body: Buffer, headers: Record<string, string> = {}) {
  const target = ingestPath('collector', id, AT);
  const req = httpRequest({
    host: '127.0.0.1',
    port: (app.server.address() as AddressInfo).port,
    method: 'POST',
    path: target,
    agent: false,
    headers: { ...ingestHeaders(key, target, body), 'content-length': String(body.length), ...headers },
  });
  open.push(req);
  const status = new Promise<number | 'closed'>((resolve) => {
    req.on('response', (res: IncomingMessage) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('error', () => resolve('closed'));
  });
  return { req, status };
}

const receivedBy = async (id: string) => {
  const body = rawMail({ to: CONTACT, messageId: `${id}@partner.example` });
  const { req, status } = start(id, body);
  req.end(body);
  return status;
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-ingest-receive-'));
  open = [];
});
afterEach(async () => {
  for (const req of open) req.destroy();
  await app?.close();
  mail?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('receiving a message', () => {
  it('refuses what its headers already show to be wrong, without waiting for the body', async () => {
    await build();
    const body = rawMail({ to: CONTACT });
    const wrong: Record<string, string>[] = [
      { 'x-svc-client': 'someone' },
      { 'x-svc-timestamp': String(Date.now() - 6 * 60_000) },
      { 'x-svc-nonce': 'short' },
      { 'x-svc-signature': '' },
      { 'x-svc-other': '1' },
      { origin: 'https://app.example.invalid' },
    ];
    for (const headers of wrong) {
      const { req, status } = start('w-1', body, headers);
      req.flushHeaders();
      expect(await status, JSON.stringify(Object.keys(headers))).toBe(401);
    }
    expect(await receivedBy('w-2')).toBe(200);
  });

  it('receives four at a time: the next is asked to come again, and is taken once one has gone', async () => {
    await build();
    const body = rawMail({ to: CONTACT });
    const held = ['h-1', 'h-2', 'h-3', 'h-4'].map((id) => start(id, body));
    const seen = vi.fn();
    app.server.on('request', seen);
    for (const { req } of held) req.write(body.subarray(0, 10));
    await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(4));
    expect(await receivedBy('n-1')).toBe(503);
    held[0]!.req.destroy();
    await vi.waitFor(async () => expect(await receivedBy('n-1')).toBe(200));
    // A message that did arrive leaves its place too.
    held[1]!.req.end(body.subarray(10));
    expect(await held[1]!.status).toBe(200);
    for (const id of ['n-2', 'n-3', 'n-4', 'n-5', 'n-6']) expect(await receivedBy(id)).toBe(200);
  });

  it('ends a connection whose message does not arrive in time', async () => {
    await build(150);
    const body = rawMail({ to: CONTACT });
    const slow = start('s-1', body);
    slow.req.write(body.subarray(0, 10));
    expect(await slow.status).toBe('closed');
    if (!slow.req.destroyed) await once(slow.req, 'close');
    expect(await receivedBy('s-2')).toBe(200);
  });
});
