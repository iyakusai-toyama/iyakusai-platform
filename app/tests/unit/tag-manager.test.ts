import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/server/auth.js';
import { APP_CSP } from '../../src/server/http/csp.js';
import { loadTagManagerConfig, TAG_MANAGER_CONFIG_FILE, validateTagManagerConfig } from '../../src/server/tag-manager/config.js';
import { tagManagerScript, TAG_MANAGER_SOURCES, withTagManager } from '../../src/server/tag-manager/routes.js';

// Google Tag Manager on the app's pages (2026-12-11): tag-manager.json, the policy with Google Analytics 4's sources,
// and the file /tag-manager.js the pages load. Synthetic container IDs only.

const ROOT = path.resolve(import.meta.dirname, '../..');
const ID = 'GTM-TEST0001';

describe('tag-manager.json', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-tag-manager-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const place = (text: string) => {
    writeFileSync(path.join(dir, TAG_MANAGER_CONFIG_FILE), text);
    return path.join(dir, 'mailbox.json');
  };

  it('is off without the file', () => {
    expect(loadTagManagerConfig(path.join(dir, 'mailbox.json'))).toBeNull();
  });

  it('reads a container ID, with or without a BOM', () => {
    expect(loadTagManagerConfig(place(JSON.stringify({ version: 1, containerId: ID })))).toEqual({ containerId: ID });
    expect(loadTagManagerConfig(place(String.fromCharCode(0xfeff) + JSON.stringify({ version: 1, containerId: 'GTM-AB12CDE3' })))).toEqual({ containerId: 'GTM-AB12CDE3' });
  });

  it('refuses what is not a container ID, so nothing else is ever written into the script', () => {
    for (const containerId of ['G-TEST0001', 'UA-12345-1', 'AW-123456', 'gtm-test0001', 'GTM-', 'GTM-AB1', 'GTM-TEST0001 ', "GTM-TEST0001';alert(1)//", 'GTM-TEST0001&l=x', `GTM-${'A'.repeat(21)}`, 12, null]) {
      expect(() => validateTagManagerConfig({ version: 1, containerId }), String(containerId)).toThrow(ConfigError);
    }
    expect(() => validateTagManagerConfig({ version: 1, containerId: 'G-TEST0001' })).toThrow(/測定 ID（G-）は、コンテナの中のタグで設定します/);
  });

  it('accepts the example of the deployment', () => {
    expect(validateTagManagerConfig(JSON.parse(readFileSync(path.join(ROOT, 'deploy/unified/tag-manager.example.json'), 'utf8')))).toEqual({ containerId: 'GTM-XXXXXXX' });
  });

  it('refuses another version, an unknown key and a file that is not JSON', () => {
    expect(() => validateTagManagerConfig({ version: 2, containerId: ID })).toThrow(/version は 1/);
    expect(() => validateTagManagerConfig({ version: 1, containerId: ID, measurementId: 'G-TEST0001' })).toThrow(/知らない項目があります: measurementId/);
    expect(() => validateTagManagerConfig([])).toThrow(/オブジェクト/);
    expect(() => loadTagManagerConfig(place('{ "version": 1, '))).toThrow(/JSON として読み込めません/);
  });
});

describe('the policy with the container on', () => {
  const directives = (policy: string) => new Map(policy.split('; ').map((p) => [p.split(' ')[0]!, p.split(' ').slice(1)]));

  it("adds Google Analytics 4's sources to script-src, connect-src and img-src only", () => {
    const before = directives(APP_CSP);
    const after = directives(withTagManager(APP_CSP));
    expect([...after.keys()]).toEqual([...before.keys()]);
    expect(after.get('script-src')).toEqual(["'self'", 'https://www.googletagmanager.com']);
    expect(after.get('connect-src')).toEqual([...before.get('connect-src')!, 'https://www.googletagmanager.com', 'https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://www.google.com']);
    expect(after.get('img-src')).toEqual([...before.get('img-src')!, 'https://www.googletagmanager.com', 'https://*.google-analytics.com']);
    for (const [name, sources] of before) if (!(name in TAG_MANAGER_SOURCES)) expect(after.get(name), name).toEqual(sources);
    // No inline scripts, no eval: the container's Custom HTML tags and Custom JavaScript variables stay refused.
    expect(after.get('script-src')).not.toContain("'unsafe-inline'");
    expect(after.get('script-src')).not.toContain("'unsafe-eval'");
    expect(after.get('default-src')).toEqual(["'self'"]);
  });

  it('adds each source once, and refuses a policy without one of the directives', () => {
    expect(withTagManager(withTagManager(APP_CSP))).toBe(withTagManager(APP_CSP));
    expect(() => withTagManager("default-src 'self'; script-src 'self'; img-src 'self'")).toThrow(/no connect-src/);
  });
});

describe('/tag-manager.js', () => {
  type Page = { pathname: string; search: string };
  /** Runs the file as a page would, in a context of its own; what it leaves behind. */
  function run(script: string, page: Page) {
    const appended: { async: boolean; src: string }[] = [];
    const window: Record<string, unknown> = {};
    const document = { createElement: (tag: string) => ({ tag, async: false, src: '' }), head: { appendChild: (el: { async: boolean; src: string }) => appended.push(el) } };
    window.window = window;
    window.location = page;
    window.document = document;
    runInNewContext(script, window);
    const dataLayer = (window.dataLayer as unknown[] | undefined)?.map((entry) => Array.from(entry as ArrayLike<unknown>));
    return { dataLayer, appended, gtag: window.gtag };
  }

  it('does nothing when the container is off', () => {
    const script = tagManagerScript(null);
    expect(script).not.toContain('googletagmanager');
    expect(run(script, { pathname: '/', search: '' })).toEqual({ dataLayer: undefined, appended: [], gtag: undefined });
  });

  it("is Google's snippet: the dataLayer's js first, then gtm.js async for the container", () => {
    const { dataLayer, appended, gtag } = run(tagManagerScript(ID), { pathname: '/', search: '' });
    expect(dataLayer).toHaveLength(1);
    expect(dataLayer![0]![0]).toBe('js');
    expect(Object.prototype.toString.call(dataLayer![0]![1])).toBe('[object Date]');
    expect(appended).toEqual([{ tag: 'script', async: true, src: `https://www.googletagmanager.com/gtm.js?id=${ID}` }]);
    expect(typeof gtag).toBe('function');
    for (const pathname of ['/rental', '/rental/supplies', '/i/IY-0001', '/login', '/register']) expect(run(tagManagerScript(ID), { pathname, search: '' }).appended, pathname).toHaveLength(1);
  });

  it('never loads the container where the address carries a credential or a query', () => {
    for (const page of [
      { pathname: '/card', search: '' },
      { pathname: '/bank/callback', search: '' },
      { pathname: '/bank/callback', search: '?code=synthetic&state=synthetic' },
      { pathname: '/', search: '?anything=1' },
    ]) {
      expect(run(tagManagerScript(ID), page), JSON.stringify(page)).toEqual({ dataLayer: undefined, appended: [], gtag: undefined });
    }
  });

  it('writes only a container ID', () => {
    expect(() => tagManagerScript("GTM-TEST0001';alert(1)//")).toThrow();
  });
});

describe('the pages that ask for it', () => {
  const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');

  it('the common app, before its own scripts, left as it is by the build (vite-ignore)', () => {
    const html = read('src/client/index.html');
    expect(html).toMatch(/<script src="\/tag-manager\.js" async vite-ignore><\/script>/);
    expect(html.indexOf('/tag-manager.js')).toBeLessThan(html.indexOf('<script type="module"'));
  });

  it('the rental screen and the supplies screen, not the print sheet', () => {
    for (const file of ['src/rental-web/index.html', 'src/rental-web/supplies.html']) expect(read(file), file).toContain('<script src="/tag-manager.js" async></script>');
    expect(read('src/rental-web/print.html')).not.toContain('tag-manager.js');
  });

  it('no page has an inline script for it', () => {
    for (const file of ['src/client/index.html', 'src/rental-web/index.html', 'src/rental-web/supplies.html']) {
      expect(read(file), file).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>\s*\S/);
      expect(read(file), file).not.toContain('dataLayer');
    }
  });
});
