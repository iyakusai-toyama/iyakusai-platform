import { DEFAULT_ACCOUNTS, fiscalYearOf, tokyoDate, type EntryInput } from '../../shared/books.js';
import type { User } from '../domain/types.js';
import { setAccountNote } from './accounts/notes.js';
import { seedClaimsDemo } from './claims/demo.js';
import { seedFileboxDemo } from './filebox/demo.js';
import { seedStatementsDemo } from './statements/demo.js';
import type { BooksStore } from './store.js';
import { entryJournal } from './views.js';

// Synthetic books for the demo (SMM_AUTH_MODE=demo, 2026-11-05): 弥生's usual accounts, the settings, an opening
// balance, a budget, four entries and one claim waiting for a check. Only into an empty book; made-up names only.
// Each part of 会計 keeps its own synthetic rows in its folder (<part>/demo.ts) and adds one line to BOOKS_DEMO_SEEDS
// (2026-12-03, P0a). A part whose switch is off still seeds; its screens stay hidden until the switch is on.

/** What a part's demo rows may use: the year, a day of it (never after today), an account's id by name, who writes. */
export interface BooksDemoContext {
  users: User[];
  now: string;
  actor: string;
  year: number;
  day: (monthDay: string) => string;
  id: (accountName: string) => string;
}

export type BooksDemoSeed = (store: BooksStore, demo: BooksDemoContext) => void;

/** Every part's synthetic rows, after the accounts, the settings and the entries above. One line each. */
const BOOKS_DEMO_SEEDS: readonly BooksDemoSeed[] = [
  seedClaimsDemo, // 立替精算 (claims/demo.ts)
  seedFileboxDemo, // 証憑 (filebox/demo.ts)
  seedStatementsDemo, // 口座：明細から記帳 (statements/demo.ts)
];

/** 科目の説明 of some accounts (accounts/notes.ts): made-up examples of what each is for. */
const DEMO_ACCOUNT_NOTES: readonly [string, string][] = [
  ['事務用品費', '文具・コピー用紙・プリンターのインクなど。ポスター・チラシの印刷は広告宣伝費。'],
  ['消耗品費', '当日の運営で使い切るもの（養生テープ・ゴミ袋・電池など）。文具は事務用品費。'],
  ['広告宣伝費', 'ポスター・チラシ・パンフレットの印刷、Web の広告など。'],
  ['賃借料', '機材・テント・会場を借りた代金。'],
  ['旅費交通費', '打ち合わせ・買い出しの電車・バスの運賃。'],
  ['支払手数料', '振込の手数料など。'],
  ['協賛金', '企業・団体からの協賛。パンフレットへの広告の掲載の代金もここ。'],
];

export function seedDemoLedger(store: BooksStore, users: User[], now: string): void {
  if (store.accounts().length > 0) return;
  const actor = users.find((u) => u.canManageAccess)?.id ?? users[0]?.id ?? 'system';
  const today = tokyoDate(now);
  const year = fiscalYearOf(today, store.fiscalStartMonth());
  const day = (md: string) => {
    const d = `${year}-${md}`;
    return d > today ? today : d;
  };
  const ids = new Map<string, string>();
  store.tx(() => {
    for (const a of DEFAULT_ACCOUNTS) {
      ids.set(a.name, store.insertAccount({ name: a.name, sub: '', kind: a.kind, group: a.group, money: a.money === true, label: '', taxClass: '対象外', active: true }, actor, now).id);
    }
    store.setSetting('claimAccountId', ids.get('立替金'));
    store.setSetting('depositMoneyAccountId', ids.get('普通預金'));
    store.setSetting('depositAccountByKind', { sponsor: ids.get('協賛金'), exhibitor: ids.get('出展料'), donor: ids.get('寄付金収入') });
    for (const [name, note] of DEMO_ACCOUNT_NOTES) setAccountNote(store, ids.get(name)!, note, actor, now);
    store.bumpRevision();
  });
  const id = (name: string) => ids.get(name)!;
  store.setOpenings(year, [
    { accountId: id('普通預金'), amountYen: 800_000 },
    { accountId: id('現金'), amountYen: 20_000 },
    { accountId: id('繰越利益'), amountYen: -820_000 },
  ], actor, now);
  store.setBudget(year, [
    { accountName: '協賛金', amountYen: 1_000_000 },
    { accountName: '出展料', amountYen: 50_000 },
    { accountName: '広告宣伝費', amountYen: 200_000 },
    { accountName: '消耗品費', amountYen: 100_000 },
    { accountName: '賃借料', amountYen: 300_000 },
  ], actor, now);
  const entry = (e: Partial<EntryInput> & Pick<EntryInput, 'form' | 'date' | 'amountYen'>): EntryInput => ({
    moneyAccountId: null,
    accountId: null,
    toMoneyAccountId: null,
    debitAccountId: null,
    creditAccountId: null,
    counterparty: '',
    memo: '',
    department: '',
    ...e,
  });
  const entries: EntryInput[] = [
    entry({ form: 'expense', date: day('06-10'), amountYen: 55_000, moneyAccountId: id('普通預金'), accountId: id('広告宣伝費'), counterparty: '合成印刷株式会社', memo: 'ポスター印刷', department: '広報課' }),
    entry({ form: 'income', date: day('07-01'), amountYen: 30_000, moneyAccountId: id('普通預金'), accountId: id('学内寄付金'), counterparty: '合成後援会', memo: '寄付' }),
    entry({ form: 'transfer', date: day('07-15'), amountYen: 50_000, moneyAccountId: id('普通預金'), toMoneyAccountId: id('現金'), memo: '小口現金の補充' }),
    entry({ form: 'expense', date: day('08-03'), amountYen: 3_300, moneyAccountId: id('現金'), accountId: id('消耗品費'), counterparty: '合成ホームセンター', memo: '養生テープ', department: '当日運営課' }),
  ];
  entries.forEach((e, i) => {
    store.createJournal(entryJournal(e, (accountId) => (accountId ? store.account(accountId) : null), fiscalYearOf(e.date, store.fiscalStartMonth())), `demo-journal-${String(i + 1).padStart(9, '0')}`, actor, now);
  });
  for (const seed of BOOKS_DEMO_SEEDS) seed(store, { users, now, actor, year, day, id });
}
