import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { NOTICE_WITHHELD } from '../../src/shared/push.js';

// The service worker's side of a notification (src/pwa/sw.js): what it shows and where a press goes. The worker is run
// with a stand-in for its globals; synthetic text only.

const ORIGIN = 'https://app.example.test';

/** `answer`: the app's answer to a request of the worker (offline when absent). */
function worker(answer: (path: string) => Response | Promise<Response> = () => Promise.reject(new Error('offline'))) {
  const asked: string[] = [];
  const handlers = new Map<string, (event: unknown) => void>();
  const shown: { title: string; options: { body: string; data: { url: string } } }[] = [];
  const opened: string[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
    registration: { showNotification: async (title: string, options: (typeof shown)[number]['options']) => void shown.push({ title, options }) },
    clients: { matchAll: async () => [], openWindow: async (url: string) => void opened.push(url) },
  };
  vm.runInNewContext(readFileSync('src/pwa/sw.js', 'utf8'), { self, URL, Promise, AbortSignal, caches: {}, fetch: async (path: string) => (asked.push(path), answer(path)) });
  const run = async (type: string, event: object) => {
    let done: Promise<unknown> = Promise.resolve();
    handlers.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
  };
  return {
    asked,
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

  it('asks the app for the subject the push does not carry, and shows it', async () => {
    const w = worker(() => Response.json({ body: '合成の件名' }));
    await w.push({ title: 'メールの承認依頼', body: NOTICE_WITHHELD, url: '/#/all?approval=ap_1', tag: 't', notice: 'pn_0123456789abcdef' });
    expect(w.asked).toEqual(['/api/push/notices/pn_0123456789abcdef']);
    expect(w.shown).toMatchObject([{ title: 'メールの承認依頼', options: { body: '合成の件名', data: { url: '/#/all?approval=ap_1' } } }]);
  });

  it('still shows the kind when the app cannot be asked, or does not say', async () => {
    const push = { title: 'メールの承認依頼', body: NOTICE_WITHHELD, url: '/', tag: 't', notice: 'pn_0123456789abcdef' };
    const answers = [undefined, () => new Response('{}', { status: 401 }), () => new Response('{}', { status: 404 }), () => new Response('<html>'), () => Response.json({ body: 7 }), () => Response.json(null)];
    for (const answer of answers) {
      const w = worker(answer);
      await w.push(push);
      expect(w.shown).toMatchObject([{ title: 'メールの承認依頼', options: { body: NOTICE_WITHHELD } }]);
    }
  });

  it('asks for nothing but a notice of the app', async () => {
    const w = worker(() => Response.json({ body: 'x' }));
    for (const notice of [undefined, 7, '', '../meta', 'pn_0123456789abcdef/../../meta', 'https://evil.example/x']) await w.push({ title: 'x', body: '合成の本文', url: '/', tag: 't', notice });
    expect(w.asked).toEqual([]);
    expect(w.shown.map((s) => s.options.body)).toEqual(Array(6).fill('合成の本文'));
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
