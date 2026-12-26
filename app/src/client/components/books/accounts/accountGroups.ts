// 口座's cards in groups (2026-12-12, 委員長「GMOあおぞらの口座が散らばって表示されてる上に名前がわかりずらい」「現金だけ行を
// 分けてもいいのでは」): 現金 on a row of its own, then the bank accounts under the name of their bank (the first word of
// the sub-account, as 弥生's 補助科目 are written: 「ごうせい銀行 本店営業部 _01」), then the others. A card
// is named by the account's 表示名 when it has one (its 弥生 name then shown small under it); else by the account's
// name and what follows the bank in the sub-account (the bank is the group's heading). The 弥生 names are not changed.

/** What a word must have to be read as a bank's name (AI の案). */
const BANK = /(銀行|信用金庫|信金|信用組合|労働金庫|ゆうちょ|バンク)/;

export interface NamedAccount {
  name: string;
  sub: string;
  label: string;
}

/** The bank of an account: the first word of its sub-account when it names a bank, else null. */
export function bankOf(a: NamedAccount): string | null {
  // \s takes the full-width space too.
  const first = a.sub.trim().split(/\s+/)[0] ?? '';
  return first !== '' && BANK.test(first) ? first : null;
}

/** The card's name, and the 弥生 name to show under it when the card shows another one (a 表示名). */
export function cardName(a: NamedAccount): { title: string; formal: string | null } {
  const sub = a.sub.trim();
  const formal = sub ? `${a.name}（${sub}）` : a.name;
  if (a.label.trim()) return { title: a.label.trim(), formal };
  const bank = bankOf(a);
  const rest = bank ? sub.slice(bank.length).trim() : sub;
  return { title: rest ? `${a.name}・${rest}` : a.name, formal: null };
}

/**
 * An account in words, its bank in front (「ごうせい銀行 メインの口座」): a 表示名 alone (「メインの口座」) does not say which
 * bank it is of (2026-12-26). `fallback` stands for an account not known (the settings not read yet).
 */
export function nameWithBank(accounts: readonly (NamedAccount & { id: string })[], accountId: string | null, fallback: string): string {
  const a = accounts.find((x) => x.id === accountId);
  return a ? [bankOf(a), cardName(a).title].filter(Boolean).join(' ') : fallback;
}

export interface AccountGroup<T> {
  key: string;
  heading: string;
  items: T[];
}

/**
 * The rows in groups: 現金 first, then each bank in the order its first account comes, then the accounts of no bank.
 * Within a group the rows keep their order. An account not known (the settings not read yet) goes with the others.
 */
export function groupAccounts<T extends { accountId: string }>(rows: readonly T[], accounts: ReadonlyMap<string, NamedAccount>, isCash: (accountId: string) => boolean): AccountGroup<T>[] {
  const banks = new Map<string, AccountGroup<T>>();
  const cash: AccountGroup<T> = { key: 'cash', heading: '現金', items: [] };
  const other: AccountGroup<T> = { key: 'other', heading: 'そのほかの口座', items: [] };
  for (const row of rows) {
    const a = accounts.get(row.accountId);
    if (isCash(row.accountId)) {
      cash.items.push(row);
      continue;
    }
    const bank = a ? bankOf(a) : null;
    if (!bank) {
      other.items.push(row);
      continue;
    }
    let g = banks.get(bank);
    if (!g) banks.set(bank, (g = { key: `bank:${bank}`, heading: bank, items: [] }));
    g.items.push(row);
  }
  return [cash, ...banks.values(), other].filter((g) => g.items.length > 0);
}
