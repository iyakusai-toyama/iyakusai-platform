'use strict';
// The one service worker of the app (scope '/', 2026-12-04). The common app (`/`) and the rental phone screen
// (`/rental`, `/i/<code>`) register this same file at `/sw.js`: two scripts for one scope would replace each other on
// every visit. `/rental-sw.js` (where the rental screen registered its own worker until then) serves the same file, so
// a phone that has only ever opened the rental screen picks this one up on its next update check.
//
// - Rental: as before. An item page opened from a QR label or FeliCa card (/i/<code>) loads without a connection.
// - The common app: the page `/` comes from the network first and a copy is kept; when the network fails (or the
//   reverse proxy answers while the app restarts), the kept copy opens instead of the browser's error. The built files
//   under /assets/ carry their hash in the name, so a kept one is never stale. The API is never kept: what the page
//   shows still comes from the server.
// - Every other page (sign-in, the bank's return, the card, the tools) is left to the network.
// - Push notifications: shows the kind the push carries and the subject it asks the app for (src/server/push/), and
//   opens its page of this app when pressed. Every push shows a notification: a silent one makes the browser cancel the
//   subscription.
//
// CACHE is named by the build (2026-12-11, src/server/pwa/rental-shell-cache.ts): `vite build` writes a name made from
// the contents of the files in ASSETS into the built copy, so it changes exactly when they do. Do not change it by hand;
// this source name is only what tests and the dev server see.
const CACHE = 'iyakusai-rental-shell-source';
const ASSETS = ['/rental', '/rental/app.js', '/rental/nav.js', '/rental/styles.css', '/rental/manifest.webmanifest', '/rental/icon.svg', '/rental/vendor/jsQR.js'];
const isRentalPage = (path) => path === '/rental' || path === '/rental/' || /^\/i\/IY-[A-Z0-9-]+$/.test(path);
const APP_CACHE = 'iyakusai-app-shell-v1';
const OWN_CACHES = [/^iyakusai-rental-shell-/, /^iyakusai-app-shell-/];
// What the reverse proxy answers while the app restarts (a release): the kept page is better than an error page.
const PROXY_DOWN = new Set([502, 503, 504]);

const keepable = (response) => response.ok && response.type === 'basic' && !response.redirected;

async function keepRentalShell() {
  // A server without the rental screen answers 404 here: there is nothing of it to keep. Any other failure fails the
  // install as before, so the worker in place (with its offline copy) stays until the next try.
  const probe = await fetch('/rental/app.js', { method: 'HEAD', cache: 'no-store' });
  if (probe.status === 404) return;
  await (await caches.open(CACHE)).addAll(ASSETS);
}

/**
 * The built files a page names (/assets/index-<hash>.js and the like). Since 2026-12-18 (#315) the page also lists every
 * file of its build (vite.config.ts): the tabs' screens, which load when first opened, are kept with it.
 */
function assetsOf(html) {
  return new Set(Array.from(html.matchAll(/["'](\/assets\/[^"'?#]+)["']/g), (m) => m[1]));
}

// The files of the release before the kept page's (a list in this cache, not a page of the server): a tab left open
// across a release still opens a screen from them, as long as it was kept. One release back at most, so the cache
// never holds more than two releases.
const PREVIOUS_FILES = '/sw-previous-release-files';

async function previousFiles(cache) {
  try {
    const kept = await cache.match(PREVIOUS_FILES);
    const list = kept ? await kept.json() : [];
    return new Set(Array.isArray(list) ? list.filter((path) => typeof path === 'string') : []);
  } catch {
    return new Set();
  }
}

const sameFiles = (a, b) => a.size === b.size && [...a].every((path) => b.has(path));

/** Keeps the page and lets go of the built files neither it nor the release before it names. */
async function keepPage(response) {
  const cache = await caches.open(APP_CACHE);
  const named = assetsOf(await response.clone().text());
  const before = await cache.match('/');
  const beforeNamed = before ? assetsOf(await before.text()) : new Set();
  let previous = await previousFiles(cache);
  if (before && !sameFiles(named, beforeNamed)) {
    // A new release: the one kept until now becomes the release before.
    previous = beforeNamed;
    await cache.put(PREVIOUS_FILES, new Response(JSON.stringify([...previous]), { headers: { 'content-type': 'application/json' } }));
  }
  await cache.put('/', response);
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/assets/') && !named.has(path) && !previous.has(path)) await cache.delete(request);
  }
}

async function keepAppPage() {
  try {
    const response = await fetch('/', { cache: 'no-store' });
    if (keepable(response)) await keepPage(response);
  } catch {
    // Kept on the next visit instead.
  }
}

async function appPage(event) {
  try {
    const response = await fetch(event.request);
    if (PROXY_DOWN.has(response.status)) return (await caches.match('/', { cacheName: APP_CACHE })) ?? response;
    if (keepable(response)) event.waitUntil(keepPage(response.clone()).catch(() => {}));
    return response;
  } catch (error) {
    const kept = await caches.match('/', { cacheName: APP_CACHE });
    if (kept) return kept;
    throw error;
  }
}

async function appAsset(request) {
  const cache = await caches.open(APP_CACHE);
  const kept = await cache.match(request);
  if (kept) return kept;
  const response = await fetch(request);
  if (keepable(response)) await cache.put(request, response.clone());
  return response;
}

self.addEventListener('install', (event) => event.waitUntil(Promise.all([keepRentalShell(), keepAppPage()]).then(() => self.skipWaiting())));
self.addEventListener('activate', (event) => event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => OWN_CACHES.some((own) => own.test(key)) && key !== CACHE && key !== APP_CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  if (event.request.mode === 'navigate') {
    if (isRentalPage(url.pathname)) event.respondWith(fetch(event.request).catch(() => caches.match('/rental')));
    else if (url.pathname === '/') event.respondWith(appPage(event));
    return;
  }
  if (ASSETS.includes(url.pathname)) {
    event.respondWith(caches.match(url.pathname).then((cached) => cached || fetch(event.request).then(async (response) => { if (response.ok) (await caches.open(CACHE)).put(url.pathname, response.clone()); return response; })));
    return;
  }
  if (url.pathname.startsWith('/assets/')) event.respondWith(appAsset(event.request));
});

// ---- push notifications (2026-12-04)

/** A path of this app only: the notification never opens another site. Read as the browser would ("/\x" is "//x"). */
function appPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) return '/';
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin ? `${url.pathname}${url.search}${url.hash}` : '/';
  } catch {
    return '/';
  }
}

// How long the notification waits for the app's answer; the browser gives a push event about half a minute.
const NOTICE_WAIT_MS = 8000;

/**
 * What the notice says, asked of the app on this device's sign-in: the push itself, which goes through the browser
 * maker's service, carries the kind only. Null when it cannot be had (offline, signed out, too slow, gone).
 */
async function noticeBody(id) {
  if (typeof id !== 'string' || !/^pn_[0-9a-f]{16}$/.test(id)) return null;
  try {
    const response = await fetch(`/api/push/notices/${id}`, { cache: 'no-store', signal: AbortSignal.timeout(NOTICE_WAIT_MS) });
    if (!response.ok) return null;
    const notice = await response.json();
    return notice && typeof notice.body === 'string' ? notice.body : null;
  } catch {
    return null;
  }
}

async function shown(data) {
  let message = null;
  try {
    message = data ? data.json() : null;
  } catch {
    message = null;
  }
  const body = message ? await noticeBody(message.notice) : null;
  if (body) message = { ...message, body };
  const text = (value, fallback) => (message && typeof message[value] === 'string' && message[value] ? message[value].slice(0, 200) : fallback);
  const tag = message && typeof message.tag === 'string' && message.tag ? message.tag.slice(0, 100) : '';
  return {
    title: text('title', '医薬祭 委員会アプリ'),
    options: { body: text('body', '新しいお知らせがあります。'), lang: 'ja', icon: '/icons/app-192.png', badge: '/icons/badge-96.png', data: { url: appPath(message && message.url) }, ...(tag ? { tag, renotify: true } : {}) },
  };
}

self.addEventListener('push', (event) => {
  event.waitUntil(shown(event.data).then(({ title, options }) => self.registration.showNotification(title, options)));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(appPath(event.notification.data && event.notification.data.url), self.location.origin).href;
  event.waitUntil(
    (async () => {
      // The app already open in a window: bring it forward on that page. Else a new window (the installed app's own,
      // when it is installed).
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).pathname === '/');
      if (open) {
        try {
          await open.focus();
          await open.navigate(target);
          return;
        } catch {
          // Not this worker's page (it opened before the worker took over): open a new window instead.
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
