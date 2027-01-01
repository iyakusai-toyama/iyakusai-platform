import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BoardCandidates, type BoardSearchAnswer } from '../../src/server/bulletin/candidates.js';
import { BulletinStore } from '../../src/server/bulletin/store.js';
import type { BoardCandidateDraft } from '../../src/shared/board-candidates.js';
import { boardHash, parseBoardQuery } from '../../src/shared/bulletin.js';

// お知らせの候補: the searches a member asks for, what the Bot may hand in, and what becomes of a draft. Synthetic only.

const START = Date.parse('2026-12-28T03:00:00.000Z');
const MINUTE = 60_000;
const DEPARTMENTS = ['総務部', '会計課'];
const draft = (over: Partial<BoardCandidateDraft> & { replaces?: string | null } = {}) => ({
  title: '合成の会議は1月14日です',
  body: '合成の本文です。',
  important: false,
  departments: [],
  endsOn: '2027-01-14',
  reason: '全員に関わるため。',
  sources: [{ kind: 'discord' as const, label: '#全体連絡', author: '合成 太郎', at: '2026-12-27T00:00:00.000Z', excerpt: '元の文', url: 'https://discord.com/channels/1/2/3' }],
  replaces: null,
  ...over,
});

let dir: string;
let board: BulletinStore;
let candidates: BoardCandidates;
let now: number;
const answer = (over: Partial<BoardSearchAnswer> = {}): BoardSearchAnswer => ({ search: 1, outcome: 'done', items: [draft()], cursor: { mail: '2026-12-28T02:00:00.000Z' }, messages: 5, backlog: 0, reason: null, ...over });
/** A search from the button to the answer. */
function searched(items: BoardSearchAnswer['items'], over: Partial<BoardSearchAnswer> = {}): void {
  candidates.request('u-a');
  const order = candidates.next(DEPARTMENTS)!;
  expect(candidates.take(answer({ search: order.id, items, ...over }), DEPARTMENTS)).toBeNull();
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-board-candidates-'));
  board = new BulletinStore(dir);
  now = START;
  candidates = new BoardCandidates(board, () => new Date(now).toISOString());
});
afterEach(() => {
  board.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a search', () => {
  it('is given to the Bot once someone asks, and the next one starts where it ended', () => {
    expect(candidates.search().state).toBe('none');
    expect(candidates.next(DEPARTMENTS)).toBeNull();
    candidates.request('u-a');
    candidates.request('u-b');
    expect(candidates.search()).toMatchObject({ state: 'waiting', by: 'u-a' });
    expect(candidates.next(DEPARTMENTS)).toEqual({ id: 1, cursor: {}, departments: DEPARTMENTS, known: [] });
    candidates.request('u-b');
    expect(candidates.search()).toMatchObject({ state: 'running', by: 'u-a' });

    expect(candidates.take(answer({ backlog: 7 }), DEPARTMENTS)).toBeNull();
    expect(candidates.search()).toMatchObject({ state: 'done', messages: 5, found: 1, backlog: 7 });
    expect(candidates.next(DEPARTMENTS)).toBeNull();
    candidates.request('u-b');
    expect(candidates.next(DEPARTMENTS)).toMatchObject({ id: 2, cursor: { mail: '2026-12-28T02:00:00.000Z' }, known: [{ title: '合成の会議は1月14日です', state: '候補' }] });
  });

  it('can be asked for again when the Bot does not take it, and a late answer is refused', () => {
    candidates.request('u-a');
    now += 4 * MINUTE;
    expect(candidates.search().state).toBe('stalled');
    candidates.next(DEPARTMENTS);
    now += 21 * MINUTE;
    expect(candidates.search().state).toBe('stalled');
    candidates.request('u-b');
    expect(candidates.search()).toMatchObject({ state: 'waiting', by: 'u-b' });
    expect(candidates.take(answer(), DEPARTMENTS)).toContain('終わっています');
    expect(candidates.openTotal()).toBe(0);
  });

  it('is given again when the Bot comes back without an answer, three times at most', () => {
    candidates.request('u-a');
    for (let i = 0; i < 3; i++) expect(candidates.next(DEPARTMENTS)).toMatchObject({ id: 1 });
    expect(candidates.next(DEPARTMENTS)).toBeNull();
    expect(candidates.search()).toMatchObject({ state: 'failed', problem: 'Bot が抽出の途中で止まりました。' });
  });

  it('that failed says why and moves nothing', () => {
    searched([], { outcome: 'failed', cursor: { mail: '2027-01-01T00:00:00.000Z' }, reason: '合成の理由です。' });
    expect(candidates.search()).toMatchObject({ state: 'failed', problem: '合成の理由です。' });
    candidates.request('u-a');
    expect(candidates.next(DEPARTMENTS)!.cursor).toEqual({});
  });
});

describe('a draft', () => {
  it('is cut to what a notice may hold', () => {
    searched([
      draft({ title: `あ\u0000い\n${'う'.repeat(200)}`, body: `一行目\r\n二行目\u0007${'え'.repeat(5000)}`, departments: ['会計課', '知らない部'], endsOn: '2027-02-31' }),
      draft({ title: '期限が過ぎている', endsOn: '2026-12-01' }),
      draft({ title: '  ' }),
      draft({ title: '出典なし', sources: [] }),
    ]);
    const [first, second, ...rest] = candidates.list('open');
    expect(rest).toEqual([]);
    expect(first!.title.length).toBe(80);
    expect(first!.title.startsWith('あ い う')).toBe(true);
    expect(first!.body.startsWith('一行目\n二行目え')).toBe(true);
    expect(first!.body.length).toBe(4000);
    expect(first).toMatchObject({ departments: ['会計課'], endsOn: null });
    expect(second).toMatchObject({ title: '期限が過ぎている', endsOn: null });
  });

  it('takes the place of an older one still open, and of nothing else', () => {
    searched([draft(), draft({ title: '二つ目' })]);
    const [one, two] = candidates.list('open');
    candidates.decide(two!.id, 'dismissed', 'u-a');
    searched([draft({ title: '新しい一つ目', replaces: one!.id }), draft({ title: '新しい二つ目', replaces: two!.id })]);
    expect(candidates.list('open').map((c) => c.title)).toEqual(['新しい一つ目', '新しい二つ目']);
    expect(candidates.get(one!.id)!.state).toBe('replaced');
    expect(candidates.get(two!.id)!.state).toBe('dismissed');
  });

  it('is marked as not needed and brought back, but not once it is a notice', () => {
    searched([draft()]);
    const { id } = candidates.list('open')[0]!;
    expect(candidates.decide(id, 'dismissed', 'u-a')).toMatchObject({ state: 'dismissed', decidedBy: 'u-a' });
    expect(candidates.openTotal()).toBe(0);
    expect(candidates.decide(id, 'open', 'u-b')).toMatchObject({ state: 'open', decidedBy: null });
    candidates.posted(id, 'bb_0000000000000000', 'u-b');
    expect(candidates.decide(id, 'dismissed', 'u-a')).toMatchObject({ state: 'posted', decidedBy: 'u-b' });
    expect(candidates.decide('bc_ffffffffffffffff', 'open', 'u-a')).toBeNull();
  });

  it('leaves the open list after its day; one without a day stays until someone deals with it', () => {
    searched([draft({ endsOn: '2026-12-29' }), draft({ title: '期限なし', endsOn: null })]);
    now += 200 * 86_400_000;
    expect(candidates.list('open').map((c) => c.title)).toEqual(['期限なし']);
    expect(candidates.list('handled').map((c) => [c.title, candidates.status(c)])).toEqual([['合成の会議は1月14日です', 'expired']]);
  });

  it('is kept however many a search gives, or a draft is divided into, with all it is from', () => {
    const source = draft().sources[0]!;
    searched(Array.from({ length: 40 }, (_, i) => draft({ title: `合成の候補 ${i + 1}`, sources: Array.from({ length: 12 }, () => ({ ...source, excerpt: '元'.repeat(3000) })) })));
    const found = candidates.list('open');
    expect(found).toHaveLength(40);
    expect(candidates.search().found).toBe(40);
    expect(found[39]!.sources).toHaveLength(12);
    expect(found[39]!.sources[11]!.excerpt).toHaveLength(3000);
    candidates.giveBack(found[0]!.id, '分けて', 'u-a');
    const { id } = candidates.nextReturn(DEPARTMENTS)!;
    candidates.takeReturn({ revise: id, outcome: 'done', items: Array.from({ length: 20 }, (_, i) => draft({ title: `分けた件 ${i + 1}` })), note: '説'.repeat(1000), reason: null }, DEPARTMENTS);
    expect(candidates.openTotal()).toBe(59);
    expect(candidates.returned(found[0]!.id)!.note).toHaveLength(1000);
  });

  it('is told to the Bot by its title, and a notice only when it is for everyone', () => {
    searched([draft(), draft({ title: '不要なもの' })]);
    candidates.decide(candidates.list('open')[1]!.id, 'dismissed', 'u-a');
    const notice = { body: '', important: false, startsOn: null, endsOn: null };
    board.create({ ...notice, title: '全員へのお知らせ', departments: [] }, 'u-a', new Date(now).toISOString(), null);
    board.create({ ...notice, title: '会計課だけのお知らせ', departments: ['会計課'] }, 'u-a', new Date(now).toISOString(), null);
    candidates.request('u-a');
    expect(candidates.next(DEPARTMENTS)!.known).toEqual([
      { id: candidates.list('open')[0]!.id, title: '合成の会議は1月14日です', state: '候補' },
      { id: null, title: '不要なもの', state: '不要とした候補' },
      { id: null, title: '全員へのお知らせ', state: '掲載中' },
    ]);
  });

  it('stays where it is when it is corrected, with what it was before', () => {
    searched([draft(), draft({ title: '二つ目' })]);
    const [one, two] = candidates.list('open');
    expect(candidates.returned(one!.id)).toBeNull();
    expect(candidates.giveBack(one!.id, ' 場所も\r\n入れて ', 'u-a')).toMatchObject({ id: one!.id });
    expect(candidates.returned(one!.id)).toMatchObject({ state: 'waiting', comment: '場所も\n入れて', by: 'u-a', note: null, before: null });
    // Pressed twice it is the same one; another comment waits for this one to end.
    expect(candidates.giveBack(one!.id, '場所も\n入れて', 'u-a')).toMatchObject({ id: one!.id });
    expect(candidates.giveBack(one!.id, '短くして', 'u-b')).toBe('pending');

    expect(candidates.nextReturn(DEPARTMENTS)).toEqual({ id: 1, comment: '場所も\n入れて', by: 'u-a', earlier: [], earlierNotes: [], departments: DEPARTMENTS, draft: { ...draft(), replaces: undefined } });
    expect(candidates.returned(one!.id)!.state).toBe('running');
    now += MINUTE;
    const corrected = draft({ title: '合成の会議は集会室です', departments: ['会計課'] });
    expect(candidates.takeReturn({ revise: 1, outcome: 'done', items: [corrected, draft({ title: '分けた件' })], note: '場所を入れました。', reason: null }, DEPARTMENTS)).toBeNull();
    expect(candidates.list('open').map((c) => c.title)).toEqual(['合成の会議は集会室です', '分けた件', '二つ目']);
    expect(candidates.get(one!.id)).toMatchObject({ foundAt: one!.foundAt, departments: ['会計課'] });
    expect(candidates.returned(one!.id)).toMatchObject({ state: 'done', note: '場所を入れました。', before: { title: '合成の会議は1月14日です', departments: [] } });
    expect(candidates.returned(two!.id)).toBeNull();
    expect(candidates.takeReturn({ revise: 1, outcome: 'done', items: [corrected], note: null, reason: null }, DEPARTMENTS)).toContain('終わっています');

    // The next one is told of the comment before it. Nothing changed: there is no draft from before to show.
    candidates.giveBack(one!.id, '電話番号も入れて', 'u-b');
    expect(candidates.nextReturn(DEPARTMENTS)).toMatchObject({ id: 2, earlier: ['場所も\n入れて'], earlierNotes: ['場所を入れました。'] });
    candidates.takeReturn({ revise: 2, outcome: 'done', items: [], note: '電話番号は載せられません。', reason: null }, DEPARTMENTS);
    expect(candidates.returned(one!.id)).toMatchObject({ state: 'done', by: 'u-b', note: '電話番号は載せられません。', before: null });
    expect(candidates.get(one!.id)!.title).toBe('合成の会議は集会室です');
  });

  it('is not corrected once it was dealt with, and says why it could not be', () => {
    searched([draft(), draft({ title: '二つ目' }), draft({ title: '三つ目' })]);
    const [one, two, three] = candidates.list('open').map((c) => c.id) as [string, string, string];
    for (const id of [one, two, three]) candidates.giveBack(id, '直して', 'u-a');
    candidates.decide(one, 'dismissed', 'u-a');
    expect(candidates.giveBack(one, '直して', 'u-a')).toBe('not_open');
    expect(candidates.giveBack('bc_ffffffffffffffff', '直して', 'u-a')).toBeNull();
    // The first was dealt with before the Bot took it, the second while the Bot was at it.
    expect(candidates.nextReturn(DEPARTMENTS)).toMatchObject({ id: 2 });
    candidates.posted(two, 'bb_0000000000000000', 'u-b');
    expect(candidates.takeReturn({ revise: 2, outcome: 'done', items: [draft({ title: '直した件名' })], note: null, reason: null }, DEPARTMENTS)).toBeNull();
    expect(candidates.get(two)!.title).toBe('二つ目');
    for (const id of [one, two]) expect(candidates.returned(id)).toMatchObject({ state: 'failed', problem: '書き直す前に、この候補が処理済みになりました。' });
    // Given three times without an answer, it ends; and it can be given back again.
    for (let i = 0; i < 3; i++) expect(candidates.nextReturn(DEPARTMENTS)).toMatchObject({ id: 3 });
    expect(candidates.nextReturn(DEPARTMENTS)).toBeNull();
    expect(candidates.returned(three)).toMatchObject({ state: 'failed', problem: 'Bot が書き直しの途中で止まりました。' });
    candidates.giveBack(three, '直して', 'u-a');
    candidates.nextReturn(DEPARTMENTS);
    candidates.takeReturn({ revise: 4, outcome: 'failed', items: [], note: null, reason: '合成の理由です。' }, DEPARTMENTS);
    expect(candidates.returned(three)).toMatchObject({ state: 'failed', problem: '合成の理由です。' });
  });

  it('waits its turn while the Bot is at something else, and is told of when the Bot does not come', () => {
    searched([draft(), draft({ title: '二つ目' })]);
    const [one, two] = candidates.list('open').map((c) => c.id) as [string, string];
    candidates.request('u-a');
    candidates.next(DEPARTMENTS);
    candidates.giveBack(one, '直して', 'u-a');
    candidates.giveBack(two, '直して', 'u-a');
    now += 10 * MINUTE;
    expect(candidates.returned(one)!.state).toBe('waiting');
    candidates.take(answer({ search: 2, items: [] }), DEPARTMENTS);
    now += 2 * MINUTE;
    expect(candidates.returned(two)!.state).toBe('waiting');
    now += 2 * MINUTE;
    expect(candidates.returned(two)!.state).toBe('stalled');
    // Given back again, the one that was stuck is over.
    candidates.giveBack(two, 'もう一度', 'u-b');
    expect(candidates.returned(two)).toMatchObject({ state: 'waiting', comment: 'もう一度' });
    expect([candidates.nextReturn(DEPARTMENTS)!.comment, candidates.nextReturn(DEPARTMENTS)!.comment]).toEqual(['直して', '直して']);
  });

  it('has an address, and so has the form filled in from it', () => {
    const at = (hash: string) => {
      const [route, query = ''] = hash.slice(2).split('?');
      return boardHash(parseBoardQuery(new URLSearchParams(query), route!.split('/')[1]));
    };
    for (const hash of ['#/board', '#/board?new=1', '#/board/candidates', '#/board?new=1&from=bc_0123456789abcdef', '#/board/news']) expect(at(hash)).toBe(hash);
    expect(at('#/board?new=1&from=bb_0123456789abcdef')).toBe('#/board?new=1');
    expect(at('#/board?from=bc_0123456789abcdef')).toBe('#/board');
  });
});
