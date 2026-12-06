import { createHmac, randomBytes } from 'node:crypto';

// A ticket to view a private edition of the site (2026-12-07, WebGenEngine's docs/design/server.md §6.5 and
// editions.md §5.1). An edition made private is written where no web server serves it; WebGenEngine shows it, on an
// origin of its own (WGE_VIEW_ORIGIN, never this app's), to whom the app vouches for with a ticket:
//   <origin>/_view/<id>/_ticket/<ticket>   ticket = base64url(payload) "." hex(HMAC-SHA256(key, "wge-view/v1\n" client "\n" base64url(payload)))
//   payload = {"v":1,"e":"<id>","c":<the edition's createdAt>,"o":"<WGE_VIEW_ORIGIN>","exp":<ms>,"actor":"<account ID>","nonce":"<16-64 of A-Za-z0-9_->"}
// The key and the client ID are those of svc-auth/v1 (site-editor.json's keyFile, SITE_EDITOR_CLIENT); the leading
// string keeps a ticket from being taken for a request's signature. WebGenEngine takes a ticket once, for that edition
// as made then, on that origin, before it ends; then it sets a cookie of its own origin and sends the browser on.
// WebGenEngine's packages/server/fixtures/view-ticket.json is the example both sides check themselves against.

export const VIEW_TICKET_VERSION = 'wge-view/v1';
/** How far ahead a ticket ends: the browser is sent on with it at once (WebGenEngine refuses more than 5.5 minutes). */
export const VIEW_TICKET_MS = 60_000;
/** WGE_VIEW_ORIGIN as WebGenEngine takes it (PrivateView::validOrigin): https, a host, a port at most, no path. */
export const VIEW_ORIGIN_PATTERN = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/;
/** An actor and a nonce as WebGenEngine takes them. */
export const VIEW_ACTOR_PATTERN = /^[\x21-\x7e]{1,128}$/;
export const VIEW_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export interface ViewTicketFields {
  /** The edition's id. */
  edition: string;
  /** When it was made (GET /api/editions' createdAt, ms): a ticket for an edition of the same id made again is refused. */
  created: number;
  /** WGE_VIEW_ORIGIN, written exactly as WebGenEngine has it. */
  origin: string;
  /** When the ticket ends (ms). */
  exp: number;
  /** Who it is for: the account's ID (iy-…), as in the editor's requests. */
  actor: string;
  nonce: string;
}

/** The ticket: the payload's fields in WebGenEngine's order, so the same fields give the same bytes as its fixture. */
export function viewTicket(key: Buffer, client: string, t: ViewTicketFields): string {
  const payload = Buffer.from(JSON.stringify({ v: 1, e: t.edition, c: t.created, o: t.origin, exp: t.exp, actor: t.actor, nonce: t.nonce }), 'utf8').toString('base64url');
  return `${payload}.${createHmac('sha256', key).update(`${VIEW_TICKET_VERSION}\n${client}\n${payload}`, 'utf8').digest('hex')}`;
}

/** A fresh nonce: 24 random bytes, 32 characters of base64url. */
export function viewTicketNonce(): string {
  return randomBytes(24).toString('base64url');
}

/** Where the browser is sent with the ticket. */
export function viewTicketUrl(origin: string, edition: string, ticket: string): string {
  return `${origin}/_view/${edition}/_ticket/${ticket}`;
}

/** Where WebGenEngine says a private edition is seen (GET /api/editions' viewUrl) when its WGE_VIEW_ORIGIN is `origin`. */
export function viewUrlOf(origin: string, edition: string): string {
  return `${origin}/_view/${edition}/`;
}

/**
 * An address's host and port, to tell whether two are served by the same host, as WebGenEngine compares them
 * (PrivateView::hostOf): lower-case, the scheme left out, and the port left out when it is 80 or 443. Null for none.
 */
export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url.includes('://') ? url : `https://${url}`);
    return u.hostname.toLowerCase() + (u.port && u.port !== '80' && u.port !== '443' ? `:${u.port}` : '');
  } catch {
    return null;
  }
}
