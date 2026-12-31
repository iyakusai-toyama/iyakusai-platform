import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AVAILABILITY_CONFIG_FILE } from '../../src/server/availability/config.js';
import { BANK_CONFIG_FILE } from '../../src/server/bank/config.js';
import { BOOKS_REFUND_CONFIG_FILE } from '../../src/server/books/claims/refund-config.js';
import { FILEBOX_INGEST_CONFIG_FILE } from '../../src/server/books/filebox/ingest-config.js';
import { BOOKS_SHEETS_FILE } from '../../src/server/books/sheets-config.js';
import { CONNECT_CONFIG_FILE } from '../../src/server/connect/config.js';
import { listedKeys } from '../../src/server/config-names.js';
import { LINE_CONFIG_FILE } from '../../src/server/line/oa-config.js';
import { parseMailboxConfig } from '../../src/server/mailbox/config.js';
import { MAIL_PRIVATE_CONFIG_FILE } from '../../src/server/mailbox/private-config.js';
import { MINUTES_CONFIG_FILE } from '../../src/server/minutes/config.js';
import { FeatureStatusBoard, safeConfigReason, type FeatureConfigResult } from '../../src/server/ops/feature-status.js';
import { PUSH_CONFIG_FILE } from '../../src/server/push/config.js';
import { SITE_EDITOR_CONFIG_FILE } from '../../src/server/site-editor/config.js';
import { MCP_CONFIG_FILE } from '../../src/server/mcp/config.js';
import { SITE_STATS_CONFIG_FILE } from '../../src/server/site-stats/config.js';
import { TAG_MANAGER_CONFIG_FILE } from '../../src/server/tag-manager/config.js';
import { VAULT_CONFIG_FILE } from '../../src/server/vault/config.js';
import {
  FEATURE_CONFIG_INFO,
  FEATURE_CONFIG_KEYS,
  featureConfigFix,
  featureConfigSummary,
  featureWatchLevel,
  featureWatchLevels,
  type FeatureConfigView,
} from '../../src/shared/feature-config.js';
import { watchSummary } from '../../src/shared/watch.js';

// 設定 › 期限と見張り › 任意の機能の設定 (2026-12-11): how the optional features' files are read at the start, what the
// screen may say of a file that cannot be used (the key and the form, never a value, a host or a path), and how the
// start says whether each feature started. Synthetic keys, names and addresses only.

describe('what a reason may say', () => {
  it('keeps what a person needs to fix the file: the key, the form, the examples of the form', () => {
    for (const message of [
      'audioRetentionDays は 0〜365 の整数にしてください。',
      'upstream は http://ホスト名:ポート の形にしてください（道・クエリ・利用者名は付けない）。',
      'receiver.url は受け口の URL で指定してください（例: http://line-receiver:8788）。',
      'redirectUri のパスは /bank/callback にしてください（クエリ・認証情報なし）。',
      'spreadsheetId はスプレッドシートの URL の /d/ と /edit の間の文字列で指定してください。',
      'redirectUri は https で指定してください（http は手元の試験の localhost だけ）。',
      'excludedSharedDiscordUserIds は 200 件までの文字列の配列にしてください。',
    ]) {
      expect(safeConfigReason(message)).toBe(message);
    }
  });

  it('drops a host name or address, a mail address, a path and a long value', () => {
    expect(safeConfigReason('redirectUri は https://app.example.invalid/bank/callback と書いてください。')).toBe('redirectUri は https://（ホスト名）/bank/callback と書いてください。');
    expect(safeConfigReason('接続先 http://192.0.2.10:8788 と https://[2001:db8::1]:443 です。')).toBe('接続先 http://（ホスト名） と https://（ホスト名） です。');
    expect(safeConfigReason('送信者 someone@mail.example.invalid が違います。')).toBe('送信者 （メールアドレス） が違います。');
    expect(safeConfigReason('鍵 /srv/app/secrets/x.key を読み込めません。')).toBe('鍵 （パス） を読み込めません。');
    expect(safeConfigReason('鍵 /srv/x.key を読み込めません。')).toBe('鍵 （パス） を読み込めません。');
    expect(safeConfigReason('鍵 D:\\app\\secrets\\x.key と \\\\server\\share\\x.key です。')).toBe('鍵 （パス） と （パス） です。');
    expect(safeConfigReason('鍵（~/secrets/x.key）と ./x.key です。')).toBe('鍵（（パス））と （パス） です。');
    const hex = randomBytes(32).toString('hex');
    const b64 = randomBytes(32).toString('base64');
    for (const secret of [hex, b64]) {
      const said = safeConfigReason(`知らない項目があります: ${secret}`);
      expect(said).not.toContain(secret);
      expect(said).toContain('（長い値）');
    }
  });

  it('is one line of at most 240 characters, and says something when nothing is left', () => {
    expect(safeConfigReason('一行目\n二行目\u0000\u2028三行目')).toBe('一行目 二行目 三行目');
    const long = safeConfigReason('あ'.repeat(500));
    expect(long.length).toBe(240);
    expect(long.endsWith('…')).toBe(true);
    expect(safeConfigReason(' \n ')).toMatch(/ログを確認/);
  });

  it('lists the names of unknown keys only when they look like keys, at most five', () => {
    expect(listedKeys(['sendd', 'receiver.pollSecond', 'private:transfer'])).toBe('sendd, receiver.pollSecond, private:transfer');
    expect(listedKeys([randomBytes(32).toString('hex'), 'someone@mail.example.invalid', 'スペース を含む'])).toBe('（表示できない名前）, （表示できない名前）, （表示できない名前）');
    expect(listedKeys(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe('a, b, c, d, e ほか 2 件');
  });
});

describe('the optional features’ files at the start', () => {
  let dir: string;
  let n = 0;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-feature-status-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const secretFile = (text: string) => {
    n += 1;
    const file = path.join(dir, `secret-${n}.key`);
    writeFileSync(file, text, { mode: 0o600 });
    return file;
  };
  const put = (name: string, value: unknown) => writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));

  it('says which are on, which have no file, and why the others stopped — with no value, host or path', () => {
    const vaultKey = randomBytes(32).toString('hex');
    const clientSecret = `client-secret-${randomBytes(12).toString('hex')}`;
    const pastedSecret = randomBytes(32).toString('hex');
    const mailConfig = path.join(dir, 'mailbox.json');
    put('mailbox.json', { version: 1, mailboxes: [{ id: 'taro', name: '共用', address: 'taro@committee.example', catchAll: true }], ingestKeyFile: secretFile(randomBytes(32).toString('hex')) });
    // Read and on its way: minutes, vault.
    put(MINUTES_CONFIG_FILE, { version: 1, workerKeyFile: secretFile(randomBytes(32).toString('hex')) });
    const vaultKeyFile = secretFile(vaultKey);
    put(VAULT_CONFIG_FILE, { version: 1, keyFile: vaultKeyFile });
    // Not used here: books-sheets.json, books-filebox-ingest.json.
    // Cannot be used, each for its own reason.
    put(LINE_CONFIG_FILE, { version: 1, account: { id: 'oa', name: '合成 公式LINE' }, receiver: { url: 'http://line-receiver:8788', pullTokenFile: path.join(dir, 'missing', 'pull.token') } });
    put(BANK_CONFIG_FILE, { version: 1, environment: 'sunabar', clientId: 'synthetic-client', clientSecretFile: secretFile(clientSecret), tokenKeyFile: secretFile(randomBytes(32).toString('hex')), redirectUri: 'https://APP.example.invalid/bank/callback' });
    put(AVAILABILITY_CONFIG_FILE, '{ "version": 1, ');
    put(SITE_EDITOR_CONFIG_FILE, { version: 1, upstream: 'http://wge:8080', keyFile: vaultKeyFile });
    put(PUSH_CONFIG_FILE, { version: 1, [pastedSecret]: true, 'someone@mail.example.invalid': 1 });
    put(BOOKS_REFUND_CONFIG_FILE, { version: 1, keyFile: secretFile('short') });
    // Read: Google Tag Manager's container (2026-12-11).
    put(TAG_MANAGER_CONFIG_FILE, { version: 1, containerId: 'GTM-TEST0001' });

    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let features: FeatureConfigResult[];
    try {
      const c = parseMailboxConfig({ SMM_MAIL_DIR: path.join(dir, 'data'), SMM_MAIL_CONFIG: mailConfig }, true);
      expect(c?.mailboxes.map((m) => m.id)).toEqual(['taro']);
      expect(c?.minutes).not.toBeNull();
      expect(c?.vault).not.toBeNull();
      expect(c?.siteEditor).toBeNull();
      expect(c?.tagManager).toEqual({ containerId: 'GTM-TEST0001' });
      features = c!.features!;
      // The log keeps its lines (one per feature turned off).
      const log = logged.mock.calls.map((call) => String(call[0]));
      for (const name of ['公式LINE ', '銀行の連携', '空き具合（Google カレンダー）', 'Webサイトの編集', '通知（プッシュ）', '立替精算の返金先']) expect(log.some((l) => l.startsWith(`${name}は無効のまま起動しました: `))).toBe(true);
    } finally {
      logged.mockRestore();
    }

    expect(Object.fromEntries(features.map((f) => [f.key, f.state]))).toEqual({
      bank: 'config_error',
      vault: 'read',
      siteEditor: 'config_error',
      booksRefund: 'config_error',
      booksFileboxIngest: 'off',
      line: 'config_error',
      minutes: 'read',
      booksSheets: 'off',
      availability: 'config_error',
      push: 'config_error',
      tagManager: 'read',
      siteStats: 'off',
      mcp: 'off',
      connect: 'off',
      mailPrivate: 'off',
    });
    const reason = (key: string) => features.find((f) => f.key === key)!.reason!;
    expect(reason('line')).toMatch(/^receiver\.pullTokenFile（受け口の読み出し用トークン）のファイルが無いか、読み込めません。$/);
    expect(reason('bank')).toMatch(/redirectUri は「https:\/\/ホスト名\/bank\/callback」の形で、ホスト名を小文字に/);
    expect(reason('availability')).toBe('availability.json を JSON として読み込めません。');
    expect(reason('siteEditor')).toMatch(/Webサイトの編集の鍵が.*同じです/);
    expect(reason('push')).toBe('push.json に知らない項目があります: （表示できない名前）, （表示できない名前）');
    expect(reason('booksRefund')).toMatch(/^返金先の鍵（keyFile のファイルの中身）は 32 バイト以上/);
    expect(features.filter((f) => f.state !== 'config_error').every((f) => f.reason === null)).toBe(true);

    // Nothing of the folder, the keys, the secret, the host or the addresses.
    const said = features.map((f) => f.reason ?? '').join('\n');
    for (const never of [path.basename(dir), 'secret-', 'missing', vaultKey, clientSecret, pastedSecret, 'example.invalid', 'APP', '@']) expect(said).not.toContain(never);
  });

  it('has nothing to say without the mail configuration', () => {
    expect(parseMailboxConfig({}, true)).toBeNull();
  });
});

describe('whether each feature started', () => {
  const results: FeatureConfigResult[] = [
    { key: 'push', state: 'read', reason: null },
    { key: 'line', state: 'config_error', reason: 'receiver.url はパスのない http(s) の URL で指定してください。' },
    { key: 'vault', state: 'read', reason: null },
    { key: 'minutes', state: 'read', reason: null },
    { key: 'bank', state: 'off', reason: null },
  ];

  it('shows a feature whose file was read as working only once it started, in the order of the screen', () => {
    const board = new FeatureStatusBoard(results, '2026-12-11T03:00:00.000Z');
    board.started('vault');
    board.stopped('push', '公開アドレス（SMM_PUBLIC_ORIGIN）が https:// で始まらないため、通知を送れません。');
    // Neither changes a feature that has no file or a file that could not be used.
    board.started('line');
    board.started('bank');
    board.stopped('bank', 'x');
    const view = board.view();
    expect(view.readAt).toBe('2026-12-11T03:00:00.000Z');
    expect(view.items.map((i) => [i.key, i.state])).toEqual([
      ['line', 'config_error'],
      ['minutes', 'unknown'],
      ['bank', 'off'],
      ['vault', 'on'],
      ['push', 'start_error'],
    ]);
    expect(view.items.find((i) => i.key === 'push')).toEqual({ key: 'push', label: '通知（プッシュ）', file: 'push.json', state: 'start_error', reason: '公開アドレス（SMM_PUBLIC_ORIGIN）が https:// で始まらないため、通知を送れません。' });
    expect(view.items.find((i) => i.key === 'line')?.reason).toMatch(/receiver\.url/);
  });

  it('stops a feature that had started, and keeps its reason free of paths', () => {
    const board = new FeatureStatusBoard(results, '2026-12-11T03:00:00.000Z');
    board.started('minutes');
    board.stopped('minutes', '保存ファイル /srv/app/minutes.sqlite3 を開けません。');
    expect(board.view().items.find((i) => i.key === 'minutes')).toMatchObject({ state: 'start_error', reason: '保存ファイル （パス） を開けません。' });
  });
});

describe('the screen’s words and the line at the top', () => {
  it('names the same files as the server', () => {
    expect(FEATURE_CONFIG_KEYS.map((k) => FEATURE_CONFIG_INFO[k].file)).toEqual([
      LINE_CONFIG_FILE,
      CONNECT_CONFIG_FILE,
      MINUTES_CONFIG_FILE,
      BOOKS_SHEETS_FILE,
      BOOKS_REFUND_CONFIG_FILE,
      FILEBOX_INGEST_CONFIG_FILE,
      BANK_CONFIG_FILE,
      AVAILABILITY_CONFIG_FILE,
      VAULT_CONFIG_FILE,
      SITE_EDITOR_CONFIG_FILE,
      PUSH_CONFIG_FILE,
      TAG_MANAGER_CONFIG_FILE,
      SITE_STATS_CONFIG_FILE,
      MCP_CONFIG_FILE,
      MAIL_PRIVATE_CONFIG_FILE,
    ]);
  });

  it('counts a stopped feature as 警告 and a feature not set up as nothing', () => {
    expect(featureWatchLevel('on')).toBe('ok');
    expect(featureWatchLevel('off')).toBeNull();
    expect(featureWatchLevel('config_error')).toBe('alert');
    expect(featureWatchLevel('start_error')).toBe('alert');
    expect(featureWatchLevel('unknown')).toBe('unknown');
    const view: FeatureConfigView = {
      readAt: '2026-12-11T03:00:00.000Z',
      items: [
        { key: 'line', ...FEATURE_CONFIG_INFO.line, state: 'config_error', reason: 'x' },
        { key: 'minutes', ...FEATURE_CONFIG_INFO.minutes, state: 'on', reason: null },
        { key: 'bank', ...FEATURE_CONFIG_INFO.bank, state: 'off', reason: null },
        { key: 'push', ...FEATURE_CONFIG_INFO.push, state: 'start_error', reason: 'y' },
      ],
    };
    expect(featureWatchLevels(view)).toEqual(['alert', 'ok', 'alert']);
    expect(watchSummary(['ok', ...featureWatchLevels(view)])).toBe('警告 2 件');
    expect(watchSummary(['ok', ...featureWatchLevels({ ...view, items: view.items.filter((i) => i.state === 'on' || i.state === 'off') })])).toBe('すべて正常です。');
    expect(featureWatchLevels(null)).toEqual([]);
    expect(featureConfigSummary(view)).toBe('停止中の機能が 2 件あります（公式LINE・通知（プッシュ））。');
    expect(featureConfigSummary({ ...view, items: [] })).toBeNull();
  });

  it('says what to do, and who can, for every state but 有効', () => {
    expect(featureConfigFix({ state: 'on', file: 'line.json' })).toBeNull();
    expect(featureConfigFix({ state: 'config_error', file: 'line.json' })).toMatch(/line\.json を修正して、アプリを再起動してください。修正できるのは/);
    expect(featureConfigFix({ state: 'start_error', file: 'push.json' })).toMatch(/再起動/);
    expect(featureConfigFix({ state: 'off', file: 'bank.json' })).toMatch(/bank\.json がありません/);
    expect(featureConfigFix({ state: 'unknown', file: 'vault.json' })).toMatch(/確認できていません/);
  });
});
