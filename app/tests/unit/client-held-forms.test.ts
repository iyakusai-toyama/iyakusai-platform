import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeThrown, dropHeld, heldEntries, heldEntry, heldValues, keepHeld, onPutBack, print, putBackHeld, takeHeldOwner, thrownEntry, throwHeld, UNDO_MS, type HeldEntry } from '../../src/client/heldForms.js';

// 書きかけを残す (2026-12-26): what a form left for another screen keeps, in the page's memory only. How the screens put it
// back is in tests/e2e/held-forms.spec.ts.

const entry = (key: string, values: object = { memo: 'ペン' }, label = 'ペン'): HeldEntry => ({ key, what: '取引', label, values, context: null, base: '' });

/** The page's listeners for leaving (the tests run without a browser). */
let leaving: ((e: unknown) => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  leaving = [];
  vi.stubGlobal('window', {
    addEventListener: (type: string, f: (e: unknown) => void) => type === 'beforeunload' && leaving.push(f),
    removeEventListener: (type: string, f: (e: unknown) => void) => {
      if (type === 'beforeunload') leaving = leaving.filter((x) => x !== f);
    },
  });
  takeHeldOwner(null);
  takeHeldOwner('iy-00000001');
});
afterEach(() => {
  takeHeldOwner(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('what is being written, kept while the page is open', () => {
  it('keeps the last values of each form by its key, and forgets one that was sent', () => {
    keepHeld(entry('books-tx:new:'));
    keepHeld(entry('task-form:departments:new:', { title: '搬入' }, '搬入'));
    keepHeld(entry('books-tx:new:', { memo: 'ペンとクリップ' }));
    expect(heldEntries().map((e) => e.key)).toEqual(['books-tx:new:', 'task-form:departments:new:']);
    expect(heldValues('books-tx:new:')).toEqual({ memo: 'ペンとクリップ' });
    dropHeld('books-tx:new:');
    expect(heldValues('books-tx:new:')).toBeNull();
    expect(thrownEntry()).toBeNull();
    expect(heldEntry('task-form:departments:new:')).not.toBeNull();
    expect(heldValues(undefined)).toBeNull();
  });

  it('asks before the page is left only while there is something', () => {
    expect(leaving).toHaveLength(0);
    keepHeld(entry('a'));
    keepHeld(entry('b'));
    expect(leaving).toHaveLength(1);
    const event = { preventDefault: vi.fn(), returnValue: 'x' };
    leaving[0]!(event);
    expect(event.preventDefault).toHaveBeenCalled();
    dropHeld('a');
    expect(leaving).toHaveLength(1);
    throwHeld('b');
    expect(leaving).toHaveLength(0);
  });

  it('is the person’s who wrote it: another sign-in, or none, forgets it, and the same person’s session keeps it', () => {
    keepHeld(entry('a'));
    keepHeld(entry('b'));
    throwHeld('b');
    takeHeldOwner('iy-00000001');
    expect(heldEntry('a')).not.toBeNull();
    takeHeldOwner(null);
    expect(heldEntries()).toEqual([]);
    expect(thrownEntry()).toBeNull();
    expect(leaving).toHaveLength(0);
    takeHeldOwner('iy-00000001');
    keepHeld(entry('a'));
    takeHeldOwner('iy-00000002');
    expect(heldEntries()).toEqual([]);
  });

  it('takes 破棄 back for a while, and opens the form anew when it is the one open', () => {
    const again = vi.fn();
    const close = onPutBack('a', again);
    keepHeld(entry('a', { memo: '前の内容' }));
    throwHeld('a');
    expect(heldEntry('a')).toBeNull();
    // Something else was written in its place: put back, that can be taken back in turn.
    keepHeld(entry('a', { memo: 'あとの内容' }));
    putBackHeld(thrownEntry()!);
    expect(heldValues('a')).toEqual({ memo: '前の内容' });
    expect(thrownEntry()?.values).toEqual({ memo: 'あとの内容' });
    expect(again).toHaveBeenCalledTimes(1);
    close();
    putBackHeld(thrownEntry()!);
    expect(again).toHaveBeenCalledTimes(1);
    throwHeld('a');
    vi.advanceTimersByTime(UNDO_MS - 1);
    expect(thrownEntry()).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(thrownEntry()).toBeNull();
    keepHeld(entry('a'));
    throwHeld('a');
    closeThrown();
    expect(thrownEntry()).toBeNull();
    throwHeld('nothing');
    expect(thrownEntry()).toBeNull();
  });

  it('compares the values as they are: files by name, size and time, sets by what is in them, the sending’s number apart', () => {
    const file = (name: string, text = 'x') => new File([text], name, { type: 'image/png', lastModified: 1 });
    const values = { amount: '100', files: [file('a.png')], touched: new Set(['accountId']), token: 'one' };
    expect(print({ ...values, token: 'two' })).toBe(print(values));
    expect(print({ ...values, files: [file('b.png')] })).not.toBe(print(values));
    expect(print({ ...values, files: [file('a.png', 'xy')] })).not.toBe(print(values));
    expect(print({ ...values, touched: new Set() })).not.toBe(print(values));
    expect(print({ ...values, amount: '101' })).not.toBe(print(values));
  });
});
