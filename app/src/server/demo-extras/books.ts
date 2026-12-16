import type { ContactInput } from '../../shared/contacts.js';
import { orgNameKey, type OrgInput } from '../../shared/organizations.js';
import { depositKey, normalizePayerName, tokyoDate, type AccountingPermission } from '../../shared/payments.js';
import type { ContactsStore } from '../contacts/store.js';
import { confirmInvoicePayment } from '../payments/confirm.js';
import type { DemoBooks } from '../payments/demo.js';
import type { PaymentsStore } from '../payments/store.js';
import { addBooksLedgerExtras, personOf, shiftDay, stampOf } from './books-ledger.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';

// 会計まわりの追加の合成データ（デモの追加層、2026-12-16）: u-full の会計の権限（確定・証憑）、連絡先 11、今年度の団体 8、
// 請求 6（未入金・一部入金・入金済み）、入金の明細 5 行、そして帳簿（books-ledger.ts）。openDemoBooks の種のあとに呼ぶ。
// 冪等: 部分ごとに印を見て、あれば何もしない（権限は u-full への権限の記録、連絡先は 1 件目のアドレス、団体と請求は
// 1 件目の請求の clientToken、帳簿は books-ledger.ts）。人・団体はすべて架空、アドレスは予約ドメイン（.example）だけ。

/** u-full に足す会計の権限（会計を見るは確定に含まれる）。 */
export const FULL_ACCOUNTING_PERMISSIONS: readonly AccountingPermission[] = ['accounting.confirm', 'accounting.filebox'];

export const invoiceToken = (i: number) => `demo-extra-invoice-${String(i + 1).padStart(4, '0')}`;
export const DEPOSIT_IMPORT_LABEL = '合成の入出金明細（デモ・追加）';

/**
 * 会計まわりの追加データ（権限・連絡先・団体・請求・入金・帳簿）。起動のたびに呼んでよい（2 回目からは何も足さない）。
 * 版 '1' と版 '2'（SMM_DEMO_BOOKS_VERSION=2）のどちらで開いた帳簿でもよい（帳簿の版は中で読む）。
 */
export function addBooksDemoExtras(books: DemoBooks, ctx: DemoExtrasContext): void {
  if (ctx.users.length === 0) return;
  grantFullUser(books.payments, ctx);
  addContacts(books.contacts, ctx);
  addPayments(books, ctx);
  addBooksLedgerExtras(books.ledger, ctx);
}

/** u-full に会計の確定と証憑の権限。印: u-full への権限の記録（後で外されても戻さない）。 */
function grantFullUser(payments: PaymentsStore, ctx: DemoExtrasContext): void {
  if (!ctx.users.some((u) => u.id === FULL_USER_ID)) return;
  if (payments.accessEvents(10_000).some((e) => e.target_kind === 'user' && e.target === FULL_USER_ID)) return;
  const actor = personOf(ctx.users, '')!.id;
  const have = new Set(payments.grants().filter((g) => g.user_id === FULL_USER_ID).map((g) => g.permission));
  for (const permission of FULL_ACCOUNTING_PERMISSIONS) {
    if (have.has(permission)) continue;
    const next = payments.setAccess(payments.accessRevision(), { kind: 'user', id: FULL_USER_ID }, permission, true, actor, ctx.now);
    if (next === 'conflict') return;
  }
}

interface DemoContact {
  category: ContactInput['category'];
  organization: string;
  section: string;
  name: string;
  nameKana: string;
  address: string;
  tag: string;
  notes: string;
}

/** 連絡先: 協賛の担当者・出展団体の窓口・業者・大学の窓口。1 件目のアドレスが印。 */
export const DEMO_CONTACTS: readonly DemoContact[] = [
  { category: 'external', organization: '合成製薬株式会社（例）', section: '広報部', name: '合成 次郎', nameKana: 'ごうせい じろう', address: 'jiro@pharma-sponsor.example', tag: '協賛', notes: '協賛は毎年。請求書は PDF で送る。' },
  { category: 'external', organization: '合成ドラッグストア（例）', section: '総務課', name: '見本 三郎', nameKana: 'みほん さぶろう', address: 'saburo@drugstore.example', tag: '協賛', notes: '分割での入金の相談あり。' },
  { category: 'external', organization: '合成薬局（例）', section: '店舗運営部', name: '試験 桃子', nameKana: 'しけん ももこ', address: 'momoko@pharmacy.example', tag: '協賛', notes: '' },
  { category: 'external', organization: '合成出版（例）', section: '編集部', name: '例示 四郎', nameKana: 'れいじ しろう', address: 'shiro@publisher.example', tag: '協賛', notes: '広告の原稿は 2 週間前まで。' },
  { category: 'exhibitor', organization: '合成研究会「サンプル」', section: '代表', name: '見本 五月', nameKana: 'みほん さつき', address: 'sample-lab@club.example', tag: '出展', notes: '' },
  { category: 'exhibitor', organization: '合成同好会「デモ」', section: '会計', name: '試験 六花', nameKana: 'しけん りっか', address: 'demo-club@club.example', tag: '出展', notes: '出展料の振込がまだ。' },
  { category: 'external', organization: '合成音響サービス（例）', section: '営業部', name: '架空 七海', nameKana: 'かくう ななみ', address: 'sound@av-vendor.example', tag: '業者', notes: '見積は当日の 1 日分。' },
  { category: 'external', organization: '合成レンタル株式会社（例）', section: '営業課', name: '架空 八郎', nameKana: 'かくう はちろう', address: 'rental@rental-vendor.example', tag: '業者', notes: 'テント・長机。前日の搬入。' },
  { category: 'external', organization: '合成大学（例）', section: '学生支援課', name: '例示 九美', nameKana: 'れいじ くみ', address: 'support@univ.example', tag: '大学', notes: '活動補助金の窓口。' },
  { category: 'external', organization: '合成印刷株式会社', section: '営業部', name: '見本 十和', nameKana: 'みほん とわ', address: 'sales@printing.example', tag: '業者', notes: 'ポスター・パンフレットの印刷。' },
  { category: 'external', organization: '合成後援会', section: '事務局', name: '試験 一葉', nameKana: 'しけん かずは', address: 'office@supporters.example', tag: '寄付', notes: '' },
];

function addContacts(contacts: ContactsStore, ctx: DemoExtrasContext): void {
  if (contacts.byAddresses([DEMO_CONTACTS[0]!.address]).length > 0) return;
  DEMO_CONTACTS.forEach((c, i) => {
    const actor = personOf(ctx.users, i % 2 === 0 ? 'u-editor-a' : 'u-full')!.id;
    contacts.create(
      { category: c.category, organization: c.organization, section: c.section, name: c.name, nameKana: c.nameKana, emails: [{ label: '', address: c.address }], phones: [], postalCode: '', address: '', tags: [c.tag], notes: c.notes },
      actor,
      ctx.now,
    );
  });
}

interface DemoOrg extends Omit<OrgInput, 'fiscalYear' | 'ownerId' | 'contactId' | 'nextDue'> {
  owner: string;
  /** 連絡先（DEMO_CONTACTS のアドレス）。 */
  contact: string;
  /** 次の期限: 今日から何日後か。 */
  nextDueIn: number | null;
}

/** 今年度の団体。協賛・出展団体の状態は ORG_STAGES の語（請求済みの 2 つは入金の確定で入金済みに進む）。 */
export const DEMO_ORGS: readonly DemoOrg[] = [
  { kind: 'sponsor', name: '合成製薬株式会社（例）', department: '渉外課', owner: 'u-editor-a', contact: 'jiro@pharma-sponsor.example', status: '請求済み', amountYen: 500_000, content: '広告（特大）・ブース', nextAction: '入金の確認', nextDueIn: 7, notes: '' },
  { kind: 'sponsor', name: '合成ドラッグストア（例）', department: '渉外課', owner: 'u-full', contact: 'saburo@drugstore.example', status: '請求済み', amountYen: 200_000, content: '広告（大）', nextAction: '残りの入金の確認', nextDueIn: 10, notes: '2 回に分けて振り込むと連絡あり。' },
  { kind: 'sponsor', name: '合成薬局（例）', department: '渉外課', owner: 'u-editor-c', contact: 'momoko@pharmacy.example', status: '請求済み', amountYen: 50_000, content: '広告（小）', nextAction: '入金の確認', nextDueIn: 23, notes: '' },
  { kind: 'sponsor', name: '合成出版（例）', department: '渉外課', owner: 'u-editor-a', contact: 'shiro@publisher.example', status: '請求済み', amountYen: 100_000, content: '広告（中）', nextAction: '入金の確認', nextDueIn: 30, notes: '' },
  { kind: 'exhibitor', name: '合成研究会「サンプル」', department: '企画部', owner: 'u-viewer-b', contact: 'sample-lab@club.example', status: '請求済み', amountYen: 5_000, content: '展示（教室 1 つ）', nextAction: '出展料の入金の確認', nextDueIn: 5, notes: '' },
  { kind: 'exhibitor', name: '合成同好会「デモ」', department: '企画部', owner: 'u-editor-c', contact: 'demo-club@club.example', status: '請求済み', amountYen: 5_000, content: '模擬店', nextAction: '出展料の督促', nextDueIn: 3, notes: '期日を過ぎている。' },
  { kind: 'vendor', name: '合成音響サービス（例）', department: '企画部', owner: 'u-full', contact: 'sound@av-vendor.example', status: '見積を受けた', amountYen: 55_000, content: '音響機材一式（当日 1 日）', nextAction: '発注書を送る', nextDueIn: 5, notes: '' },
  { kind: 'university', name: '合成大学（例）', department: '総務課', owner: 'u-admin', contact: 'support@univ.example', status: '補助金を受けた', amountYen: 150_000, content: '活動補助金', nextAction: '使い道の報告書を出す', nextDueIn: 40, notes: '' },
];

interface DemoDeposit {
  key: string;
  daysAgo: number;
  /** 銀行の書き方（半角）。取り込みと同じく NFKC にして入れる。 */
  description: string;
  amountYen: number;
}

/** 2 回目の明細の取り込み（入金 5 行）。 */
const DEMO_DEPOSITS: readonly DemoDeposit[] = [
  { key: 'lab', daysAgo: 26, description: 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷﾕｳｶｲ', amountYen: 4_560 },
  { key: 'pharma', daysAgo: 12, description: 'ﾌﾘｺﾐ ｺﾞｳｾｲｾｲﾔｸ(ｶ', amountYen: 500_000 },
  { key: 'drug', daysAgo: 5, description: 'ｺﾞｳｾｲﾄﾞﾗﾂｸﾞｽﾄｱ(ｶ', amountYen: 100_000 },
  { key: 'club', daysAgo: 3, description: 'ｺﾞｳｾｲﾄﾞｳｺｳｶｲ', amountYen: 5_000 },
  { key: 'atm', daysAgo: 2, description: 'ATM ﾆﾕｳｷﾝ', amountYen: 3_000 },
];

interface DemoInvoice {
  org: string;
  amountYen: number;
  issuedDaysAgo: number;
  /** 期日: 今日から何日後（負なら過ぎている）。 */
  dueIn: number;
  payerKana: string;
  memo: string;
  /** 確定する入金と確定する人。shortNote は手数料などの差額を認めるときの理由。 */
  confirm?: { deposit: string; by: string; shortNote?: string };
}

/** 請求: 入金済み 2（1 つは振込手数料の差額を認めた）・一部入金 1・未入金 3（1 つは期日を過ぎ、入金の候補が来ている）。 */
export const DEMO_INVOICES: readonly DemoInvoice[] = [
  { org: '合成製薬株式会社（例）', amountYen: 500_000, issuedDaysAgo: 40, dueIn: -10, payerKana: 'ゴウセイセイヤク', memo: '広告（特大）・ブース', confirm: { deposit: 'pharma', by: 'u-editor-c' } },
  { org: '合成ドラッグストア（例）', amountYen: 200_000, issuedDaysAgo: 30, dueIn: 10, payerKana: 'ゴウセイドラツグストア', memo: '広告（大）', confirm: { deposit: 'drug', by: 'u-full' } },
  { org: '合成薬局（例）', amountYen: 50_000, issuedDaysAgo: 7, dueIn: 23, payerKana: 'ゴウセイヤツキヨク', memo: '広告（小）' },
  { org: '合成研究会「サンプル」', amountYen: 5_000, issuedDaysAgo: 45, dueIn: -25, payerKana: 'ゴウセイケンキユウカイ', memo: '出展料', confirm: { deposit: 'lab', by: 'u-editor-c', shortNote: '振込手数料 440 円を差し引いた入金（先方と確認済み）' } },
  { org: '合成同好会「デモ」', amountYen: 5_000, issuedDaysAgo: 45, dueIn: -25, payerKana: 'ゴウセイドウコウカイ', memo: '出展料' },
  { org: '合成出版（例）', amountYen: 100_000, issuedDaysAgo: 1, dueIn: 30, payerKana: 'ゴウセイシユツパン', memo: '広告（中）' },
];

/** 請求と関係のない入金（対象外にする）。 */
const EXCLUDED_DEPOSIT = { key: 'atm', by: 'u-editor-c', note: '物品の売上を現金で預け入れたもの（請求とは関係ない）' } as const;

/** 団体 8・請求 6・入金 5 行と、その確定。印: 1 件目の請求の clientToken。 */
function addPayments(books: DemoBooks, ctx: DemoExtrasContext): void {
  const p = books.payments;
  if (p.invoiceByToken(invoiceToken(0))) return;
  const today = tokyoDate(ctx.now);
  // 入金確認の年度は暦年（既存の種 seedDemoBooks と同じ）。
  const year = Number(today.slice(0, 4));
  const floor = `${year}-01-01`;
  const ago = (days: number) => {
    const d = shiftDay(today, -days);
    return d < floor ? floor : d;
  };
  const due = (days: number) => (days < 0 ? ago(-days) : shiftDay(today, days));
  const who = (id: string) => personOf(ctx.users, id)!.id;
  const known = new Set(ctx.users.map((u) => u.id));
  const contactIds = new Map(books.contacts.byAddresses(DEMO_ORGS.map((o) => o.contact)).map((f) => [f.address, f.row.id]));

  const orgIds = new Map<string, string>();
  for (const o of DEMO_ORGS) {
    const existing = books.organizations.byNameKey(year, orgNameKey(o.name))[0];
    const data: OrgInput = {
      kind: o.kind,
      fiscalYear: year,
      name: o.name,
      department: o.department,
      ownerId: known.has(o.owner) ? o.owner : null,
      contactId: contactIds.get(o.contact) ?? null,
      status: o.status,
      amountYen: o.amountYen,
      content: o.content,
      nextAction: o.nextAction,
      nextDue: o.nextDueIn === null ? null : shiftDay(today, o.nextDueIn),
      notes: o.notes,
    };
    orgIds.set(o.name, existing?.id ?? books.organizations.create(data, who(o.owner), ctx.now).id);
  }

  const invoices = DEMO_INVOICES.map((inv, i) => {
    const issuedOn = ago(inv.issuedDaysAgo);
    const dueOn = due(inv.dueIn);
    const by = who(i % 2 === 0 ? 'u-editor-c' : 'u-full');
    return {
      inv,
      row: p.createInvoice(
        { orgId: orgIds.get(inv.org)!, number: '', amountYen: inv.amountYen, issuedOn, dueOn: dueOn < issuedOn ? issuedOn : dueOn, payerKana: inv.payerKana, memo: inv.memo },
        { name: inv.org, nameKey: orgNameKey(inv.org), fiscalYear: year },
        invoiceToken(i),
        by,
        stampOf(issuedOn, ctx.now),
      ),
    };
  });

  // 入金: 既存の取り込みの最後の残高から続ける。並びは日付順（同じ日は表の順）。
  const sorted = DEMO_DEPOSITS.map((d, i) => ({ ...d, i, bookedOn: ago(d.daysAgo) })).sort((a, b) => a.bookedOn.localeCompare(b.bookedOn) || a.i - b.i);
  let balance = p.deposits()[0]?.balance_yen ?? null;
  const rows = sorted.map((d, n) => {
    if (balance !== null) balance += d.amountYen;
    const r = { line: n + 2, bookedOn: d.bookedOn, description: d.description.normalize('NFKC'), amountYen: d.amountYen, balanceYen: balance };
    return { ...r, payerKey: normalizePayerName(r.description), dupKey: depositKey(r) };
  });
  const importId = p.addImport(DEPOSIT_IMPORT_LABEL, rows, who('u-editor-c'), ctx.now);
  const depositIds = new Map<string, string>();
  for (const d of p.deposits().filter((x) => x.import_id === importId)) depositIds.set(sorted[d.line - 2]!.key, d.id);

  for (const { inv, row } of invoices) {
    if (!inv.confirm) continue;
    const depositId = depositIds.get(inv.confirm.deposit);
    if (!depositId) continue;
    confirmInvoicePayment(p, books.organizations, {
      invoiceId: row.id,
      expectedVersion: row.version,
      depositIds: [depositId],
      acceptShort: inv.confirm.shortNote ? { note: inv.confirm.shortNote } : null,
      actor: who(inv.confirm.by),
      now: ctx.now,
    });
  }
  const excluded = depositIds.get(EXCLUDED_DEPOSIT.key);
  if (excluded) p.setExcluded(excluded, true, EXCLUDED_DEPOSIT.note, who(EXCLUDED_DEPOSIT.by), ctx.now);
}
