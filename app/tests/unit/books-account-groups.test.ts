import { describe, expect, it } from 'vitest';
import { bankOf, cardName, groupAccounts, nameWithBank, type NamedAccount } from '../../src/client/components/books/accounts/accountGroups.js';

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

  it('says an account with its bank in front, so that a 表示名 alone does not hide which bank it is', () => {
    const accounts = [
      { id: 'main', ...acc('普通預金', 'ごうせい銀行 本店営業部 ', 'メインの口座') },
      { id: 'plain', ...acc('普通預金', 'みなと銀行 中央支店 1234567') },
      { id: 'bankOnly', ...acc('普通預金', 'みなと銀行') },
      { id: 'none', ...acc('その他預金', '') },
    ];
    expect(nameWithBank(accounts, 'main', '?')).toBe('ごうせい銀行 メインの口座');
    expect(nameWithBank(accounts, 'plain', '?')).toBe('みなと銀行 普通預金・中央支店 1234567');
    expect(nameWithBank(accounts, 'bankOnly', '?')).toBe('みなと銀行 普通預金');
    expect(nameWithBank(accounts, 'none', '?')).toBe('その他預金');
    // Not known (the settings not read yet, another book's account): the name the server gave.
    expect(nameWithBank([], 'main', 'メインの口座')).toBe('メインの口座');
    expect(nameWithBank(accounts, null, '（不明な口座）')).toBe('（不明な口座）');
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
