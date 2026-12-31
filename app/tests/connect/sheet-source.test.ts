import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECT_CONFIG_FILE } from '../../src/server/connect/config.js';
import { gidOf, GoogleSheetSource } from '../../src/server/connect/sheet-source.js';
import { parseMailboxConfig } from '../../src/server/mailbox/config.js';
import { SITE_STATS_CONFIG_FILE } from '../../src/server/site-stats/config.js';
import { TABLE_ROWS_MAX } from '../../src/shared/connect.js';

// The spreadsheets shared with the app (2026-12-31): what is asked of Google, and what a member is told when it does
// not work. A recording Google; synthetic keys, names and IDs only.

const PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ACCOUNT = 'sheets-reader@synthetic-project.iam.gserviceaccount.com';
const ID = '1syntheticSpreadsheetId0000000000000000000';
const URL_OF = `https://docs.google.com/spreadsheets/d/${ID}/edit`;

interface Tab {
  id: number;
  title: string;
  values?: unknown[][];
  hidden?: boolean;
  chart?: boolean;
}

function google(tabs: Tab[], answer?: (url: string) => Response | null) {
  const asked: { url: string; scope?: string }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://oauth2.googleapis.com/')) {
      const claims = String(new URLSearchParams(String(init?.body)).get('assertion')).split('.')[1]!;
      asked.push({ url, scope: (JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as { scope: string }).scope });
      return Response.json({ access_token: 'synthetic-access-token-0001', expires_in: 3600 });
    }
    asked.push({ url });
    const other = answer?.(url);
    if (other) return other;
    const range = /\/values\/([^?]+)/.exec(url)?.[1];
    if (!range) {
      return Response.json({
        properties: { title: '合成の一覧' },
        sheets: tabs.map((t) => ({ properties: { sheetId: t.id, title: t.title, ...(t.hidden ? { hidden: true } : {}), sheetType: t.chart ? 'OBJECT' : 'GRID', gridProperties: { rowCount: Math.max(1000, t.values?.length ?? 0), columnCount: 26 } } })),
      });
    }
    const name = decodeURIComponent(range).replace(/!.*$/, '').slice(1, -1).replace(/''/g, "'");
    return Response.json({ values: tabs.find((t) => t.title === name)?.values ?? [] });
  }) as typeof fetch;
  return { asked, source: new GoogleSheetSource({ clientEmail: ACCOUNT, privateKey: PRIVATE_KEY }, fetchImpl) };
}

const failing = (status: number, body: unknown = {}) => google([{ id: 0, title: 'シート1' }], () => Response.json(body, { status })).source.read({ url: URL_OF });

describe('reading a shared spreadsheet', () => {
  it('asks for reading only, and gives the rows as the sheet shows them with their numbers', async () => {
    const g = google([
      { id: 0, title: '団体' },
      { id: 77, title: "会場's", values: [['団体名', 'アドレス'], [], ['  合成商店 ', 'a@partner.example', null], ['', ' ']] },
    ]);
    const out = await g.source.read({ url: `${URL_OF}?gid=77#gid=77` });
    expect(out).toEqual({
      title: '合成の一覧',
      tabs: [{ id: 0, title: '団体' }, { id: 77, title: "会場's" }],
      tab: { id: 77, title: "会場's" },
      rows: [{ line: 1, cells: ['団体名', 'アドレス'] }, { line: 3, cells: ['合成商店', 'a@partner.example', ''] }],
    });
    expect(g.asked[0]!.scope).toBe('https://www.googleapis.com/auth/spreadsheets.readonly');
    expect(decodeURIComponent(g.asked.at(-1)!.url)).toContain(`/values/'会場''s'!A1:Z1000?`);
    // The tab chosen on the screen, not the one in the URL; the token is used again.
    expect((await g.source.read({ url: `${URL_OF}#gid=77`, tab: 0 })).tab.id).toBe(0);
    expect(g.asked.filter((a) => a.scope).length).toBe(1);
  });

  it('leaves out hidden tabs and charts, and says when a tab is gone', async () => {
    const g = google([{ id: 1, title: '控え', hidden: true }, { id: 2, title: 'グラフ', chart: true }, { id: 3, title: '名簿', values: [['x']] }]);
    // A hidden tab in the URL: the first one that can be read.
    expect(await g.source.read({ url: `${URL_OF}#gid=1` })).toMatchObject({ tabs: [{ id: 3, title: '名簿' }], tab: { id: 3 } });
    await expect(g.source.read({ url: URL_OF, tab: 1 })).rejects.toThrow('見つかりません');
    await expect(google([{ id: 1, title: '控え', hidden: true }]).source.read({ url: URL_OF })).rejects.toThrow('読み取れるシート（タブ）がありません');
    expect((await google([{ id: 0, title: '空' }]).source.read({ url: URL_OF })).rows).toEqual([]);
  });

  it('refuses a longer or wider table with the number, and cuts nothing', async () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => [`合成 ${i}`]);
    expect((await google([{ id: 0, title: 'a', values: rows(TABLE_ROWS_MAX + 1) }]).source.read({ url: URL_OF })).rows).toHaveLength(TABLE_ROWS_MAX + 1);
    await expect(google([{ id: 0, title: 'a', values: rows(TABLE_ROWS_MAX + 2) }]).source.read({ url: URL_OF })).rejects.toThrow('5,000 行まで');
    await expect(google([{ id: 0, title: 'a', values: [Array.from({ length: 201 }, () => 'x')] }]).source.read({ url: URL_OF })).rejects.toThrow('200 列まで');
  });

  it('says what to do about each refusal, with the address to share with', async () => {
    await expect(failing(403)).rejects.toThrow(`［共有］で ${ACCOUNT} を「閲覧者」に追加`);
    await expect(failing(404)).rejects.toThrow('見つかりません');
    await expect(failing(400, { error: { status: 'FAILED_PRECONDITION', message: 'This operation is not supported for this document' } })).rejects.toThrow('Excel などのファイル');
    await expect(failing(429)).rejects.toThrow('1〜2 分待って');
    await expect(failing(503)).rejects.toThrow('接続できませんでした');
    const g = google([]);
    await expect(g.source.read({ url: 'https://docs.google.com/document/d/abc/edit' })).rejects.toThrow('スプレッドシートの URL');
    // Nothing is fetched for an address that is no spreadsheet.
    expect(g.asked).toEqual([]);
  });

  it('stops reading an answer that is too large, and says so when one is cut off', async () => {
    let given = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            given += 1;
            controller.enqueue(new Uint8Array(1_000_000).fill(32));
          },
        }),
      );
    await expect(google([], endless).source.read({ url: URL_OF })).rejects.toThrow('シートが大きすぎて');
    expect(given).toBeLessThan(30);
    const cut = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (given++ > 1000) controller.error(new Error('socket hang up'));
            else controller.enqueue(new TextEncoder().encode('{"properties":'));
            given = 2000;
          },
        }),
      );
    given = 0;
    await expect(google([], cut).source.read({ url: URL_OF })).rejects.toThrow('接続できませんでした');
  });

  it('finds the tab in the address', () => {
    expect(gidOf(`${URL_OF}?usp=sharing#gid=123`)).toBe(123);
    expect(gidOf(`${URL_OF}?gid=5&range=A1`)).toBe(5);
    expect(gidOf(URL_OF)).toBeNull();
  });
});

describe('connect.json', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-connect-config-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const put = (name: string, value: unknown) => {
    const file = path.join(dir, name);
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    return file;
  };
  const read = (files: Record<string, unknown>) => {
    const mail = put('mailbox.json', { version: 1, mailboxes: [{ id: 'taro', name: '共用', address: 'taro@committee.example', catchAll: true }], ingestKeyFile: put('ingest.key', randomBytes(32).toString('hex')) });
    for (const [name, value] of Object.entries(files)) put(name, value);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const c = parseMailboxConfig({ SMM_MAIL_DIR: path.join(dir, 'data'), SMM_MAIL_CONFIG: mail }, true)!;
      return { connect: c.connect, status: c.features!.find((f) => f.key === 'connect')! };
    } finally {
      logged.mockRestore();
    }
  };
  const keyFile = (name: string, email: string) => put(name, { type: 'service_account', client_email: email, private_key: PRIVATE_KEY });

  it('turns the feature on with or without a key, and leaves it off without the file', () => {
    expect(read({})).toMatchObject({ connect: null, status: { state: 'off' } });
    expect(read({ [CONNECT_CONFIG_FILE]: { version: 1 } })).toMatchObject({ connect: { sheetKey: null }, status: { state: 'read' } });
    expect(read({ [CONNECT_CONFIG_FILE]: { version: 1, serviceAccountKeyFile: keyFile('sheets.json', ACCOUNT) } }).connect?.sheetKey?.clientEmail).toBe(ACCOUNT);
  });

  it('refuses a file it does not understand, and an account that opens something else as well', () => {
    expect(read({ [CONNECT_CONFIG_FILE]: '{' }).status.reason).toBe('connect.json を JSON として読み込めません。');
    expect(read({ [CONNECT_CONFIG_FILE]: { version: 2 } }).status.reason).toContain('version は 1');
    expect(read({ [CONNECT_CONFIG_FILE]: { version: 1, sheets: true } }).status.reason).toContain('不明な項目があります: sheets');
    const shared = keyFile('shared.json', 'one-for-all@synthetic-project.iam.gserviceaccount.com');
    const both = read({ [SITE_STATS_CONFIG_FILE]: { version: 1, propertyId: '123456789', siteHost: 'www.example.jp', serviceAccountKeyFile: shared }, [CONNECT_CONFIG_FILE]: { version: 1, serviceAccountKeyFile: shared } });
    expect(both.connect === null).toBe(true);
    expect(both.status.reason).toContain('別のサービスアカウント');
  });

  it('does not take a key while it cannot tell whose account the books use', () => {
    const key = keyFile('sheets.json', ACCOUNT);
    const unsure = read({ 'books-sheets.json': '{', [CONNECT_CONFIG_FILE]: { version: 1, serviceAccountKeyFile: key } });
    expect(unsure.connect === null).toBe(true);
    expect(unsure.status).toMatchObject({ state: 'config_error', reason: expect.stringContaining('先に、そちらの設定を直してください') });
    // Pasted tables need no key.
    expect(read({ 'books-sheets.json': '{', [CONNECT_CONFIG_FILE]: { version: 1 } }).connect).toEqual({ sheetKey: null });
  });
});
