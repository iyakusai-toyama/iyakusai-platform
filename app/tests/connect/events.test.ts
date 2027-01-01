import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailEvents } from '../../src/server/connect/event-sources.js';
import { GasEvents } from '../../src/server/connect/events.js';
import { PRIVATE_NOTICE } from '../../src/server/mailbox/private-send.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import type { GasEventMessage, GasListener, GasListenersResponse } from '../../src/shared/gasEvents.js';
import { CHAIR, MEMBER, OTHER } from '../discord-auth/helpers.js';
import { TEST_HOST } from '../helpers.js';
import { ingest, rawMail } from '../mailbox/helpers.js';
import { Harness, type Person } from './harness.js';

// What Google Apps Script is told of (2027-01-01), over HTTP with the script people paste in
// (deploy/unified/gas/iyakusai_receive.gs), run as written against stand-ins for the Apps Script services. Synthetic
// names and addresses (.example) only.

const SCRIPT = readFileSync(path.join(__dirname, '../../deploy/unified/gas/iyakusai_receive.gs'), 'utf8');
const PATH = '/api/connect/listeners';
const URL_A = 'https://script.google.com/macros/s/AKfycbSYNTHETIC_a-0001/exec';
const URL_B = 'https://script.google.com/macros/s/AKfycbSYNTHETIC_b-0002/exec';
const MINUTE = 60_000;

/** A web app: the script with its properties, its cache and its sheet. */
class WebApp {
  key: string | null = null;
  /** The clock of Google, apart from the app's. */
  now: () => number = () => h.ctx.clock.now;
  readonly told: GasEventMessage[] = [];
  readonly rows: unknown[][] = [];
  readonly bodies: string[] = [];
  /** How often it was asked to show that it holds the key. */
  asked = 0;
  /** Replaces what the person wrote. */
  handler: ((event: GasEventMessage) => void) | null = null;
  busy = false;
  /** What prepareSheet kept; null: it was not run. */
  sheetId: string | null = null;
  private readonly seen = new Map<string, string>();

  post(body: string): string {
    if ((JSON.parse(JSON.parse(body).event) as GasEventMessage).kind === 'test') this.asked += 1;
    else this.bodies.push(body);
    return this.run('doPost', false)({ postData: { contents: body } }) as string;
  }

  /** From the editor of the spreadsheet: only there is a spreadsheet open. */
  prepare(): void {
    this.run('prepareSheet', true)();
  }

  private run(name: 'doPost' | 'prepareSheet', editor: boolean): (e?: unknown) => unknown {
    const sheet = { getLastRow: () => this.rows.length, appendRow: (row: unknown[]) => void this.rows.push(row) };
    const book = { getId: () => 'synthetic-sheet', getName: () => '合成の記録', getSheetByName: () => sheet, insertSheet: () => sheet };
    const services = {
      PropertiesService: { getScriptProperties: () => ({ getProperty: (k: string) => (k === 'IYAKUSAI_EVENT_KEY' ? this.key : k === 'IYAKUSAI_SHEET_ID' ? this.sheetId : null), setProperty: (k: string, v: string) => void (k === 'IYAKUSAI_SHEET_ID' && (this.sheetId = v)) }) },
      Logger: { log: () => {} },
      Utilities: { computeHmacSha256Signature: (text: string, key: string) => [...createHmac('sha256', key).update(text, 'latin1').digest()].map((b) => (b > 127 ? b - 256 : b)) },
      LockService: { getScriptLock: () => ({ tryLock: () => !this.busy, releaseLock: () => {} }) },
      CacheService: { getScriptCache: () => ({ get: (k: string) => this.seen.get(k) ?? null, put: (k: string, v: string) => void this.seen.set(k, v) }) },
      ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (text: string) => ({ setMimeType: () => text }) },
      SpreadsheetApp: {
        getActiveSpreadsheet: () => (editor ? book : null),
        openById: (id: string) => {
          if (id !== 'synthetic-sheet') throw new Error('no such spreadsheet');
          return book;
        },
      },
      Date: class extends Date {
        static override now = this.prototype ? () => app.now() : Date.now;
      },
      note: (event: GasEventMessage) => {
        this.told.push(event);
        this.handler?.(event);
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const app = this;
    return new Function(...Object.keys(services), `${SCRIPT}\nconst written = onIyakusaiEvent; onIyakusaiEvent = (event) => { note(event); written(event); };\nreturn ${name};`)(...Object.values(services)) as (e?: unknown) => unknown;
  }
}

let h: Harness;
let apps: Record<string, WebApp>;
/** What comes back instead of the program's answer, each used once. */
let troubles: (number | 'lost' | 'unreachable' | 'login' | 'elsewhere' | 'page')[];
let requests: { url: string; method: string }[];
/** Something to wait for before a web app answers. */
let gate: Promise<void> | null;
afterEach(async () => {
  vi.restoreAllMocks();
  await h.end();
});

const open = async (options: ConstructorParameters<typeof Harness>[0] = {}) => {
  h = new Harness(options);
  apps = { [URL_A]: new WebApp(), [URL_B]: new WebApp() };
  for (const app of Object.values(apps)) app.prepare();
  troubles = [];
  requests = [];
  gate = null;
  // Apps Script answers a POST with a redirect to where the text of the answer lies.
  const answers = new Map<string, string>();
  h.gas = async (url, init) => {
    requests.push({ url, method: String(init.method) });
    expect(init.redirect).toBe('manual');
    if (gate) await Promise.race([gate, new Promise((_, no) => init.signal!.addEventListener('abort', () => no(init.signal!.reason)))]);
    if (init.method === 'GET') return new Response(answers.get(url) ?? '', { status: answers.has(url) ? 200 : 404 });
    const trouble = troubles.shift();
    if (trouble === 'unreachable') throw new Error('getaddrinfo');
    if (typeof trouble === 'number') return new Response('<html>error</html>', { status: trouble });
    if (trouble === 'login') return new Response('', { status: 302, headers: { location: 'https://accounts.google.com/ServiceLogin?x=1' } });
    if (trouble === 'elsewhere') return new Response('', { status: 302, headers: { location: 'https://evil.example/answer' } });
    if (trouble === 'page') return new Response('<html>doGet</html>');
    const answer = apps[url]!.post(String(init.body));
    if (trouble === 'lost') throw new Error('socket hang up');
    const at = `https://script.googleusercontent.com/macros/echo?user_content_key=${randomUUID()}`;
    answers.set(at, answer);
    return new Response('', { status: 302, headers: { location: at } });
  };
  await h.start();
};

const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 3000, interval: 10 });
/** Long enough for several looks (one every 15 ms here). */
const looks = () => new Promise((done) => setTimeout(done, 90));
/** After this step the program is asked (a POST, and its answer), however slow the computer is just then. */
const asked = async (step: () => unknown) => {
  const before = requests.length;
  await step();
  await eventually(() => expect(requests.length).toBeGreaterThan(before + 1));
  await looks();
};
const input = (changes: Record<string, unknown> = {}) => ({ name: '受付の一覧', url: URL_A, events: ['mail.received'], mailboxId: null, detail: 'headers', ...changes });
const make = async (who: Person, changes: Record<string, unknown> = {}): Promise<{ id: string; key: string }> => {
  const res = await h.call('POST', PATH, { cookie: who.cookie, body: input(changes) });
  expect(res.status).toBe(201);
  const { listener, key } = res.json;
  apps[listener.url]!.key = key;
  return { id: listener.id, key };
};
const settings = async (who: Person) => (await h.call('GET', PATH, { cookie: who.cookie })).json as GasListenersResponse;
const one = async (who: Person, id: string): Promise<GasListener> => (await settings(who)).listeners.find((l) => l.id === id)!;
const act = (who: Person, id: string, body: Record<string, unknown>) => h.call('POST', `${PATH}/${id}`, { cookie: who.cookie, body });
const receive = async (mail: Parameters<typeof rawMail>[0], o: Parameters<typeof ingest>[4] = {}) => {
  h.ctx.clock.now += 1000;
  const res = await ingest(h.app, h.config.ingestKey, TEST_HOST, rawMail(mail), { now: h.ctx.clock.now, at: h.ctx.clock.now, ...o });
  expect(res.status).toBeLessThan(300);
};
/** People who write to the official LINE. Its receiver is asked one second after a start, and then only every 30 seconds. */
const write = async (names: string[]) => {
  h.ctx.clock.now += 1000;
  h.linePeople(names);
  await h.stop();
  await h.start();
};
const told = (url = URL_A) => apps[url]!.told;
const subjects = (url = URL_A) => told(url).map((e) => e.mail?.subject);

describe('a web app that is told of mail', () => {
  let chair: Person;
  let member: Person;
  beforeEach(async () => {
    await open();
    ({ chair, member } = await h.people('direct'));
  });

  it('gets each new mail once, signed, and the example writes it to a sheet as text', async () => {
    await receive({ subject: '前からあったメール' });
    h.ctx.clock.now += MINUTE;
    const { id, key } = await make(member);
    await receive({ subject: '=HYPERLINK("https://evil.example")', text: '合成の本文😀', from: '合成商店 <shop@partner.example>' });
    await eventually(() => expect(told()).toHaveLength(1));
    const event = told()[0]!;
    expect(event).toEqual({
      id: expect.stringMatching(/^ev_[0-9a-f]{32}$/),
      kind: 'mail.received',
      at: expect.any(String),
      url: expect.stringContaining('/#/all?thread='),
      mail: { mailboxes: expect.any(Array), from: { name: '合成商店', address: 'shop@partner.example' }, to: expect.any(Array), cc: [], subject: '=HYPERLINK("https://evil.example")', threadId: expect.any(String) },
    });
    expect(apps[URL_A]!.rows).toEqual([
      ['日時', '種類', '相手', '件名', '本文', 'アプリで開く'],
      // As text, whatever it looks like: a formula here, a number or a date elsewhere.
      [expect.any(Date), 'メール受信', "'合成商店 <shop@partner.example>", `'=HYPERLINK("https://evil.example")`, '', event.url],
    ]);
    // The body is letters of ASCII only, and the key is not in it.
    expect(apps[URL_A]!.bodies[0]).toMatch(/^[\x20-\x7e]*$/);
    expect(apps[URL_A]!.bodies.join()).not.toContain(key);
    // First it was asked to show that it holds the key, then told.
    const pair = [['POST', 'script.google.com'], ['GET', 'script.googleusercontent.com']];
    expect(requests.map((r) => [r.method, new URL(r.url).host])).toEqual([...pair, ...pair]);
    expect(apps[URL_A]!.asked).toBe(1);
    await looks();
    expect(told()).toHaveLength(1);
    expect(await one(member, id)).toMatchObject({ mine: true, active: true, waiting: 0, trouble: null, failedCount: 0, recent: [{ state: 'sent', title: '=HYPERLINK("https://evil.example")' }] });
  });

  it('gets the text and the names of the attachments only where that was chosen', async () => {
    await make(member, { detail: 'body' });
    await receive({ subject: '見積書', text: '合成の本文です。', attachments: [{ filename: '見積.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.4 synthetic') }] });
    await eventually(() => expect(told()).toHaveLength(1));
    expect(told()[0]!.mail).toMatchObject({ body: expect.stringContaining('合成の本文です。'), attachments: ['見積.pdf'] });
    expect(apps[URL_A]!.bodies.join()).not.toContain('synthetic');
  });

  it('gets what it was asked for: a mailbox, what came in or what went out', async () => {
    await make(member, { mailboxId: 'sponsorship', events: ['mail.sent'] });
    await make(member, { url: URL_B, mailboxId: 'sponsorship', events: ['mail.received', 'mail.sent'] });
    await receive({ subject: '別の箱', to: 'contact@committee.example' });
    await receive({ subject: '協賛の箱', to: 'sponsorship@committee.example' });
    const batch = await h.create(member);
    expect(batch.status).toBe(201);
    await h.until(member, batch.json.id, 'done');
    const sent = h.sent.length;
    expect(sent).toBeGreaterThan(0);
    await eventually(() => {
      expect(told(URL_A)).toHaveLength(sent);
      expect(told(URL_B)).toHaveLength(sent + 1);
    });
    expect(told(URL_A).every((e) => e.kind === 'mail.sent' && e.mail!.from.address === 'sponsorship@committee.example')).toBe(true);
    expect(subjects(URL_B)[0]).toBe('協賛の箱');
  });

  it('is never told of sign-in mail, nor of past mail brought in later', async () => {
    await make(chair, { events: ['mail.received', 'mail.sent'] });
    await receive({ subject: '[Discord] メールアドレスの確認', from: 'noreply@discord.com', text: '認証コード 000000' });
    await receive({ subject: '昔のメール' }, { source: 'backfill', at: h.ctx.clock.now - 30 * 24 * 60 * MINUTE });
    await receive({ subject: '普通のメール' });
    await eventually(() => expect(told()).toHaveLength(1));
    await looks();
    expect(subjects()).toEqual(['普通のメール']);
  });

  it('is told of a mail that comes into the chosen mailbox with a later copy', async () => {
    await make(member, { mailboxId: 'sponsorship' });
    await make(member, { url: URL_B });
    const mail = { subject: '両方に届く', messageId: 'same@partner.example', to: 'contact@committee.example' };
    await receive(mail);
    await eventually(() => expect(subjects(URL_B)).toEqual(['両方に届く']));
    for (let i = 0; i < 12; i += 1) {
      h.ctx.clock.now += MINUTE;
      await looks();
    }
    expect(told(URL_A)).toEqual([]);
    await receive({ ...mail, listId: '<sponsorship.committee.example>' });
    await eventually(() => expect(subjects(URL_A)).toEqual(['両方に届く']));
    await looks();
    expect(told(URL_A)).toHaveLength(1);
    expect(told(URL_B)).toHaveLength(1);
  });

  it('is not told of mail from long before that is stored only now', async () => {
    await make(member);
    await receive({ subject: '取り込み直した昔のメール' }, { at: h.ctx.clock.now - 2 * 24 * 60 * MINUTE });
    await receive({ subject: '遅れて届いたメール' }, { at: h.ctx.clock.now - 60 * MINUTE });
    await eventually(() => expect(told()).toHaveLength(1));
    await looks();
    expect(subjects()).toEqual(['遅れて届いたメール']);
  });

  it('gets its mail though something goes wrong with another, or with one mail', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const since = MailboxStore.prototype.storedSince;
    vi.spyOn(MailboxStore.prototype, 'storedSince').mockImplementation(function (this: MailboxStore, ...args) {
      if (args[3] === 'contact') throw new Error('synthetic');
      return since.apply(this, args);
    });
    const message = MailEvents.prototype.message;
    vi.spyOn(MailEvents.prototype, 'message').mockImplementation(function (this: MailEvents, ...args) {
      const made = message.apply(this, args);
      if (made?.mail?.subject === '用意できないメール') throw new Error('synthetic');
      return made;
    });
    await make(member, { url: URL_B, mailboxId: 'contact' });
    const { id } = await make(member);
    await receive({ subject: '用意できないメール' });
    await eventually(async () => expect((await one(member, id)).trouble).toMatchObject({ reason: expect.stringContaining('知らせる内容を用意できませんでした') }));
    await receive({ subject: 'その次' });
    await eventually(async () => {
      h.ctx.clock.now += 2 * MINUTE;
      await looks();
      expect(subjects()).toEqual(['その次']);
    });
    expect(await one(member, id)).toMatchObject({ waiting: 1 });
  });

  it('is told again what it did not take, in turn, and once each even when only its answer was lost', async () => {
    const { id } = await make(member);
    await receive({ subject: '0 通目' });
    await eventually(() => expect(told()).toHaveLength(1));
    const before = requests.length;
    troubles = ['lost'];
    await receive({ subject: '1 通目' });
    await eventually(async () => expect((await one(member, id)).trouble).toMatchObject({ reason: 'GAS に接続できませんでした。' }));
    await receive({ subject: '2 通目' });
    await looks();
    expect(requests).toHaveLength(before + 1);
    expect((await one(member, id)).waiting).toBe(2);
    h.ctx.clock.now += 2 * MINUTE;
    await eventually(async () => expect(await one(member, id)).toMatchObject({ waiting: 0, trouble: null }));
    expect(subjects()).toEqual(['0 通目', '1 通目', '2 通目']);
    expect(apps[URL_A]!.bodies).toHaveLength(4);
  });

  it('tells the person in charge when it does not get through, and gives up after two days until told to go on', async () => {
    const { id } = await make(member);
    apps[URL_A]!.handler = () => {
      throw new Error('シートが見つかりません');
    };
    await receive({ subject: '届かないメール' });
    const tries = () => apps[URL_A]!.bodies.length;
    for (const [i, wait] of [1, 5, 15, 60, 180, 360, 720, 1440, null].entries()) {
      await eventually(() => expect(tries()).toBe(i + 1));
      await eventually(async () => expect((await one(member, id)).trouble !== null || (await one(member, id)).failedCount === 1).toBe(true));
      if (i < 3) expect(h.notices).toEqual([]);
      else await eventually(() => expect(h.notices.length).toBeGreaterThan(0));
      if (wait === null) break;
      // Not before its time, and then at once.
      h.ctx.clock.now += (wait - 1) * MINUTE;
      await looks();
      expect(tries()).toBe(i + 1);
      h.ctx.clock.now += MINUTE + 1000;
      await h.signInAgain(member, '21000002');
    }
    // About a day and a half with trouble: told twice, a day apart.
    expect(h.notices).toHaveLength(2);
    expect(h.notices[0]!.text).toContain('GAS「受付の一覧」に、メールか公式LINE の知らせが届いていません');
    expect(h.notices[0]!.text).not.toContain('届かないメール');
    expect(await one(member, id)).toMatchObject({ waiting: 0, trouble: null, failedCount: 1, failed: [{ title: '届かないメール', reason: 'GAS のコードがエラーになりました：シートが見つかりません' }] });
    await looks();
    expect(apps[URL_A]!.bodies).toHaveLength(9);
    apps[URL_A]!.handler = null;
    expect((await act(member, id, { action: 'resend' })).json.listener).toMatchObject({ failedCount: 0, waiting: 1 });
    await eventually(async () => expect(await one(member, id)).toMatchObject({ waiting: 0, recent: [{ state: 'sent' }] }));
  });

  it('can be left out of what was given up', async () => {
    const { id } = await make(member);
    apps[URL_A]!.handler = () => {
      throw new Error('x');
    };
    await receive({ subject: '届かないメール' });
    for (let i = 1; i <= 9; i += 1) {
      await eventually(() => expect(apps[URL_A]!.bodies).toHaveLength(i));
      await looks();
      h.ctx.clock.now += 1441 * MINUTE;
      await h.signInAgain(member, '21000002');
    }
    expect((await act(member, id, { action: 'drop' })).json.listener).toMatchObject({ failedCount: 0, waiting: 0, recent: [{ state: 'dropped' }] });
  });

  it('says what to put right', async () => {
    const { id } = await make(member);
    const app = apps[URL_A]!;
    const key = app.key;
    const trying = async () => (await act(member, id, { action: 'test' })).json.problem as string | null;
    expect(await trying()).toBeNull();
    expect(app.told).toEqual([]);
    app.key = null;
    expect(await trying()).toContain('IYAKUSAI_EVENT_KEY');
    app.key = 'another';
    expect(await trying()).toContain('キーが、この知らせ先のキーと違います');
    app.key = ` ${key}\n`;
    expect(await trying()).toBeNull();
    app.now = () => h.ctx.clock.now + 11 * MINUTE;
    expect(await trying()).toContain('時計が 10 分以上');
    app.now = () => h.ctx.clock.now;
    for (const [trouble, words] of [['login', '「全員」'], ['elsewhere', '想定していない所'], ['page', '決まった形の返事がありません'], ['unreachable', '接続できませんでした'], [404, 'ウェブアプリが見つかりません'], [403, '「全員」'], [429, '実行回数'], [500, 'HTTP 500']] as const) {
      troubles = [trouble];
      expect(await trying()).toContain(words);
    }
    expect(requests.some((r) => r.url.includes('evil') || r.url.includes('accounts.google'))).toBe(false);
    // Waiting mail goes at once when it answers again.
    app.busy = true;
    await receive({ subject: '待っていたメール' });
    await eventually(async () => expect((await one(member, id)).trouble).toMatchObject({ reason: expect.stringContaining('ほかの知らせを処理している') }));
    app.busy = false;
    expect(await trying()).toBeNull();
    await eventually(() => expect(subjects()).toEqual(['待っていたメール']));
  });

  it('is told of nothing before it shows that it holds the key', async () => {
    const res = await h.call('POST', PATH, { cookie: member.cookie, body: input({ detail: 'body' }) });
    const { listener, key } = res.json;
    // A web app that takes whatever it is sent, as a mistyped address may lead to.
    const seen: string[] = [];
    const real = h.gas;
    h.gas = async (_url, init) => {
      seen.push(String(init.body));
      return Response.json({ ok: true });
    };
    await receive({ subject: '見せない件名', text: '見せない本文' });
    await eventually(async () => expect((await one(member, listener.id)).trouble).toMatchObject({ reason: expect.stringContaining('決まった形の返事がありません') }));
    expect(seen.map((b) => (JSON.parse(JSON.parse(b).event) as GasEventMessage).kind)).toEqual(['test']);
    expect((await act(member, listener.id, { action: 'test' })).json.problem).toContain('決まった形の返事がありません');
    h.gas = real;
    apps[URL_A]!.key = key;
    expect((await act(member, listener.id, { action: 'test' })).json.problem).toBeNull();
    await eventually(() => expect(subjects()).toEqual(['見せない件名']));
  });

  it('tells its person of a trouble once a day, though others get through in between', async () => {
    await make(member);
    apps[URL_A]!.handler = (event) => {
      if (event.mail!.subject.startsWith('困る')) throw new Error('x');
    };
    for (let i = 0; i < 8; i += 1) {
      await asked(async () => {
        await receive({ subject: `困る ${i}` });
        await receive({ subject: `普通 ${i}` });
      });
      await asked(() => (h.ctx.clock.now += 2 * MINUTE));
      await asked(() => (h.ctx.clock.now += 2 * MINUTE));
      // What does not get through keeps the others waiting for minutes, not for its two days.
      await eventually(async () => {
        h.ctx.clock.now += MINUTE;
        await looks();
        expect(subjects().filter((x) => x!.startsWith('普通'))).toHaveLength(i + 1);
      });
      h.ctx.clock.now += 155 * MINUTE;
    }
    await eventually(() => expect(h.notices).toHaveLength(1));
  });

  it('gets what a Google Group passed on as mail that came in, from the one who wrote it', async () => {
    await make(member, { events: ['mail.received'] });
    await make(member, { url: URL_B, events: ['mail.sent'] });
    await receive({ subject: 'グループ経由', from: `"'合成商店' via 協賛" <sponsorship@committee.example>`, to: 'sponsorship@committee.example', headers: ['X-Original-From: =?UTF-8?B?5ZCI5oiQ5ZWG5bqX?= <shop@partner.example>'] });
    await receive({ subject: 'Gmail から送信', from: '協賛担当 <sponsorship@committee.example>', to: 'shop@partner.example' });
    await eventually(() => {
      expect(subjects(URL_A)).toEqual(['グループ経由']);
      expect(subjects(URL_B)).toEqual(['Gmail から送信']);
    });
    expect(told()[0]!.mail!.from).toEqual({ name: '合成商店', address: 'shop@partner.example' });
  });

  it('gets a sender whose address could not be read as written, with no address (2027-01-01)', async () => {
    await make(member, { events: ['mail.received'] });
    const written = 'office@committee.example <shop@partner.example>';
    await receive({ subject: '読み取れない差出人', from: written, to: 'Desk@Festival <sponsorship@committee.example>, sponsorship@committee.example' });
    await receive({ subject: '読み取れない元の差出人', from: `"'合成商店' via 協賛" <sponsorship@committee.example>`, to: 'sponsorship@committee.example', headers: [`X-Original-From: ${written}`] });
    await eventually(() => expect(subjects()).toEqual(['読み取れない差出人', '読み取れない元の差出人']));
    expect(told()[0]!.mail!.from).toEqual({ name: written, address: '' });
    expect(told()[0]!.mail!.to).toEqual([{ name: 'Desk@Festival <sponsorship@committee.example>', address: '' }, { name: null, address: 'sponsorship@committee.example' }]);
    expect(told()[1]!.mail!.from).toEqual({ name: "'合成商店' via 協賛", address: 'sponsorship@committee.example' });
  });

  it('is not told of a notice about a mail in 個人情報送信モード', async () => {
    await make(member, { detail: 'body' });
    await receive({ subject: '配信できませんでした', from: 'mailer-daemon@mail.example', text: `${PRIVATE_NOTICE}（届かなかった、または遅れているという知らせ）。\n\n件名：名簿` });
    await receive({ subject: '普通のメール' });
    await eventually(() => expect(told()).toHaveLength(1));
    expect(subjects()).toEqual(['普通のメール']);
  });

  it('does not hold up a stop of the app, and is told after it with the same ID', async () => {
    await make(member);
    await receive({ subject: '最初' });
    await eventually(() => expect(told()).toHaveLength(1));
    const before = requests.length;
    gate = new Promise(() => {});
    await receive({ subject: '止まるとき' });
    await eventually(() => expect(requests).toHaveLength(before + 1));
    const at = Date.now();
    await h.stop();
    expect(Date.now() - at).toBeLessThan(2000);
    gate = null;
    await h.start();
    // At once: the stop does not count as a try.
    await eventually(() => expect(subjects()).toEqual(['最初', '止まるとき']));
  });

  it('is told of nothing twice after standing still for longer than what was told is kept', async () => {
    const { id } = await make(member);
    await receive({ subject: '止まる直前' });
    await eventually(() => expect(told()).toHaveLength(1));
    await h.stop();
    h.config.previewDiscordUserIds = [CHAIR];
    h.ctx.clock.now += 40 * 24 * 60 * MINUTE;
    await h.start();
    await looks();
    await h.stop();
    h.config.previewDiscordUserIds = [];
    await h.start();
    await receive({ subject: '再開のあと' });
    await eventually(() => expect(subjects()).toEqual(['止まる直前', '再開のあと']));
    await h.signInAgain(member, '21000002');
    expect((await one(member, id)).active).toBe(true);
  });

  it('goes on after a stop of the app, with what came in just before', async () => {
    await make(member);
    apps[URL_A]!.busy = true;
    await receive({ subject: '止まる前' });
    await eventually(() => expect(apps[URL_A]!.bodies).toHaveLength(1));
    await h.stop();
    apps[URL_A]!.busy = false;
    h.ctx.clock.now += 2 * MINUTE;
    await h.start();
    await eventually(() => expect(subjects()).toEqual(['止まる前']));
  });
});

describe('the settings', () => {
  let chair: Person;
  let member: Person;
  let other: Person;
  beforeEach(async () => {
    await open();
    ({ chair, member } = await h.people('direct'));
    other = await h.signIn(OTHER, '21000003');
  });

  it('are the business of the member and of those who give the rights', async () => {
    const res = await h.call('POST', PATH, { cookie: member.cookie, body: input() });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json).toMatchObject({ key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), listener: { name: '受付の一覧', url: URL_A, events: ['mail.received'], mailboxId: null, mailboxName: null, detail: 'headers', mine: true, active: true, mayDelete: true, mayTakeOver: false } });
    const { id } = res.json.listener;
    const mine = await settings(member);
    expect(mine.events).toEqual(['mail.received', 'mail.sent']);
    expect(mine.mailboxes.map((m) => m.id)).toContain('sponsorship');
    expect(JSON.stringify(mine)).not.toContain(res.json.key);
    expect((await settings(other)).listeners).toEqual([]);
    expect((await settings(chair)).listeners).toMatchObject([{ id, mine: false, mayDelete: true, url: URL_A, recent: [] }]);
    for (const action of ['rotate', 'delete', 'takeover', 'test', 'resend', 'drop']) expect((await act(other, id, { action })).status).toBe(404);
    for (const action of ['rotate', 'takeover', 'test', 'resend', 'drop']) expect((await act(chair, id, { action })).status).toBe(404);
    expect((await act(other, id, { action: 'update', ...input() })).status).toBe(404);
    expect((await act(chair, id, { action: 'delete' })).json).toEqual({ listener: null });
    expect((await settings(member)).listeners).toEqual([]);
  });

  it('refuse what cannot be told, and any address but a web app of Google', async () => {
    const refusal = async (changes: Record<string, unknown>) => {
      const res = await h.call('POST', PATH, { cookie: member.cookie, body: input(changes) });
      expect(res.status).toBeGreaterThanOrEqual(400);
      return JSON.stringify(res.json);
    };
    expect(await refusal({ events: [] })).toContain('1 つ以上');
    expect(await refusal({ events: ['line.received'] })).toContain('権限');
    expect(await refusal({ name: ' ' })).toContain('名前');
    expect(await refusal({ mailboxId: 'nowhere' })).toContain('受信箱');
    expect(await refusal({ url: URL_A.replace('/exec', '/dev') })).toContain('/exec');
    for (const url of ['http://script.google.com/macros/s/AKfycbSYNTHETIC_a-0001/exec', 'https://script.google.com.evil.example/macros/s/AKfycbSYNTHETIC_a-0001/exec', 'https://a@script.google.com/macros/s/AKfycbSYNTHETIC_a-0001/exec', `${URL_A}?x=1`, `${URL_A}#x`, 'https://127.0.0.1/exec', 'x']) expect(await refusal({ url })).toContain('GAS のウェブアプリの URL');
    expect((await h.call('POST', PATH, { body: input() })).status).toBe(401);
    // One of an organisation's own Google Workspace is one too.
    expect((await h.call('POST', PATH, { cookie: member.cookie, body: input({ url: ' https://script.google.com/a/macros/committee.example/s/AKfycbSYNTHETIC_a-0001/exec ' }) })).status).toBe(201);
  });

  it('can be changed: told from then on, with the key as it was, until there is a new one', async () => {
    const { id, key } = await make(member, { events: ['mail.sent'] });
    await receive({ subject: '選ぶ前のメール' });
    h.ctx.clock.now += 1000;
    expect((await act(member, id, { action: 'update', ...input({ name: '新しい名前' }) })).json).toEqual({ listener: expect.objectContaining({ name: '新しい名前', events: ['mail.received'] }) });
    await receive({ subject: '選んだあとのメール' });
    await eventually(() => expect(subjects()).toEqual(['選んだあとのメール']));
    const again = await act(member, id, { action: 'rotate' });
    expect(again.json.key).not.toBe(key);
    await receive({ subject: '新しいキーのメール' });
    await eventually(async () => expect((await one(member, id)).trouble).toMatchObject({ reason: expect.stringContaining('キーが、この知らせ先のキーと違います') }));
    apps[URL_A]!.key = again.json.key;
    await act(member, id, { action: 'test' });
    await eventually(() => expect(subjects()).toEqual(['選んだあとのメール', '新しいキーのメール']));
    // To another address: what waits goes there at once.
    apps[URL_A]!.busy = true;
    await receive({ subject: '引っ越し' });
    await eventually(async () => expect((await one(member, id)).trouble).not.toBeNull());
    apps[URL_B]!.key = again.json.key;
    expect((await act(member, id, { action: 'update', ...input({ url: URL_B }) })).json.listener).toMatchObject({ trouble: null });
    await eventually(() => expect(subjects(URL_B)).toEqual(['引っ越し']));
    // The answer of the old address says nothing of the new one.
    apps[URL_A]!.busy = false;
    let open!: () => void;
    gate = new Promise((done) => (open = done));
    troubles = [500];
    await receive({ subject: '途中で戻す' });
    const before = requests.length;
    await eventually(() => expect(requests.length).toBeGreaterThan(before));
    await act(member, id, { action: 'update', ...input() });
    open();
    gate = null;
    await eventually(() => expect(subjects(URL_A).at(-1)).toBe('途中で戻す'));
    expect(await one(member, id)).toMatchObject({ waiting: 0, trouble: null });
  });

  it('lose nothing that came in just before a change', async () => {
    const { id } = await make(member);
    await receive({ subject: '前' });
    await eventually(() => expect(subjects()).toEqual(['前']));
    // Between two looks.
    const paused = vi.spyOn(GasEvents.prototype, 'round').mockImplementation(() => {});
    await receive({ subject: '合間に届いた' });
    await receive({ subject: '合間に送信した', from: 'sponsorship@committee.example', to: 'shop@partner.example' });
    h.ctx.clock.now += 2000;
    expect((await act(member, id, { action: 'update', ...input({ events: ['mail.received', 'mail.sent'] }) })).status).toBe(200);
    await receive({ subject: '変えたあと' });
    // Less than before: nothing starts anew.
    expect((await act(member, id, { action: 'update', ...input({ mailboxId: null }) })).status).toBe(200);
    paused.mockRestore();
    await eventually(() => expect(subjects()).toEqual(['前', '合間に届いた', '変えたあと']));
    await looks();
    expect(told()).toHaveLength(3);
  });

  it('go on at once with a new key, however long they had been waiting', async () => {
    const { id } = await make(member);
    apps[URL_A]!.busy = true;
    await asked(() => receive({ subject: '届かないメール' }));
    for (const minutes of [2, 6, 16, 61]) await asked(() => (h.ctx.clock.now += minutes * MINUTE));
    await h.signInAgain(member, '21000002');
    expect(Date.parse((await one(member, id)).trouble!.nextAt) - h.ctx.clock.now).toBeGreaterThan(60 * MINUTE);
    apps[URL_A]!.busy = false;
    const paused = vi.spyOn(GasEvents.prototype, 'round').mockImplementation(() => {});
    const { json } = await act(member, id, { action: 'rotate' });
    expect(json.listener).toMatchObject({ waiting: 1, trouble: null });
    apps[URL_A]!.key = json.key;
    paused.mockRestore();
    await eventually(() => expect(subjects()).toEqual(['届かないメール']));
  });

  it('take back what waits and is not chosen any more', async () => {
    const { id } = await make(member, { events: ['mail.received', 'mail.sent'] });
    apps[URL_A]!.busy = true;
    await receive({ subject: '別の箱', to: 'contact@committee.example' });
    await receive({ subject: '協賛の箱', to: 'sponsorship@committee.example' });
    await receive({ subject: 'Gmail から送信', from: 'sponsorship@committee.example', to: 'shop@partner.example' });
    await eventually(async () => expect(await one(member, id)).toMatchObject({ waiting: 3, trouble: { reason: expect.any(String) } }));
    apps[URL_A]!.busy = false;
    await act(member, id, { action: 'update', ...input({ mailboxId: 'sponsorship' }) });
    await act(member, id, { action: 'test' });
    await eventually(async () => expect((await one(member, id)).waiting).toBe(0));
    expect(subjects()).toEqual(['協賛の箱']);
    expect((await one(member, id)).recent.filter((e) => e.state === 'dropped')).toMatchObject([{ title: 'Gmail から送信', reason: expect.stringContaining('変えたため') }, { title: '別の箱' }]);
  });

  it('stand still once the member has left the committee, though nobody else asked about them', async () => {
    const { id } = await make(member, { detail: 'body' });
    await receive({ subject: '在籍中' });
    await eventually(() => expect(told()).toHaveLength(1));
    h.ctx.host.members.get(MEMBER)!.active = false;
    h.ctx.clock.now += 11 * MINUTE;
    await receive({ subject: '抜けたあと' });
    await eventually(() => expect(h.notices.map((x) => x.text)).toEqual([expect.stringContaining('知らせを止めています')]));
    expect(subjects()).toEqual(['在籍中']);
    // Told once for each stop.
    h.ctx.clock.now += 3 * 24 * 60 * MINUTE;
    await looks();
    expect(h.notices).toHaveLength(1);
    await h.signInAgain(other, '21000003');
    expect((await settings(other)).listeners).toMatchObject([{ id, active: false, mayTakeOver: true }]);
  });

  it('stand still for who is no member though the account stands, and go on once they are one again', async () => {
    const { id } = await make(member);
    const standing = vi.spyOn(h.ctx.service, 'memberStanding').mockResolvedValue('gone');
    await receive({ subject: 'いない間' });
    await eventually(() => expect(h.notices.map((x) => x.text)).toEqual([expect.stringContaining('知らせを止めています')]));
    expect((await settings(other)).listeners).toMatchObject([{ id, active: false, mayTakeOver: true }]);
    await h.stop();
    await h.start();
    await receive({ subject: '起動し直したあと' });
    await looks();
    expect(h.notices).toHaveLength(1);
    expect(told()).toEqual([]);
    standing.mockResolvedValue('member');
    h.ctx.clock.now += 11 * MINUTE;
    await eventually(() => expect(subjects()).toEqual(['いない間', '起動し直したあと']));
    expect(await one(member, id)).toMatchObject({ active: true, waiting: 0 });
    // The next stop is another one.
    standing.mockResolvedValue('gone');
    await receive({ subject: 'またいない間' });
    await eventually(() => expect(h.notices).toHaveLength(2));
  });

  it('wait while nobody can say whether the member is still there', async () => {
    const { id } = await make(member);
    h.ctx.host.down = true;
    h.ctx.clock.now += 60 * MINUTE;
    await receive({ subject: '猶予のうち' });
    await eventually(() => expect(subjects()).toEqual(['猶予のうち']));
    h.ctx.clock.now += 49 * 60 * MINUTE;
    await receive({ subject: '猶予のあと' });
    await looks();
    expect(told()).toHaveLength(1);
    h.ctx.host.down = false;
    await h.signInAgain(member, '21000002');
    expect((await one(member, id)).trouble).toMatchObject({ reason: expect.stringContaining('メンバーかどうかを確認できません') });
    h.ctx.clock.now += 2 * MINUTE;
    await eventually(() => expect(subjects()).toEqual(['猶予のうち', '猶予のあと']));
  });

  it('stand still once the member may not read the mail, until another goes on with them', async () => {
    const { id } = await make(member);
    await h.stop();
    h.config.previewDiscordUserIds = [CHAIR, OTHER];
    await h.start();
    await receive({ subject: '担当のいない間のメール' });
    await looks();
    expect(told()).toEqual([]);
    expect((await h.call('GET', PATH, { cookie: member.cookie })).status).toBe(404);
    await eventually(() => expect(h.notices).toHaveLength(1));
    expect(h.notices[0]!.text).toContain('GAS「受付の一覧」への知らせを止めています');
    // Whoever may go on with it does not see where it leads.
    expect((await settings(other)).listeners).toMatchObject([{ id, url: '', active: false, mayTakeOver: true, mayDelete: false }]);
    const { json } = await act(other, id, { action: 'takeover' });
    expect(json).toMatchObject({ key: expect.any(String), listener: { mine: true, active: true, url: URL_A } });
    await eventually(async () => expect((await one(other, id)).trouble).not.toBeNull());
    apps[URL_A]!.key = json.key;
    expect((await act(other, id, { action: 'test' })).json.problem).toBeNull();
    await eventually(() => expect(subjects()).toEqual(['担当のいない間のメール']));
    expect(h.config.previewDiscordUserIds).not.toContain(MEMBER);
  });
});

describe('a web app that is told of the official LINE', () => {
  it('gets what came in and what went out, while its member may open it', async () => {
    await open({ line: true });
    const { chair, member } = await h.people('direct');
    expect((await settings(member)).events).toEqual(['mail.received', 'mail.sent', 'line.received', 'line.sent']);
    const { id } = await make(member, { events: ['line.received', 'line.sent'], detail: 'body' });
    await write(['合成商店']);
    await eventually(() => expect(told()).toHaveLength(1));
    expect(told()[0]).toMatchObject({ kind: 'line.received', url: expect.stringContaining('/#/line/oa?conv='), line: { account: '合成 公式LINE', name: '合成商店', type: 'text', body: '合成のメッセージ 0' } });
    expect(apps[URL_A]!.rows[1]).toEqual([expect.any(Date), 'LINE 受信', "'合成商店", '', "'合成のメッセージ 0", told()[0]!.url]);
    expect((await h.call('PUT', '/api/line/admin/access', { cookie: chair.cookie, body: { userId: member.id, mailboxId: 'oa', send: true } })).status).toBe(200);
    const key = (await h.call('POST', '/api/connect/integrations', { cookie: member.cookie, body: { name: '返事', kind: 'line', accountId: 'oa', mode: 'automatic' } })).json.key;
    const res = await h.app.inject({ method: 'POST', url: '/v1/connect/line', headers: { host: TEST_HOST, 'content-type': 'application/json', authorization: `Bearer ${key}` }, payload: JSON.stringify({ requestId: 'r 1', name: '合成商店', body: '受け付けました。' }) });
    expect(res.statusCode).toBeLessThan(300);
    await eventually(() => expect(told()).toHaveLength(2));
    expect(told()[1]).toMatchObject({ kind: 'line.sent', line: { name: '合成商店', body: '受け付けました。' } });
    // Nobody is told of the same twice after a stop, though the last ten minutes are looked through again.
    await h.stop();
    await h.start();
    await looks();
    expect(told()).toHaveLength(2);
    await h.stop();
    h.config.previewDiscordUserIds = [CHAIR];
    h.linePeople(['合成商店', '合成薬局']);
    await h.start();
    await looks();
    expect(told()).toHaveLength(2);
    expect((await settings(chair)).listeners).toMatchObject([{ id, active: false, mayTakeOver: true }]);
  });

  it('gets its mail while there is no official LINE here, and the messages once it is back', async () => {
    await open({ line: true });
    const { chair, member } = await h.people('direct');
    const { id } = await make(member, { events: ['mail.received', 'line.received'] });
    apps[URL_A]!.busy = true;
    await write(['合成商店']);
    await eventually(async () => expect(await one(member, id)).toMatchObject({ waiting: 1, trouble: { reason: expect.any(String) }, unavailable: [] }));
    await h.stop();
    apps[URL_A]!.busy = false;
    const { line } = h.config;
    h.config.line = null;
    h.ctx.clock.now += 2 * MINUTE;
    await h.start();
    await receive({ subject: '公式LINE の無い間のメール' });
    await eventually(() => expect(subjects()).toEqual(['公式LINE の無い間のメール']));
    expect(await one(member, id)).toMatchObject({ active: true, unavailable: ['line.received'], waiting: 1 });
    expect(h.notices).toEqual([]);
    // Nobody takes over what they cannot be shown.
    expect(await one(chair, id)).toMatchObject({ mayTakeOver: false });
    // What is not to be had here stays chosen, and cannot be chosen anew.
    expect((await act(member, id, { action: 'update', ...input({ name: '新しい名前', events: ['mail.received', 'line.received'] }) })).json.listener).toMatchObject({ name: '新しい名前', events: ['mail.received', 'line.received'] });
    expect((await act(member, id, { action: 'update', ...input({ events: ['mail.received', 'line.sent'] }) })).status).toBe(403);
    await h.stop();
    h.config.line = line;
    await h.start();
    await eventually(() => expect(told().map((e) => e.kind)).toEqual(['mail.received', 'line.received']));
  });
});
