import { afterEach, describe, expect, it, vi } from 'vitest';
import { addPicked, fileNames, sendReceipts } from '../../src/client/components/books/receiptFiles.js';
import { claimChanges, claimMemo, type ClaimRow } from '../../src/server/books/claims/store.js';
import { BOOKS_LIMITS } from '../../src/shared/books.js';

// The receipts picked and sent on the 会計 screens, and the words a claim leaves in the books (2026-12-31): nothing is
// left out or cut in silence. Synthetic names and files only.

const picked = (n: number, size = 1_000, from = 0) => Array.from({ length: n }, (_, i) => ({ name: `${from + i}.jpg`, size }));

describe('addPicked', () => {
  it('adds every file while there is room, whatever their number was before', () => {
    const { files, left } = addPicked(picked(30), picked(25, 1_000, 30), BOOKS_LIMITS.receipts);
    expect(files).toHaveLength(55);
    expect(left).toBeNull();
    expect(addPicked([], null, 10)).toEqual({ files: [], left: null });
  });

  it('keeps what fits and names the rest: too many, and too large', () => {
    const { files, left } = addPicked(picked(BOOKS_LIMITS.receipts - 2), picked(6, 1_000, 500), BOOKS_LIMITS.receipts);
    expect(files).toHaveLength(BOOKS_LIMITS.receipts);
    expect(left).toBe(`1 件に付けられるのは ${BOOKS_LIMITS.receipts} 枚までなので、4 枚は入っていません（502.jpg、503.jpg、504.jpg、ほか 1 枚）。`);
    const large = addPicked([], [{ name: 'a.pdf', size: BOOKS_LIMITS.receiptBytes + 1 }, { name: 'b.jpg', size: BOOKS_LIMITS.receiptBytes }], BOOKS_LIMITS.receipts);
    expect(large.files.map((f) => f.name)).toEqual(['b.jpg']);
    expect(large.left).toContain('1 枚は入っていません（a.pdf）');
    expect(large.left).toContain('15 MB を超える');
  });

  it('names three and counts the others', () => {
    expect(fileNames(picked(3))).toBe('0.jpg、1.jpg、2.jpg');
    expect(fileNames(picked(5))).toBe('0.jpg、1.jpg、2.jpg、ほか 2 枚');
  });
});

describe('sendReceipts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const answering = (refused: string[]) => {
    const sent: string[] = [];
    vi.stubGlobal('fetch', (_url: string, init: { body: FormData }) => {
      const file = init.body.get('file') as File;
      sent.push(file.name);
      const no = refused.includes(file.name);
      return Promise.resolve(new Response(JSON.stringify(no ? { error: 'validation', message: '合成の理由です。' } : { receipt: {} }), { status: no ? 422 : 201, headers: { 'content-type': 'application/json' } }));
    });
    return sent;
  };
  const files = (names: string[]) => names.map((n) => new File(['x'], n, { type: 'image/png' }));

  it('sends the ones after a file that was refused, and says which did not go and why', async () => {
    const sent = answering(['b.png']);
    expect(await sendReceipts('/api/x/receipts', files(['a.png', 'b.png', 'c.png']))).toEqual({ sent: 2, error: '3 枚のうち 1 枚。b.png：合成の理由です。' });
    expect(sent).toEqual(['a.png', 'b.png', 'c.png']);
  });

  it('says nothing when all arrived', async () => {
    answering([]);
    expect(await sendReceipts('/api/x/receipts', files(['a.png', 'b.png']))).toEqual({ sent: 2, error: null });
  });
});

describe('the words of a claim in the books', () => {
  const claim = { fiscal_year: 2026, seq: 12, purpose: '用'.repeat(BOOKS_LIMITS.purpose), payee: '先'.repeat(60), claimant_name: '合成 太郎' };

  it('keeps the 摘要 whole', () => {
    const memo = claimMemo(claim);
    expect(memo).toBe(`立替精算 TK-2026-012 ${claim.purpose}（${claim.payee}） 合成 太郎`);
    expect(claimMemo({ ...claim, purpose: '合成の文具', payee: '' })).toBe('立替精算 TK-2026-012 合成の文具 合成 太郎');
  });

  it('says each field changed, as it was and as it is, and none that was not', () => {
    const before = { ...claim, amount_yen: 1_000, spent_on: '2026-09-01', payee: '合成商店', purpose: '合成の文具', department: '', account_id: null, preapproval: '' } as unknown as ClaimRow;
    const same = { amountYen: 1_000, spentOn: '2026-09-01', payee: '合成商店', purpose: '合成の文具', department: '', accountId: null, preapproval: '' };
    const title = (id: string | null) => (id ? '消耗品費' : '');
    expect(claimChanges(before, same, title)).toEqual([]);
    expect(claimChanges(before, { ...same, spentOn: '2026-09-02', accountId: 'ac_1' }, title)).toEqual([
      { label: '払った日', from: '2026-09-01', to: '2026-09-02' },
      { label: '科目', from: '', to: '消耗品費' },
    ]);
  });
});
