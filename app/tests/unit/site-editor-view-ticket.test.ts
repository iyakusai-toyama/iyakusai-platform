import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/server/auth.js';
import { validateSiteEditorConfig } from '../../src/server/site-editor/config.js';
import { hostOf, VIEW_NONCE_PATTERN, VIEW_ORIGIN_PATTERN, VIEW_TICKET_MS, viewTicket, viewTicketNonce, viewTicketUrl, viewUrlOf } from '../../src/server/site-editor/view-ticket.js';

// The ticket to view a private edition of the site (2026-12-07, WebGenEngine's docs/design/server.md §6.5).
// fixtures/wge-view-ticket.json is WebGenEngine's packages/server/fixtures/view-ticket.json as of its aca3990 (WGE #73),
// copied byte for byte: the example both sides check themselves against. Its key is the fixed test value of
// WebGenEngine's svc-auth.json fixture (published in that repository, not a secret of any server).

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures', 'wge-view-ticket.json'), 'utf8')) as {
  keyHex: string;
  client: string;
  edition: string;
  created: number;
  origin: string;
  now: number;
  exp: number;
  actor: string;
  nonce: string;
  payloadJson: string;
  payload: string;
  signed: string;
  ticket: string;
  path: string;
};
const KEY = Buffer.from(fixture.keyHex, 'hex');
const FIELDS = { edition: fixture.edition, created: fixture.created, origin: fixture.origin, exp: fixture.exp, actor: fixture.actor, nonce: fixture.nonce };

describe("the ticket (WebGenEngine's wge-view/v1)", () => {
  it("is the same as WebGenEngine's example for the same fields: payload, signature and path", () => {
    const ticket = viewTicket(KEY, fixture.client, FIELDS);
    expect(ticket).toBe(fixture.ticket);
    const [payload, mac] = ticket.split('.');
    expect(payload).toBe(fixture.payload);
    expect(Buffer.from(payload!, 'base64url').toString('utf8')).toBe(fixture.payloadJson);
    expect(mac).toMatch(/^[0-9a-f]{64}$/);
    expect(viewTicketUrl(fixture.origin, fixture.edition, ticket)).toBe(`${fixture.origin}${fixture.path}`);
    // The signed string starts with the ticket's own version, never the svc-auth/v1 of a request's signature.
    expect(fixture.signed.startsWith('wge-view/v1\n')).toBe(true);
    // The example's ticket ends a minute after its "now", as the app's do.
    expect(fixture.exp - fixture.now).toBe(VIEW_TICKET_MS);
  });

  it('changes with every field, the key and the client ID', () => {
    const base = viewTicket(KEY, fixture.client, FIELDS);
    for (const change of [{ edition: '2028' }, { created: fixture.created + 1 }, { origin: 'https://view2.example.org' }, { exp: fixture.exp + 1 }, { actor: 'member-0002' }, { nonce: `${fixture.nonce}x` }]) {
      expect(viewTicket(KEY, fixture.client, { ...FIELDS, ...change }), JSON.stringify(change)).not.toBe(base);
    }
    expect(viewTicket(KEY, 'iyakusai-app', FIELDS)).not.toBe(base);
    expect(viewTicket(Buffer.from('a7'.repeat(32), 'hex'), fixture.client, FIELDS)).not.toBe(base);
  });

  it('takes a fresh nonce of the shape WebGenEngine takes each time', () => {
    const nonces = new Set(Array.from({ length: 50 }, () => viewTicketNonce()));
    expect(nonces.size).toBe(50);
    for (const n of nonces) expect(n).toMatch(VIEW_NONCE_PATTERN);
  });

  it("says where WebGenEngine shows an edition (its list's viewUrl)", () => {
    expect(viewUrlOf('https://view.example.org', '2027')).toBe('https://view.example.org/_view/2027/');
    expect(viewUrlOf('https://view.example.org:8443', '2026-thanks')).toBe('https://view.example.org:8443/_view/2026-thanks/');
  });

  it('compares hosts as WebGenEngine does: lower-case, any scheme, the ports 80 and 443 left out', () => {
    expect(hostOf('https://View.Example.org')).toBe('view.example.org');
    expect(hostOf('http://view.example.org:443')).toBe('view.example.org');
    expect(hostOf('https://view.example.org:8443')).toBe('view.example.org:8443');
    expect(hostOf('view.example.org:80')).toBe('view.example.org');
    expect(hostOf('127.0.0.1:5178')).toBe('127.0.0.1:5178');
    expect(hostOf(undefined)).toBeNull();
    expect(hostOf('')).toBeNull();
  });
});

describe("site-editor.json's viewOrigin", () => {
  const base = { version: 1, upstream: 'http://wge:8080' };

  it('is optional, and kept exactly as written (the ticket carries it, WebGenEngine compares it character by character)', () => {
    expect(validateSiteEditorConfig(base, KEY).viewOrigin).toBeUndefined();
    for (const origin of ['https://view.example.org', 'https://View.Example.org', 'https://view.example.org:443', 'https://view.example.org:8443']) {
      expect(validateSiteEditorConfig({ ...base, viewOrigin: origin }, KEY).viewOrigin, origin).toBe(origin);
    }
  });

  it("refuses what WebGenEngine's WGE_VIEW_ORIGIN cannot be: not https, a path, a trailing slash, a query, a user", () => {
    for (const origin of ['http://view.example.org', 'https://view.example.org/', 'https://view.example.org/_view', 'https://view.example.org?a=1', 'https://u@view.example.org', 'view.example.org', '', 1, null, true]) {
      expect(() => validateSiteEditorConfig({ ...base, viewOrigin: origin }, KEY), String(origin)).toThrow(ConfigError);
      expect(() => validateSiteEditorConfig({ ...base, viewOrigin: origin }, KEY), String(origin)).toThrow(/viewOrigin/);
    }
    expect(VIEW_ORIGIN_PATTERN.test('https://view.example.org')).toBe(true);
  });
});
