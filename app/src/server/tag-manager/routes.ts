import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { BANK_CALLBACK_PATH } from '../../shared/bank.js';
import { CONTAINER_ID, type TagManagerConfig } from './config.js';

// Google Tag Manager on the app's pages (2026-12-11, ../../../docs/tag-manager.md). The committee's chair chose: every
// screen, with the Content-Security-Policy letting in only what the container's Google Analytics 4 needs (the
// container holds GA4 only). No page carries an inline script: the pages (src/client/index.html and
// src/rental-web/index.html) ask for /tag-manager.js, which this server writes from tag-manager.json. It is Google's
// installation snippet of October 2026 (gtm.js loaded async after the dataLayer's `gtag('js', new Date())`), as one
// same-origin file.

export const TAG_MANAGER_SCRIPT_PATH = '/tag-manager.js';
export const GTM_ORIGIN = 'https://www.googletagmanager.com';

/**
 * What the policy adds when the container is on: Google's list for Google Analytics 4 under a CSP
 * (developers.google.com/tag-platform/security/guides/csp), without the hosts of Google signals and the ads features
 * (the other *.google.com, *.g.doubleclick.net, pagead2.googlesyndication.com, frame-src), the inline scripts
 * ('unsafe-inline', the container's Custom HTML tags) and 'unsafe-eval' (its Custom JavaScript variables). The regional
 * collection hosts (region1.google-analytics.com, region1.analytics.google.com) are why the wildcards are there.
 * www.google.com in connect-src (2026-12-12): the committee's container sends GA4's page_view to
 * https://www.google.com/g/collect first, and to www.google-analytics.com only once the policy has refused that.
 */
export const TAG_MANAGER_SOURCES = {
  'script-src': [GTM_ORIGIN],
  'connect-src': [GTM_ORIGIN, 'https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://www.google.com'],
  'img-src': [GTM_ORIGIN, 'https://*.google-analytics.com'],
} as const satisfies Record<string, readonly string[]>;

/** A policy (directives joined by '; ') with TAG_MANAGER_SOURCES added; each of their directives must be in it. */
export function withTagManager(policy: string): string {
  const parts = policy.split(';').map((p) => p.trim()).filter(Boolean);
  for (const [directive, sources] of Object.entries(TAG_MANAGER_SOURCES)) {
    const at = parts.findIndex((p) => p === directive || p.startsWith(`${directive} `));
    // Without the directive the page would fall back to default-src: adding it there would let in more than asked.
    if (at < 0) throw new Error(`The policy has no ${directive}: Google Tag Manager cannot be added to it.`);
    const have = new Set(parts[at]!.split(/\s+/).slice(1));
    parts[at] = [parts[at], ...sources.filter((s) => !have.has(s))].join(' ');
  }
  return parts.join('; ');
}

/**
 * The file the pages load. Off: a comment only (the pages still ask for it). On: Google's snippet, except on the pages
 * whose address carries a one-time credential (the login card's /card, the bank's return) and on any address with a
 * query, where the container is never loaded: it would send the address to Google before the page removes it.
 */
export function tagManagerScript(containerId: string | null): string {
  if (containerId === null) return '// Google Tag Manager: off on this server (no tag-manager.json).\n';
  // The ID goes into a script: only the form CONTAINER_ID allows (capital letters, digits and one hyphen) is ever written.
  if (!CONTAINER_ID.test(containerId)) throw new Error('Not a container ID.');
  return [
    '// Google Tag Manager, from tag-manager.json (written by the app\'s server; do not edit).',
    '(function () {',
    `  if (location.search || location.pathname === '/card' || location.pathname === '${BANK_CALLBACK_PATH}') return;`,
    '  window.dataLayer = window.dataLayer || [];',
    '  window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };',
    "  window.gtag('js', new Date());",
    "  var script = document.createElement('script');",
    '  script.async = true;',
    `  script.src = '${GTM_ORIGIN}/gtm.js?id=${containerId}';`,
    '  document.head.appendChild(script);',
    '})();',
    '',
  ].join('\n');
}

/** GET /tag-manager.js, with or without the container (no-cache with an ETag: a change reaches the next page load). */
export function registerTagManagerRoute(app: FastifyInstance, config: TagManagerConfig | null): void {
  const data = Buffer.from(tagManagerScript(config?.containerId ?? null), 'utf8');
  const etag = `"${createHash('sha256').update(data).digest('hex')}"`;
  app.get(TAG_MANAGER_SCRIPT_PATH, async (request, reply) => {
    reply.header('Cache-Control', 'no-cache').header('ETag', etag);
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.type('text/javascript; charset=utf-8').send(data);
  });
}
