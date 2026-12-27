import { useCallback, useState } from 'react';
import { isPassForm, passHref } from '../../../shared/pass-uses';
import { printFormFileUrl, type PrintForm, type PrintFormsResponse, type PrintFormSides } from '../../../shared/print-forms';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { HeldList } from '../HeldForms';
import { NO_DIALOG, usePrintFrame } from './printFrame';

/**
 * 印刷 › 申請用紙 (2026-12-25): blank forms kept on the server (docs/print.md), printed with one press: the PDF is fetched
 * and the browser's print dialog opens on it. A form that says what can be typed on it also opens 入力して印刷
 * (FormFill.tsx, 2026-12-27). Nothing is shown while the server has no forms. The two forms of 白パス are on its own
 * screen (../pass/PassView.tsx, 2026-12-28): here is only the way there.
 */

export const SIDES_LABEL: Record<PrintFormSides, string> = { single: '片面', long: '両面印刷（長辺とじ）', short: '両面印刷（短辺とじ）' };

/** The start of the keys of 書きかけ (heldForms.ts): the form's id follows. */
export const HELD_FORM_PREFIX = 'print-form:';

export const loadForms = (signal: AbortSignal) => api<PrintFormsResponse>('GET', '/api/print-forms', undefined, signal);

/**
 * The forms, one line each. `onFill` opens 入力して印刷; without it the forms are only printed blank (白パス, which opens
 * them for typing from elsewhere on its screen).
 */
export function PrintFormRows({ forms, onFill }: { forms: PrintForm[]; onFill?: (formId: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  const { frame, print: printPdf } = usePrintFrame();

  const print = useCallback(
    async (form: PrintForm) => {
      if (busy !== null) return;
      const pressed = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setBusy(form.id);
      setFailed(null);
      const fail = (message: string) => setFailed({ id: form.id, message });
      try {
        const res = await fetch(printFormFileUrl(form.id), { credentials: 'same-origin' });
        if (!res.ok) {
          fail(res.status === 401 ? 'ログインの期限が切れました。画面を読み込み直してログインしてください。' : '用紙を読み込めませんでした。画面を読み込み直してから、もう一度押してください。');
        } else {
          const outcome = await printPdf(await res.arrayBuffer());
          if (outcome === 'shown') pressed?.focus();
          else fail(NO_DIALOG);
        }
      } catch {
        fail('サーバーに接続できませんでした。通信状態を確認して、もう一度押してください。');
      }
      setBusy(null);
    },
    [busy, printPdf],
  );

  return (
    <>
      {forms.length > 0 && (
        <ul className="print-form-list">
          {forms.map((form) => (
            <li key={form.id} className="print-form" data-testid="print-form">
              <div className="print-poster-text">
                <p className="print-form-title">{form.title}</p>
                {form.note && <p className="hint">{form.note}</p>}
                <p className="hint">
                  印刷画面で <strong>{SIDES_LABEL[form.sides]}</strong> を選んでください。
                </p>
              </div>
              <div className="print-form-actions">
                {form.fill && onFill && (
                  <button type="button" onClick={() => onFill(form.id)} aria-label={`${form.title}に入力して印刷`} data-testid={`print-form-fill-${form.id}`}>
                    入力して印刷
                  </button>
                )}
                <button
                  type="button"
                  className={form.fill || !onFill ? 'secondary' : undefined}
                  onClick={() => void print(form)}
                  aria-disabled={busy !== null}
                  aria-label={form.fill ? `${form.title}の白紙を印刷` : `${form.title}を印刷`}
                  data-testid={`print-form-${form.id}`}
                >
                  {busy === form.id ? '準備中…' : form.fill ? '白紙を印刷' : '印刷'}
                </button>
                <a className="button secondary" href={printFormFileUrl(form.id)} download={`${form.title}.pdf`} aria-label={form.fill ? `${form.title}の白紙のPDFを保存` : `${form.title}のPDFを保存`}>
                  {form.fill ? '白紙のPDFを保存' : 'PDFを保存'}
                </a>
              </div>
              {failed?.id === form.id && (
                <p className="status error" role="alert" data-testid="print-form-error">
                  {failed.message}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {/* As in 小分け印刷: out of sight, not hidden (a hidden frame does not load the viewer). */}
      <iframe ref={frame} className="print-frame" title="印刷する用紙" tabIndex={-1} aria-hidden="true" />
    </>
  );
}

export function PrintForms({ onFill }: { onFill: (formId: string) => void }) {
  const { data, error, retry } = useLoader(loadForms);
  const forms = data?.forms ?? [];
  if (!error && forms.length === 0 && !data?.broken) return null;
  return (
    <section className="print-tool" aria-labelledby="print-forms-title" data-testid="print-forms">
      <h3 id="print-forms-title">申請・報告の用紙を印刷</h3>
      {error && (
        <div className="status error" role="alert">
          <span>用紙の一覧を読み込めませんでした。</span>
          <button type="button" className="secondary small" onClick={retry}>
            再試行
          </button>
        </div>
      )}
      {data?.broken && (
        <p className="status warning" role="status" data-testid="print-forms-broken">
          使えない用紙か入力欄があります。サーバーに置いた用紙の一覧かPDFを確認してください。
        </p>
      )}
      <HeldList prefix={HELD_FORM_PREFIX} of={(id) => !isPassForm(id)} onResume={(entry) => onFill(entry.key.slice(HELD_FORM_PREFIX.length))} />
      <PrintFormRows forms={forms.filter((form) => !isPassForm(form.id))} onFill={onFill} />
      {forms.some((form) => isPassForm(form.id)) && (
        <p className="hint" data-testid="print-forms-pass">
          白パス（特別駐車券）の申請用紙と使用報告書は、<a href={passHref({ month: null, form: null })}>白パス</a>にあります。
        </p>
      )}
    </section>
  );
}
