import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LivePageHello } from '../../src/shared/live-view.js';
import { LivePages, type LiveOwner } from '../../src/server/live-view/pages.js';

// 設定 › みんなの画面 (2027-01-01): the pages open now, and what the server keeps of them. Synthetic names only.

const TARO: LiveOwner = { userId: 'iy-00000002', signIn: 'taro-pc' };
const CHAIR: LiveOwner = { userId: 'iy-00000001', signIn: 'chair-pc' };
const PAGE = 'a'.repeat(24);
const hello = (o: Partial<LivePageHello> = {}): LivePageHello => ({ page: PAGE, title: 'ホーム', width: 1280, height: 800, touch: false, idleSeconds: 0, watched: false, tooLarge: false, ...o });
const nameOf = (userId: string) => ({ name: userId === TARO.userId ? '合成 太郎' : '合成 委員長', role: '総務部' });

let pages: LivePages;
beforeEach(() => {
  vi.useFakeTimers();
  pages = new LivePages();
});
afterEach(() => {
  pages.close();
  vi.useRealTimers();
});

/** A page's request, with what cuts it, and its answer once there is one. */
function ask(said: LivePageHello, owner = TARO) {
  const asked: { answer: string | null; cut: () => void } = { answer: null, cut: () => undefined };
  void pages.hello(owner, said, (gone) => (asked.cut = gone)).then((state) => (asked.answer = state));
  return asked;
}
const settle = () => vi.advanceTimersByTimeAsync(0);
const list = (look: string[] = [], viewer = CHAIR) => pages.watch(viewer, look, nameOf);

describe('みんなの画面: the pages open now', () => {
  it('holds a page’s request until somebody looks, keeps its copy while they do, and forgets it after', async () => {
    const first = ask(hello());
    await settle();
    expect(first.answer).toBeNull();
    const [screen] = list();
    expect(screen).toMatchObject({ person: TARO.userId, name: '合成 太郎', role: '総務部', title: 'ホーム', shot: null, own: false });
    // Listed is not looked at: nothing is asked of the page, and a copy is not taken.
    await settle();
    expect(first.answer).toBeNull();
    expect(pages.putShot(TARO, PAGE, Buffer.from('x'))).toBe(false);

    list([screen!.id]);
    await settle();
    expect(first.answer).toBe('send');
    expect(pages.wanted(TARO, PAGE)).toBe(true);
    expect(pages.putShot(TARO, PAGE, Buffer.from('copy'))).toBe(true);
    expect(list([screen!.id])[0]!.shot).toBe(1);
    expect(pages.shotOf(CHAIR, screen!.id)).toEqual({ userId: TARO.userId, gzip: Buffer.from('copy') });

    const second = ask(hello({ watched: true }));
    await settle();
    expect(second.answer).toBeNull();
    // Nobody asks again: the page is told, and the copy is gone.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(second.answer).toBe('idle');
    expect(pages.shotOf(CHAIR, screen!.id)).toBeNull();
    expect(pages.wanted(TARO, PAGE)).toBe(false);
  });

  it('asks for a copy again when the page believes it is looked at and the server has none', async () => {
    ask(hello());
    const [screen] = list();
    list([screen!.id]);
    const again = ask(hello({ watched: true }));
    await settle();
    expect(again.answer).toBe('send');
    // One that could not be sent is not asked for over and over.
    const large = ask(hello({ watched: true, tooLarge: true }));
    await settle();
    expect(large.answer).toBeNull();
    expect(list([screen!.id])[0]!.tooLarge).toBe(true);
  });

  it('takes a closed page off the list, and gives it its place back when it returns', async () => {
    const asked = ask(hello());
    const [screen] = list();
    asked.cut();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(list()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(list()).toHaveLength(0);
    ask(hello());
    expect(list()[0]!.id).toBe(screen!.id);
  });

  it('follows a page that asks anew at once for another screen', async () => {
    const before = ask(hello());
    ask(hello({ title: '会計' }));
    await settle();
    expect(before.answer).toBe('idle');
    before.cut();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(list()).toMatchObject([{ title: '会計' }]);
  });

  it('says how long ago the person touched the page', async () => {
    ask(hello({ idleSeconds: 90 }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(list()[0]!.idleSeconds).toBe(100);
  });

  it('never shows the viewer the pages of their own browser, and shows their other device', () => {
    ask(hello(), CHAIR);
    ask(hello({ page: 'b'.repeat(24) }), { ...CHAIR, signIn: 'chair-phone' });
    const screens = list();
    expect(screens).toMatchObject([{ person: CHAIR.userId, own: true }]);
    const other = pages.watch({ ...CHAIR, signIn: 'chair-phone' }, [], nameOf);
    expect(other).toHaveLength(1);
    expect(pages.shotOf({ ...CHAIR, signIn: 'chair-phone' }, screens[0]!.id)).toBeNull();
  });

  it('leaves out someone who is no longer a member', () => {
    ask(hello());
    expect(pages.watch(CHAIR, [], () => null)).toEqual([]);
  });

  it('answers every held request when the server stops', async () => {
    const asked = ask(hello());
    pages.close();
    await settle();
    expect(asked.answer).toBe('idle');
    // One that was on its way when it stopped is not held: the stop would wait for it.
    const late = ask(hello());
    await settle();
    expect(late.answer).toBe('idle');
  });
});
