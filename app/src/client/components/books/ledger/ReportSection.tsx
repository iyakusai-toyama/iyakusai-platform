import { useState } from 'react';
import type { BooksMe } from '../../../../shared/books';
import { DOUBLE_ENTRY_FEATURE } from '../../../../shared/books-double-entry';
import { FINANCIAL_REPORT_FEATURE } from '../../../../shared/books-financial-report';
import { openInvoiceLater } from '../../payments/invoiceHandoff';
import type { BooksSection } from '../BooksView';
import { openSettingsAt } from '../settingsHandoff';
import { BooksPageHeader } from '../ui/BooksPageHeader';
import { CashbookPane } from './CashbookPane';
import { openLedgerWith } from './ledgerHandoff';
import { FinancialReportPane } from './FinancialReportPane';
import { GeneralLedgerPane } from './GeneralLedgerPane';
import { JournalPane } from './JournalPane';
import { ReportBalances } from './ReportBalances';
import { ReportBalanceSheet, ReportOpenItems } from './ReportPosition';
import './report-screens.css';

// 分析・レポート (v2 再構成 2026-12-18):
// 7 つの小タブ並列を解体し、日常の確認 2 タブ（予算と実績 / 未収・未払）＋ 提出・監査向け書類ハブ 1 タブ
// （カードから財務レポート・貸借対照表・仕訳帳・総勘定元帳・出納帳を開く）の 3 タブ構成へ整理。
// 見るだけ (2026-12-21, the chair): no button or field here changes a record. 清算済にする・取り消す are on 未収・未払
// (OpenItemsSection), the budget on 会計設定 › 予算, 期首 and 締めの日 on 会計設定 › 期首残高と締め; each tab says where
// in one line (a link for 会計の確定). The fields left are the days and accounts the figures are read for.

type TopTab = 'balances' | 'open' | 'docs';
type DocKey = 'financial' | 'sheet' | 'journal' | 'general' | 'cashbook';

const TOP_TABS: readonly { key: TopTab; label: string }[] = [
  { key: 'balances', label: '予算と実績' },
  { key: 'open', label: '未収・未払' },
  { key: 'docs', label: '書類・帳票出力' },
];

const DOC_CARDS: readonly { key: DocKey; group: 'exec' | 'audit'; label: string; desc: string; feature?: string }[] = [
  { key: 'financial', group: 'exec', label: '財務レポート（グラフ・表紙つき）', desc: '役員会や決算に出す 1 本（収支計算書・貸借対照表・月別推移・5万円超支出）。印刷と CSV 出力。', feature: FINANCIAL_REPORT_FEATURE },
  { key: 'sheet', group: 'exec', label: '貸借対照表（BS）', desc: '指定日の終わりに持っている資産（口座・未収）と負債（未払・預り金）、正味財産を並べます。' },
  { key: 'journal', group: 'audit', label: '仕訳帳（借方・貸方）', desc: '監査・決算に出す帳簿です。取引を借方・貸方の形にして日付順に並べます。', feature: DOUBLE_ENTRY_FEATURE },
  { key: 'general', group: 'audit', label: '総勘定元帳（試算表入口）', desc: '科目ごとの借方・貸方合計（試算表）から、各科目の元帳へドリルダウンします。', feature: DOUBLE_ENTRY_FEATURE },
  { key: 'cashbook', group: 'audit', label: '出納帳（提出・印刷用）', desc: '1 つの口座の出入りを通帳形式で印刷・CSV 出力します（日常確認は「帳簿（取引一覧）」でも可）。' },
];

const REPORT_HELP = [
  '日常の残高・予算チェックは「予算と実績」（月ごと・部局ごとの収支もここ）、未回収・未払の確認は「未収・未払」で行います。',
  'この画面は見るだけです。清算済にする・取り消すは「未収・未払」、予算の入力は「会計設定 › 予算」、期首残高と締めの日は「会計設定 › 期首残高と締め」で行います。',
  '科目名・口座名・部局名を押すと、その条件で絞り込んだ「帳簿（取引一覧）」へ直接移れます。',
  '役員会や監査に出す印刷物・CSV は「書類・帳票出力」から用途別に選んで開きます。',
];

function initialReportView(): { tab: TopTab; doc: DocKey | null } {
  try {
    const v = sessionStorage.getItem('books-ledger-report-view');
    if (v === 'cashbook') {
      sessionStorage.removeItem('books-ledger-report-view');
      return { tab: 'docs', doc: 'cashbook' };
    }
  } catch {
    // private window
  }
  return { tab: 'balances', doc: null };
}

export function LedgerReportSection({
  me,
  year,
  onSection,
  sections,
}: {
  me: BooksMe;
  year: number;
  onSection: (section: BooksSection) => void;
  /** The 会計 screens this person has (未収・未払's invoices open in 請求管理 only when it is one of them). */
  sections?: readonly { key: BooksSection }[];
}) {
  const [initial] = useState(initialReportView);
  const [tab, setTab] = useState<TopTab>(initial.tab);
  const [doc, setDoc] = useState<DocKey | null>(initial.doc);
  const features = me.features as Record<string, boolean> | undefined;
  const availableDocs = DOC_CARDS.filter((d) => !d.feature || features?.[d.feature] === true);
  const execDocs = availableDocs.filter((d) => d.group === 'exec');
  const auditDocs = availableDocs.filter((d) => d.group === 'audit');
  const openInvoice = sections?.some((s) => s.key === 'payments')
    ? (invoiceId: string) => {
        openInvoiceLater(invoiceId);
        onSection('payments');
      }
    : undefined;
  const has = (key: BooksSection) => sections?.some((s) => s.key === key) === true;
  const toOpenItems = has('open-items') ? () => onSection('open-items') : undefined;
  const toBudget = has('settings')
    ? () => {
        openSettingsAt('budget');
        onSection('settings');
      }
    : undefined;

  return (
    <div className="pay-view ledger-rep" data-testid="ledger-reports">
      <BooksPageHeader title="分析・レポート" purpose="予算の進み具合・部局ごとの収支の確認と、役員会・監査向け書類の出力を行います" help={REPORT_HELP} />

      <nav className="books-v2-utabs" aria-label="レポートの画面" role="tablist">
        {TOP_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            className="books-v2-utab"
            aria-selected={tab === t.key}
            aria-pressed={tab === t.key}
            onClick={() => {
              setTab(t.key);
              setDoc(null);
            }}
            data-testid={`ledger-rep-view-${t.key}`}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {tab === 'balances' && <ReportBalances key={year} me={me} year={year} onSection={onSection} onBudget={toBudget} />}
      {tab === 'open' && <ReportOpenItems key={year} year={year} onOpenInvoice={openInvoice} toSettle={{ canEdit: me.canEdit, onOpen: toOpenItems }} />}
      {tab === 'docs' && !doc && (
        <div data-testid="ledger-rep-doc-hub">
          {execDocs.length > 0 && (
            <section aria-labelledby="rep-exec-h">
              <h3 id="rep-exec-h" style={{ fontSize: 15, color: 'var(--muted)', margin: '0 0 8px' }}>
                役員会・決算向け（収入・支出・正味財産）
              </h3>
              <div className="books-v2-report-cards">
                {execDocs.map((d) => (
                  <button key={d.key} type="button" className="books-v2-report-card" onClick={() => setDoc(d.key)} data-testid={`ledger-rep-view-${d.key}`}>
                    <div>
                      <h4>{d.label}</h4>
                      <p>{d.desc}</p>
                    </div>
                    <span style={{ color: 'var(--blue)', fontWeight: 700, fontSize: 13 }}>開く ›</span>
                  </button>
                ))}
              </div>
            </section>
          )}
          {auditDocs.length > 0 && (
            <section aria-labelledby="rep-audit-h">
              <h3 id="rep-audit-h" style={{ fontSize: 15, color: 'var(--muted)', margin: '4px 0 8px' }}>
                監査・法定帳簿（借方・貸方）と提出用出納帳
              </h3>
              <div className="books-v2-report-cards">
                {auditDocs.map((d) => (
                  <button key={d.key} type="button" className="books-v2-report-card" onClick={() => setDoc(d.key)} data-testid={`ledger-rep-view-${d.key}`}>
                    <div>
                      <h4>{d.label}</h4>
                      <p>{d.desc}</p>
                    </div>
                    <span style={{ color: 'var(--blue)', fontWeight: 700, fontSize: 13 }}>開く ›</span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
      {tab === 'docs' && doc && (
        <div>
          <p style={{ margin: '0 0 12px' }}>
            <button type="button" className="secondary" onClick={() => setDoc(null)} data-testid="ledger-rep-doc-back">
              ← 書類・帳票一覧へ戻る
            </button>
          </p>
          {doc === 'financial' && <FinancialReportPane key={year} year={year} />}
          {doc === 'sheet' && <ReportBalanceSheet key={year} year={year} />}
          {doc === 'journal' && <JournalPane key={year} year={year} />}
          {doc === 'general' && <GeneralLedgerPane key={year} year={year} />}
          {doc === 'cashbook' && (
            <CashbookPane
              key={year}
              year={year}
              onTx={(txId) => {
                openLedgerWith({ txId });
                onSection('ledger-view');
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}
