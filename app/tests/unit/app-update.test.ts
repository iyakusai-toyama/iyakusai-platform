import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_UPDATE_LIMITS } from '../../src/shared/app-update.js';
import { APP_UPDATE_FILES, AppUpdateService, appUpdateNotices, readContractFile, parseAvailable, parseRequest, parseStatus, removeInFolder, writeInFolder } from '../../src/server/ops/app-update.js';
import { DomainError } from '../../src/server/domain/types.js';

// 設定 › システムの更新 (2026-12-11): the files of the contract app-update v1 read strictly (a file of another shape is
// 分からない, never fine), every condition checked before request.json is written, the request's shape and mode, the
// folder never created, and the notice of a finished run given once. Synthetic commits, names and times only.

const NOW = Date.parse('2026-12-11T03:00:00.000Z');
const HOUR = 3_600_000;
const CURRENT = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const REQUEST_ID = '0123456789abcdef0123456789abcdef';

let root: string;
let dir: string;
let clock: number;

const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function available(changes: Record<string, unknown> = {}) {
  return {
    version: 1,
    checkedAt: iso(-10 * 60_000),
    current: { tag: 'app-20261210', commit: CURRENT },
    main: { commit: MAIN, committedAt: iso(-2 * HOUR), ci: 'success' },
    updatable: true,
    reason: '',
    changes: [
      { commit: 'c'.repeat(40), pr: 230, title: '合成の変更 その 1' },
      { commit: 'd'.repeat(40), pr: null, title: '合成の変更 その 2' },
    ],
    rentalChanged: false,
    swChanged: false,
    ...changes,
  };
}

function status(changes: Record<string, unknown> = {}) {
  return {
    version: 1,
    requestId: REQUEST_ID,
    phase: 'done',
    message: '更新しました。',
    from: { tag: 'app-20261210', commit: CURRENT },
    to: { tag: 'app-20261211', commit: MAIN },
    requestedBy: { userId: 'iy-00000001', name: '合成 委員長' },
    startedAt: iso(-HOUR),
    updatedAt: iso(-50 * 60_000),
    finishedAt: iso(-50 * 60_000),
    ...changes,
  };
}

const put = (name: keyof typeof APP_UPDATE_FILES, value: unknown) => writeFileSync(path.join(dir, APP_UPDATE_FILES[name]), typeof value === 'string' ? value : JSON.stringify(value));
const service = () => new AppUpdateService({ dir, now: () => clock });
const by = { userId: 'iy-00000001', name: '合成 委員長' };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'iyakusai-app-update-'));
  dir = path.join(root, 'updates');
  mkdirSync(dir, { mode: 0o700 });
  clock = NOW;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('reading the files', () => {
  it('reads files of the contract', () => {
    put('available', available());
    put('status', status());
    const s = service().view();
    expect(s.installed).toBe(true);
    expect(s.available).toMatchObject({ state: 'ok', value: { current: { commit: CURRENT }, main: { commit: MAIN, ci: 'success' }, updatable: true } });
    expect(s.status).toMatchObject({ state: 'ok', value: { phase: 'done', requestId: REQUEST_ID } });
    expect(s.request).toEqual({ state: 'missing' });
  });

  it('says why a file of another shape cannot be read, and never takes it as fine', () => {
    const file = path.join(dir, 'x.json');
    const read = (value: unknown) => {
      writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
      return readContractFile(file, parseAvailable);
    };
    expect(read('{')).toEqual({ state: 'unreadable', reason: 'JSON として読めません。' });
    expect(read(available({ version: 2 })).state).toBe('unreadable');
    expect(read(available({ main: { commit: MAIN.toUpperCase(), committedAt: iso(0), ci: 'success' } })).state).toBe('unreadable');
    expect(read(available({ main: { commit: MAIN, committedAt: iso(0), ci: 'passed' } })).state).toBe('unreadable');
    expect(read(available({ rentalChanged: undefined })).state).toBe('unreadable');
    expect(read(available({ updatable: 'yes' })).state).toBe('unreadable');
    expect(read(available({ changes: {} })).state).toBe('unreadable');
    expect(read(available({ changes: [{ commit: MAIN, pr: 0, title: 'x' }] })).state).toBe('unreadable');
    expect(read(available({ checkedAt: 'きのう' })).state).toBe('unreadable');
    writeFileSync(file, ' '.repeat(300 * 1024));
    expect(readContractFile(file, parseAvailable)).toEqual({ state: 'unreadable', reason: 'ファイルが大きすぎます。' });
    expect(readContractFile(path.join(dir, 'none.json'), parseAvailable)).toEqual({ state: 'missing' });

    const st = (value: unknown) => {
      writeFileSync(file, JSON.stringify(value));
      return readContractFile(file, parseStatus);
    };
    expect(st(status({ phase: 'paused' })).state).toBe('unreadable');
    expect(st(status({ requestId: 'r-1' })).state).toBe('unreadable');
    expect(st(status({ from: null })).state).toBe('unreadable');
    expect(st(status({ to: null, finishedAt: null })).state).toBe('ok');
    // What the host could not read it writes as empty strings, and a request without a readable id as null (refused only).
    expect(st(status({ phase: 'refused', requestId: null, from: { tag: '', commit: '' }, to: null, requestedBy: { userId: '', name: '' } }))).toMatchObject({ state: 'ok', value: { requestId: null, from: { commit: '' } } });
    expect(st(status({ phase: 'failed', requestId: null })).state).toBe('unreadable');
    expect(st(status({ from: { tag: '', commit: 'abc' } })).state).toBe('unreadable');
    writeFileSync(file, JSON.stringify({ version: 1, id: REQUEST_ID, kind: 'update', commit: MAIN, requestedAt: iso(0), requestedBy: { userId: '', name: 'x' } }));
    expect(readContractFile(file, parseRequest).state).toBe('unreadable');
    // available.json's version running may be unknown to the host too.
    expect(read(available({ current: { tag: '', commit: '' } })).state).toBe('ok');
  });

  it('reads whether the host takes requests by one rename (cancellable, §14): absent (a host from before) is no', () => {
    expect(parseAvailable(available()).cancellable).toBe(false);
    expect(parseAvailable(available({ cancellable: true })).cancellable).toBe(true);
    expect(parseAvailable(available({ cancellable: false })).cancellable).toBe(false);
    // Keys this app does not know (a later host's) are ignored.
    expect(parseAvailable(available({ cancellable: true, rollback: { possible: false } })).cancellable).toBe(true);
    for (const cancellable of ['yes', 1, null]) {
      put('available', available({ cancellable }));
      expect(service().view().available, JSON.stringify(cancellable)).toMatchObject({ state: 'unreadable' });
    }
  });
});

describe('the conditions', () => {
  it('says the feature is not set up when the folder is missing, and never creates it', () => {
    rmSync(dir, { recursive: true });
    const s = service().view();
    expect(s).toMatchObject({ installed: false, canRequest: false });
    expect(s.blocked).toContain('まだ置かれていません');
    expect(() => service().request(MAIN, by)).toThrow(DomainError);
    expect(() => writeInFolder(dir, 'request.json', '{}')).toThrow();
    expect(existsSync(dir)).toBe(false);
  });

  it('allows a request when main is updatable, its CI passed and nothing is going on (no status.json yet)', () => {
    put('available', available());
    expect(service().view()).toMatchObject({ canRequest: true, blocked: null, stale: false });
  });

  it('refuses while a request waits, a run goes on, or a file cannot be read', () => {
    put('available', available());
    const blocked = () => service().view().blocked;

    put('request', { version: 1, id: REQUEST_ID, kind: 'update', commit: MAIN, requestedAt: iso(0), requestedBy: by });
    expect(blocked()).toContain('まだ受け付けていません');
    put('request', 'broken');
    expect(blocked()).toContain('request.json');
    unlinkSync(path.join(dir, APP_UPDATE_FILES.request));

    for (const phase of ['accepted', 'waiting', 'building', 'deploying']) {
      put('status', status({ phase, finishedAt: null }));
      expect(blocked()).toContain('更新が進んでいます');
    }
    put('status', status({ phase: 'unknown-phase' }));
    expect(blocked()).toContain('status.json');
    for (const phase of ['done', 'failed', 'refused']) {
      put('status', status({ phase }));
      expect(blocked()).toBeNull();
    }
  });

  it('refuses when main cannot be taken: missing or broken list, not updatable, CI not passed, check too old', () => {
    const blocked = () => service().view().blocked;
    expect(blocked()).toContain('まだ確かめていません');
    put('available', '[]');
    expect(blocked()).toContain('available.json');
    put('available', available({ updatable: false, reason: '合成の理由：main の CI が終わっていません。' }));
    expect(blocked()).toBe('合成の理由：main の CI が終わっていません。');
    put('available', available({ main: { commit: MAIN, committedAt: iso(0), ci: 'pending' } }));
    expect(blocked()).toContain('CI が成功していません');
    put('available', available({ checkedAt: iso(-4 * HOUR) }));
    expect(service().view()).toMatchObject({ canRequest: true, stale: true });
    put('available', available({ checkedAt: iso(-25 * HOUR) }));
    expect(blocked()).toContain('24 時間以上止まっています');
  });
});

describe('the request', () => {
  it('writes request.json as the contract says, 0600, with no temporary file left', () => {
    put('available', available());
    const s = service();
    const view = s.request(MAIN, by);
    const file = path.join(dir, APP_UPDATE_FILES.request);
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(written).sort()).toEqual(['commit', 'id', 'kind', 'requestedAt', 'requestedBy', 'version']);
    expect(written).toMatchObject({ version: 1, kind: 'update', commit: MAIN, requestedAt: iso(0), requestedBy: by });
    expect(written.id).toMatch(/^[0-9a-f]{32}$/);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(['available.json', 'request.json']);
    expect(view).toMatchObject({ canRequest: false, request: { state: 'ok', value: { id: written.id } } });
  });

  it('writes nothing when a condition does not hold or main moved', () => {
    put('available', available());
    expect(() => service().request('e'.repeat(40), by)).toThrow('main の先頭が変わりました');
    put('available', available({ updatable: false, reason: '合成の理由' }));
    expect(() => service().request(MAIN, by)).toThrow('合成の理由');
    expect(existsSync(path.join(dir, APP_UPDATE_FILES.request))).toBe(false);
  });

  it('writes once: a second press finds the request, then the host taking it, then the gap', () => {
    put('available', available());
    const s = service();
    s.request(MAIN, by);
    const id = (JSON.parse(readFileSync(path.join(dir, APP_UPDATE_FILES.request), 'utf8')) as { id: string }).id;
    expect(() => s.request(MAIN, by)).toThrow('まだ受け付けていません');
    // The host took request.json and has not written its state yet.
    unlinkSync(path.join(dir, APP_UPDATE_FILES.request));
    clock += 30_000;
    expect(() => s.request(MAIN, by)).toThrow('受け付けるのを待っています');
    // The host refused a request it could not read, after this one: that answers it (the gap of a minute still holds).
    put('status', status({ requestId: null, phase: 'refused', updatedAt: iso(20_000), finishedAt: iso(20_000) }));
    expect(() => s.request(MAIN, by)).toThrow('1 分に 1 回');
    // The host finished that request quickly: the gap of a minute still holds.
    put('status', status({ requestId: id, phase: 'refused', message: '合成：同じ版です。' }));
    expect(() => s.request(MAIN, by)).toThrow('1 分に 1 回');
    clock += APP_UPDATE_LIMITS.requestGapMs;
    expect(s.view().canRequest).toBe(true);
  });
});

describe('今すぐ確かめる (refresh.json, §13)', () => {
  it('reads whether the host takes it: absent (a host from before) is no, another shape is unreadable', () => {
    expect(parseAvailable(available()).refreshRequests).toBe(false);
    expect(parseAvailable(available({ refreshRequests: true })).refreshRequests).toBe(true);
    put('available', available({ refreshRequests: 'yes' }));
    expect(service().view().available).toMatchObject({ state: 'unreadable' });
  });

  it('writes refresh.json as the contract says, 0600, without the password, and nothing else', () => {
    put('available', available({ refreshRequests: true }));
    const s = service();
    expect(s.view()).toMatchObject({ canRefresh: true, refreshBlocked: null, refreshPending: false });
    const view = s.refresh(by);
    const file = path.join(dir, APP_UPDATE_FILES.refresh);
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(written).toEqual({ version: 1, requestedAt: iso(0), requestedBy: by });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(['available.json', 'refresh.json']);
    // The update's own button is as it was: a check asked for changes nothing of it.
    expect(view).toMatchObject({ refreshPending: true, canRefresh: false, canRequest: true });
    expect(view.refreshBlocked).toContain('まだ受け取っていません');
  });

  it('is not asked when the host does not take it, while one waits or a run goes on, or within a minute of its last check', () => {
    const blocked = (s: AppUpdateService) => s.view().refreshBlocked ?? '';
    rmSync(dir, { recursive: true });
    expect(blocked(service())).toContain('まだ置かれていません');
    expect(() => service().refresh(by)).toThrow(DomainError);
    mkdirSync(dir, { mode: 0o700 });
    expect(blocked(service())).toContain('一覧がまだ無いか読めない');
    put('available', available());
    expect(blocked(service())).toContain('まだ対応していません');
    put('available', available({ refreshRequests: true }));
    put('status', status({ phase: 'building', finishedAt: null }));
    expect(blocked(service())).toContain('更新の依頼が進んでいます');
    unlinkSync(path.join(dir, APP_UPDATE_FILES.status));
    put('available', available({ refreshRequests: true, checkedAt: iso(-30_000) }));
    expect(blocked(service())).toContain('今確かめたばかり');
    put('available', available({ refreshRequests: true }));
    const s = service();
    s.refresh(by);
    // One waits: a second one is not written beside it. Once the host took it (and could not check, so its list is as it
    // was), it may be asked again at once.
    expect(() => s.refresh(by)).toThrow('まだ受け取っていません');
    unlinkSync(path.join(dir, APP_UPDATE_FILES.refresh));
    clock += 1000;
    expect(s.view().canRefresh).toBe(true);
    s.refresh(by);
    expect(existsSync(path.join(dir, APP_UPDATE_FILES.refresh))).toBe(true);
    unlinkSync(path.join(dir, APP_UPDATE_FILES.refresh));
    // The minute after a check is the host's.
    put('available', available({ refreshRequests: true, checkedAt: new Date(clock).toISOString() }));
    clock += APP_UPDATE_LIMITS.refreshGapMs - 1000;
    expect(blocked(s)).toContain('今確かめたばかり');
    clock += 1000;
    expect(s.view().canRefresh).toBe(true);
  });
});

describe('取り消し: withdrawing a request the host has not taken (§14)', () => {
  const v2 = (changes: Record<string, unknown> = {}) => available({ refreshRequests: true, cancellable: true, ...changes });
  const requestPath = () => path.join(dir, APP_UPDATE_FILES.request);
  const waiting = () => (JSON.parse(readFileSync(requestPath(), 'utf8')) as { id: string }).id;

  it('removes request.json, and the press it answered no longer holds the button', () => {
    put('available', v2());
    const s = service();
    s.request(MAIN, by);
    const id = waiting();
    expect(s.view()).toMatchObject({ canRequest: false, canCancel: true, cancelBlocked: null });
    const view = s.cancel(id);
    expect(existsSync(requestPath())).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(['available.json']);
    // Neither the gap of a minute nor the wait for the host holds the button: the request is gone.
    expect(view).toMatchObject({ request: { state: 'missing' }, canRequest: true, canCancel: false, cancelBlocked: null });
    expect(() => s.cancel(id)).toThrow('取り消す依頼がありません');
    // Another screen that follows this request is told it was withdrawn, for as long as a screen follows one.
    expect(view.withdrawnId).toBe(id);
    clock += APP_UPDATE_LIMITS.withdrawnShownMs - 1;
    expect(s.view().withdrawnId).toBe(id);
    clock += 1;
    expect(s.view().withdrawnId).toBeNull();
  });

  it('withdraws a request this process did not write (another press, or one from before a restart)', () => {
    put('available', v2({ checkedAt: iso(-30 * HOUR) }));
    put('request', { version: 1, id: REQUEST_ID, kind: 'update', commit: MAIN, requestedAt: iso(-40 * 60_000), requestedBy: by });
    // A stopped host leaves both the request and an old list: the withdrawal does not depend on how old the list is.
    expect(service().view()).toMatchObject({ canRequest: false, canCancel: true });
    service().cancel(REQUEST_ID);
    expect(existsSync(requestPath())).toBe(false);
  });

  it('is neither offered nor done with a tool from before it (with or without 今すぐ確かめる), or when the host cannot be read', () => {
    put('request', { version: 1, id: REQUEST_ID, kind: 'update', commit: MAIN, requestedAt: iso(0), requestedBy: by });
    const cases: [() => void, string][] = [
      [() => put('available', available()), '取り消しに対応していません'],
      [() => put('available', available({ refreshRequests: true })), '取り消しに対応していません'],
      [() => put('available', available({ refreshRequests: true, cancellable: false })), '取り消しに対応していません'],
      [() => rmSync(path.join(dir, APP_UPDATE_FILES.available)), 'available.json がありません'],
      [() => put('available', '{'), 'available.json を読めません'],
    ];
    for (const [arrange, words] of cases) {
      arrange();
      const view = service().view();
      expect(view.canCancel).toBe(false);
      expect(view.cancelBlocked).toContain(words);
      expect(() => service().cancel(REQUEST_ID)).toThrow(words);
      expect(existsSync(requestPath())).toBe(true);
    }
  });

  it('is not done while a run goes on, with an unreadable state or request, or for another id', () => {
    put('available', v2());
    put('request', { version: 1, id: REQUEST_ID, kind: 'update', commit: MAIN, requestedAt: iso(0), requestedBy: by });
    for (const phase of ['accepted', 'waiting', 'building', 'deploying']) {
      put('status', status({ phase, finishedAt: null }));
      expect(service().view()).toMatchObject({ canCancel: false });
      expect(() => service().cancel(REQUEST_ID)).toThrow('更新が進んでいるため');
    }
    put('status', '{');
    expect(() => service().cancel(REQUEST_ID)).toThrow('status.json');
    put('status', status());
    expect(() => service().cancel('f'.repeat(32))).toThrow('待っている依頼が変わりました');
    expect(existsSync(requestPath())).toBe(true);
    put('request', 'broken');
    expect(service().view()).toMatchObject({ canCancel: false, cancelBlocked: expect.stringContaining('request.json') });
    expect(() => service().cancel(REQUEST_ID)).toThrow('request.json');
    unlinkSync(requestPath());
    // Nothing waits: nothing to withdraw, and nothing to say.
    expect(service().view()).toMatchObject({ canCancel: false, cancelBlocked: null });
    expect(() => service().cancel(REQUEST_ID)).toThrow('取り消す依頼がありません');
    rmSync(dir, { recursive: true });
    expect(() => service().cancel(REQUEST_ID)).toThrow('まだ置かれていません');
  });

  it('says the host took it when the host renames it away just before the removal', () => {
    put('available', v2());
    put('request', { version: 1, id: REQUEST_ID, kind: 'update', commit: MAIN, requestedAt: iso(0), requestedBy: by });
    const taken = path.join(dir, '.request.json.taken-0123abcd');
    const s = new AppUpdateService({
      dir,
      now: () => clock,
      remove: (folder, name) => {
        renameSync(path.join(folder, name), taken); // the host's one rename wins
        removeInFolder(folder, name);
      },
    });
    expect(() => s.cancel(REQUEST_ID)).toThrow('すでに受け付けたため、取り消せませんでした');
    expect(existsSync(taken)).toBe(true);
  });
});

describe('the notice of a finished run', () => {
  const read = () => readContractFile(path.join(dir, APP_UPDATE_FILES.status), parseStatus);

  it('is given once per request, for failed and refused, while the run is recent, always silent', () => {
    put('status', status({ phase: 'failed', to: null, message: '合成：起動の確認が通りませんでした。\n前の版に戻しました。' }));
    const [failed] = appUpdateNotices(read(), {}, NOW, null);
    expect(failed).toMatchObject({ id: `upd:${REQUEST_ID}:failed`, level: 'alert', silent: true });
    expect(failed!.text).toBe('【アプリの更新に失敗】アプリの更新に失敗しました（合成：起動の確認が通りませんでした。 前の版に戻しました。・合成 委員長）。更新前の版は aaaaaaa。');
    expect(appUpdateNotices(read(), {}, NOW, 'https://app.example.invalid/#/settings/update')[0]!.text).toMatch(/ 画面：https:\/\/app\.example\.invalid\/#\/settings\/update$/);
    expect(appUpdateNotices(read(), { [failed!.id]: iso(0) }, NOW, null)).toEqual([]);

    put('status', status({ phase: 'refused', to: null, message: '合成：CI が通っていません。' }));
    expect(appUpdateNotices(read(), {}, NOW, null)).toEqual([{ id: `upd:${REQUEST_ID}:refused`, level: 'warn', text: '【アプリの更新】更新の依頼は断られました（合成：CI が通っていません。・合成 委員長）。', silent: true }]);

    // A request refused without a readable id: told apart by its time, with what could be read.
    put('status', status({ phase: 'refused', requestId: null, from: { tag: '', commit: '' }, to: null, requestedBy: { userId: '', name: '' }, message: '合成：依頼の形が違います。' }));
    const [unknown] = appUpdateNotices(read(), {}, NOW, null);
    expect(unknown).toEqual({ id: `upd:t${NOW - 50 * 60_000}:refused`, level: 'warn', text: '【アプリの更新】更新の依頼は断られました（合成：依頼の形が違います。・不明）。', silent: true });
    expect(unknown!.id).toMatch(/^[A-Za-z0-9:._-]{1,160}$/);
  });

  it('is not given for a run that went well (事務 › News tells of it, 2026-12-28)', () => {
    put('status', status());
    expect(appUpdateNotices(read(), {}, NOW, null)).toEqual([]);
  });

  it('is not given while a run goes on, for an old run, or for a file that cannot be read', () => {
    put('status', status({ phase: 'deploying', finishedAt: null }));
    expect(appUpdateNotices(read(), {}, NOW, null)).toEqual([]);
    put('status', status({ phase: 'failed', to: null, finishedAt: iso(-8 * 24 * HOUR) }));
    expect(appUpdateNotices(read(), {}, NOW, null)).toEqual([]);
    put('status', '{"version":1}');
    expect(appUpdateNotices(read(), {}, NOW, null)).toEqual([]);
    expect(appUpdateNotices({ state: 'missing' }, {}, NOW, null)).toEqual([]);
  });
});
