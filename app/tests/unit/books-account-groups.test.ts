import { describe, expect, it } from 'vitest';
import { cardName, groupAccounts, type NamedAccount } from '../../src/client/components/books/accounts/accountGroups.js';
import { accountBookName, accountTitle, bankOf } from '../../src/shared/books.js';

// 口座's cards in groups (2026-12-12): 現金 on a row of its own, then each bank under its name in the order its first
// account comes (the accounts of one bank together, wherever they stand in the list), then the accounts of no bank. A
// card is named by its 表示名, else by the account's name and what follows the bank. Synthetic names only.

const acc = (name: string, sub: string, label = ''): NamedAccount => ({ name, sub, label });

describe('口座のまとまりと名前', () => {
  it('reads the bank from the first word of the sub-account', () => {
    expect(bankOf(acc('普通預金', 'ごうせい銀行 本店営業部 _01'))).toBe('ごうせい銀行');
    expect(bankOf(acc('普通預金', 'みなと銀行　中央支店 1234567'))).toBe('みなと銀行');
    expect(bankOf(acc('普通預金', 'さくら信用金庫 駅前支店'))).toBe('さくら信用金庫');
    expect(bankOf(acc('普通預金', 'みなと銀行'))).toBe('みなと銀行');
    expect(bankOf(acc('普通預金', ''))).toBeNull();
    expect(bankOf(acc('その他預金', '会計課の封筒'))).toBeNull();
  });

  it('names a card by its 表示名 (the 弥生 name under it), else by what follows the bank', () => {
    expect(cardName(acc('普通預金', 'ごうせい銀行 本店営業部 ', 'メインの口座'))).toEqual({ title: 'メインの口座', formal: '普通預金（ごうせい銀行 本店営業部）' });
    expect(cardName(acc('普通預金', 'ごうせい銀行 本店営業部 _01'))).toEqual({ title: '普通預金・本店営業部 _01', formal: null });
    expect(cardName(acc('普通預金', 'みなと銀行'))).toEqual({ title: '普通預金', formal: null });
    expect(cardName(acc('その他預金', ''))).toEqual({ title: 'その他預金', formal: null });
    expect(cardName(acc('普通預金', '会計課の封筒'))).toEqual({ title: '普通預金・会計課の封筒', formal: null });
  });

  it('says a money account with its bank in front, so that a 表示名 alone does not hide which bank it is', () => {
    const money = (name: string, sub: string, label = '') => accountTitle({ ...acc(name, sub, label), money: 1 });
    expect(money('普通預金', 'ごうせい銀行 本店営業部 ', 'メインの口座')).toBe('ごうせい銀行 メインの口座');
    // The bank is in the name already: said once.
    expect(money('普通預金', 'みなと銀行 中央支店 1234567')).toBe('普通預金（みなと銀行 中央支店 1234567）');
    expect(money('普通預金', 'みなと銀行 中央支店', 'みなと銀行の口座')).toBe('みなと銀行の口座');
    // No bank to say, and an account that is not of money (a fee paid to the bank).
    expect(money('その他預金', '会計課の封筒', '封筒')).toBe('封筒');
    expect(accountTitle({ ...acc('支払手数料', 'ごうせい銀行', '振込の手数料'), money: 0 })).toBe('振込の手数料');
  });

  it('keeps the name of the workbooks as it was: people write it on the backup and the import looks it up', () => {
    expect(accountBookName(acc('普通預金', 'ごうせい銀行 本店営業部 ', 'メインの口座'))).toBe('メインの口座');
    expect(accountBookName(acc('普通預金', 'みなと銀行 中央支店 1234567'))).toBe('普通預金（みなと銀行 中央支店 1234567）');
    expect(accountBookName(acc('現金', ''))).toBe('現金');
  });

  it('puts 現金 first, the accounts of one bank together in the order the first comes, and the rest last', () => {
    const accounts = new Map<string, NamedAccount>([
      ['cash', acc('現金', '')],
      ['m1', acc('普通預金', 'みなと銀行 中央支店 1234567')],
      ['g0', acc('普通預金', 'ごうせい銀行 本店営業部 ')],
      ['other', acc('その他預金', '')],
      ['g1', acc('普通預金', 'ごうせい銀行 本店営業部 _01')],
      ['m2', acc('普通預金', 'みなと銀行 中央支店 7654321')],
      ['g2', acc('普通預金', 'ごうせい銀行 本店営業部 _02')],
    ]);
    const rows = ['m1', 'g0', 'cash', 'other', 'g1', 'm2', 'g2'].map((accountId) => ({ accountId }));
    const groups = groupAccounts(rows, accounts, (id) => id === 'cash');
    expect(groups.map((g) => [g.heading, g.items.map((i) => i.accountId)])).toEqual([
      ['現金', ['cash']],
      ['みなと銀行', ['m1', 'm2']],
      ['ごうせい銀行', ['g0', 'g1', 'g2']],
      ['そのほかの口座', ['other']],
    ]);
  });

  it('keeps an account not known yet with the others, and leaves out empty groups', () => {
    const groups = groupAccounts([{ accountId: 'x' }], new Map(), () => false);
    expect(groups).toEqual([{ key: 'other', heading: 'そのほかの口座', items: [{ accountId: 'x' }] }]);
  });
});
