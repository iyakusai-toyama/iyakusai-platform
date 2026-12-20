import { describe, expect, it } from 'vitest';
import { countsByState, inLinesView, lastImportOf, monthsOfLines } from '../../src/client/components/books/statements/linesView.js';
import { diffWords } from '../../src/shared/books-statements.js';

// 口座 › 銀行明細 after 記帳テストの再試験 (2026-12-20): 「表示する行」 (every month, the last import, one month) and the
// difference said with the books as the subject. Synthetic ids and amounts only.

const line = (id: string, date: string, state: 'open' | 'booked' | 'excluded', importId: string) => ({ id, date, state, importId });
const LINES = [
  line('a', '2026-06-03', 'open', 'sm_1'),
  line('b', '2026-11-20', 'booked', 'sm_1'),
  line('c', '2026-11-25', 'open', 'sm_1'),
  line('d', '2026-12-04', 'open', 'sm_2'),
  line('e', '2026-12-05', 'excluded', 'sm_2'),
];
const imp = (id: string, accountId: string, at: string, removed = false) => ({ id, accountId, at, removed });

describe('表示する行', () => {
  it('offers the months the lines are in, newest first, with what is left in each', () => {
    expect(monthsOfLines(LINES)).toEqual([
      { month: '2026-12', lines: 2, open: 1 },
      { month: '2026-11', lines: 2, open: 1 },
      { month: '2026-06', lines: 1, open: 1 },
    ]);
    expect(monthsOfLines([])).toEqual([]);
  });

  it('takes the newest import of the account not taken back, or the one just made before the overview knows it', () => {
    const imports = [imp('sm_9', 'acc-other', '2026-12-20T06:00:00Z'), imp('sm_3', 'acc', '2026-12-19T06:00:00Z', true), imp('sm_2', 'acc', '2026-12-18T06:00:00Z'), imp('sm_1', 'acc', '2026-12-01T06:00:00Z')];
    expect(lastImportOf(imports, 'acc', LINES, null)).toEqual({ id: 'sm_2', at: '2026-12-18T06:00:00Z', lines: 2 });
    // Made on this screen: its lines are read before the overview is.
    expect(lastImportOf(imports.slice(1), 'acc', [...LINES, line('f', '2026-12-10', 'open', 'sm_4')], 'sm_4')).toEqual({ id: 'sm_4', at: null, lines: 1 });
    // Made and then taken back: the newest one left.
    expect(lastImportOf(imports, 'acc', LINES, 'sm_3')).toEqual({ id: 'sm_2', at: '2026-12-18T06:00:00Z', lines: 2 });
    // None of its lines in the list (all of them older than the list reaches), or no import at all.
    expect(lastImportOf([imp('sm_5', 'acc', '2026-12-20T06:00:00Z')], 'acc', LINES, null)).toBeNull();
    expect(lastImportOf([], 'acc', LINES, null)).toBeNull();
  });

  it('narrows to a month or to the last import, and counts the tabs inside', () => {
    const last = { id: 'sm_2', at: null, lines: 2 };
    const ids = (view: string) => LINES.filter((l) => inLinesView(view, l, last)).map((l) => l.id);
    expect(ids('all')).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(ids('last')).toEqual(['d', 'e']);
    expect(ids('2026-11')).toEqual(['b', 'c']);
    expect(LINES.filter((l) => inLinesView('last', l, null))).toEqual([]);
    expect(countsByState(LINES.filter((l) => inLinesView('2026-11', l, last)))).toEqual({ open: 1, booked: 1, excluded: 0 });
    expect(countsByState([])).toEqual({ open: 0, booked: 0, excluded: 0 });
  });
});

describe('残高照合の言い方', () => {
  it('says the difference with the books as the subject, the bank’s way beside it, either way round', () => {
    // 明細 − 帳簿 > 0: the bank has more, the books less.
    expect(diffWords(11_120)).toBe('帳簿が銀行より 11,120円 少ない（銀行の明細が 11,120円 多い）');
    expect(diffWords(-3_828)).toBe('帳簿が銀行より 3,828円 多い（銀行の明細が 3,828円 少ない）');
    expect(diffWords(0)).toBe('差なし');
  });
});
