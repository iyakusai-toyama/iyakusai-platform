import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppUpdateFile, AppUpdateStatus } from '../../src/shared/app-update.js';
import { matchesUpdateSearch, updateSearchWords } from '../../src/shared/update-log.js';
import { APP_UPDATE_FILES, AppUpdateService } from '../../src/server/ops/app-update.js';
import { parseUpdateLog, UPDATE_LOG_FILE, UPDATE_RUNS_FILE, UpdateLogService } from '../../src/server/ops/update-log.js';
import { demoUpdateLogSeed } from '../../src/server/ops/update-log-seed.js';

// ログ › システムの更新 (2026-12-12): the record the host's tool places is read strictly and again when it changes; the
// button's runs are recorded once by the app, with the changes the request brought. Synthetic versions and names only.

const REQ = '0123456789abcdef0123456789abcdef';
const REQ2 = 'fedcba9876543210fedcba9876543210';
const CURRENT = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);

let dir: string;
let now: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-update-log-'));
  now = '2026-12-12T03:00:00.000Z';
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const record = (entries: unknown[], extra: Record<string, unknown> = {}) => ({ version: 1, entries, ...extra });
const put = (value: unknown) => writeFileSync(path.join(dir, UPDATE_LOG_FILE), typeof value === 'string' ? value : JSON.stringify(value));
const entry = (id: string, at: string, more: Record<string, unknown> = {}) => ({ id, at, target: 'app', title: `合成の変更 ${id}`, ...more });

function status(more: Partial<AppUpdateStatus> = {}): AppUpdateFile<AppUpdateStatus> {
  return {
    state: 'ok',
    value: {
      requestId: REQ,
      phase: 'done',
      message: '更新しました。',
      from: { tag: 'app-1', commit: CURRENT },
      to: { tag: 'app-2', commit: MAIN },
      requestedBy: { userId: 'iy-1', name: '合成 委員長' },
      startedAt: '2026-12-12T01:00:00.000Z',
      updatedAt: '2026-12-12T01:01:00.000Z',
      finishedAt: '2026-12-12T01:01:00.000Z',
      ...more,
    },
  };
}

const service = (statusFn: (() => AppUpdateFile<AppUpdateStatus>) | null = null) => new UpdateLogService({ dir, clock: () => now, status: statusFn });

describe('update-log.json (the record the host places)', () => {
  it('reads a well-formed record, newest first, with the defaults filled in', () => {
    put(record([entry('a-1', '2026-11-01T10:00:00+09:00'), entry('a-2', '2026-12-01T10:00:00+09:00', { target: 'bot', precision: 'approx', result: 'rollback', prs: [{ number: 12, title: '合成 PR' }] })], { updatedAt: '2026-12-12T09:00:00+09:00' }));
    const view = service().view();
    expect(view.record).toEqual({ state: 'ok', reason: null, count: 2, updatedAt: '2026-12-12T09:00:00+09:00' });
    expect(view.items.map((i) => i.id)).toEqual(['a-2', 'a-1']);
    expect(view.items[1]).toMatchObject({ precision: 'minute', result: 'done', how: 'manual', by: null, prs: [], source: 'record', otherCommits: 0 });
    expect(view.items[0]).toMatchObject({ target: 'bot', precision: 'approx', result: 'rollback', prs: [{ number: 12, title: '合成 PR' }] });
    expect(view.buttonRecorded).toBe(false);
  });

  it('says missing until the host places it, and reads it again when it changes (no restart)', () => {
    const s = service();
    expect(s.view().record).toMatchObject({ state: 'missing', count: 0 });
    put(record([entry('a-1', '2026-11-01T10:00:00+09:00')]));
    expect(s.view().items).toHaveLength(1);
    put(record([entry('a-1', '2026-11-01T10:00:00+09:00'), entry('a-2', '2026-11-02T10:00:00+09:00')]));
    // Another size, so read again even within the same millisecond.
    expect(s.view().items).toHaveLength(2);
  });

  it('refuses a file of another shape whole, with the first problem in words', () => {
    const cases: [unknown, RegExp][] = [
      ['{', /JSON として読めません/],
      [{ version: 2, entries: [] }, /version/],
      [record([entry('Bad Id', '2026-11-01T10:00:00+09:00')]), /entries\[0\]\.id/],
      [record([entry('a-1', '2026-11-01 10:00')]), /entries\[0\]\.at/],
      [record([entry('a-1', '2026-11-01T10:00:00+09:00', { target: 'mail' })]), /entries\[0\]\.target/],
      [record([entry('a-1', '2026-11-01T10:00:00+09:00', { title: '改行\nあり' })]), /改行/],
      [record([entry('a-1', '2026-11-01T10:00:00+09:00', { secret: 'x' })]), /entries\[0\]/],
      [record([entry('a-1', '2026-11-01T10:00:00+09:00'), entry('a-1', '2026-11-02T10:00:00+09:00')]), /同じ id/],
    ];
    for (const [raw, reason] of cases) {
      const parsed = parseUpdateLog(typeof raw === 'string' ? raw : JSON.stringify(raw));
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.reason).toMatch(reason);
    }
    put('{');
    const view = service().view();
    expect(view.record).toMatchObject({ state: 'unreadable', count: 0 });
    expect(view.record.reason).toMatch(/JSON/);
    expect(view.items).toEqual([]);
  });

  it('the demo seed is a well-formed record', () => {
    const parsed = parseUpdateLog(JSON.stringify(demoUpdateLogSeed(new Date('2026-12-12T00:00:00Z'))));
    expect(parsed.ok).toBe(true);
  });
});

describe('the button’s runs (update-runs.json, recorded by the app)', () => {
  it('a finished run is added once, with the changes its request brought', () => {
    const s = service(() => status());
    s.rememberRequest({ id: REQ, commit: MAIN, changes: [{ commit: 'c'.repeat(40), pr: 230, title: '合成の変更 1' }, { commit: 'd'.repeat(40), pr: null, title: '合成の変更 2' }] });
    const view = s.view();
    expect(view.buttonRecorded).toBe(true);
    expect(view.items).toEqual([
      expect.objectContaining({ id: `run:${REQ}`, target: 'app', title: 'アプリを更新しました', from: 'aaaaaaa', to: 'bbbbbbb', prs: [{ number: 230, title: '合成の変更 1' }], otherCommits: 1, how: 'button', by: '合成 委員長', result: 'done', source: 'button', detail: null }),
    ]);
    s.view();
    s.observe(status());
    const stored = JSON.parse(readFileSync(path.join(dir, UPDATE_RUNS_FILE), 'utf8'));
    expect(stored.runs).toHaveLength(1);
    expect(stored.pending).toEqual([]);
  });

  it('a run whose request this app did not write says its changes are not recorded; a failed run shows the reason', () => {
    const s = service();
    s.observe(status());
    s.observe(status({ requestId: REQ2, phase: 'failed', message: '入れ替えのあとの確かめで外れたため、前の版に戻しました。', to: null, finishedAt: '2026-12-12T02:00:00.000Z' }));
    const [failed, done] = s.view().items;
    expect(failed).toMatchObject({ result: 'failed', title: 'アプリの更新に失敗しました', detail: '入れ替えのあとの確かめで外れたため、前の版に戻しました。', to: null });
    expect(done).toMatchObject({ result: 'done', prs: [], detail: expect.stringMatching(/記録されていません/) });
  });

  it('runs not finished, refused or without an id are not recorded', () => {
    const s = service();
    for (const phase of ['accepted', 'waiting', 'building', 'deploying', 'refused'] as const) s.observe(status({ phase }));
    s.observe(status({ requestId: null, phase: 'done' }));
    s.observe({ state: 'missing' });
    s.observe({ state: 'unreadable', reason: 'x' });
    expect(s.view().items).toEqual([]);
  });

  it('a record about the same request hides the run (not shown twice)', () => {
    put(record([entry('app-run', '2026-12-12T10:01:00+09:00', { how: 'button', requestId: REQ, title: '会計の見直し' })]));
    const s = service(() => status());
    expect(s.view().items.map((i) => i.id)).toEqual(['app-run']);
  });

  it('a request’s changes are dropped after 30 days unless its run comes', () => {
    const s = service();
    s.rememberRequest({ id: REQ, commit: MAIN, changes: [] });
    now = '2027-01-20T03:00:00.000Z';
    s.rememberRequest({ id: REQ2, commit: MAIN, changes: [] });
    const stored = JSON.parse(readFileSync(path.join(dir, UPDATE_RUNS_FILE), 'utf8'));
    expect(stored.pending.map((p: { requestId: string }) => p.requestId)).toEqual([REQ2]);
  });

  it('an unreadable update-runs.json is left as it is and said on the screen', () => {
    writeFileSync(path.join(dir, UPDATE_RUNS_FILE), 'not json');
    const s = service(() => status());
    const view = s.view();
    expect(view.buttonProblem).toMatch(/update-runs\.json/);
    expect(readFileSync(path.join(dir, UPDATE_RUNS_FILE), 'utf8')).toBe('not json');
  });

  it('システムの更新 hands over the changes of the request it writes, and the status the screen reads', () => {
    const updates = path.join(dir, 'updates');
    mkdirSync(updates);
    const t = Date.parse('2026-12-12T03:00:00.000Z');
    writeFileSync(
      path.join(updates, APP_UPDATE_FILES.available),
      JSON.stringify({
        version: 1,
        checkedAt: new Date(t - 600_000).toISOString(),
        current: { tag: 'app-1', commit: CURRENT },
        main: { commit: MAIN, committedAt: new Date(t - 7_200_000).toISOString(), ci: 'success' },
        updatable: true,
        reason: '',
        changes: [{ commit: 'c'.repeat(40), pr: 231, title: '合成の変更' }],
        rentalChanged: false,
        swChanged: false,
      }),
    );
    let log: UpdateLogService | null = null;
    const app = new AppUpdateService({ dir: updates, now: () => t, onRequested: (r) => log?.rememberRequest(r), onStatus: (st) => log?.observe(st) });
    log = new UpdateLogService({ dir, clock: () => now, status: () => app.status() });
    const answer = app.request(MAIN, { userId: 'iy-1', name: '合成 委員長' });
    const id = answer.request.state === 'ok' ? answer.request.value.id : '';
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    // The host takes the request and finishes the run.
    rmSync(path.join(updates, APP_UPDATE_FILES.request));
    const finished = status({ requestId: id });
    if (finished.state !== 'ok') throw new Error('unreachable');
    writeFileSync(path.join(updates, APP_UPDATE_FILES.status), JSON.stringify({ version: 1, ...finished.value }));
    app.view(); // the settings screen reads the status
    const stored = JSON.parse(readFileSync(path.join(dir, UPDATE_RUNS_FILE), 'utf8'));
    expect(stored.runs).toEqual([expect.objectContaining({ requestId: id, changes: [{ commit: 'c'.repeat(40), pr: 231, title: '合成の変更' }] })]);
    expect(log.view().items[0]).toMatchObject({ prs: [{ number: 231, title: '合成の変更' }] });
  });
});

describe('search', () => {
  it('every word must be in the title, a PR’s number or title, or the versions (NFKC, any case)', () => {
    put(record([entry('a-1', '2026-11-01T10:00:00+09:00', { title: '公式ＬＩＮＥ の画面', from: 'abc1234', prs: [{ number: 238, title: 'Update screen' }] })]));
    const [item] = service().view().items;
    expect(matchesUpdateSearch(item!, updateSearchWords('公式line'))).toBe(true);
    expect(matchesUpdateSearch(item!, updateSearchWords('#238 update'))).toBe(true);
    expect(matchesUpdateSearch(item!, updateSearchWords('ABC1234 アプリ'))).toBe(true);
    expect(matchesUpdateSearch(item!, updateSearchWords('公式line Bot'))).toBe(false);
    expect(matchesUpdateSearch(item!, updateSearchWords('  '))).toBe(true);
  });
});

it('a file placed with the same size and an older time is still read again (the time is part of the key)', () => {
  put(record([entry('a-1', '2026-11-01T10:00:00+09:00')]));
  const s = service();
  expect(s.view().items[0]!.id).toBe('a-1');
  put(record([entry('b-1', '2026-11-01T10:00:00+09:00')]));
  utimesSync(path.join(dir, UPDATE_LOG_FILE), new Date('2020-01-01'), new Date('2020-01-01'));
  expect(s.view().items[0]!.id).toBe('b-1');
});
