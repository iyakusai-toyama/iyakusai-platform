import { fiscalRange, fiscalYearOf, tokyoDate, type EntryInput } from '../../shared/books.js';
import type { FileboxFields, FileboxKind, FileboxTarget } from '../../shared/books-filebox.js';
import { claimsStore } from '../books/claims/store.js';
import { claimAccrualJournal, claimPaymentJournal } from '../books/claims/views.js';
import { demoInvoicePdf, demoPagesPdf, demoReceiptPng } from '../books/filebox/demo.js';
import { fileboxStore } from '../books/filebox/store.js';
import { lineKey } from '../books/ledger/line-key.js';
import { bookMode } from '../books/ledger/mode.js';
import { LedgerStore } from '../books/ledger/store.js';
import { createTx, openItem } from '../books/ledger/write.js';
import { accountNumbers, setAccountNumber } from '../books/accounts/numbers.js';
import { DEMO_STATEMENT_LABEL } from '../books/statements/demo.js';
import { StatementsStore, type NewStatementLine } from '../books/statements/store.js';
import type { BooksStore } from '../books/store.js';
import { entryJournal } from '../books/views.js';
import type { User } from '../domain/types.js';
import type { DemoStatementRow } from './bank.js';
import type { DemoExtrasContext } from './context.js';

// 会計の帳簿に足す合成データ（デモの追加層、2026-12-16）: 取引 16 件と後払い 1 件（版 '1' は仕訳、版 '2' は単式の帳簿の
// 取引と未払）、立替精算 6 件、証憑 9 件、普通預金の明細 13 行。既存の種（books/demo.ts と各部分の demo.ts、版 '2' は
// ledger/demo.ts）のあとに呼ぶ。版は帳簿のファイルから読む（bookMode）: 切り替えたあとの帳簿は仕訳を受け付けないので、
// 版 '2' では取引・未払・立替の承認と返金を単式の帳簿の書き込み口で書き、証憑は取引に添付する。
// 冪等: 部分ごとに印（その部分で最初に作るもの）を見て、あれば何もしない。日付は起動時刻からの「n 日前」を、
// 年度の初日（既存の種と同じ fiscalYearOf）より前にはしない。名前・金額はすべて架空。

const DAY_MS = 86_400_000;

/** `day` の `days` 日後（負なら前）。YYYY-MM-DD。 */
export function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** その日の 10 時（東京）。起動時刻より後になるときは起動時刻（記録の時刻が先の日付にならないように）。 */
export function stampOf(day: string, now: string): string {
  const t = Date.parse(`${day}T10:00:00+09:00`);
  return t < Date.parse(now) ? new Date(t).toISOString() : now;
}

/** 利用者を ID で。いなければ最初の権限管理者（既存の種の作成者と同じ）、それもいなければ最初の利用者。 */
export function personOf(users: readonly User[], id: string): User | undefined {
  return users.find((u) => u.id === id) ?? users.find((u) => u.canManageAccess) ?? users[0];
}

/** 印と clientToken（既存の種の demo-journal- などと重ならない接頭辞、16 文字以上）。 */
export const journalToken = (i: number) => `demo-extra-journal-${String(i + 1).padStart(4, '0')}`;
export const txToken = (i: number) => `demo-extra-tx-${String(i + 1).padStart(6, '0')}`;
export const claimToken = (i: number) => `demo-extra-claim-${String(i + 1).padStart(4, '0')}`;
export const PAYABLE_REF = 'demo-extra-payable-1';
export const STATEMENT_LABEL = 'デモの入出金明細（追加）.csv';

type MoneyName = '普通預金' | '現金';

interface DemoEntry {
  form: 'income' | 'expense' | 'transfer';
  daysAgo: number;
  amountYen: number;
  money: MoneyName;
  /** 収入・支出の科目。口座の移動は行き先の口座。 */
  account: string;
  counterparty: string;
  memo: string;
  department: string;
  /** 記帳した人。 */
  by: string;
  /** 普通預金の明細に出る摘要（銀行の書き方）。普通預金の取引だけ。 */
  bank?: string;
}

/** 取引（版 '1' の仕訳・版 '2' の取引の両方）。番号は証憑の添付先にも使う（1 から）。 */
export const DEMO_ENTRIES: readonly DemoEntry[] = [
  { form: 'expense', daysAgo: 20, amountYen: 165_000, money: '普通預金', account: '賃借料', counterparty: '合成レンタル株式会社（例）', memo: 'テント・長机のレンタル', department: '当日運営課', by: 'u-editor-c', bank: 'ゴウセイレンタル(カ' },
  { form: 'expense', daysAgo: 35, amountYen: 88_000, money: '普通預金', account: '広告宣伝費', counterparty: '合成印刷株式会社', memo: 'パンフレット印刷', department: '広報課', by: 'u-full', bank: 'ゴウセイインサツ(カ' },
  { form: 'expense', daysAgo: 35, amountYen: 440, money: '普通預金', account: '支払手数料', counterparty: '', memo: '振込手数料（パンフレット印刷）', department: '', by: 'u-full', bank: 'フリコミテスウリヨウ' },
  { form: 'expense', daysAgo: 70, amountYen: 1_650, money: '普通預金', account: '通信費', counterparty: '合成ホスティング（例）', memo: 'Web サイトのドメインの更新', department: '広報課', by: 'u-editor-c', bank: 'ゴウセイホステイング' },
  { form: 'expense', daysAgo: 15, amountYen: 3_300, money: '普通預金', account: '荷造運賃', counterparty: '合成運送（例）', memo: '機材の配送', department: '当日運営課', by: 'u-editor-c', bank: 'ゴウセイウンソウ' },
  { form: 'expense', daysAgo: 60, amountYen: 12_000, money: '普通預金', account: '保険料', counterparty: '合成保険（例）', memo: '当日のイベント保険', department: '総務課', by: 'u-full', bank: 'ゴウセイホケン' },
  { form: 'income', daysAgo: 75, amountYen: 45_000, money: '普通預金', account: '新入生寄付金', counterparty: '新入生（一括）', memo: '新入生からの寄付', department: '', by: 'u-editor-c', bank: 'フリコミ シンニユウセイキフ' },
  { form: 'income', daysAgo: 50, amountYen: 150_000, money: '普通預金', account: '補助金収入', counterparty: '合成大学（例）', memo: '大学からの活動補助金', department: '', by: 'u-full', bank: 'フリコミ ゴウセイダイガク' },
  { form: 'income', daysAgo: 5, amountYen: 8, money: '普通預金', account: '受取利息', counterparty: '', memo: '普通預金の利息', department: '', by: 'u-editor-c', bank: 'リソク' },
  { form: 'transfer', daysAgo: 30, amountYen: 30_000, money: '普通預金', account: '現金', counterparty: '', memo: '小口現金の補充', department: '', by: 'u-full', bank: 'ATM ヒキダシ' },
  { form: 'expense', daysAgo: 12, amountYen: 4_620, money: '現金', account: '消耗品費', counterparty: '合成ホームセンター', memo: 'ゴミ袋・軍手', department: '当日運営課', by: 'u-editor-c' },
  { form: 'expense', daysAgo: 40, amountYen: 2_750, money: '現金', account: '事務用品費', counterparty: '合成文具店', memo: 'コピー用紙', department: '総務課', by: 'u-full' },
  { form: 'expense', daysAgo: 45, amountYen: 1_280, money: '現金', account: '旅費交通費', counterparty: '合成バス（例）', memo: '打ち合わせの交通費', department: '渉外課', by: 'u-editor-c' },
  { form: 'expense', daysAgo: 25, amountYen: 864, money: '現金', account: '会議費', counterparty: '合成コンビニ（例）', memo: '打ち合わせの飲み物', department: '企画部', by: 'u-full' },
  { form: 'income', daysAgo: 8, amountYen: 6_000, money: '現金', account: '雑収入', counterparty: '合成リサイクル（例）', memo: '使わなくなった備品の売却', department: '総務課', by: 'u-editor-c' },
  { form: 'expense', daysAgo: 3, amountYen: 2_200, money: '現金', account: '雑費', counterparty: '合成修理サービス（例）', memo: '当日の備品の修理', department: '当日運営課', by: 'u-full' },
];

/** 後払いの費用 1 件: 版 '1' は 賃借料／未払金 の仕訳（振替）、版 '2' は未払（支払う予定）。 */
const DEMO_PAYABLE = { daysAgo: 2, dueInDays: 20, amountYen: 55_000, account: '賃借料', counterparty: '合成音響サービス（例）', memo: '音響機材の利用料（後払い）', department: '企画部', by: 'u-full' } as const;

interface DemoClaim {
  claimant: string;
  daysAgo: number;
  amountYen: number;
  payee: string;
  purpose: string;
  department: string;
  account: string;
  preapproval: string;
  /** 承認する人と、使った日の何日後か。 */
  approve?: { by: string; after: number };
  /** 返金する人・使った日の何日後か・どの口座から。承認のあとだけ。 */
  pay?: { by: string; after: number; money: MoneyName };
  /** 差し戻す人と理由。 */
  reject?: { by: string; note: string };
}

/**
 * 立替精算。u-full が承認できる「確認待ち」は u-full 以外の名義（本人以外の確認、not-self.ts）。u-full 名義の確認待ちも
 * 1 件置き、u-full には承認できず、ほかの確定の権限の人（u-editor-c）が承認する形を見せる。承認と返金も申請者以外。
 */
export const DEMO_CLAIMS: readonly DemoClaim[] = [
  { claimant: 'u-editor-a', daysAgo: 4, amountYen: 1_540, payee: '合成ホームセンター', purpose: 'ガムテープと養生テープ（会場の設営）', department: '当日運営課', account: '消耗品費', preapproval: '' },
  { claimant: 'u-viewer-b', daysAgo: 18, amountYen: 640, payee: '合成バス（例）', purpose: '協賛のお願いに行ったときのバス代', department: '渉外課', account: '旅費交通費', preapproval: '', approve: { by: 'u-full', after: 3 } },
  { claimant: 'u-noaccess-d', daysAgo: 30, amountYen: 4_800, payee: '合成ホームセンター', purpose: '看板用のベニヤ板とペンキ', department: '広報課', account: '消耗品費', preapproval: '役員会で承認済み（デモ）', approve: { by: 'u-editor-c', after: 2 }, pay: { by: 'u-full', after: 8, money: '現金' } },
  { claimant: 'u-editor-c', daysAgo: 45, amountYen: 1_650, payee: '合成文具店', purpose: '名札ケース 50 個', department: '総務課', account: '事務用品費', preapproval: '', approve: { by: 'u-full', after: 1 }, pay: { by: 'u-full', after: 7, money: '現金' } },
  { claimant: 'u-editor-a', daysAgo: 10, amountYen: 1_800, payee: '合成スーパー（例）', purpose: '打ち上げの飲み物', department: '企画部', account: '会議費', preapproval: '', reject: { by: 'u-editor-c', note: '打ち上げの費用は各自の負担のため、立替精算の対象外です。' } },
  { claimant: 'u-full', daysAgo: 2, amountYen: 1_320, payee: '合成文具店', purpose: '受付用のクリップボード 2 枚', department: '総務課', account: '事務用品費', preapproval: '' },
];

interface DemoFile {
  name: string;
  /** png: 合成のレシートの絵（数は絵の種）、pdf: 1 ページの PDF の文字（ASCII）、pages: 複数ページの PDF。 */
  file: { png: number } | { pdf: string[] } | { pages: string[][] };
  fields: { kind: FileboxKind; docDaysAgo?: number; amountYen?: number; partner?: string; memo?: string } | null;
  by: string;
  daysAgo: number;
  /** 添付する取引（DEMO_ENTRIES の番号、1 から）、無視（対象外）、未処理のまま。 */
  then: { attach: number } | 'ignore' | 'open';
}

/** 証憑: 添付済み 3・未処理 5（中身を書いたもの 3、書いていないもの 2。うち 1 つは 3 ページの PDF）・対象外 1。 */
export const DEMO_FILES: readonly DemoFile[] = [
  { name: '請求書_合成印刷_パンフレット.pdf', file: { pdf: ['INVOICE', 'Gousei Insatsu Co.', 'Pamphlets A4 x 1,000', 'Total 88,000 JPY'] }, fields: { kind: 'invoice', docDaysAgo: 40, amountYen: 88_000, partner: '合成印刷株式会社', memo: 'パンフレット印刷' }, by: 'u-editor-c', daysAgo: 38, then: { attach: 2 } },
  { name: 'IMG_0201.png', file: { png: 5 }, fields: { kind: 'receipt', docDaysAgo: 20, amountYen: 165_000, partner: '合成レンタル株式会社（例）', memo: 'テント・長机のレンタル' }, by: 'u-full', daysAgo: 19, then: { attach: 1 } },
  { name: 'IMG_0202.png', file: { png: 6 }, fields: { kind: 'receipt', docDaysAgo: 12, amountYen: 4_620, partner: '合成ホームセンター', memo: 'ゴミ袋・軍手' }, by: 'u-editor-a', daysAgo: 11, then: { attach: 11 } },
  { name: '見積書_合成音響サービス.pdf', file: { pdf: ['QUOTATION', 'Gousei Onkyo Service', 'PA system, 1 day', 'Total 55,000 JPY'] }, fields: { kind: 'quote', docDaysAgo: 9, amountYen: 55_000, partner: '合成音響サービス（例）', memo: '音響機材の利用料' }, by: 'u-full', daysAgo: 9, then: 'open' },
  { name: 'IMG_0203.png', file: { png: 7 }, fields: { kind: 'receipt', docDaysAgo: 25, amountYen: 864, partner: '合成コンビニ（例）', memo: '打ち合わせの飲み物' }, by: 'u-viewer-b', daysAgo: 24, then: 'open' },
  { name: '請求書_合成運送.pdf', file: { pdf: ['INVOICE', 'Gousei Unso', 'Delivery of equipment', 'Total 3,300 JPY'] }, fields: { kind: 'invoice', docDaysAgo: 16, amountYen: 3_300, partner: '合成運送（例）', memo: '機材の配送' }, by: 'u-editor-c', daysAgo: 15, then: 'open' },
  { name: 'スキャン_領収書3枚.pdf', file: { pages: [['RECEIPT', 'Gousei Bunguten', 'Total 2,750 JPY'], ['RECEIPT', 'Gousei Bus', 'Total 1,280 JPY'], ['RECEIPT', 'Gousei Shuri Service', 'Total 2,200 JPY']] }, fields: null, by: 'u-full', daysAgo: 2, then: 'open' },
  { name: 'IMG_0204.png', file: { png: 8 }, fields: null, by: 'u-noaccess-d', daysAgo: 1, then: 'open' },
  { name: 'IMG_0205.png', file: { png: 9 }, fields: { kind: 'other', memo: 'ピンぼけのため撮り直した' }, by: 'u-editor-a', daysAgo: 11, then: 'ignore' },
];

/** 帳簿にない明細の行（手数料・帳簿にまだない入金・ATM の入金）。符号つき（入金が正）。 */
const STATEMENT_ONLY: readonly { daysAgo: number; description: string; signedYen: number }[] = [
  { daysAgo: 14, description: 'フリコミテスウリヨウ', signedYen: -440 },
  { daysAgo: 6, description: 'フリコミ ゴウセイケンキユウカイ', signedYen: 4_560 },
  { daysAgo: 1, description: 'ATM ニユウキン', signedYen: 3_000 },
];

interface Book {
  store: BooksStore;
  ctx: DemoExtrasContext;
  /** 版 '2'（単式の帳簿）か。 */
  ledger: boolean;
  today: string;
  yearStart: string;
  startMonth: number;
  /** n 日前。年度の初日より前にはしない。 */
  ago: (days: number) => string;
  /** その日から n 日後。今日より後にはしない。 */
  later: (day: string, days: number) => string;
  at: (day: string) => string;
  id: (accountName: string) => string;
  person: (id: string) => User;
}

/**
 * 会計の帳簿に合成データを足す（取引・後払い・立替・証憑・明細）。版 '1' と '2' のどちらの帳簿でも呼べる（中で版を見る）。
 * 科目が揃っていない帳簿（既存の種の前）と、利用者がいないときは何もしない。
 */
export function addBooksLedgerExtras(store: BooksStore, ctx: DemoExtrasContext): void {
  const fallback = personOf(ctx.users, '');
  if (!fallback) return;
  const byName = new Map(store.accounts().map((a) => [a.name, a.id]));
  if (!DEMO_ENTRIES.every((e) => byName.has(e.money) && byName.has(e.account))) return;
  const today = tokyoDate(ctx.now);
  const startMonth = store.fiscalStartMonth();
  const yearStart = fiscalRange(fiscalYearOf(today, startMonth), startMonth).from;
  const b: Book = {
    store,
    ctx,
    ledger: bookMode(store) === 'ledger',
    today,
    yearStart,
    startMonth,
    ago: (days) => {
      const d = shiftDay(today, -days);
      return d < yearStart ? yearStart : d;
    },
    later: (day, days) => {
      const d = shiftDay(day, days);
      return d > today ? today : d;
    },
    at: (day) => stampOf(day, ctx.now),
    id: (name) => {
      const found = byName.get(name);
      if (!found) throw new Error(`demo account ${name}`);
      return found;
    },
    person: (id) => personOf(ctx.users, id) ?? fallback,
  };
  addEntries(b);
  addClaims(b);
  addFiles(b);
  addStatementLines(b);
}

/** 取引 16 件と後払い 1 件。印: 1 件目の仕訳か取引（版を切り替えたあとに呼ばれても二重にしない）。 */
function addEntries(b: Book): void {
  if (b.store.journalByToken(journalToken(0)) || LedgerStore.of(b.store).txByToken(txToken(0))) return;
  const p = DEMO_PAYABLE;
  const payableOn = b.ago(p.daysAgo);
  const payableBy = b.person(p.by).id;
  if (b.ledger) {
    const ledger = LedgerStore.of(b.store);
    DEMO_ENTRIES.forEach((e, i) => {
      const date = b.ago(e.daysAgo);
      const move = e.form === 'transfer';
      createTx(
        ledger,
        {
          kind: e.form === 'transfer' ? 'move' : e.form,
          date,
          accrualDate: date,
          amountYen: e.amountYen,
          accountId: b.id(e.money),
          toAccountId: move ? b.id(e.account) : null,
          categoryId: move ? null : b.id(e.account),
          toCategoryId: null,
          counterparty: e.counterparty,
          memo: e.memo,
          department: e.department,
          source: 'manual',
          sourceRef: null,
        },
        { by: 'manual', actor: b.person(e.by).id, now: b.at(date), clientToken: txToken(i) },
      );
    });
    if (!ledger.itemByOwner('migration', PAYABLE_REF)) {
      openItem(
        ledger,
        { kind: 'payable', owner: 'migration', ownerRef: PAYABLE_REF, accrualDate: payableOn, dueDate: shiftDay(b.today, p.dueInDays), amountYen: p.amountYen, categoryId: b.id(p.account), counterparty: p.counterparty, memo: p.memo, department: p.department },
        { actor: payableBy, now: b.at(payableOn) },
      );
    }
    return;
  }
  const account = (id: string | null) => (id ? b.store.account(id) : null);
  const journal = (input: EntryInput, token: string, actor: string) =>
    b.store.createJournal(entryJournal(input, account, fiscalYearOf(input.date, b.startMonth)), token, actor, b.at(input.date));
  const blank = { moneyAccountId: null, accountId: null, toMoneyAccountId: null, debitAccountId: null, creditAccountId: null };
  DEMO_ENTRIES.forEach((e, i) => {
    const move = e.form === 'transfer';
    const input: EntryInput = {
      ...blank,
      form: e.form,
      date: b.ago(e.daysAgo),
      amountYen: e.amountYen,
      moneyAccountId: b.id(e.money),
      accountId: move ? null : b.id(e.account),
      toMoneyAccountId: move ? b.id(e.account) : null,
      counterparty: e.counterparty,
      memo: e.memo,
      department: e.department,
    };
    journal(input, journalToken(i), b.person(e.by).id);
  });
  journal(
    { ...blank, form: 'journal', date: payableOn, amountYen: p.amountYen, debitAccountId: b.id(p.account), creditAccountId: b.id('未払金'), counterparty: p.counterparty, memo: p.memo, department: p.department },
    journalToken(DEMO_ENTRIES.length),
    payableBy,
  );
}

/** 立替 6 件（確認待ち 2・承認済み 1・返金済み 2・差し戻し 1）。印: 1 件目の申請の clientToken。 */
function addClaims(b: Book): void {
  const claims = claimsStore(b.store);
  if (claims.claimByToken(claimToken(0))) return;
  const owedId = b.store.setting<string | null>('claimAccountId', null);
  const owed = owedId ? b.store.account(owedId) : null;
  DEMO_CLAIMS.forEach((c, i) => {
    const claimant = b.person(c.claimant);
    const spending = b.store.account(b.id(c.account))!;
    const spentOn = b.ago(c.daysAgo);
    let row = claims.createClaim(
      { spentOn, amountYen: c.amountYen, payee: c.payee, purpose: c.purpose, department: c.department, accountId: spending.id, preapproval: c.preapproval },
      fiscalYearOf(spentOn, b.startMonth),
      { id: claimant.id, name: claimant.displayName },
      claimToken(i),
      b.at(spentOn),
    );
    if (c.reject) {
      claims.setClaimState(row.id, row.version, ['submitted'], 'rejected', c.reject.note, b.person(c.reject.by).id, b.at(b.later(spentOn, 1)), 'claim_rejected');
      return;
    }
    // 本人以外の確認（not-self.ts）: 承認と返金は申請者でない人だけ（いなければ確認待ちのまま）。
    const approver = c.approve ? b.person(c.approve.by) : null;
    if (!c.approve || !approver || approver.id === claimant.id) return;
    const approvedAt = b.at(b.later(spentOn, c.approve.after));
    if (b.ledger) row = claims.approveClaimInLedger(row.id, row.version, spending.id, approver.id, approvedAt)!;
    else if (owed) row = claims.approveClaim(row.id, row.version, spending.id, (cl) => claimAccrualJournal(cl, spending, owed, fiscalYearOf(cl.spent_on, b.startMonth)), approver.id, approvedAt)!;
    else return;
    const payer = c.pay ? b.person(c.pay.by) : null;
    if (!c.pay || !payer || payer.id === claimant.id) return;
    const paidOn = b.later(spentOn, c.pay.after);
    const money = b.store.account(b.id(c.pay.money))!;
    const items = [{ id: row.id, expectedVersion: row.version }];
    if (b.ledger) claims.payClaimsInLedger(items, paidOn, money.id, payer.id, b.at(paidOn));
    else claims.payClaims(items, paidOn, money.id, (cl) => claimPaymentJournal(cl, owed!, money, paidOn, fiscalYearOf(paidOn, b.startMonth)), payer.id, b.at(paidOn));
  });
}

/** 証憑 9 件。印: 1 件目のファイル名の証憑。添付先は取引の clientToken で探す（無ければ未処理のまま）。 */
function addFiles(b: Book): void {
  const files = fileboxStore(b.store);
  if (files.list('all', 0, 10_000).some((r) => r.file_name === DEMO_FILES[0]!.name)) return;
  const ledger = LedgerStore.of(b.store);
  const targetOf = (entry: number): FileboxTarget | null => {
    if (b.ledger) {
      const t = ledger.txByToken(txToken(entry - 1));
      return t ? { kind: 'tx', id: t.id } : null;
    }
    const j = b.store.journalByToken(journalToken(entry - 1));
    return j ? { kind: 'journal', id: j.id } : null;
  };
  for (const f of DEMO_FILES) {
    const actor = b.person(f.by).id;
    const now = b.at(b.ago(f.daysAgo));
    const fields: FileboxFields | null = f.fields
      ? { kind: f.fields.kind, docDate: f.fields.docDaysAgo === undefined ? null : b.ago(f.fields.docDaysAgo), amountYen: f.fields.amountYen ?? null, partner: f.fields.partner ?? '', memo: f.fields.memo ?? '' }
      : null;
    const pages = 'pages' in f.file ? f.file.pages : null;
    const file =
      'png' in f.file
        ? { name: f.name, type: 'image/png' as const, data: demoReceiptPng(f.file.png) }
        : { name: f.name, type: 'application/pdf' as const, data: pages ? demoPagesPdf(pages) : demoInvoicePdf('pdf' in f.file ? f.file.pdf : []) };
    const row = files.add(file, fields, actor, now, null, null, pages ? pages.length : null);
    if (f.then === 'ignore') files.ignore(row.id, row.version, actor, now);
    else if (f.then !== 'open') {
      const target = targetOf(f.then.attach);
      if (target) files.attach(row.id, row.version, target, actor, now);
    }
  }
}

/**
 * 普通預金の明細 13 行（帳簿の普通預金の取引 10 件と、帳簿にない 3 行）。既存の明細の最後の行の残高から続け、日付は
 * その行より前にしない（残高が並びのとおりに続くように）。印: 同じ名前の取り込み。
 */
function addStatementLines(b: Book): void {
  const statements = new StatementsStore(b.store);
  if (statements.imports(10_000).some((i) => i.label === STATEMENT_LABEL)) return;
  const accountId = b.id('普通預金');
  const before = statements.linesOf(accountId);
  const last = before[before.length - 1];
  const from = last && last.date > b.yearStart ? last.date : b.yearStart;
  const rows = [
    ...DEMO_ENTRIES.filter((e) => e.money === '普通預金' && e.bank).map((e) => ({ daysAgo: e.daysAgo, description: e.bank!, signedYen: e.form === 'income' ? e.amountYen : -e.amountYen })),
    ...STATEMENT_ONLY,
  ]
    .map((r, i) => {
      const day = b.ago(r.daysAgo);
      return { ...r, i, date: day < from ? from : day };
    })
    .sort((x, y) => x.date.localeCompare(y.date) || x.i - y.i);
  let balance: number | null = last ? last.balanceYen : null;
  const seen = new Map<string, number>();
  const lines: NewStatementLine[] = rows.map((r, n) => {
    if (balance !== null) balance += r.signedYen;
    const fields = { direction: r.signedYen > 0 ? ('in' as const) : ('out' as const), date: r.date, description: r.description, amountYen: Math.abs(r.signedYen), balanceYen: balance };
    const base = lineKey(fields);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { line: n + 2, ...fields, dupKey: base, lineKey: lineKey(fields, occurrence) };
  });
  // 同じ日の行の並びは取り込みの時刻で決まる: 既存の取り込みより後にする（同じ起動の中でも順が揺れないように）。
  const lastAt = statements.lastImportAt().get(accountId);
  const at = lastAt && Date.parse(lastAt) >= Date.parse(b.ctx.now) ? new Date(Date.parse(lastAt) + 1).toISOString() : b.ctx.now;
  b.store.tx(() => {
    statements.addImport(accountId, STATEMENT_LABEL, lines, b.person('u-editor-c').id, at);
  });
}

/** デモの帳簿の普通預金の口座番号（架空）。模擬の銀行の 2 つ目の口座も、この番号。 */
export const DEMO_BOOK_ACCOUNT_NUMBER = '0000002';

/** 模擬の銀行だけにある普通預金の行（帳簿にはまだ取り込んでいない）。日付は、模擬の銀行を最初に開いた日。 */
const BANK_ONLY: readonly { remarks: string; signedYen: number }[] = [
  { remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲｼﾔｼﾝﾌﾞ', signedYen: 6_000 },
  { remarks: 'ｺﾞｳｾｲｳﾝｿｳ', signedYen: -2_750 },
  { remarks: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', signedYen: -440 },
];

/**
 * 模擬の銀行（bank.ts）の 2 つ目の口座の明細（2026-12-24）: デモで取り込み済みの普通預金の明細と、その続き。「銀行から
 * （API）」で取り込むと、取り込み済みの行は除かれ、続きの行だけが入る。普通預金には、その口座と同じ架空の口座番号を入れる
 * （すでに番号があれば変えない）。普通預金の明細が無ければ空（この口座は無い）。
 * 摘要の書き方が CSV と API で違う例として、最後の取り込み済みの行だけ、銀行の側の摘要を変えてある。
 */
export function demoBankLines(store: BooksStore, anchor: string, now: string): DemoStatementRow[] {
  const statements = new StatementsStore(store);
  const seeded = new Set(statements.imports(10_000).filter((i) => i.label === STATEMENT_LABEL || i.label === DEMO_STATEMENT_LABEL).map((i) => i.id));
  const lines = statements.liveLines().filter((l) => seeded.has(l.importId) && l.balanceYen !== null);
  const last = lines.at(-1);
  if (!last) return [];
  if (!accountNumbers(store).has(last.accountId)) store.tx(() => setAccountNumber(store, last.accountId, DEMO_BOOK_ACCOUNT_NUMBER, 'u-editor-c', now));
  const rows = lines.map((l): DemoStatementRow => ({ date: l.date, type: l.direction === 'in' ? '1' : '2', remarks: l === last ? `${l.description} ｺﾞｳｾｲｼﾃﾝ` : l.description, amountYen: l.amountYen, balanceYen: l.balanceYen! }));
  let balance = last.balanceYen!;
  for (const r of BANK_ONLY) {
    balance += r.signedYen;
    rows.push({ date: anchor > last.date ? anchor : last.date, type: r.signedYen > 0 ? '1' : '2', remarks: r.remarks, amountYen: Math.abs(r.signedYen), balanceYen: balance });
  }
  return rows;
}
