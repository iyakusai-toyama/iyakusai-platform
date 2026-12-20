import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { INVOICE_BANK_MISSING, INVOICE_ISSUER_MISSING, printedDay, type InvoicePrintResponse } from '../../../shared/books-invoice-print';
import { INVOICE_TAX_MODE_LABELS, INVOICE_TAX_NOTICE, INVOICE_TAX_ROUNDING, type InvoiceTaxChoice, type InvoiceTaxView } from '../../../shared/books-invoice-tax';
import { yen } from '../../../shared/payments';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { failureOf } from './common';

// 請求書の印刷 (2026-12-20, 記帳テスト C-1 「請求書そのもの（PDF・印刷）を出す操作が見つからなかった」): the invoice as a
// sheet of paper — 請求書, its number and day, the organization 御中, the 件名, the amount, the day to pay by, where to pay
// and who issues it (会計設定 › 請求書の発行者と振込先). The screen shows the sheet; 印刷する prints a copy of it alone (put
// under <body>, shown only when printing: payments.css), as 月次締め's sheet does; the browser's 「PDF に保存」makes
// the PDF. Lines not set (振込先, 発行者, 請求日, 支払の期限) are said on the screen, and the sheet prints without them.
// 消費税の書き方 (2026-12-21, shared/books-invoice-tax.ts): chosen above the sheet (not on paper) by 会計の確定, saved as soon
// as it is changed (its own version). 「表示しない」 (the default) prints the sheet as before; 「税込で内訳を出す」 puts
// （税込） by the amount, the line's amount without the tax, and 小計（税抜）・消費税（10%）・合計 under it — the amount of
// the invoice is the total either way.

function Sheet({ p, print }: { p: InvoicePrintResponse; print: boolean }) {
  const issued = p.issuedOn ?? p.printedOn;
  const tax = p.tax.breakdown;
  return (
    <article className="inv-sheet" data-testid={print ? undefined : 'invoice-print-sheet'}>
      <h1 className="inv-sheet-title">請求書</h1>
      <dl className="inv-sheet-meta">
        <div>
          <dt>請求番号</dt>
          <dd>{p.number}</dd>
        </div>
        <div>
          <dt>請求日</dt>
          <dd>{printedDay(issued)}</dd>
        </div>
      </dl>
      <div className="inv-sheet-parties">
        <p className="inv-sheet-to">
          <span className="inv-sheet-to-name">{p.orgName}</span> 御中
        </p>
        {p.issuer.issuer && <p className="inv-sheet-from">{p.issuer.issuer}</p>}
      </div>
      <p className="inv-sheet-subject">件名：{p.subject}</p>
      <p>下記のとおりご請求申し上げます。</p>
      <p className="inv-sheet-total">
        <span>ご請求金額</span>
        <strong>{yen(p.amountYen)}</strong>
        {tax && <span className="inv-sheet-tax-in">（税込）</span>}
      </p>
      <table className="inv-sheet-table">
        <thead>
          <tr>
            <th scope="col">内容</th>
            <th scope="col" className="num">
              {tax ? '金額（税抜）' : '金額'}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>{p.subject}</td>
            <td className="num">{yen(tax ? tax.netYen : p.amountYen)}</td>
          </tr>
        </tbody>
        <tfoot>
          {tax && (
            <>
              <tr className="inv-sheet-sub">
                <th scope="row">小計（税抜）</th>
                <td className="num">{yen(tax.netYen)}</td>
              </tr>
              <tr className="inv-sheet-sub">
                <th scope="row">消費税（{tax.ratePercent}%）</th>
                <td className="num">{yen(tax.taxYen)}</td>
              </tr>
            </>
          )}
          <tr>
            <th scope="row">合計</th>
            <td className="num">{yen(p.amountYen)}</td>
          </tr>
        </tfoot>
      </table>
      {p.dueOn && <p className="inv-sheet-due">お支払期限：{printedDay(p.dueOn)}</p>}
      <section className="inv-sheet-block">
        <h2>お振込先</h2>
        <p className={p.issuer.bank ? 'inv-sheet-lines' : 'inv-sheet-lines inv-sheet-blank'}>{p.issuer.bank}</p>
      </section>
      {p.issuer.note && (
        <section className="inv-sheet-block">
          <h2>備考</h2>
          <p className="inv-sheet-lines">{p.issuer.note}</p>
        </section>
      )}
    </article>
  );
}

/** The words of a choice ('default' says which the default is). */
const choiceWords = (choice: InvoiceTaxChoice, defaultMode: InvoiceTaxView['defaultMode']) => (choice === 'default' ? `会計設定の既定（${INVOICE_TAX_MODE_LABELS[defaultMode]}）` : INVOICE_TAX_MODE_LABELS[choice]);

/** 消費税の書き方, above the sheet: a choice for 会計の確定, the words for the others. */
function TaxChoice({ tax, busy, message, onChange }: { tax: InvoiceTaxView; busy: boolean; message: { text: string; tone: 'ok' | 'error' } | null; onChange: (choice: InvoiceTaxChoice) => void }) {
  return (
    <div className="pay-form inv-print-tax" data-testid="invoice-print-tax">
      {tax.canChange ? (
        <label>
          消費税の書き方
          <select value={tax.choice} disabled={busy} onChange={(e) => onChange(e.target.value as InvoiceTaxChoice)} data-testid="invoice-print-tax-choice">
            <option value="default">{choiceWords('default', tax.defaultMode)}</option>
            <option value="none">{INVOICE_TAX_MODE_LABELS.none}</option>
            <option value="included">{INVOICE_TAX_MODE_LABELS.included}</option>
          </select>
        </label>
      ) : (
        <p data-testid="invoice-print-tax-shown">
          消費税の書き方：{INVOICE_TAX_MODE_LABELS[tax.mode]}
          {tax.choice === 'default' ? '（会計設定の既定）' : ''}
        </p>
      )}
      <p className="hint">{INVOICE_TAX_NOTICE}</p>
      {tax.mode === 'included' && <p className="hint">{INVOICE_TAX_ROUNDING}</p>}
      {!tax.canChange && <p className="hint">消費税の書き方を変更できるのは「会計の確定」の権限がある人です。</p>}
      {message && (
        <p className={`status ${message.tone}`} role={message.tone === 'ok' ? 'status' : 'alert'} data-testid="invoice-print-tax-message">
          {message.text}
        </p>
      )}
    </div>
  );
}

export function InvoicePrintScreen({ invoiceId, onClose }: { invoiceId: string; onClose: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<InvoicePrintResponse>('GET', `/api/books/invoices/${encodeURIComponent(invoiceId)}/print`, undefined, signal), [invoiceId]);
  const loader = useLoader(load);
  /** 消費税の書き方 as saved since the sheet was read (for that reading only; a new reading has it). */
  const [saved, setSaved] = useState<{ for: InvoicePrintResponse; tax: InvoiceTaxView } | null>(null);
  const [busy, setBusy] = useState(false);
  const [taxMessage, setTaxMessage] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  const read = loader.data;
  const p = read && saved?.for === read ? { ...read, tax: saved.tax } : read;

  const changeTax = async (choice: InvoiceTaxChoice) => {
    if (!p || busy || choice === p.tax.choice) return;
    const from = read;
    setBusy(true);
    setTaxMessage(null);
    try {
      const r = await api<{ tax: InvoiceTaxView }>('PUT', `/api/books/invoices/${encodeURIComponent(invoiceId)}/tax`, { expectedVersion: p.tax.version, choice });
      if (from) setSaved({ for: from, tax: r.tax });
      setTaxMessage({ text: `消費税の書き方を「${choiceWords(choice, r.tax.defaultMode)}」に変更しました。`, tone: 'ok' });
    } catch (err) {
      const f = failureOf(err);
      setTaxMessage({ text: f.message, tone: 'error' });
      // Another screen changed it (or the invoice): the latest is read.
      if (f.conflict) loader.retry();
    } finally {
      setBusy(false);
    }
  };

  const notes = p
    ? [
        !p.issuer.bank && INVOICE_BANK_MISSING,
        !p.issuer.issuer && INVOICE_ISSUER_MISSING,
        !p.issuedOn && `請求日が入っていないので、今日（${printedDay(p.printedOn)}）を請求日として印刷します。請求の記録に残すときは［請求を編集する］で請求日を入力してください。`,
        !p.dueOn && '支払の期限が入っていないので、お支払期限の行は印刷しません。',
        p.subjectFrom === 'kind' && `件名は団体の種類から付けました（請求のメモの 1 行目があれば、それを件名にします）。`,
      ].filter((x): x is string => typeof x === 'string')
    : [];
  return (
    <section className="pay-invoice inv-print-screen" aria-labelledby="inv-print-head" data-testid="invoice-print">
      <div className="pane-head">
        <div className="pane-title">
          <h2 id="inv-print-head">請求書の印刷</h2>
          {p && <span className="pane-sub">請求 {p.number}</span>}
        </div>
      </div>
      <p className="hint">［印刷する］でブラウザの印刷の画面が開きます。送り先で「PDF に保存」を選ぶと PDF にできます。</p>
      <div className="actions">
        <button type="button" onClick={() => window.print()} disabled={!p || busy} data-testid="invoice-print-run">
          印刷する
        </button>
        <button type="button" className="secondary" onClick={onClose} data-testid="invoice-print-close">
          請求の詳細に戻る
        </button>
      </div>
      <LoadStatus loader={loader} what="請求書" />
      {notes.length > 0 && (
        <ul className="status warning inv-print-notes" data-testid="invoice-print-notes">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
      {p && (
        <>
          <TaxChoice tax={p.tax} busy={busy} message={taxMessage} onChange={(choice) => void changeTax(choice)} />
          <div className="inv-sheet-frame">
            <Sheet p={p} print={false} />
          </div>
          {createPortal(
            <div className="inv-print" data-testid="invoice-print-paper">
              <Sheet p={p} print />
            </div>,
            document.body,
          )}
        </>
      )}
    </section>
  );
}
