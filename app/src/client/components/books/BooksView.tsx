import { Fragment, useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { BooksMe, BooksSummary } from '../../../shared/books';
import type { PaymentsMe } from '../../../shared/payments';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { AccountingView } from '../payments/AccountingView';
import { AccountsSection } from './accounts/AccountsSection';
import { ClaimsSection } from './ClaimsSection';
import { FileboxSection } from './filebox/FileboxSection';
import { CurrentYearContext } from './common';
import { DepositsFlow, DepositsJournalsSection } from './DepositsFlow';
import { FeatureSwitches } from './FeatureSwitches';
import { ConversionSection } from './ledger/ConversionSection';
import { LedgerSection } from './LedgerSection';
import { TxSection } from './ledger/TxSection';
import { LedgerReportSection } from './ledger/ReportSection';
import { DepositsLedgerSection } from './ledger/DepositsLedgerSection';
import { YayoiLedgerSection } from './ledger/YayoiLedgerSection';
import { ReportsSection } from './ReportsSection';
import { TodoSection } from './TodoSection';
import { BooksSettingsSection } from './SettingsSection';
import { StatementRulesSection } from './statements/StatementRulesSection';
import { YayoiSection } from './YayoiSection';
import '../payments/payments.css';
import './books.css';

// 会計 (2026-11-05). Every member: their reimbursement claims (立替精算). The accounting section (会計を見る / 会計の確定):
// the accounts and the cash (口座), the receipts (証憑), the invoices and their deposits (請求), the books (帳簿), the
// reports (レポート), the settings and 弥生. A member
// without the accounting permission sees the claims only, without the switch. The counts on the switch are the things
// waiting for the accounting section (claims to check, deposits to book, entries not yet sent to 弥生).
// One year for the whole tab (2026-12-03): the payments screen takes it too, and every year picker lists the years
// around this fiscal year (CurrentYearContext), so a year looked at elsewhere is the year shown here.
// The sections are one list (2026-12-03, P0a): each part of 会計 adds its own line to BOOKS_SECTIONS below.

/** A section's key: the URL (#/books/<key>) and the switch's test id (books-section-<key>). */
export type BooksSection = string;

/** What a section's screen gets. */
export interface BooksSectionProps {
  me: BooksMe;
  year: number;
  onYear: (year: number) => void;
  /** The summary of the year (会計を見る only; null before it is read or without the permission). */
  summary: BooksSummary | null;
  /** After a write: the counts and the summary are read again. */
  onChanged: () => void;
  /** The payments screen's permissions (入金確認), once read. */
  payments: PaymentsMe | null;
  /** The summary's loading, failure and retry (やること says when the counts could not be read). */
  summaryState: BooksSummaryState;
  /** The sections this person sees, in the order of the tabs, and the way to open one. */
  sections: readonly BooksSectionDef[];
  onSection: (section: BooksSection) => void;
}

export type BooksSummaryState = ReturnType<typeof useLoader<BooksSummary | null>>;

export interface BooksSectionDef {
  key: BooksSection;
  /** The name on the switch. */
  label: string;
  /** Who sees it (the server checks every request again). */
  visible: (me: BooksMe, payments: PaymentsMe | null) => boolean;
  /** A part that is switched on one by one (books-features.ts): hidden while off. */
  feature?: string;
  /**
   * Which book the section works on (BooksMe.bookMode: 'journals' = 版 '1', 'ledger' = 版 '2' after the switch).
   * Absent: both. A screen of the old journals and its single-entry counterpart share the key (the same URL) and each
   * says its mode, so the switch changes the screen behind #/books/<key> (版2の画面の入口_v1.md).
   */
  mode?: BooksMe['bookMode'];
  /**
   * Where it stands in the row of screens (2026-12-05): 'home' = やること, 'work' = what comes in to be dealt with,
   * 'books' = the books and what they add up to, 'admin' = 弥生 and the settings. Absent: 'books'. A line splits the
   * groups.
   */
  group?: BooksGroup;
  /** One line on what the screen is for (the hover text on its tab, and its card on やること). */
  description?: string;
  /**
   * The line when it depends on what is switched on (2026-12-13): 口座 says 明細 only while 明細から記帳 is on. Read
   * once when the sections are listed; it takes the place of `description`.
   */
  describe?: (me: BooksMe) => string;
  /**
   * A step of another tab's work (2026-12-11): the key of the tab it is shown under. It has no tab of its own; that tab
   * is the current one while it is shown, and carries its count. Absent: a tab of its own. E.g. 入金から記帳 is the
   * second step of 請求 (`payments`), whose first step is 入金確認; the strip of steps (DepositsFlow) moves between them.
   */
  tab?: BooksSection;
  /** The count on the switch (nothing at 0), and what it counts, for the screen reader. */
  count?: (summary: BooksSummary) => number;
  countMeaning?: string;
  /** The short word shown with the count on the tab (未処理 3). Absent: the number alone. */
  countLabel?: string;
  render: (p: BooksSectionProps) => ReactNode;
}

export type BooksGroup = 'home' | 'work' | 'books' | 'admin';
const GROUP_ORDER: readonly BooksGroup[] = ['home', 'work', 'books', 'admin'];

/**
 * The sections in the order of the switch. A part adds one entry, e.g.
 * `{ key: 'filebox', label: '証憑', feature: 'filebox', group: 'work', visible: (me) => me.canView, count: (s) => s.sectionCounts.filebox ?? 0, countMeaning: '…', render: (p) => <FileboxSection {...p} /> },`
 * The tabs by the work done (2026-12-11, 委員長の決定・docs/ui-guidelines.md §11): やること｜口座・証憑・立替精算・請求｜
 * 帳簿・レポート｜設定・弥生会計連携 (弥生会計連携 until 弥生 is no longer run beside the books). A new part goes into
 * one of them (明細から記帳 into 口座, 書類 into 請求, 購入申請 into 立替精算), as a view of it or a step (`tab`), not
 * as a tab of its own.
 */
const BOOKS_SECTIONS: readonly BooksSectionDef[] = [
  {
    key: 'todo',
    label: 'やること',
    group: 'home',
    description: '待っているものと今年度の数字、会計の画面の案内です。',
    visible: (me) => me.canView,
    render: (p) => <TodoSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summaryState} sections={p.sections.filter((s) => s.key !== 'todo')} groups={inGroups} onSection={p.onSection} onChanged={p.onChanged} />,
  },
  {
    key: 'accounts',
    label: '口座',
    mode: 'ledger',
    group: 'work',
    describe: (me) =>
      switchedOn(me, 'statements')
        ? '銀行の明細を取り込んで 1 行ずつ帳簿と結び付け、帳簿の残高を銀行と合わせます。現金の出し入れと実査（金庫の現金を数える）もここです。'
        : '口座（銀行・現金）ごとの帳簿の残高を見て、現金の出し入れと実査（金庫の現金を数える）をします。',
    visible: (me) => me.canView, count: (s) => s.sectionCounts.cash ?? 0, countMeaning: '確認待ちの現金の出し入れ', countLabel: '確認待ち', render: (p) => <AccountsSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} onSection={p.onSection} /> },
  // 明細から記帳 (2026-12-12, A-3): a step of 口座 (no tab of its own) — 口座's tab carries its 未処理 count, and
  // やること links #/books/statements, which opens 口座 at the statement.
  { key: 'statements', label: '明細', mode: 'ledger', feature: 'statements', tab: 'accounts', group: 'work', description: '銀行の明細を取り込み、1 行ずつ帳簿に登録・照合します。', visible: (me) => me.canView, count: (s) => s.sectionCounts.statements ?? 0, countMeaning: '未処理の明細', countLabel: '未処理', render: (p) => <AccountsSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} onSection={p.onSection} focus="statements" /> },
  { key: 'filebox', label: '証憑', feature: 'filebox', group: 'work', description: '領収書・請求書の写真をアップロードしておき、帳簿に付けます。', visible: (me) => me.canView || me.canFilebox === true, count: (s) => s.sectionCounts.filebox ?? 0, countMeaning: '未処理の証憑', countLabel: '未処理', render: (p) => <FileboxSection me={p.me} onChanged={p.onChanged} /> },
  { key: 'claims', label: '立替精算', group: 'work', description: '委員が立て替えて払った分の申請を確認して、返金します。', visible: () => true, count: (s) => s.claimsWaiting, countMeaning: '確認待ちの立替精算', countLabel: '確認待ち', render: (p) => <ClaimsSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  {
    key: 'payments',
    label: '請求',
    group: 'work',
    description: '協賛・出店料などの請求に、銀行に入ったお金を結び付けて入金を確定し、帳簿に登録します。',
    visible: (me, payments) => me.canView && payments?.canView === true,
    render: (p) =>
      p.payments && (
        <>
          <DepositsFlow current="payments" sections={p.sections} summary={p.summary} onSection={p.onSection} />
          <AccountingView
            me={p.payments}
            year={p.year}
            onYear={p.onYear}
            currentYear={p.me.fiscalYear}
            title="入金確認"
            onChanged={p.onChanged}
            // 明細から記帳 on (2026-12-13): the same statement can be taken in at 口座, and which is for what.
            importNote={
              p.me.bookMode === 'ledger' && switchedOn(p.me, 'statements')
                ? '銀行の明細は「口座」でも取り込めます。口座では入金・出金の両方を帳簿と照らせ、請求額どおりの入金は口座の明細の行から確定できます。手数料が引かれた入金・一部だけの入金は、この画面で確定します。同じ銀行の行を両方で取り込んでも、帳簿に二重には入りません。'
                : undefined
            }
          />
        </>
      ),
  },
  { key: 'deposits', label: '入金から記帳', mode: 'journals', tab: 'payments', group: 'work', description: '入金確認で確定した入金を、帳簿に登録します。', visible: (me) => me.canView, count: (s) => s.depositsToBook, countMeaning: '帳簿に登録する入金', countLabel: '記帳待ち', render: (p) => <><DepositsFlow current="deposits" sections={p.sections} summary={p.summary} onSection={p.onSection} /><DepositsJournalsSection me={p.me} onChanged={p.onChanged} /></> },
  { key: 'deposits', label: '入金から記帳', mode: 'ledger', tab: 'payments', group: 'work', description: '入金確認で確定した入金を、帳簿に登録します。', visible: (me, payments) => me.canView && payments?.canView === true, count: (s) => s.sectionCounts.deposits ?? 0, countMeaning: '帳簿に登録する入金', countLabel: '記帳待ち', render: (p) => <><DepositsFlow current="deposits" sections={p.sections} summary={p.summary} onSection={p.onSection} /><DepositsLedgerSection me={p.me} onChanged={p.onChanged} /></> },
  { key: 'ledger', label: '帳簿', mode: 'journals', group: 'books', description: 'お金の出入り（仕訳）の一覧です。記帳もここからします。', visible: (me) => me.canView, render: (p) => <LedgerSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} depositsTab={p.sections.some((s) => s.key === 'deposits')} /> },
  { key: 'ledger', label: '帳簿', mode: 'ledger', group: 'books', description: 'お金の出入り（取引）の一覧です。記帳もここからします。', visible: (me) => me.canView, render: (p) => <TxSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'reports', label: 'レポート', mode: 'journals', group: 'books', description: '口座ごとの残高と、科目ごとの予算と実績を見ます。', visible: (me) => me.canView, render: (p) => <ReportsSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} /> },
  { key: 'reports', label: 'レポート', mode: 'ledger', group: 'books', description: '口座の残高、予算と実績、出納帳、未収と未払、貸借対照表を見ます。', visible: (me) => me.canView, render: (p) => <LedgerReportSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} onSection={p.onSection} /> },
  {
    key: 'settings',
    label: '設定',
    group: 'admin',
    description: '科目・期首と締め・記帳の決まり・スプレッドシート・機能の切り替えを設定します。',
    visible: (me) => me.canView,
    render: (p) => (
      <>
        <BooksSettingsSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} />
        {/* 明細のルール (A-4b, 2026-12-12): with 明細から記帳, after the switch to the single-entry book. */}
        {p.me.bookMode === 'ledger' && switchedOn(p.me, 'statements') && <StatementRulesSection me={p.me} />}
        <FeatureSwitches me={p.me} onChanged={p.onChanged} />
      </>
    ),
  },
  { key: 'yayoi', label: '弥生会計連携', mode: 'journals', group: 'admin', description: '弥生会計へ仕訳を書き出し、弥生会計の仕訳と期首残高を取り込みます。', visible: (me) => me.canEdit, count: (s) => s.yayoi.unexported + s.yayoi.changedAfterExport, countMeaning: '弥生へ書き出す・直す仕訳', countLabel: '未反映', render: (p) => <YayoiSection year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'yayoi', label: '弥生会計連携', mode: 'ledger', group: 'admin', description: '弥生会計へ仕訳を書き出し、弥生会計で記帳した分を取り込みます。', visible: (me) => me.canEdit, count: (s) => s.sectionCounts.yayoi ?? 0, countMeaning: '弥生へ書き出す仕訳・弥生で手で直すもの', countLabel: '未反映', render: (p) => <YayoiLedgerSection year={p.year} onYear={p.onYear} onChanged={p.onChanged} /> },
  { key: 'conversion', label: '単式への切り替えのプレビュー', mode: 'journals', feature: 'ledger-switch', group: 'admin', description: '単式に切り替える前に、今の仕訳がどう移るかをプレビューし、合わない仕訳の扱いを決めます。', visible: (me) => me.canEdit, render: () => <ConversionSection /> },
];

/** Keys of screens that moved into another tab (2026-12-11): the links to them (Discord, bookmarks) still open it. */
const MOVED_SECTIONS: Readonly<Record<string, BooksSection>> = {
  cash: 'accounts',
};

export function parseBooksSection(value: string | undefined): BooksSection | null {
  const key = value !== undefined && Object.hasOwn(MOVED_SECTIONS, value) ? MOVED_SECTIONS[value] : value;
  return BOOKS_SECTIONS.some((s) => s.key === key) ? (key as BooksSection) : null;
}

/** The tabs of a list of sections: every section but a step whose tab is in the list (a step without it stands alone). */
function tabsOf(sections: readonly BooksSectionDef[]): BooksSectionDef[] {
  return sections.filter((s) => !s.tab || !sections.some((t) => t.key === s.tab));
}

/** The tab a section is shown under, among these sections. */
function tabOf(sections: readonly BooksSectionDef[], key: BooksSection): BooksSection {
  const s = sections.find((x) => x.key === key);
  return s?.tab && sections.some((t) => t.key === s.tab) ? s.tab : key;
}

/** Whether a part is switched on for this person's screens (an answer without the switches: off). */
const switchedOn = (me: BooksMe, feature: string) => (me.features as Record<string, boolean> | undefined)?.[feature] === true;

/** The sections in the order of the row: by group (GROUP_ORDER), then as listed in BOOKS_SECTIONS. */
function inGroups(sections: readonly BooksSectionDef[]): { group: BooksGroup; sections: BooksSectionDef[] }[] {
  return GROUP_ORDER.map((group) => ({ group, sections: sections.filter((s) => (s.group ?? 'books') === group) })).filter((g) => g.sections.length > 0);
}

/**
 * The row of 会計's screens (2026-12-05, docs/ui-guidelines.md §11). It was a row of the filter chips, which elsewhere
 * narrow a list: it read as a filter, its eight names stood in one line however often each is used, and its counts were
 * bare numbers whose meaning only the hover text and the screen reader gave. Now: links shown as tabs
 * (the current one underlined, aria-current), the groups split by a line, and each count with its word (未処理 3). On a
 * phone the row is one line that scrolls sideways (it took four lines), kept with the current tab in view.
 * A step of a tab's work (`tab`, 2026-12-11) has no tab of its own: its tab is the current one while it is shown, and
 * carries its count (請求 記帳待ち 2).
 */
function BooksTabs({ sections, current, summary, onSection }: { sections: readonly BooksSectionDef[]; current: BooksSection; summary: BooksSummary | null; onSection: (section: BooksSection) => void }) {
  const rowRef = useRef<HTMLElement>(null);
  const currentTab = tabOf(sections, current);
  useEffect(() => {
    const row = rowRef.current;
    const tab = row?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!row || !tab || row.scrollWidth <= row.clientWidth) return;
    const left = tab.getBoundingClientRect().left - row.getBoundingClientRect().left + row.scrollLeft;
    if (left < row.scrollLeft || left + tab.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = Math.max(0, left - 24);
    // Again when the counts come in: they widen the tabs before the current one.
  }, [currentTab, summary]);
  const select = (key: BooksSection) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    onSection(key);
  };
  return (
    <nav className="books-tabs" aria-label="会計の画面" ref={rowRef}>
      {inGroups(tabsOf(sections)).map(({ group, sections: items }) => (
        <ul key={group} className="books-tabs-group" data-group={group}>
          {items.map((s) => {
            // The tab's own count and its steps' (請求: the deposits waiting at 入金から記帳).
            const counts = summary ? sections.filter((x) => tabOf(sections, x.key) === s.key).map((x) => ({ x, n: x.count ? x.count(summary) : 0 })).filter((c) => c.n > 0) : [];
            return (
              <li key={s.key}>
                <a href={`#/books/${s.key}`} aria-current={currentTab === s.key ? 'page' : undefined} onClick={select(s.key)} title={s.description} data-testid={`books-section-${s.key}`}>
                  {s.label}
                  {counts.map(({ x, n }) => (
                    <span key={x.key} className="books-tab-count">
                      <span aria-hidden="true">{x.countLabel ? `${x.countLabel} ${n}` : n}</span>
                      <span className="sr-only">（{x.countMeaning} {n} 件）</span>
                    </span>
                  ))}
                </a>
              </li>
            );
          })}
        </ul>
      ))}
    </nav>
  );
}

export function BooksView({ section, onSection }: { section: BooksSection | null; onSection: (section: BooksSection) => void }) {
  const [refresh, setRefresh] = useState(0);
  // After a write the summary and BooksMe are read again: a part switched on or off (機能の切り替え) shows or hides its
  // section at once, without opening 会計 again (the last BooksMe stays on screen while it is read).
  const loadMe = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<BooksMe>('GET', '/api/books/me', undefined, signal);
    },
    [refresh],
  );
  const me = useLoader(loadMe);
  const [payments, setPayments] = useState<PaymentsMe | null>(null);
  const [year, setYear] = useState<number | null>(null);
  const changed = useCallback(() => setRefresh((n) => n + 1), []);
  const canView = me.data?.canView === true;

  useEffect(() => {
    if (!canView) return;
    const controller = new AbortController();
    api<PaymentsMe>('GET', '/api/payments/me', undefined, controller.signal).then(setPayments, () => setPayments(null));
    return () => controller.abort();
  }, [canView]);

  const shownYear = year ?? me.data?.fiscalYear ?? new Date().getFullYear();
  const loadSummary = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return canView ? api<BooksSummary>('GET', `/api/books/summary?fiscalYear=${shownYear}`, undefined, signal) : Promise.resolve(null);
    },
    [canView, shownYear, refresh],
  );
  const summaryState = useLoader(loadSummary);
  const summary = summaryState.data;

  if (!me.data) {
    return (
      <main className="main books-view">
        <h2>会計</h2>
        <LoadStatus loader={me} what="会計" />
      </main>
    );
  }
  const who = me.data;
  const available = inGroups(BOOKS_SECTIONS.filter((s) => (!s.mode || s.mode === who.bookMode) && s.visible(who, payments) && (!s.feature || switchedOn(who, s.feature))))
    .flatMap((g) => g.sections)
    .map((s) => (s.describe ? { ...s, description: s.describe(who) } : s));
  // The accounting section starts at やること (2026-12-05; it was 帳簿), every other member at 立替精算.
  const home = available.some((s) => s.key === 'todo') ? 'todo' : available.some((s) => s.key === 'ledger') ? 'ledger' : 'claims';
  const current: BooksSection = section && available.some((s) => s.key === section) ? section : home;
  const shown = available.find((s) => s.key === current);
  const props: BooksSectionProps = { me: who, year: shownYear, onYear: setYear, summary, onChanged: changed, payments, summaryState, sections: available, onSection };

  return (
    <CurrentYearContext.Provider value={who.fiscalYear}>
      <main className="main books-view" data-testid="books">
        {available.length > 1 && <BooksTabs sections={available} current={current} summary={summary} onSection={onSection} />}
        {shown && <Fragment key={`${shown.key}:${shown.mode ?? ''}`}>{shown.render(props)}</Fragment>}
      </main>
    </CurrentYearContext.Provider>
  );
}
