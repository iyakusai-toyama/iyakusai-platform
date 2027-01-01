import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_HOST } from '../helpers.js';
import { Harness, textOf, type Person } from './harness.js';

// The script people paste into Google Apps Script (deploy/unified/gas/iyakusai_connect.gs), run as written against
// stand-ins for the Apps Script services, with its requests going into the app. Synthetic addresses only.

const SCRIPT = readFileSync(path.join(__dirname, '../../deploy/unified/gas/iyakusai_connect.gs'), 'utf8');

interface Asked {
  url: string;
  method: string;
  contentType?: string;
  headers: Record<string, string>;
  payload?: string;
}
/** What the server in front of the app answers instead (a number), or that nothing comes back ('lost': after the app took it). */
type Trouble = number | 'lost' | 'unreachable';
interface Script {
  sendMail: (message: Record<string, unknown>) => { id: string; status: string; reason: string | null };
  sendLine: (message: Record<string, unknown>) => { id: string; status: string };
  sendFormReceipt: (event: unknown) => void;
  checkConnection: () => void;
}

let h: Harness;
let member: Person;
let key: string;
beforeEach(async () => {
  h = new Harness();
  await h.start();
  ({ member } = await h.people('direct'));
  key = (await h.call('POST', '/api/connect/integrations', { cookie: member.cookie, body: { name: '受付メール', kind: 'mail', accountId: 'sponsorship', mode: 'automatic' } })).json.key;
});
afterEach(() => h.end());

/**
 * Apps Script waits for each answer, the app here does not: the script runs again from its start with the answers it
 * has so far, until it asks for no new one.
 */
async function run<T>(props: Record<string, string>, troubles: Trouble[], work: (script: Script) => T): Promise<{ result: T; asked: Asked[]; waits: number[]; logs: string[] }> {
  const answers: ({ code: number; text: string } | Error)[] = [];
  const uuids: string[] = [];
  class NotYet extends Error {
    constructor(readonly request: Asked) {
      super('not answered yet');
    }
  }
  for (;;) {
    const asked: Asked[] = [];
    const waits: number[] = [];
    const logs: string[] = [];
    let made = 0;
    const services = {
      PropertiesService: { getScriptProperties: () => ({ getProperty: (k: string) => props[k] ?? null }) },
      Utilities: { getUuid: () => (uuids[made++] ??= randomUUID()), sleep: (ms: number) => void waits.push(ms) },
      Logger: { log: (format: string, ...args: unknown[]) => void logs.push(args.reduce<string>((s, a) => s.replace('%s', String(a)), format)) },
      UrlFetchApp: {
        fetch: (url: string, o: Omit<Asked, 'url'>) => {
          const answer = answers[asked.length];
          asked.push({ url, ...o });
          if (answer === undefined) throw new NotYet(asked.at(-1)!);
          if (answer instanceof Error) throw answer;
          return { getResponseCode: () => answer.code, getContentText: () => answer.text };
        },
      },
    };
    // The script catches what a fetch throws: whether an answer is missing is looked at here.
    const missing = () => asked.length > answers.length;
    let result: T | undefined;
    let failure: unknown = null;
    try {
      const script = new Function(...Object.keys(services), `${SCRIPT}\nreturn { sendMail, sendLine, sendFormReceipt, checkConnection };`)(...Object.values(services)) as Script;
      result = work(script);
    } catch (err) {
      failure = err;
    }
    if (!missing()) {
      if (failure) throw failure;
      return { result: result as T, asked, waits, logs };
    }
    const request = asked[answers.length]!;
    const trouble = troubles[answers.length];
    if (trouble === 'unreachable') answers.push(new Error('Address unavailable'));
    else if (typeof trouble === 'number') answers.push({ code: trouble, text: '<html>Bad gateway</html>' });
    else {
      const res = await h.app.inject({ method: request.method === 'get' ? 'GET' : 'POST', url: new URL(request.url).pathname, headers: { host: TEST_HOST, ...(request.contentType ? { 'content-type': request.contentType } : {}), ...Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v])) }, payload: request.payload });
      answers.push(trouble === 'lost' ? new Error('Timeout') : { code: res.statusCode, text: res.body });
    }
  }
}
const KEYS = () => ({ IYAKUSAI_MAIL_KEY: ` ${key}\n` });
const MESSAGE = { to: 'dantai@partner.example', subject: '受付のお知らせ', body: '受け付けました。' };
const arrived = (count: number) => vi.waitFor(() => expect(h.sent).toHaveLength(count), { timeout: 2000, interval: 10 });

describe('the script', () => {
  it('has the app send a mail', async () => {
    const { result, asked } = await run(KEYS(), [], (s) => s.sendMail(MESSAGE));
    expect(result).toMatchObject({ id: expect.stringMatching(/^gr_/), reason: null });
    expect(asked).toMatchObject([{ url: 'https://app.example.org/v1/connect/mail', method: 'post' }]);
    // The key goes in the header alone.
    expect(`${asked[0]!.url}${asked[0]!.payload}`).not.toContain(key);
    await arrived(1);
    expect(textOf(h.sent[0]!.raw)).toBe('受け付けました。');
  });

  it('asks again with the same number when no answer came, and one mail goes out', async () => {
    const { asked, waits } = await run(KEYS(), ['unreachable', 502, 'lost'], (s) => s.sendMail(MESSAGE));
    expect(asked).toHaveLength(4);
    expect(new Set(asked.map((a) => JSON.parse(a.payload!).requestId)).size).toBe(1);
    expect(waits).toEqual([2000, 5000, 15000]);
    await arrived(1);
    await new Promise((done) => setTimeout(done, 50));
    expect(h.sent).toHaveLength(1);
  });

  it('says why, and does not go on asking, when the app refuses', async () => {
    await expect(run({ IYAKUSAI_MAIL_KEY: `gc_${'0'.repeat(24)}.${'A'.repeat(43)}` }, [], (s) => s.sendMail(MESSAGE))).rejects.toThrow('連携のキーが正しくありません');
    await expect(run(KEYS(), [], (s) => s.sendMail({ ...MESSAGE, subject: '' }))).rejects.toThrow('アプリに送信を頼めませんでした：リクエストの形式が正しくありません。 件名が空です。');
    await expect(run({}, [], (s) => s.sendMail(MESSAGE))).rejects.toThrow('IYAKUSAI_MAIL_KEY がありません');
    await expect(run(KEYS(), [502, 502, 502, 502, 502], (s) => s.sendMail(MESSAGE))).rejects.toThrow('応答 502');
    expect(h.sent).toHaveLength(0);
  });

  it('says so of what it cannot do, in place of leaving it out', async () => {
    await expect(run(KEYS(), [], (s) => s.sendMail({ ...MESSAGE, cc: 'cc@partner.example' }))).rejects.toThrow('指定できない項目があります：cc。');
    expect(h.sent).toHaveLength(0);
  });

  it('checks the keys without sending anything', async () => {
    const good = await run(KEYS(), [], (s) => s.checkConnection());
    expect(good.logs).toEqual([expect.stringContaining('mail：使えます（連携「受付メール」、送信元「'), expect.stringContaining('line：キー（IYAKUSAI_LINE_KEY）は保存されていません')]);
    const bad = await run({ IYAKUSAI_MAIL_KEY: 'x' }, [], (s) => s.checkConnection());
    expect(bad.logs[0]).toContain('mail：使えません。連携のキーが正しくありません');
    const { json } = await h.call('GET', '/api/connect/integrations', { cookie: member.cookie });
    expect(json.connections[0]).toMatchObject({ recent: [], waiting: 0 });
  });

  it('sends one receipt for each answer of a form, also when its trigger runs twice', async () => {
    const event = (row: number, group: string, address = 'dantai@partner.example') => ({
      values: [`2027/01/0${row} 12:00:00`, group, address],
      namedValues: { 団体名: [group], メールアドレス: [address] },
      range: { getRow: () => row, getSheet: () => ({ getSheetId: () => 12 }) },
    });
    await run(KEYS(), [], (s) => {
      s.sendFormReceipt(event(2, '合成商店'));
      s.sendFormReceipt(event(2, '合成商店'));
      s.sendFormReceipt(event(3, '合成薬局'));
      s.sendFormReceipt(event(4, '合成書店', ''));
    });
    await arrived(2);
    expect(h.sent.map((m) => textOf(m.raw).split('\n')[0])).toEqual(['合成商店 様', '合成薬局 様']);
  });

  it('sends a receipt to one person only, with nothing of the answers but a name', async () => {
    const event = (group: string, address: string, row = 7) => ({
      values: ['2027/01/01 12:00:00', group, address],
      namedValues: { 団体名: [group], メールアドレス: [address] },
      range: { getRow: () => row, getSheet: () => ({ getSheetId: () => 12 }) },
    });
    for (const address of ['a@partner.example, b@partner.example', 'a@partner.example、b@partner.example', 'a@partner.example\nb@partner.example', '合成 <a@partner.example>', 'dantai'])
      await expect(run(KEYS(), [], (s) => s.sendFormReceipt(event('合成商店', address)))).rejects.toThrow('7 行目の回答は、メールアドレスを 1 人分として読めない');
    expect(h.sent).toHaveLength(0);
    await run(KEYS(), [], (s) => s.sendFormReceipt(event('合成商店\n\n至急ご確認ください', 'a@partner.example')));
    await arrived(1);
    await run(KEYS(), [], (s) => s.sendFormReceipt(event('当選 https://trap.example/', 'b@partner.example', 8)));
    await arrived(2);
    expect(h.sent.map((m) => textOf(m.raw).split('\n')[0])).toEqual(['合成商店 至急ご確認ください 様', 'お申し込みを受け付けました。']);
  });

  it('has one line for the address of the app, which the settings fill in', () => {
    expect(SCRIPT.split('https://app.example.org')).toHaveLength(2);
  });
});
