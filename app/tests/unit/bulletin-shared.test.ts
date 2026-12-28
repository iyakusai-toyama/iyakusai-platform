import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BulletinStore } from '../../src/server/bulletin/store.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { seedNewsDemo } from '../../src/server/news/seed.js';
import { NewsStore } from '../../src/server/news/store.js';
import { boardHash, bulletinAudienceLabel, bulletinExcerpt, bulletinPeriodLabel, bulletinPeriodProblem, bulletinPhase, bulletinTargets, defaultBulletinEndsOn, homeBoardRows, parseBoardQuery, type BulletinListItem, type BulletinSummaryResponse } from '../../src/shared/bulletin.js';

// The notice board's shared rules (the days, who it is for, the words on screen), its address in the app, and its
// place in the backup. Synthetic text only.

describe('the rows of the home screen', () => {
  const notice = (id: string, announcedAt: string, unread = false, important = false): BulletinListItem => ({
    id, announcedAt, unread, title: id, excerpt: '', important, departments: [], startsOn: null, endsOn: null, phase: 'current', authorName: '合成 総務',
  });
  const news = (id: string, at: string, unread = false) => ({ id, at, unread, area: '印刷' as const, kind: 'new' as const, title: id });
  const ids = (s: Partial<BulletinSummaryResponse>) => homeBoardRows({ unreadTotal: 0, items: [], recent: [], news: null, candidates: null, ...s }).map((r) => r.item.id);

  it('are the notices not opened yet, then the newest of the rest and of News by day, three in all', () => {
    const recent = [notice('read-27', '2026-12-27T03:00:00.000Z'), notice('read-20', '2026-12-20T03:00:00.000Z')];
    // 12/27 11:00 in Japan is before 12/27 12:00 (03:00Z): the days are compared as times, not as text.
    const items = [news('news-28', '2026-12-28T02:00:00+09:00', true), news('news-27', '2026-12-27T11:00:00+09:00'), news('news-26', '2026-12-26T11:00:00+09:00')];
    expect(ids({ items: [notice('new-old', '2026-12-01T00:00:00.000Z', true)], recent, news: { unread: 1, items } })).toEqual(['new-old', 'news-28', 'read-27']);
    expect(ids({ recent, news: { unread: 1, items } })).toEqual(['news-28', 'read-27', 'news-27']);
    expect(ids({ recent, news: null })).toEqual(['read-27', 'read-20']);
    expect(ids({})).toEqual([]);
  });

  it('have every 重要 pinned over those three, opened or not, the newest first', () => {
    const items = [notice('important-new', '2026-12-02T00:00:00.000Z', true, true), ...[1, 2, 3].map((n) => notice(`n${n}`, '2026-12-20T00:00:00.000Z', true))];
    const recent = [notice('important-read', '2026-12-10T00:00:00.000Z', false, true), notice('important-old', '2026-11-20T00:00:00.000Z', false, true), notice('read', '2026-12-27T00:00:00.000Z')];
    expect(ids({ unreadTotal: 4, items, recent })).toEqual(['important-read', 'important-new', 'important-old', 'n1', 'n2', 'n3']);
    expect(ids({ recent, news: { unread: 0, items: [news('news', '2026-12-28T02:00:00Z')] } })).toEqual(['important-read', 'important-old', 'news', 'read']);
    expect(ids({ recent: recent.slice(0, 1) })).toEqual(['important-read']);
  });

  it('are the notices alone while there are three to open', () => {
    const items = [1, 2, 3].map((n) => notice(`n${n}`, '2026-12-01T00:00:00.000Z', true));
    expect(ids({ unreadTotal: 7, items, news: { unread: 1, items: [news('news', '2026-12-28T02:00:00Z', true)] } })).toEqual(['n1', 'n2', 'n3']);
  });
});

describe('the days of a notice', () => {
  const open = { status: 'open' as const, startsOn: '2026-11-15', endsOn: '2026-11-20' };
  it('is for later before its first day, on the board through its last day, and ended after', () => {
    expect(bulletinPhase(open, '2026-11-14')).toBe('scheduled');
    expect(bulletinPhase(open, '2026-11-15')).toBe('current');
    expect(bulletinPhase(open, '2026-11-20')).toBe('current');
    expect(bulletinPhase(open, '2026-11-21')).toBe('ended');
    expect(bulletinPhase({ status: 'open', startsOn: null, endsOn: null }, '2030-01-01')).toBe('current');
    expect(bulletinPhase({ ...open, status: 'withdrawn' }, '2026-11-16')).toBe('withdrawn');
  });

  it('names what is wrong with the days', () => {
    expect(bulletinPeriodProblem(null, null, '2026-11-11')).toBeNull();
    expect(bulletinPeriodProblem(null, '2026-11-11', '2026-11-11')).toBeNull();
    expect(bulletinPeriodProblem(null, '2026-11-10', '2026-11-11')).toContain('今日より前');
    expect(bulletinPeriodProblem(null, '2026-11-10', null)).toBeNull();
    expect(bulletinPeriodProblem('2026-11-20', '2026-11-19', null)).toContain('掲載開始日と同じか');
    expect(bulletinPeriodProblem('2026-02-30', null, null)).toContain('掲載開始日');
    expect(bulletinPeriodProblem(null, '2026-02-30', null)).toContain('掲載期限');
  });

  it('offers two weeks from today as the last day, across a month end', () => {
    expect(defaultBulletinEndsOn('2026-11-11')).toBe('2026-11-25');
    expect(defaultBulletinEndsOn('2026-12-25')).toBe('2027-01-08');
  });
});

describe('who a notice is for, and the words on screen', () => {
  it('targets everyone when no department is chosen, otherwise a member of any chosen department', () => {
    expect(bulletinTargets([], [])).toBe(true);
    expect(bulletinTargets(['総務部'], ['総務部', '会計課'])).toBe(true);
    expect(bulletinTargets(['内務部', '会計課'], ['総務部', '会計課'])).toBe(true);
    expect(bulletinTargets(['内務部'], ['総務部', '会計課'])).toBe(false);
    expect(bulletinTargets(['内務部'], [])).toBe(false);
  });

  it('writes the audience, the period and the excerpt', () => {
    expect(bulletinAudienceLabel([])).toBe('全員');
    expect(bulletinAudienceLabel(['総務部', '会計課'])).toBe('総務部・会計課');
    expect(bulletinPeriodLabel(null, '2026-11-05')).toBe('11/5 まで');
    expect(bulletinPeriodLabel('2026-11-15', '2026-12-01')).toBe('11/15 から 12/1 まで');
    expect(bulletinPeriodLabel(null, null)).toBe('期限なし');
    expect(bulletinExcerpt('一行目\n\n二行目')).toBe('一行目 二行目');
    expect(bulletinExcerpt('あ'.repeat(200))).toHaveLength(91);
  });
});

describe('the board in the address bar', () => {
  it('reads and writes the list, an opened notice and the form', () => {
    const read = (query: string) => parseBoardQuery(new URLSearchParams(query));
    expect(read('')).toEqual({ postId: null, creating: false, news: false, newsId: null, candidates: false, fromId: null });
    expect(read('new=1')).toEqual({ postId: null, creating: true, news: false, newsId: null, candidates: false, fromId: null });
    const open = read('p=bb_0123456789abcdef&new=1');
    expect(open).toEqual({ postId: 'bb_0123456789abcdef', creating: false, news: false, newsId: null, candidates: false, fromId: null });
    expect(boardHash(open)).toBe('#/board?p=bb_0123456789abcdef');
    expect(boardHash(read('new=1'))).toBe('#/board?new=1');
    // Anything that is not a notice's ID is dropped, never sent to the server.
    expect(boardHash(read('p=../../etc'))).toBe('#/board');
  });
});

describe('the backup', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-bulletin-backup-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('copies bulletin.sqlite3 next to mail.sqlite3 and counts its notices, reads and history', () => {
    const data = path.join(dir, 'data');
    const out = path.join(dir, 'backups');
    new MailboxStore(path.join(data, 'mailbox')).close();
    const board = new BulletinStore(path.join(data, 'mailbox'));
    const at = '2026-11-11T01:00:00.000Z';
    const { row } = board.create({ title: '合成のお知らせ', body: '', important: false, departments: [], startsOn: null, endsOn: null }, 'u1', at, null);
    board.markRead([row.id], 'u2', at);
    board.withdraw(row.id, 1, 'u1', at);
    seedNewsDemo(new NewsStore(board.db, { now: at }), at); // News is in the same file
    board.close();

    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
      env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
      stdio: 'pipe',
    });
    const [folder] = readdirSync(out);
    const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown>; counts: Record<string, number> };
    expect(Object.keys(manifest.files)).toContain('mailbox/bulletin.sqlite3');
    expect(manifest.counts).toMatchObject({ 'bulletin.posts': 1, 'bulletin.reads': 2, 'bulletin.post_history': 2, 'bulletin.news_seen': 0 });
    expect(manifest.counts['bulletin.news']).toBeGreaterThan(0);
  }, 30_000);
});
