import { useCallback, useEffect, useRef, useState } from 'react';
import { printFormFileUrl, type PrintForm, type PrintFormsResponse, type PrintFormSides } from '../../../shared/print-forms';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { showPrintDialog } from './printFrame';

/**
 * 印刷 › 申請用紙 (2026-12-25): blank forms kept on the server (docs/print.md), printed with one press: the PDF is fetched
 * and the browser's print dialog opens on it. Nothing is shown while the server has no forms.
 */

const SIDES_LABEL: Record<PrintFormSides, string> = { single: '片面', long: '両面印刷（長辺とじ）', short: '両面印刷（短辺とじ）' };

const loadForms = (signal: AbortSignal) => api<PrintFormsResponse>('GET', '/api/print-forms', undefined, signal);

export function PrintForms() {
  const { data, error, retry } = useLoader(loadForms);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const frameUrl = useRef<string | null>(null);

  useEffect(
    () => () => {
      if (frameUrl.current) URL.revokeObjectURL(frameUrl.current);
    },
    [],
  );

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
          const url = URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: 'application/pdf' }));
          const previous = frameUrl.current;
          frameUrl.current = url;
          const outcome = await showPrintDialog(frame.current!, url);
          if (previous && outcome !== 'not_loaded') URL.revokeObjectURL(previous);
          if (outcome === 'shown') pressed?.focus();
          else fail('印刷画面が出ませんでした。「PDFを保存」で保存したPDFを開いて印刷するか、PC の Chrome か Edge で開いてください。');
        }
      } catch {
        fail('サーバーに接続できませんでした。通信状態を確認して、もう一度押してください。');
      }
      setBusy(null);
    },
    [busy],
  );

  const forms = data?.forms ?? [];
  if (!error && forms.length === 0 && !data?.broken) return null;
  return (
    <section className="print-tool" aria-labelledby="print-forms-title" data-testid="print-forms">
      <h3 id="print-forms-title">申請用紙を印刷</h3>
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
          出せない用紙があります。サーバーに置いた用紙の一覧かPDFを確認してください。
        </p>
      )}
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
                <button type="button" onClick={() => void print(form)} aria-disabled={busy !== null} aria-label={`${form.title}を印刷`} data-testid={`print-form-${form.id}`}>
                  {busy === form.id ? '準備中…' : '印刷'}
                </button>
                <a className="button secondary" href={printFormFileUrl(form.id)} download={`${form.title}.pdf`} aria-label={`${form.title}のPDFを保存`}>
                  PDFを保存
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
    </section>
  );
}
