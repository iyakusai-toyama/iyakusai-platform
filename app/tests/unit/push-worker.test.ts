import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// The service worker's side of a notification (src/pwa/sw.js): what it shows and where a press goes. The worker is run
// with a stand-in for its globals; synthetic text only.

const ORIGIN = 'https://app.example.test';

function worker() {
  const handlers = new Map<string, (event: unknown) => void>();
  const shown: { title: string; options: { body: string; data: { url: string } } }[] = [];
  const opened: string[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
    registration: { showNotification: async (title: string, options: (typeof shown)[number]['options']) => void shown.push({ title, options }) },
    clients: { matchAll: async () => [], openWindow: async (url: string) => void opened.push(url) },
  };
  vm.runInNewContext(readFileSync('src/pwa/sw.js', 'utf8'), { self, URL, Promise, caches: {}, fetch: () => Promise.reject(new Error('offline')) });
  const run = async (type: string, event: object) => {
    let done: Promise<unknown> = Promise.resolve();
    handlers.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
  };
  return {
    shown,
    opened,
    push: (message: unknown) => run('push', { data: { json: () => message } }),
    press: (url: unknown) => run('notificationclick', { notification: { close: () => undefined, data: { url } } }),
  };
}

describe('the service worker’s notifications', () => {
  it('opens the notice’s page of this app', async () => {
    const w = worker();
    await w.push({ title: '合成の通知', body: '合成の件名', url: '/#/all?approval=ap_1', tag: 't' });
    expect(w.shown).toMatchObject([{ title: '合成の通知', options: { body: '合成の件名', data: { url: '/#/all?approval=ap_1' } } }]);
    await w.press('/#/all?approval=ap_1');
    expect(w.opened).toEqual([`${ORIGIN}/#/all?approval=ap_1`]);
  });

  it('never opens another site, however its address is written', async () => {
    const w = worker();
    for (const url of ['https://evil.example/x', '//evil.example/x', '/\\evil.example/x', '/\t/evil.example/x', '\\\\evil.example', 'javascript:alert(1)', null, 7]) {
      await w.push({ title: 'x', body: 'x', url, tag: 't' });
      expect(w.shown.at(-1)!.options.data.url, String(url)).toBe('/');
      await w.press(url);
      expect(w.opened.at(-1), String(url)).toBe(`${ORIGIN}/`);
    }
  });
});
