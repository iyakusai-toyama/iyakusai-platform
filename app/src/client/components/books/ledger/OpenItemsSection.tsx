import type { BooksMe } from '../../../../shared/books';
import { openInvoiceLater } from '../../payments/invoiceHandoff';
import type { BooksSection } from '../BooksView';
import { BooksPageHeader } from '../ui/BooksPageHeader';
import { ReportOpenItems } from './ReportPosition';
import './report-screens.css';

// 未収・未払 (版 '2', 2026-12-21): the chair said a screen of figures should change no record, so 清算済にする・取り消す
// moved here from 分析・レポート › 未収・未払 (P1-9). The same list (ReportOpenItems), 未払 first, with the two buttons on
// each line of 移行・弥生 for 会計の確定; 請求管理's invoices not paid yet stay under 未収, a row opening the invoice in
// 請求管理. 会計を見る reads the list and one line saying who settles it. The bank's lines (statements) settle an item
// of the same amount too; without them (as on the production books) this is the only way to settle one.

const HELP = [
  '払った・受け取った未収・未払は「清算済にする」で、払った日と口座を選んで記帳します。払う・受け取る必要がなくなったものは「取り消す」（理由が要ります）。',
  '帳簿で「まだ払っていない」で記帳した取引も「清算済にする」で片付きます。払った日と口座を入れると、その取引の日付が払った日に直ります（取引は増えません）。',
  '立替精算・請求管理など、ほかの画面で片付けるものは、その行に片付ける画面を書いています。',
  '清算済にした取引を帳簿で取り消すと、一覧に戻ります。',
];

export function OpenItemsSection({ me, year, onChanged, onSection, sections }: { me: BooksMe; year: number; onChanged: () => void; onSection: (section: BooksSection) => void; sections: readonly { key: BooksSection }[] }) {
  const openInvoice = sections.some((s) => s.key === 'payments')
    ? (invoiceId: string) => {
        openInvoiceLater(invoiceId);
        onSection('payments');
      }
    : undefined;
  return (
    <div className="pay-view ledger-rep" data-testid="books-open-items">
      <BooksPageHeader title="未収・未払" purpose="まだ払っていない・まだ受け取っていないお金を確かめ、払った・受け取ったら清算済にし、要らなくなったら取り消します" help={HELP} />
      {!me.canEdit && (
        <p className="hint" data-testid="books-open-items-readonly">
          清算済にする・取り消すには、会計の確定の権限が要ります。
        </p>
      )}
      <ReportOpenItems key={year} year={year} canEdit={me.canEdit} onChanged={onChanged} onOpenInvoice={openInvoice} payableFirst />
    </div>
  );
}
