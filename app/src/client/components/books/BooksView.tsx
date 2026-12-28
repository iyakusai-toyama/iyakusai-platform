import { Fragment, useCallback, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { BooksMe, BooksSummary } from '../../../shared/books';
import { BACKUP_IMPORT_FEATURE } from '../../../shared/books-backup';
import { MONTH_CLOSE_FEATURE } from '../../../shared/books-month-close';
import type { PaymentsMe } from '../../../shared/payments';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { AccountingView } from '../payments/AccountingView';
import { errorsInView } from './errorsInView';
import { AccountsSection } from './accounts/AccountsSection';
import { BackupImportSection } from './backup/BackupImportSection';
import { CashSection } from './cash/CashSection';
import { ClaimsSection } from './ClaimsSection';
import { CurrentYearContext, YearSelect } from './common';
import { DepositsFlow, DepositsJournalsSection } from './DepositsFlow';
import { FeatureSwitches } from './FeatureSwitches';
import { FileboxSection } from './filebox/FileboxSection';
import { ConversionSection } from './ledger/ConversionSection';
import { DepositsLedgerSection } from './ledger/DepositsLedgerSection';
import { OpenItemsSection } from './ledger/OpenItemsSection';
import { LedgerReportSection } from './ledger/ReportSection';
import { TxSection } from './ledger/TxSection';
import { YayoiLedgerSection } from './ledger/YayoiLedgerSection';
import { LedgerSection } from './LedgerSection';
import { MonthCloseSection } from './MonthCloseSection';
import { ReportsSection } from './ReportsSection';
import { BooksSettingsSection } from './SettingsSection';
import { StatementRulesSection } from './statements/StatementRulesSection';
import { TodoSection } from './TodoSection';
import { YayoiSection } from './YayoiSection';
import { STAND_IN_SECTIONS, type BooksSection, type BooksSectionKey } from './booksSections';
import '../payments/payments.css';
import './books.css';
import './ui/books-v2.css';

// 会計 (2026-11-05 / v2 再構成 2026-12-18 / 区分の再編 2026-12-21):
// - 版 '2'（単式帳簿・bookMode === 'ledger'）は、折りたたみ可能な左サイドナビ（最上部に年度セレクタ固定・900px 以下は
//   上部バー＋スライドドロワー）。区分は「編集・記帳／閲覧／申請／設定」（2026-12-21 委員長）で、区分が権限の段と同じ:
//   申請＝委員全員、閲覧＝会計を見る（画面に書く操作を置かない。#365 の分析・レポートと同じ）、編集・記帳と設定＝会計の確定。
//   1 つの記録に書く画面と見る画面がある所（帳簿・月の締め・立替）は 2 つの画面に分け、閲覧だけの人に編集・記帳の画面は
//   出さない（サーバーの権限は変えない。委員長の決定）。設計メモ v3: _目録/設計/会計UI再構成_20261213/設計メモ_v3.md。
// - 版 '1'（旧仕訳帳・bookMode === 'journals'）は互換のため従来の横タブと画面を維持（区分の名前だけ付け替え）。
// - 会計権限の無い一般委員は立替の申請だけ（画面が 1 つならサイドナビを出さない）。

export { BOOKS_SECTION_KEYS, parseBooksSection, type BooksSection, type BooksSectionKey } from './booksSections';

/** What a section's screen gets. */
export interface BooksSectionProps {
  me: BooksMe;
  year: number;
  onYear: (year: number) => void;
  summary: BooksSummary | null;
  onChanged: () => void;
  payments: PaymentsMe | null;
  summaryState: BooksSummaryState;
  sections: readonly BooksSectionDef[];
  onSection: (section: BooksSection) => void;
  /** 立替の申請 opens on this claim of the person's own (a notification's link); onClaimOpened forgets it. */
  claimId: string | null;
  onClaimOpened: () => void;
}

export type BooksSummaryState = ReturnType<typeof useLoader<BooksSummary | null>>;

export interface BooksSectionDef {
  key: BooksSectionKey;
  label: string;
  labelFor?: (me: BooksMe) => string;
  visible: (me: BooksMe, payments: PaymentsMe | null) => boolean;
  feature?: string;
  mode?: BooksMe['bookMode'];
  group?: BooksGroup;
  description?: string;
  describe?: (me: BooksMe) => string;
  tab?: BooksSection;
  count?: (summary: BooksSummary) => number;
  countMeaning?: string;
  countLabel?: string;
  infoBadge?: boolean;
  render: (p: BooksSectionProps) => ReactNode;
}

/** ホーム (no heading), then 編集・記帳／閲覧／申請／設定 (2026-12-21). */
export type BooksGroup = 'home' | 'edit' | 'view' | 'apply' | 'settings';
const GROUP_ORDER: readonly BooksGroup[] = ['home', 'edit', 'view', 'apply', 'settings'];
const GROUP_LABELS_V2: Record<BooksGroup, string> = {
  home: '',
  edit: '編集・記帳',
  view: '閲覧',
  apply: '申請',
  settings: '設定',
};

const switchedOn = (me: BooksMe, feature: string) => (me.features as Record<string, boolean> | undefined)?.[feature] === true;
/** 版 '2' gives the screens that change a record to 会計の確定 only; 版 '1' keeps them for 会計を見る too. */
const mayWork = (me: BooksMe) => (me.bookMode === 'ledger' ? me.canEdit : me.canView);

const BOOKS_SECTIONS: readonly BooksSectionDef[] = [
  {
    key: 'todo',
    label: 'やること',
    labelFor: (me) => (me.bookMode === 'ledger' ? 'ホーム' : 'やること'),
    group: 'home',
    description: '要対応と今年度の財政状況をひと目で確認します。',
    visible: (me) => me.canView,
    render: (p) => (
      <TodoSection
        me={p.me}
        year={p.year}
        onYear={p.onYear}
        summary={p.summaryState}
        sections={p.sections.filter((s) => s.key !== 'todo')}
        groups={inGroups}
        onSection={p.onSection}
        onChanged={p.onChanged}
      />
    ),
  },
  // ---- 編集・記帳（会計の確定）
  {
    key: 'accounts',
    label: '口座',
    labelFor: (me) => (switchedOn(me, 'statements') ? '銀行明細' : '口座'),
    mode: 'ledger',
    group: 'edit',
    describe: (me) =>
      switchedOn(me, 'statements')
        ? '銀行の入出金を取り込み、請求・立替・帳簿の記録と結び付けて残高を合わせます。'
        : '口座ごとの帳簿残高を確認します。',
    visible: (me) => me.canEdit,
    render: (p) => <AccountsSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} onSection={p.onSection} />,
  },
  // 明細の直リンク互換（#/books/statements）: 銀行明細画面を開き、未処理件数を銀行明細タブに乗せる。
  {
    key: 'statements',
    label: '銀行明細',
    mode: 'ledger',
    feature: 'statements',
    tab: 'accounts',
    group: 'edit',
    description: '銀行の明細を取り込み、1 行ずつ帳簿に登録するか、帳簿の記録と結び付けます。',
    visible: (me) => me.canEdit,
    count: (s) => s.sectionCounts.statements ?? 0,
    countMeaning: '未処理の銀行明細',
    countLabel: '未処理',
    render: (p) => <AccountsSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} onSection={p.onSection} focus="statements" />,
  },
  {
    key: 'cash',
    label: '現金（金庫）',
    mode: 'ledger',
    feature: 'cash',
    group: 'edit',
    description: '金庫の現金の出し入れ記録・2 人目確認・金種実査を行います。',
    visible: (me) => me.canEdit,
    count: (s) => s.sectionCounts.cash ?? 0,
    countMeaning: '確認待ちの現金の出し入れ',
    countLabel: '確認待ち',
    render: (p) => <CashSection me={p.me} year={p.year} onChanged={p.onChanged} onSection={p.onSection} />,
  },
  {
    key: 'filebox',
    label: '領収書・証憑',
    mode: 'ledger',
    feature: 'filebox',
    group: 'edit',
    description: 'レシート・請求書を取り込み、取引に紐づけます。',
    visible: (me) => me.canEdit,
    count: (s) => s.sectionCounts.filebox ?? 0,
    countMeaning: '未処理の証憑',
    countLabel: '未処理',
    render: (p) => <FileboxSection me={p.me} onChanged={p.onChanged} />,
  },
  {
    key: 'filebox',
    label: '証憑',
    mode: 'journals',
    feature: 'filebox',
    group: 'edit',
    description: 'レシート・請求書を取り込み、取引に紐づけます。',
    visible: (me) => me.canView || me.canFilebox === true,
    count: (s) => s.sectionCounts.filebox ?? 0,
    countMeaning: '未処理の証憑',
    countLabel: '未処理',
    render: (p) => <FileboxSection me={p.me} onChanged={p.onChanged} />,
  },
  // 立替の確認・返金 (2026-12-21): 会計課's side of 立替精算, apart from 立替の申請 (everyone's own claims).
  {
    key: 'claims-review',
    label: '立替の確認・返金',
    mode: 'ledger',
    group: 'edit',
    description: '委員の立替の申請を確かめて承認し、返金します。手渡しのレシートの代わりの登録もここでします。',
    visible: (me) => me.canEdit,
    // 記帳テスト U2 (2026-12-20): with the claims paid back on the spot that wait for another member's 承認.
    count: (s) => s.claimsWaiting + (s.sectionCounts.claimsSpot ?? 0),
    countMeaning: '確認待ちの立替精算（その場で返金した未承認を含む）',
    countLabel: '確認待ち',
    render: (p) => <ClaimsSection view="review" me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} />,
  },
  {
    key: 'payments',
    label: '請求',
    labelFor: (me) => (me.bookMode === 'ledger' ? '請求管理' : '請求'),
    group: 'edit',
    description: '協賛・出展団体への請求を発行し、未入金・過不足を追跡します。',
    visible: (me, payments) => mayWork(me) && payments?.canView === true,
    render: (p) => {
      if (!p.payments) return null;
      const integrated = p.me.bookMode === 'ledger' && switchedOn(p.me, 'statements');
      return (
        <>
          {!integrated && <DepositsFlow current="payments" sections={p.sections} summary={p.summary} onSection={p.onSection} />}
          <AccountingView
            me={p.payments}
            year={p.year}
            onYear={p.onYear}
            currentYear={p.me.fiscalYear}
            title={integrated ? '請求管理' : '入金確認'}
            onChanged={p.onChanged}
            integratedBooks={
              p.me.bookMode === 'ledger'
                ? {
                    statementsOn: switchedOn(p.me, 'statements'),
                    openBankCount: p.summary?.sectionCounts.statements ?? 0,
                    onGoBank: () => p.onSection('accounts'),
                    canConfirmBooks: p.me.canEdit,
                    fileboxOn: switchedOn(p.me, 'filebox'),
                  }
                : undefined
            }
          />
        </>
      );
    },
  },
  {
    key: 'deposits',
    label: '入金から記帳',
    mode: 'journals',
    tab: 'payments',
    group: 'edit',
    description: '入金確認で確定した入金を、帳簿に登録します。',
    visible: (me) => me.canView,
    count: (s) => s.depositsToBook,
    countMeaning: '帳簿に登録する入金',
    countLabel: '記帳待ち',
    render: (p) => (
      <>
        <DepositsFlow current="deposits" sections={p.sections} summary={p.summary} onSection={p.onSection} />
        <DepositsJournalsSection me={p.me} onChanged={p.onChanged} />
      </>
    ),
  },
  {
    key: 'deposits',
    label: '未記帳の入金（移行回収）',
    mode: 'ledger',
    tab: 'payments',
    group: 'edit',
    description: '移行前に確定済みでまだ帳簿に入っていない入金を記帳します。',
    visible: (me, payments) => me.canEdit && payments?.canView === true,
    count: (s) => s.sectionCounts.deposits ?? 0,
    countMeaning: '帳簿に登録する入金',
    countLabel: '記帳待ち',
    render: (p) => (
      <>
        {!switchedOn(p.me, 'statements') && <DepositsFlow current="deposits" sections={p.sections} summary={p.summary} onSection={p.onSection} />}
        <DepositsLedgerSection me={p.me} onChanged={p.onChanged} />
      </>
    ),
  },
  // 未収・未払 (2026-12-21): 清算済にする・取り消す moved here from 分析・レポート, which only shows figures (the chair).
  // No count on the switch: an item that is not due yet would keep one there and on ホーム all the time.
  {
    key: 'open-items',
    label: '未収・未払',
    mode: 'ledger',
    group: 'edit',
    description: 'まだ払っていない・まだ受け取っていないお金を確かめ、払ったら清算済にし、要らなくなったら取り消します。',
    visible: (me) => me.canEdit,
    render: (p) => <OpenItemsSection me={p.me} year={p.year} onChanged={p.onChanged} onSection={p.onSection} sections={p.sections} />,
  },
  {
    key: 'ledger',
    label: '帳簿',
    mode: 'journals',
    group: 'edit',
    description: 'お金の出入り（仕訳）の一覧です。記帳もここからします。',
    visible: (me) => me.canView,
    render: (p) => <LedgerSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} depositsTab={p.sections.some((s) => s.key === 'deposits')} />,
  },
  {
    key: 'ledger',
    label: '取引の記帳・修正',
    mode: 'ledger',
    group: 'edit',
    description: '取引を手で記帳し、検索して直します。口座を 1 つ選ぶと出納帳モードになります。',
    visible: (me) => me.canEdit,
    render: (p) => <TxSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} sections={p.sections} onSection={p.onSection} />,
  },
  // 控えの取り込み (2026-12-26): after the app was down, what was written on 会計帳簿（控え） goes into the book here. Before
  // 月次締め, as it is done before a close.
  {
    key: 'backup-import',
    label: '控えの取り込み',
    mode: 'ledger',
    feature: BACKUP_IMPORT_FEATURE,
    group: 'edit',
    description: 'システムが止まっている間に会計帳簿（控え）に書いた記帳を、確認してから帳簿に登録します。',
    visible: (me) => me.canEdit,
    count: (s) => s.sectionCounts['backup-import'] ?? 0,
    countMeaning: '控えの未処理の行（最後に読み込んだとき）',
    countLabel: '未処理',
    render: (p) => <BackupImportSection sections={p.sections} onSection={p.onSection} onChanged={p.onChanged} />,
  },
  {
    key: 'month-close',
    label: '月次締め',
    mode: 'ledger',
    feature: MONTH_CLOSE_FEATURE,
    group: 'edit',
    description: '毎月の残高と未処理を確認して月を締め、役員会資料を出します。',
    visible: (me) => me.canEdit,
    render: (p) => <MonthCloseSection me={p.me} sections={p.sections} onSection={p.onSection} onChanged={p.onChanged} />,
  },
  // ---- 閲覧（会計を見る）: nothing here changes a record.
  {
    key: 'ledger-view',
    label: '帳簿（取引一覧）',
    mode: 'ledger',
    group: 'view',
    description: 'お金の出入りを検索して見ます。口座を 1 つ選ぶと出納帳になり、印刷・CSV にできます。',
    visible: (me) => me.canView,
    render: (p) => <TxSection readOnly me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} sections={p.sections} onSection={p.onSection} />,
  },
  {
    key: 'reports',
    label: 'レポート',
    mode: 'journals',
    group: 'view',
    description: '口座ごとの残高と、科目ごとの予算と実績を見ます。',
    visible: (me) => me.canView,
    render: (p) => <ReportsSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} />,
  },
  {
    key: 'reports',
    label: '分析・レポート',
    mode: 'ledger',
    group: 'view',
    description: '予算と実績・未収未払の確認と、役員会・監査向け書類の出力を行います（見るだけの画面）。',
    visible: (me) => me.canView,
    render: (p) => <LedgerReportSection me={p.me} year={p.year} onSection={p.onSection} sections={p.sections} />,
  },
  {
    key: 'month-report',
    label: '月次の報告',
    mode: 'ledger',
    feature: MONTH_CLOSE_FEATURE,
    group: 'view',
    description: 'どの月まで締めたかと、締めた月の役員会に出す 1 枚を見ます。',
    visible: (me) => me.canView,
    render: (p) => <MonthCloseSection readOnly me={p.me} sections={p.sections} onSection={p.onSection} onChanged={p.onChanged} />,
  },
  // ---- 申請（委員全員）
  {
    key: 'claims',
    label: '立替精算',
    mode: 'journals',
    group: 'apply',
    description: '委員が立て替えた費用の申請を確認・承認し、返金データを作ります。',
    visible: () => true,
    count: (s) => s.claimsWaiting + (s.sectionCounts.claimsSpot ?? 0),
    countMeaning: '確認待ちの立替精算（その場で返金した未承認を含む）',
    countLabel: '確認待ち',
    render: (p) => <ClaimsSection me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} claimId={p.claimId} onClaimOpened={p.onClaimOpened} />,
  },
  {
    key: 'claims',
    label: '立替の申請',
    mode: 'ledger',
    group: 'apply',
    description: '委員会のために立て替えたお金を、領収書の写真を付けて申請し、返金までの状況を見ます。',
    visible: () => true,
    render: (p) => <ClaimsSection view="apply" me={p.me} year={p.year} onYear={p.onYear} onChanged={p.onChanged} claimId={p.claimId} onClaimOpened={p.onClaimOpened} />,
  },
  // 現金の立ち会い確認 (2026-12-21, the chair's answer): the person who watched a movement of 現金（金庫） is one of 会計を見る
  // and checks it or sends it back (server: cash/routes.ts). Without 会計の確定 that is all they do of 現金: only what they
  // were named for. The count is this member's own (sectionCounts.cashWitness, 2026-12-21: the chair said yes to it).
  {
    key: 'cash-witness',
    label: '現金の立ち会い確認',
    mode: 'ledger',
    feature: 'cash',
    group: 'apply',
    description: '現金の出し入れに立ち会った人として選ばれたら、ここで確認するか差し戻します。',
    visible: (me) => me.canView && !me.canEdit,
    count: (s) => s.sectionCounts.cashWitness ?? 0,
    countMeaning: 'あなたの確認を待っている現金の出し入れ',
    countLabel: '確認待ち',
    render: (p) => <CashSection witness me={p.me} year={p.year} onChanged={p.onChanged} onSection={p.onSection} />,
  },
  // 証憑を出す: 「証憑を入れる」 without 会計の確定 (会計課 put files in from 領収書・証憑). Nothing here attaches them.
  {
    key: 'filebox',
    label: '証憑を出す',
    mode: 'ledger',
    feature: 'filebox',
    group: 'apply',
    description: 'カードで払った領収書や、届いた請求書を会計課に渡します。立て替えたお金は「立替の申請」から申請します。',
    visible: (me) => !me.canEdit && me.canFilebox === true,
    render: (p) => <FileboxSection apply me={{ ...p.me, canEdit: false }} onChanged={p.onChanged} />,
  },
  // ---- 設定（会計の確定。版 '1' の会計設定は会計を見る人にも）
  {
    key: 'yayoi',
    label: '弥生会計連携',
    mode: 'journals',
    group: 'settings',
    description: '弥生会計へ仕訳を書き出し、弥生会計の仕訳と期首残高を取り込みます。',
    visible: (me) => me.canEdit,
    count: (s) => s.yayoi.unexported + s.yayoi.changedAfterExport,
    countMeaning: '弥生へ書き出す・直す仕訳',
    countLabel: '未反映',
    infoBadge: true,
    render: (p) => <YayoiSection year={p.year} onYear={p.onYear} onChanged={p.onChanged} />,
  },
  {
    key: 'yayoi',
    label: '弥生会計連携',
    mode: 'ledger',
    group: 'settings',
    description: '並走期間中の仕訳書き出し・取り込みと、期首残高の弥生との比較を行います。',
    visible: (me) => me.canEdit,
    count: (s) => s.sectionCounts.yayoi ?? 0,
    countMeaning: '弥生へ書き出す仕訳・弥生で手で直すもの',
    countLabel: '未反映',
    infoBadge: true,
    render: (p) => <YayoiLedgerSection year={p.year} onYear={p.onYear} onChanged={p.onChanged} />,
  },
  {
    key: 'settings',
    label: '設定',
    labelFor: (me) => (me.bookMode === 'ledger' ? '会計設定' : '設定'),
    group: 'settings',
    description: '科目・ルール・期首残高・外部連携・高度な設定を管理します。',
    count: (s) => s.sectionCounts.settings ?? 0,
    countMeaning: 'ファイルが未指定か、1 日以上書き込めていない会計帳簿（原本・控え）',
    countLabel: '要対応',
    describe: (me) => (me.bookMode === 'ledger' ? '科目・ルール・予算・期首残高と締め・外部連携・高度な設定を管理します。' : '科目・ルール・期首残高・外部連携・高度な設定を管理します。'),
    visible: mayWork,
    render: (p) =>
      p.me.bookMode === 'ledger' ? (
        <BooksSettingsSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} onSection={p.onSection} />
      ) : (
        <>
          <BooksSettingsSection me={p.me} year={p.year} onYear={p.onYear} summary={p.summary} onChanged={p.onChanged} />
          <FeatureSwitches me={p.me} onChanged={p.onChanged} />
        </>
      ),
  },
  {
    key: 'conversion',
    label: '単式への切り替えのプレビュー',
    mode: 'journals',
    feature: 'ledger-switch',
    group: 'settings',
    description: '単式に切り替える前に、今の仕訳がどう移るかをプレビューし、合わない仕訳の扱いを決めます。',
    visible: (me) => me.canEdit,
    render: () => <ConversionSection />,
  },
];

// Keep StatementRulesSection imported here only if needed for journals fallback; ledger mounts it inside SettingsSection.
void StatementRulesSection;

function tabsOf(sections: readonly BooksSectionDef[]): BooksSectionDef[] {
  return sections.filter((s) => !s.tab || !sections.some((t) => t.key === s.tab));
}

function tabOf(sections: readonly BooksSectionDef[], key: BooksSection): BooksSection {
  const s = sections.find((x) => x.key === key);
  return s?.tab && sections.some((t) => t.key === s.tab) ? s.tab : key;
}

function inGroups(sections: readonly BooksSectionDef[]): { group: BooksGroup; sections: BooksSectionDef[] }[] {
  return GROUP_ORDER.map((group) => ({ group, sections: sections.filter((s) => (s.group ?? 'edit') === group) })).filter((g) => g.sections.length > 0);
}

function BooksTabs({ sections, current, summary, onSection }: { sections: readonly BooksSectionDef[]; current: BooksSection; summary: BooksSummary | null; onSection: (section: BooksSection) => void }) {
  const rowRef = useRef<HTMLElement>(null);
  const currentTab = tabOf(sections, current);
  useEffect(() => {
    const row = rowRef.current;
    const tab = row?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!row || !tab || row.scrollWidth <= row.clientWidth) return;
    const left = tab.getBoundingClientRect().left - row.getBoundingClientRect().left + row.scrollLeft;
    if (left < row.scrollLeft || left + tab.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = Math.max(0, left - 24);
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

function BooksNavGroups({
  sections,
  current,
  summary,
  onSelect,
}: {
  sections: readonly BooksSectionDef[];
  current: BooksSection;
  summary: BooksSummary | null;
  onSelect: (key: BooksSection) => void;
}) {
  const currentTab = tabOf(sections, current);
  // The side nav and the phone's drawer can both be in the page: each names its groups with its own ids.
  const idPrefix = `books-nav${useId().replace(/:/g, '')}`;
  const select = (key: BooksSection) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    onSelect(key);
  };
  return (
    <>
      {inGroups(tabsOf(sections)).map(({ group, sections: items }) => (
        <div key={group} className="books-v2-group" data-group={group}>
          {GROUP_LABELS_V2[group] && (
            <p className="books-v2-group-label" id={`${idPrefix}-${group}`}>
              {GROUP_LABELS_V2[group]}
            </p>
          )}
          <ul className="books-v2-nav-list" aria-labelledby={GROUP_LABELS_V2[group] ? `${idPrefix}-${group}` : undefined}>
            {items.map((s) => {
              const counts = summary ? sections.filter((x) => tabOf(sections, x.key) === s.key).map((x) => ({ x, n: x.count ? x.count(summary) : 0 })).filter((c) => c.n > 0) : [];
              const total = counts.reduce((sum, c) => sum + c.n, 0);
              return (
                <li key={s.key}>
                  <a
                    href={`#/books/${s.key}`}
                    className="books-v2-nav-link"
                    aria-current={currentTab === s.key ? 'page' : undefined}
                    onClick={select(s.key)}
                    title={s.description}
                    data-testid={`books-section-${s.key}`}
                  >
                    <span>{s.label}</span>
                    {total > 0 && (
                      <span className={`books-v2-badge ${s.infoBadge ? 'is-info' : ''}`}>
                        <span aria-hidden="true">{total}</span>
                        <span className="sr-only">（{counts.map((c) => `${c.x.countMeaning ?? c.x.label} ${c.n} 件`).join('・')}）</span>
                      </span>
                    )}
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </>
  );
}

/** The foot of the menu covers this much of it (.books-v2-nav-more). */
const MORE_HEIGHT = 28;
/** A line of the menu whose last few pixels (its padding) are covered is still read. */
const LINE_PADDING = 6;

/**
 * The menu at the left (2026-12-26, 会計とUIの見直し §5: nine of its fifteen screens were seen on a laptop). Where the
 * window is too short for the list, its foot says how many screens are below, and a press goes to them; the screen that is
 * open is always in sight (the menu scrolls to it, not the page).
 */
function BooksSideNav({ current, children }: { current: BooksSection; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const [below, setBelow] = useState(0);
  useEffect(() => {
    const nav = ref.current;
    if (!nav) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const end = Math.min(nav.getBoundingClientRect().bottom, document.documentElement.clientHeight);
      const ends = [...nav.querySelectorAll('.books-v2-nav-link')].map((a) => a.getBoundingClientRect().bottom);
      const hidden = (at: number) => ends.filter((y) => y > at + LINE_PADDING).length;
      setBelow(hidden(end) > 0 ? hidden(end - MORE_HEIGHT) : 0);
    };
    const later = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    later();
    const sizes = new ResizeObserver(later);
    sizes.observe(nav);
    for (const child of nav.children) sizes.observe(child);
    nav.addEventListener('scroll', later, { passive: true });
    window.addEventListener('scroll', later, { passive: true });
    window.addEventListener('resize', later);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      sizes.disconnect();
      nav.removeEventListener('scroll', later);
      window.removeEventListener('scroll', later);
      window.removeEventListener('resize', later);
    };
  }, []);
  useEffect(() => {
    const nav = ref.current;
    const link = nav?.querySelector('[aria-current="page"]');
    if (!nav || !link) return;
    const { top, bottom } = link.getBoundingClientRect();
    const box = nav.getBoundingClientRect();
    const end = Math.min(box.bottom, document.documentElement.clientHeight) - MORE_HEIGHT;
    if (bottom > end) nav.scrollTop += bottom - end;
    else if (top < box.top) nav.scrollTop -= box.top - top;
  }, [current]);
  return (
    <aside className="books-v2-sidenav" ref={ref} data-testid="books-sidenav">
      {children}
      {below > 0 && (
        // The links themselves are in the page for a keyboard and a screen reader: this is for the eye and the mouse.
        <button type="button" className="books-v2-nav-more" tabIndex={-1} aria-hidden="true" onClick={() => ref.current?.scrollTo({ top: ref.current.scrollHeight })} data-testid="books-sidenav-more">
          {`ほか ${below} 画面 ▼`}
        </button>
      )}
    </aside>
  );
}

function useNarrowBooks(): boolean {
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 900px)').matches : false));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 900px)');
    const sync = () => setNarrow(mq.matches);
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);
  return narrow;
}

export function BooksView({
  section,
  onSection,
  claimId = null,
  onClaimOpened = () => undefined,
}: {
  section: BooksSection | null;
  onSection: (section: BooksSection) => void;
  claimId?: string | null;
  onClaimOpened?: () => void;
}) {
  const [refresh, setRefresh] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const narrow = useNarrowBooks();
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

  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileOpen]);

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
    .map((s) => ({
      ...s,
      label: s.labelFor ? s.labelFor(who) : s.label,
      description: s.describe ? s.describe(who) : s.description,
    }));
  const has = (key: BooksSection) => available.some((s) => s.key === key);
  const home = ['todo', 'ledger-view', 'ledger'].find(has) ?? 'claims';
  // A link to a screen this person does not have opens its other side when there is one (booksSections.ts).
  const asked = section && !has(section) && Object.hasOwn(STAND_IN_SECTIONS, section) ? STAND_IN_SECTIONS[section] : section;
  const current: BooksSection = asked && has(asked) ? asked : home;
  const shown = available.find((s) => s.key === current);
  const currentLabel = available.find((s) => s.key === tabOf(available, current))?.label ?? '会計';
  const props: BooksSectionProps = { me: who, year: shownYear, onYear: setYear, summary, onChanged: changed, payments, summaryState, sections: available, onSection, claimId, onClaimOpened };

  const useSideNav = who.bookMode === 'ledger' && available.length > 1;
  const showSideNav = !narrow && !collapsed;

  const openMenu = () => {
    if (!narrow && collapsed) {
      setCollapsed(false);
      return;
    }
    setMobileOpen(true);
  };

  return (
    <CurrentYearContext.Provider value={who.fiscalYear}>
      <main className="main books-view" data-testid="books" ref={errorsInView}>
        {useSideNav ? (
          <div className={`books-v2-shell ${collapsed ? 'is-collapsed' : ''}`} data-testid="books-v2-shell">
            {showSideNav && (
              <BooksSideNav current={tabOf(available, current)}>
                <div className="books-v2-nav-top">
                  <YearSelect year={shownYear} onChange={setYear} />
                  <button
                    type="button"
                    className="books-v2-collapse-btn"
                    aria-label="メニューをたたむ"
                    title="メニューをたたむ"
                    onClick={() => setCollapsed(true)}
                    data-testid="books-sidenav-collapse"
                  >
                    «
                  </button>
                </div>
                <nav aria-label="会計の画面">
                  <BooksNavGroups sections={available} current={current} summary={summary} onSelect={onSection} />
                </nav>
              </BooksSideNav>
            )}

            <div className="books-v2-content">
              {!showSideNav && (
                <div className="books-v2-mobile-bar is-shown" data-testid="books-mobile-bar">
                  <div className="books-v2-mobile-left">
                    <button type="button" className="secondary" onClick={openMenu} data-testid="books-mobile-menu-open">
                      ☰ メニュー
                    </button>
                    <span className="books-v2-mobile-title">{`${shownYear}年度 ・ ${currentLabel}`}</span>
                  </div>
                  <YearSelect year={shownYear} onChange={setYear} />
                </div>
              )}
              {shown && <Fragment key={`${shown.key}:${shown.mode ?? ''}`}>{shown.render(props)}</Fragment>}
            </div>

            {mobileOpen && (
              <>
                <div className="books-v2-backdrop" onClick={() => setMobileOpen(false)} aria-hidden="true" />
                <nav className="books-v2-mobile-drawer" aria-label="会計の画面" data-testid="books-mobile-drawer">
                  <div className="books-v2-mobile-head">
                    <strong>会計メニュー</strong>
                    <button type="button" className="secondary" onClick={() => setMobileOpen(false)}>
                      閉じる
                    </button>
                  </div>
                  <BooksNavGroups
                    sections={available}
                    current={current}
                    summary={summary}
                    onSelect={(k) => {
                      setMobileOpen(false);
                      onSection(k);
                    }}
                  />
                </nav>
              </>
            )}
          </div>
        ) : (
          <>
            {available.length > 1 && <BooksTabs sections={available} current={current} summary={summary} onSection={onSection} />}
            {shown && <Fragment key={`${shown.key}:${shown.mode ?? ''}`}>{shown.render(props)}</Fragment>}
          </>
        )}
      </main>
    </CurrentYearContext.Provider>
  );
}
