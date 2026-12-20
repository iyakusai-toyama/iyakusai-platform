import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { INVOICE_ISSUER_LIMITS, type InvoiceIssuer } from '../../../shared/books-invoice-print';
import { INVOICE_TAX_MODE_LABELS, INVOICE_TAX_MODES, INVOICE_TAX_NOTICE, type InvoiceTaxMode } from '../../../shared/books-invoice-tax';
import type { SignatureView } from '../../../shared/signature';
import { api, fmtDate } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { failureOf, type Failure } from './common';

// 請求書の発行者と振込先 (2026-12-20, 記帳テスト C-1) in 会計設定: the lines a printed invoice of 請求管理 carries besides
// its record — who issues it, where to pay, a note (InvoicePrint.tsx). 会計を見る reads them, 会計の確定 changes them
// (a version: 409 for an older screen). While 発行者 is empty, the form starts from the committee's lines of the mail
// signature (its name, address and contact address), if they can be read; nothing is saved until 保存する.
// 消費税の書き方の既定 (2026-12-21): how an invoice whose print screen did not choose shows the tax (表示しない by default:
// the sheet as before; shared/books-invoice-tax.ts). Saved with the lines, in their version.

const EXAMPLES = {
  issuer: '例：\n合成学園祭実行委員会\n〒000-0000 合成県合成市1-1\n連絡先：committee@example.com',
  bank: '例：\n合成銀行 本店営業部\n普通預金 0000000\n口座名義 ｺﾞｳｾｲｶﾞｸｴﾝｻｲｼﾞﾂｺｳｲｲﾝｶｲ',
  note: '例：振込手数料はご負担ください。',
};

export function InvoiceIssuerSettings({ canEdit }: { canEdit: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<{ issuer: InvoiceIssuer }>('GET', '/api/books/invoice-issuer', undefined, signal);
    },
    [refresh],
  );
  const loader = useLoader(load);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const issuer = loader.data?.issuer;
  const shown = (text: string) => (text ? <span style={{ whiteSpace: 'pre-wrap' }}>{text}</span> : <span className="hint">未設定</span>);
  return (
    <section className="books-report" aria-labelledby="invoice-issuer-head" data-testid="invoice-issuer">
      <div className="books-report-head">
        <h3 id="invoice-issuer-head">請求書の発行者と振込先</h3>
        {canEdit && issuer && !editing && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setSaved(false);
              setEditing(true);
            }}
            data-testid="invoice-issuer-edit"
          >
            編集
          </button>
        )}
      </div>
      <p className="hint">請求管理の［請求書を印刷］で、請求書に載せる発行者・振込先・備考と、消費税の書き方の既定です。未設定でも印刷はできます（その行が空になります）。</p>
      <LoadStatus loader={loader} what="請求書の発行者と振込先" />
      {issuer &&
        (editing ? (
          <IssuerForm
            issuer={issuer}
            onCancel={() => setEditing(false)}
            onSaved={() => {
              setEditing(false);
              setSaved(true);
              setRefresh((n) => n + 1);
            }}
            onConflict={() => setRefresh((n) => n + 1)}
          />
        ) : (
          <>
            {saved && (
              <p className="status ok" role="status">
                請求書の発行者と振込先を保存しました。
              </p>
            )}
            <dl className="pay-facts">
              <dt>発行者</dt>
              <dd data-testid="invoice-issuer-issuer">{shown(issuer.issuer)}</dd>
              <dt>振込先</dt>
              <dd data-testid="invoice-issuer-bank">{shown(issuer.bank)}</dd>
              <dt>備考</dt>
              <dd data-testid="invoice-issuer-note">{shown(issuer.note)}</dd>
              <dt>消費税の書き方の既定</dt>
              <dd data-testid="invoice-issuer-tax-default">{INVOICE_TAX_MODE_LABELS[issuer.taxDefault]}</dd>
              {issuer.updatedAt && (
                <>
                  <dt>更新</dt>
                  <dd>
                    {fmtDate(issuer.updatedAt)} · {issuer.updatedByName ?? ''}
                  </dd>
                </>
              )}
            </dl>
          </>
        ))}
    </section>
  );
}

/** The committee's lines of the mail signature (設定 › 署名) as a first draft of 発行者, or null. */
const draftOf = (s: SignatureView): string | null => {
  const lines = [s.organization, s.address, s.contactEmail ? `連絡先：${s.contactEmail}` : ''].map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 ? lines.join('\n') : null;
};

function IssuerForm({ issuer, onCancel, onSaved, onConflict }: { issuer: InvoiceIssuer; onCancel: () => void; onSaved: () => void; onConflict: () => void }) {
  const [text, setText] = useState({ issuer: issuer.issuer, bank: issuer.bank, note: issuer.note });
  const [taxDefault, setTaxDefault] = useState<InvoiceTaxMode>(issuer.taxDefault);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  // While 発行者 is empty, the signature's lines go in once (not over what the person may already be typing).
  useEffect(() => {
    if (issuer.issuer !== '') return;
    const ac = new AbortController();
    api<SignatureView>('GET', '/api/signature', undefined, ac.signal)
      .then((s) => {
        const d = draftOf(s);
        if (!d) return;
        setDraft(d);
        setText((t) => (t.issuer === '' ? { ...t, issuer: d } : t));
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, [issuer.issuer]);
  const fromSignature = draft !== null && text.issuer === draft;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('PUT', '/api/books/invoice-issuer', { expectedVersion: issuer.version, issuer: { ...text, taxDefault } });
      onSaved();
    } catch (err) {
      const f = failureOf(err);
      setError(f);
      if (f.conflict) onConflict();
    } finally {
      setBusy(false);
    }
  };

  const area = (key: keyof typeof text, label: string, rows: number, hint: string) => (
    <label>
      {label}
      <textarea
        value={text[key]}
        rows={rows}
        maxLength={INVOICE_ISSUER_LIMITS[key]}
        placeholder={EXAMPLES[key]}
        onChange={(e) => setText({ ...text, [key]: e.target.value })}
        aria-invalid={error?.field === key}
        data-testid={`invoice-issuer-${key}-input`}
      />
      <span className="hint">{hint}</span>
      {error?.field === key && (
        <span className="field-error" role="alert">
          {error.message}
        </span>
      )}
    </label>
  );

  return (
    <form className="pay-form" onSubmit={(e) => void submit(e)} noValidate data-testid="invoice-issuer-form">
      {area('issuer', '発行者', 4, '委員会の名前・住所・連絡先を、1 行ずつ書きます。請求書の右上に載ります。')}
      {fromSignature && (
        <p className="hint" data-testid="invoice-issuer-from-signature">
          メールの署名の委員会の情報（委員会の名前・住所・連絡先）を入力しました。確認してから保存してください。
        </p>
      )}
      {area('bank', '振込先', 4, '銀行・支店・預金の種類・口座番号・口座名義を書きます。請求書の「お振込先」に載ります。')}
      {area('note', '備考', 3, '請求書の最後に載せる文です（任意）。')}
      <label>
        消費税の書き方の既定
        <select value={taxDefault} onChange={(e) => setTaxDefault(e.target.value as InvoiceTaxMode)} aria-invalid={error?.field === 'taxDefault'} data-testid="invoice-issuer-tax-default-input">
          {INVOICE_TAX_MODES.map((m) => (
            <option key={m} value={m}>
              {INVOICE_TAX_MODE_LABELS[m]}
            </option>
          ))}
        </select>
        <span className="hint">請求書の印刷の画面で、請求ごとに選んでいないときの書き方です。「税込で内訳を出す」は、請求額を税込として、小計（税抜）・消費税（10%）・合計を載せます。請求額と帳簿は変わりません。</span>
        <span className="hint">{INVOICE_TAX_NOTICE}</span>
        {error?.field === 'taxDefault' && (
          <span className="field-error" role="alert">
            {error.message}
          </span>
        )}
      </label>
      {error && !['issuer', 'bank', 'note', 'taxDefault'].includes(error.field ?? '') && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="invoice-issuer-save">
          {busy ? '保存中…' : '保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}
