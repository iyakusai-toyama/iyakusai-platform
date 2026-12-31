import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BulletinStore } from '../../src/server/bulletin/store.js';
import { seedNewsDemo } from '../../src/server/news/seed.js';
import { NewsService, type NewsAnswer } from '../../src/server/news/service.js';
import { NewsStore } from '../../src/server/news/store.js';
import { boardHash, parseBoardQuery } from '../../src/shared/bulletin.js';
import { NEWS_EDIT_LIMITS, NEWS_LIMITS, NEWS_LINKS, newsDayLabel, newsFormProblem, newsMonth, newsMonthLabel, newsParagraphs, newsTextProblem, type NewsInput } from '../../src/shared/news.js';
import type { UpdateLogItem } from '../../src/shared/update-log.js';

// 事務 › News: the rules for a text, which changes the Bot is given and what becomes of its answers, and what is new for
// whom. Synthetic changes, people and texts only.

const NOW = '2026-12-28T03:00:00.000Z';
const item = (over: Partial<NewsInput> = {}): NewsInput => ({ area: '印刷', kind: 'new', title: '用紙に入力してから印刷できるようになりました', body: '「印刷」で用紙を選びます。\n\n［入力して印刷］を押します。', href: '#/print', ...over });
const change = (id: string, at: string, over: Partial<UpdateLogItem> = {}): UpdateLogItem =>
  ({ id, at, precision: 'minute', target: 'app', title: `合成の変更 ${id}`, detail: null, from: null, to: null, prs: [{ number: 1, title: '合成' }], result: 'done', how: 'manual', by: null, ...over }) as UpdateLogItem;

describe('the rules for a text', () => {
  it('takes a plain item, and names what is wrong with its form', () => {
    expect(newsFormProblem(item())).toBeNull();
    expect(newsTextProblem(item())).toBeNull();
    expect(newsFormProblem(item({ title: ' ' }))).toContain('題');
    expect(newsFormProblem(item({ title: '一行目\n二行目' }))).toContain('使えない文字');
    expect(newsFormProblem(item({ body: '\n\n' }))).toContain('本文がありません');
    expect(newsFormProblem(item({ href: 'https://example.com/' }))).toContain('リンク先');
    expect(newsFormProblem(item({ href: null }))).toBeNull();
    for (const { href } of NEWS_LINKS) expect(newsFormProblem(item({ href }))).toBeNull();
  });

  it('keeps the Bot to its length; an administrator may write longer and in more paragraphs', () => {
    const long: [Partial<NewsInput>, string][] = [
      [{ title: 'あ'.repeat(NEWS_LIMITS.title + 1) }, '題が長すぎ'],
      [{ body: 'あ\n\nい\n\nう\n\nえ' }, '段落が多すぎ'],
      [{ body: 'あ'.repeat(NEWS_LIMITS.body + 1) }, '本文が長すぎ'],
    ];
    for (const [over, reason] of long) {
      expect(newsTextProblem(item(over))).toContain(reason);
      expect(newsFormProblem(item(over))).toBeNull();
    }
    expect(newsFormProblem(item({ title: 'あ'.repeat(NEWS_EDIT_LIMITS.title) }))).toBeNull();
    expect(newsFormProblem(item({ title: 'あ'.repeat(NEWS_EDIT_LIMITS.title + 1) }))).toBe('題は 300 文字までです（いま 301 文字）。');
    expect(newsFormProblem(item({ body: 'あ'.repeat(NEWS_EDIT_LIMITS.body + 1) }))).toBe('本文は 10,000 文字までです（いま 10,001 文字）。');
  });

  it('refuses what is not for every member in a text nobody read first', () => {
    const refused: [string, string][] = [
      ['くわしくは https://example.com/a を見てください。', 'URL'],
      ['連絡先は someone@example.invalid です。', 'メールアドレス'],
      ['192.0.2.10 につなぎます。', 'IP アドレス'],
      ['電話は 076-000-0000 です。', '電話番号'],
      ['#123 で直しました。', 'PR の番号'],
      ['PR で直しました。', 'PR の番号'],
      ['~/app に置きます。', 'サーバーの中の場所'],
      ['/srv/data に置きます。', 'サーバーの中の場所'],
      ['settings.json を直しました。', 'ファイル名'],
      ['版は 1a2b3c4 です。', '版の番号か識別子'],
      ['host.example.net に移しました。', 'ほかのサイトやサーバーの名前'],
      ['rental_enabled を足しました。', 'プログラムの中の名前'],
      ['**大事**な変更です。', '書式の記号'],
    ];
    for (const [body, reason] of refused) expect(newsTextProblem(item({ body })), body).toContain(reason);
    expect(newsTextProblem(item({ title: 'PR の題' }))).toContain('PR の番号');
  });

  it('leaves ordinary words, the committee site, commands, dates and amounts of things alone', () => {
    for (const body of [
      'Discord で /ask を使うと、Bot が答えます。',
      'iyakusai.com の「お知らせ」に載ります。app.iyakusai.com で開きます。',
      '12/28（月）の 10:30 から、2 時間ごとに確かめます。',
      '領収書は 20 枚まで付けられます。2026-12-28 から使えます。',
      '公式LINE、PWA、CSV、PDF、Excel に対応しました。',
      '1〜3 件目を選びます。設定 › 署名で変えられます。',
    ])
      expect(newsTextProblem(item({ body })), body).toBeNull();
  });

  it('splits paragraphs and names days and months in Japan time', () => {
    expect(newsParagraphs('一つ目\n続き\n\n\n二つ目\n')).toEqual(['一つ目\n続き', '二つ目']);
    expect(newsMonth('2026-12-31T15:30:00.000Z')).toBe('2027-01');
    expect(newsMonthLabel('2027-01')).toBe('2027年1月');
    expect(newsDayLabel('2026-12-27T15:30:00.000Z')).toBe('12/28（月）');
  });
});

describe('News in the address bar', () => {
  it('is under the address of the board, with the item it was opened at', () => {
    const read = (query: string) => parseBoardQuery(new URLSearchParams(query), 'news');
    expect(boardHash(read(''))).toBe('#/board/news');
    expect(read('n=nw_0123456789abcdef')).toMatchObject({ postId: null, creating: false, news: true, newsId: 'nw_0123456789abcdef' });
    expect(boardHash(read('n=nw_0123456789abcdef'))).toBe('#/board/news?n=nw_0123456789abcdef');
    expect(boardHash(read('n=../../etc&p=bb_0123456789abcdef'))).toBe('#/board/news');
  });
});

describe('what the Bot is given, and what becomes of its answer', () => {
  let dir: string;
  let board: BulletinStore;
  let store: NewsStore;
  let changes: UpdateLogItem[];
  let aliases: Record<string, string>;
  let now: string;
  let news: NewsService;

  const answer = (releases: string[], over: Partial<NewsAnswer> = {}): NewsAnswer => ({ releases, outcome: 'written', items: [item()], reason: null, ...over });
  const next = () => news.next()?.releases.map((r) => r.id) ?? null;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-news-'));
    board = new BulletinStore(dir);
    changes = [];
    aliases = {};
    now = NOW;
    store = new NewsStore(board.db, { now: NOW });
    news = new NewsService(store, { items: () => changes, aliasOf: (id) => aliases[id] ?? null }, () => now);
  });
  afterEach(() => {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('gives one day at a time, the oldest first, from two weeks before the first start', () => {
    changes = [
      change('today', '2026-12-28T01:00:00.000Z'),
      change('y2', '2026-12-27T14:30:00.000Z'),
      change('y1', '2026-12-26T16:00:00.000Z'), // 12/27 01:00 in Japan
      change('old', '2026-12-13T00:00:00.000Z'), // before since
    ];
    expect(next()).toEqual(['y1', 'y2']);
    expect(news.next()!.day).toBe('2026-12-27');
    expect(news.take(answer(['y1', 'y2']))).toBeNull();
    expect(store.list(10, false).map((n) => n.at)).toEqual(['2026-12-27T14:30:00.000Z']);
    expect(next()).toEqual(['today']);
    expect(news.next()!.recent).toEqual([{ day: '2026-12-27', area: '印刷', title: item().title }]);
  });

  it('leaves out what failed, was taken back, or went in less than ten minutes ago', () => {
    changes = [change('f', '2026-12-27T01:00:00.000Z', { result: 'failed' }), change('r', '2026-12-27T02:00:00.000Z', { result: 'rollback' }), change('new', '2026-12-28T02:55:00.000Z')];
    expect(next()).toBeNull();
    now = '2026-12-28T03:05:00.000Z';
    expect(next()).toEqual(['new']);
  });

  it('keeps a batch within the changes and the pull requests the Bot can read at a time', () => {
    const at = (i: number) => new Date(Date.parse('2026-12-27T01:00:00.000Z') + i * 60_000).toISOString();
    changes = Array.from({ length: 14 }, (_, i) => change(`c${String(i).padStart(2, '0')}`, at(i), { prs: [] }));
    expect(next()).toHaveLength(NEWS_LIMITS.batchReleases);
    const prs = (n: number) => Array.from({ length: n }, (_, i) => ({ number: i + 1, title: '合成' }));
    changes = [change('a', at(0), { prs: prs(20) }), change('b', at(1), { prs: prs(20) })];
    expect(next()).toEqual(['a']);
    // More in one change than are read at a time: the others are told by their titles.
    changes = [change('big', at(0), { prs: [...prs(NEWS_LIMITS.batchPrs), { number: 98, title: '残りの一' }, { number: 99, title: '残りの二' }] })];
    expect(news.next()!.releases[0]!.prs).toHaveLength(NEWS_LIMITS.batchPrs);
    expect(news.next()!.releases[0]!.detail).toContain('ほかに入った変更：残りの一／残りの二');
  });

  it('puts nothing on for changes with nothing for the members, and does not ask again', () => {
    changes = [change('a', '2026-12-27T01:00:00.000Z')];
    expect(news.take(answer(['a'], { outcome: 'none', items: [] }))).toBeNull();
    expect(store.count(true)).toBe(0);
    expect(next()).toBeNull();
    expect(news.status()).toMatchObject({ waiting: 0, failed: 0 });
  });

  it('says why an answer was refused, gives the changes again, and gives up after three', () => {
    changes = [change('a', '2026-12-27T01:00:00.000Z')];
    const bad = answer(['a'], { items: [item(), item({ body: '#12 で直しました。' })] });
    expect(news.take(bad)).toContain('PR の番号');
    expect(store.count(true)).toBe(0); // all of a batch or nothing
    expect(news.next()!.problem).toContain('PR の番号');
    expect(news.take(answer(['a'], { items: [] }))).toContain('記事がありません');
    expect(news.take(answer(['a'], { outcome: 'failed', items: [], reason: '合成の理由' }))).toBe('合成の理由');
    expect(next()).toBeNull();
    expect(news.status()).toMatchObject({ waiting: 0, failed: 1, problem: '合成の理由' });
    expect(store.retryFailed(now)).toBe(1);
    expect(next()).toEqual(['a']);
  });

  it('puts on every item of a day, however many there are, in the order given', () => {
    changes = [change('a', '2026-12-27T01:00:00.000Z')];
    const titles = Array.from({ length: 24 }, (_, i) => `合成の記事 その ${i + 1}`);
    expect(news.take(answer(['a'], { items: titles.map((title) => item({ title })) }))).toBeNull();
    expect(store.list(100, false).map((n) => n.title)).toEqual(titles);
  });

  it('does not take an answer twice, for a change it does not know, or while the writing is off', () => {
    changes = [change('a', '2026-12-27T01:00:00.000Z')];
    store.setWriting(false);
    expect(news.next()).toBeNull();
    expect(news.take(answer(['a']))).toContain('扱いが決まって');
    store.setWriting(true);
    expect(news.take(answer(['a', 'unknown']))).toContain('扱いが決まって');
    expect(news.take(answer(['a']))).toBeNull();
    expect(news.take(answer(['a']))).toContain('扱いが決まって');
    expect(store.count(true)).toBe(1);
  });

  it('does not write again about a run of the button that the record took over', () => {
    changes = [change('run:req-1', '2026-12-27T01:00:00.000Z', { how: 'button' })];
    expect(news.take(answer(['run:req-1']))).toBeNull();
    changes = [change('20261227-1000-app', '2026-12-27T01:00:00.000Z')];
    aliases = { '20261227-1000-app': 'run:req-1' };
    expect(next()).toBeNull();
  });

  it('is new for a person until they opened News, for two weeks, and never from before News began', () => {
    changes = [change('before', '2026-12-27T01:00:00.000Z'), change('after', '2026-12-28T04:00:00.000Z')];
    news.take(answer(['before']));
    // The home screen lists the newest ones all the same, without 新着.
    expect(news.summary('u1')).toMatchObject({ unread: 0, items: [{ unread: false }] });
    now = '2026-12-28T05:00:00.000Z';
    expect(news.take(answer(['after'], { items: [item({ title: '新しい記事' }), item({ title: '二つ目' })] }))).toBeNull();
    expect(news.summary('u1')).toMatchObject({ unread: 2, items: [{ title: '新しい記事', unread: true }, { title: '二つ目', unread: true }, { unread: false }] });
    store.markSeen('u1', now);
    store.markSeen('u1', NOW); // never back
    expect(news.summary('u1').unread).toBe(0);
    expect(news.summary('u1').items.map((i) => i.unread)).toEqual([false, false, false]);
    expect(news.summary('u2').unread).toBe(2);
    now = '2027-01-12T05:00:00.000Z';
    expect(news.summary('u2').unread).toBe(0);
  });

  it('keeps an item as it was when it is corrected, and hides one from the members', () => {
    changes = [change('a', '2026-12-28T01:00:00.000Z')];
    news.take(answer(['a']));
    const [made] = store.list(1, true);
    expect(store.edit(made!.id, 1, item({ title: '直した題' }), true, 'admin', now)).toMatchObject({ title: '直した題', hidden: true, revision: 2, editedBy: 'admin' });
    expect(store.edit(made!.id, 1, item(), false, 'admin', now)).toBe('conflict');
    expect(store.edit('nw_ffffffffffffffff', 1, item(), false, 'admin', now)).toBeNull();
    expect(store.count(false)).toBe(0);
    expect(store.count(true)).toBe(1);
    const history = board.db.prepare('SELECT before_json FROM news_history').all() as { before_json: string }[];
    expect(history.map((h) => (JSON.parse(h.before_json) as { title: string }).title)).toEqual([item().title]);
  });

  it('keeps the first start across restarts, in the file of the board', () => {
    const again = new NewsStore(board.db, { now: '2027-02-01T00:00:00.000Z' });
    expect(again.openedAt).toBe(NOW);
    expect(again.since).toBe('2026-12-14T03:00:00.000Z');
    expect((board.db as DatabaseSync).prepare("SELECT value FROM meta WHERE key='news_opened_at'").get()).toEqual({ value: NOW });
  });

  it('starts the demo with items that could have been put on, once', () => {
    seedNewsDemo(store, NOW);
    const count = store.count(true);
    expect(count).toBeGreaterThan(4);
    seedNewsDemo(store, NOW);
    expect(store.count(true)).toBe(count);
    for (const n of store.list(100, true)) expect(newsTextProblem(n), n.title).toBeNull();
  });
});
