import { closeItemRemainder, createTx, LedgerStore, openItem, recategorizeTx, setOpening, settleItems, voidTx } from '../../src/server/books/ledger/index.js';
import type { BooksStore } from '../../src/server/books/store.js';

// Rows of every shape for the single-entry book (版 '2'), put on the demo's: for the tests of what is made from the
// book (仕訳帳・総勘定元帳, 会計帳簿（原本）). Synthetic names and amounts only.

const EDITOR = 'u-editor-c';
export const W = { actor: EDITOR, now: '2026-10-01T09:00:00.000Z' };

export const idOf = (books: BooksStore, name: string) => {
  const a = books.accounts().find((x) => x.name === name && x.sub === '');
  if (!a) throw new Error(`no account ${name}`);
  return a.id;
};

/**
 * The demo after the switch, with every shape a journal takes: an advance of December paid back in January (立替金), a
 * cost paid weeks after it arose and one paid before (未払金・前払金), money received before the income arises (前受金,
 * which the demo's accounts do not have), an item paid on the day it arose, one whose rest was given up, a payment whose
 * 科目 was changed afterwards, an account that starts inside the year, a withdrawn transaction, and money held for
 * others (預り金 taken in and handed over, 仮受金 found to be a fee).
 */
export function addRows(books: BooksStore) {
  const ledger = LedgerStore.of(books);
  const bank = idOf(books, '普通預金');
  const cash = idOf(books, '現金');
  const id = (name: string) => idOf(books, name);
  const tx = (kind: 'expense' | 'income', date: string, accrualDate: string, amountYen: number, accountId: string, category: string, counterparty: string) =>
    createTx(ledger, { kind, date, accrualDate, amountYen, accountId, toAccountId: null, categoryId: id(category), toCategoryId: null, counterparty, memo: '合成の取引', department: '総務課', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  const item = (kind: 'payable' | 'receivable', owner: 'claim' | 'migration', ref: string, accrualDate: string, amountYen: number, category: string, counterparty: string) =>
    openItem(ledger, { kind, owner, ownerRef: ref, accrualDate, dueDate: null, amountYen, categoryId: id(category), counterparty, memo: '合成の項目', department: '当日運営課' }, W);

  const claim = item('payable', 'claim', 'cl-synthetic-0001', '2026-12-20', 12_000, '消耗品費', '合成の委員');
  const [refund] = settleItems(ledger, [{ itemId: claim.id, expectedVersion: claim.version }], { date: '2027-01-15', accountId: bank }, { ...W, by: 'claim' });
  const late = tx('expense', '2026-06-20', '2026-06-01', 8_800, bank, '賃借料', '合成リース');
  const prepaid = tx('expense', '2026-09-25', '2027-02-01', 5_000, bank, '会議費', '合成会館');
  const early = tx('income', '2026-11-10', '2027-01-05', 30_000, bank, '出展料', '合成物産');
  const wrong = tx('expense', '2026-09-10', '2026-09-10', 7_000, cash, '雑費', '合成商店');
  voidTx(ledger, wrong.id, wrong.version, '入力の誤り（合成）', { ...W, by: 'manual' });
  // Paid on the day it arose: one journal, no account in between.
  const sameDay = item('payable', 'migration', 'synthetic-same-day', '2026-08-08', 4_400, '通信費', '合成通信');
  settleItems(ledger, [{ itemId: sameDay.id, expectedVersion: sameDay.version }], { date: '2026-08-08', accountId: bank }, { ...W, by: 'manual' });
  // Half received, the rest given up.
  const short = item('receivable', 'migration', 'synthetic-short', '2026-07-01', 20_000, '協賛金', '合成工業');
  settleItems(ledger, [{ itemId: short.id, expectedVersion: short.version, amountYen: 15_000 }], { date: '2026-07-20', accountId: bank }, { ...W, by: 'manual' });
  const left = ledger.item(short.id)!;
  closeItemRemainder(ledger, left.id, left.version, '振込手数料を引かれた（合成）', W);
  // Paid later, and its 科目 changed after that.
  const moved = item('payable', 'migration', 'synthetic-moved', '2026-05-10', 6_600, '雑費', '合成運輸');
  const [paid] = settleItems(ledger, [{ itemId: moved.id, expectedVersion: moved.version }], { date: '2026-05-30', accountId: bank }, { ...W, by: 'manual' });
  recategorizeTx(ledger, paid!.id, paid!.version, { categoryId: id('荷造運賃') }, '科目の誤り（合成）', W);
  // An account that starts inside the year.
  const second = books.createAccount({ name: '普通預金', sub: '合成の口座', kind: 'asset', group: '現金・預金', money: true, label: '', taxClass: '対象外', active: true }, EDITOR, W.now).id;
  setOpening(ledger, second, '2026-04-01', 40_000, 0, '', W);
  createTx(ledger, { kind: 'move', date: '2026-04-10', accrualDate: '2026-04-10', amountYen: 10_000, accountId: second, toAccountId: bank, categoryId: null, toCategoryId: null, counterparty: '', memo: '口座の移動（合成）', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  // Money held for others (預り金・仮受金, books-held.md): found money taken in and partly handed over, and a payment
  // of an unknown purpose that turns out to be a fee. No 収支 until the 付け替え, and then the fee only.
  const suspense = books.createAccount({ name: '仮受金', sub: '', kind: 'liability', group: '負債', money: false, label: '', taxClass: '対象外', active: true }, EDITOR, W.now).id;
  const found = tx('income', '2026-10-18', '2026-10-18', 3_000, cash, '預り金', '合成の拾得物');
  const handed = tx('expense', '2026-11-05', '2026-11-05', 1_000, cash, '預り金', '合成の持ち主');
  const unknown = tx('income', '2026-10-20', '2026-10-20', 1_500, bank, '仮受金', '合成の振込人');
  const known = createTx(ledger, { kind: 'reclass', date: '2026-11-20', accrualDate: '2026-11-20', amountYen: 1_500, accountId: null, toAccountId: null, categoryId: suspense, toCategoryId: id('出展料'), counterparty: '合成の振込人', memo: '出展料と分かった（合成）', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  return { ledger, bank, cash, second, claim, refund: refund!, late, prepaid, early, wrong, sameDay, short, paid: paid!, held: { account: id('預り金'), suspense, found, handed, unknown, known } };
}
