import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { jstDate } from '../../../shared/calendar';
import type { FillField, PrintForm, PrintFormFill } from '../../../shared/print-forms';
import { heldValues, useHeldForm } from '../../heldForms';
import { useLoader } from '../../useLoader';
import { pdfPagePictures } from '../books/filebox/pdfThumb';
import { HeldLine } from '../HeldForms';
import { initialValues, marksOf, problemsOf, withDate, type FillValues } from './fill';
import { fontPercent, loadParts, watchFont } from './fillParts';
import { fillPdf, type FilledPdf } from './fillPdf';
import { reportsProblem, ROWS_FROM, sheetsOf, withReports, type Repeat } from './fillRows';
import { FillTable, type Reported } from './FillTable';
import { NO_DIALOG, usePrintFrame } from './printFrame';
import { HELD_FORM_PREFIX, loadForms, SIDES_LABEL } from './PrintForms';

/**
 * 印刷 › 申請用紙 › 入力して印刷 (2026-12-27, docs/print.md): the entries of a form are typed here, seen on the form beside
 * them, and printed or saved as a PDF. All in this browser: what is typed goes to no server and no storage, and is kept
 * only as 書きかけ while the page is open (heldForms.ts). An entry left empty stays blank, to be written by hand.
 */

/** How long the typing rests before the form beside it is drawn again. */
const REDRAW_MS = 400;
/** The longer side of a page's picture: sharp at the size it is shown, on a dense screen too. */
const PICTURE_PX = 1300;

interface FormFillProps {
  formId: string;
  userName: string;
  /** The screen it was opened from. */
  from?: string;
  /** The members' reports: a form opened anew has them on it already. */
  reported?: Reported;
  onBack: () => void;
}

export function FormFill({ formId, userName, from = '印刷', reported, onBack }: FormFillProps) {
  const { data, error, retry } = useLoader(loadForms);
  const [round, setRound] = useState(0);
  const openAnew = useCallback(() => setRound((n) => n + 1), []);
  const form = data?.forms.find((f) => f.id === formId);
  return (
    <>
      <div>
        <button type="button" className="secondary" onClick={onBack} data-testid="print-fill-back">
          ← {from}に戻る
        </button>
      </div>
      {error && (
        <div className="status error" role="alert">
          <span>用紙を読み込めませんでした。</span>
          <button type="button" className="secondary small" onClick={retry}>
            再試行
          </button>
        </div>
      )}
      {!data && !error && (
        <p className="status loading" role="status">
          用紙を読み込み中…
        </p>
      )}
      {data && !form?.fill && (
        <p className="status warning" role="status" data-testid="print-fill-none">
          この用紙は、画面で入力できません。{from}に戻ってください。
        </p>
      )}
      {form?.fill && <FillScreen key={round} form={form} fill={form.fill} userName={userName} reported={reported} onOpenAnew={openAnew} />}
    </>
  );
}

/** All that is typed on the screen, as it is kept while the person is on another one. */
export interface Typed {
  values: FillValues;
  repeat: Repeat | null;
}

function FillScreen({ form, fill, userName, reported, onOpenAnew }: { form: PrintForm; fill: PrintFormFill; userName: string; reported: Reported | undefined; onOpenAnew: () => void }) {
  const holdKey = `${HELD_FORM_PREFIX}${form.id}`;
  const [today] = useState(() => jstDate(new Date()));
  const [left] = useState(() => heldValues<Typed>(holdKey));
  const [values, setValues] = useState<FillValues>(() => {
    if (left) return left.values;
    const blank = initialValues(fill, { today, me: userName });
    return fill.lines && reported && !reportsProblem(fill, blank, reported.uses) ? withReports(fill, blank, reported.uses) : blank;
  });
  const [repeat, setRepeat] = useState<Repeat | null>(left?.repeat ?? null);
  const held = useHeldForm(holdKey, { values, repeat } satisfies Typed, { what: '用紙', label: form.title });
  const { data: parts, error: partsError, retry } = useLoader(useCallback((signal: AbortSignal) => loadParts(form.id, signal), [form.id]));

  // The PDF of these values, made once for the picture, the printing and the saving.
  const made = useRef<{ values: FillValues; pdf: Promise<FilledPdf> } | null>(null);
  const make = useCallback(
    (now: FillValues): Promise<FilledPdf> | null => {
      if (!parts) return null;
      if (made.current?.values !== now) made.current = { values: now, pdf: fillPdf(parts.blank, parts.font, marksOf(fill, now), sheetsOf(fill, now)) };
      return made.current.pdf;
    },
    [fill, parts],
  );

  const [pictures, setPictures] = useState<Record<number, string | null>>({});
  const [unset, setUnset] = useState<{ values: FillValues; problems: Map<string, string> } | null>(null);
  const [drawn, setDrawn] = useState<FillValues | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const pdf = await make(values);
        if (!pdf || stop.signal.aborted) return;
        setUnset({ values, problems: pdf.problems });
        // A copy: pdf.js takes the buffer it is given for itself.
        const shown = await pdfPagePictures(pdf.bytes.slice().buffer, (page, url) => setPictures((all) => ({ ...all, [page]: url })), stop.signal, PICTURE_PX);
        if (!stop.signal.aborted) {
          // A list that got shorter has fewer sheets than before.
          setPictures((all) => (shown ? Object.fromEntries(Object.entries(all).filter(([n]) => Number(n) <= pdf.pages)) : { 1: null }));
          setDrawn(values);
        }
      } catch {
        if (!stop.signal.aborted) setPictures({ 1: null });
      }
    }, REDRAW_MS);
    return () => {
      window.clearTimeout(timer);
      stop.abort();
    };
  }, [make, values]);

  const problems = useMemo(() => new Map([...(unset?.values === values ? unset.problems : []), ...problemsOf(fill, values)]), [fill, unset, values]);
  // The page of the entry being typed is the one shown beside it.
  const [asked, setPage] = useState(1);
  const pages = Object.keys(pictures).map(Number);
  const page = Math.min(asked, Math.max(1, ...pages));

  const { frame, print } = usePrintFrame();
  const [doing, setDoing] = useState<'print' | 'save' | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // Pressed before the form and the letters were here: it goes on by itself once they are. While they cannot be loaded
  // (said below the buttons, with 再試行) nothing is going on, and pressing tries again.
  const waiting = useRef<'print' | 'save' | null>(null);
  const busy = partsError ? null : doing;
  const press = (what: 'print' | 'save') => {
    if (busy) return;
    setDoing(what);
    setFailed(null);
    if (parts) return void finish(what);
    waiting.current = what;
    if (partsError) retry();
  };
  const finish = async (what: 'print' | 'save') => {
    const pressed = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    try {
      const pdf = await make(values);
      if (pdf) {
        setUnset({ values, problems: pdf.problems });
        const wrong = new Set([...pdf.problems.keys(), ...problemsOf(fill, values).keys()]);
        if (wrong.size > 0) {
          setFailed('入力を修正してください。修正する欄の下に、理由を書いています。');
          const first = fill.fields.find((f) => wrong.has(f.id))?.id ?? ROWS_FROM;
          document.getElementById(`print-fill-${first}`)?.focus();
        } else if (what === 'save') {
          saveAs(pdf.bytes, `${form.title}_記入済み.pdf`);
          held.finish();
          held.again();
        } else {
          const outcome = await print(pdf.bytes);
          if (outcome === 'shown') {
            pressed?.focus();
            // As after a sending (ui-guidelines §7): what is on the screen stays, but leaving it asks nothing.
            held.finish();
            held.again();
          } else setFailed(NO_DIALOG);
        }
      }
    } catch {
      setFailed('PDF を作成できませんでした。画面を再読み込みして、もう一度入力してください。');
    }
    setDoing(null);
  };
  const goOn = useEffectEvent((what: 'print' | 'save') => void finish(what));
  useEffect(() => {
    if (!parts || !waiting.current) return;
    goOn(waiting.current);
    waiting.current = null;
  }, [parts]);

  const setField = (id: string, value: string) => setValues((v) => ({ ...v, fields: { ...v.fields, [id]: value } }));

  return (
    <section className="print-fill" aria-labelledby="print-fill-title" data-testid="print-fill">
      <h3 id="print-fill-title">{form.title}に入力</h3>
      <p className="hint">空欄のまま印刷した所は、紙に手書きできます。入力した内容はこの端末の中だけで扱い、サーバーには送りません。</p>
      <HeldLine form={held} disabled={busy !== null} onReset={onOpenAnew} />
      <div className="print-fill-columns">
        <form className="print-fill-entries" onSubmit={(e) => e.preventDefault()} autoComplete="off">
          {fill.fields.map((f) => (
            <div key={f.id} className="print-fill-entry" onFocus={() => setPage(f.page)}>
              <Entry
                field={f}
                value={values.fields[f.id] ?? ''}
                time={values.times[f.id]}
                problem={problems.get(f.id)}
                onChange={(value) => (f.type === 'date' ? setValues((v) => withDate(fill, v, f.id, value)) : setField(f.id, value))}
                onTime={(time) => setValues((v) => ({ ...v, times: { ...v.times, [f.id]: time } }))}
              />
            </div>
          ))}
          {(fill.days || fill.lines) && <FillTable fill={fill} values={values} repeat={repeat} today={today} reported={reported} problem={problems.get(ROWS_FROM)} onChange={setValues} onRepeat={setRepeat} onPage={setPage} />}
        </form>
        <div className="print-fill-side">
          <div className="print-form-actions">
            <button type="button" onClick={() => press('print')} aria-disabled={busy !== null} data-testid="print-fill-print">
              {busy === 'print' ? '準備中…' : '印刷'}
            </button>
            <button type="button" className="secondary" onClick={() => press('save')} aria-disabled={busy !== null} data-testid="print-fill-save">
              {busy === 'save' ? '準備中…' : 'PDFを保存'}
            </button>
          </div>
          <p className="hint">
            印刷画面で <strong>{SIDES_LABEL[form.sides]}</strong> を選んでください。
          </p>
          {failed && (
            <p className="status error" role="alert" data-testid="print-fill-error">
              {failed}
            </p>
          )}
          {partsError ? (
            <div className="status error" role="alert">
              <span>用紙か文字のデータを読み込めませんでした。</span>
              <button type="button" className="secondary small" onClick={retry}>
                再試行
              </button>
            </div>
          ) : (
            <Preview loading={!parts} picture={pictures[page]} page={page} pages={pages} old={drawn !== values} onPage={setPage} />
          )}
        </div>
      </div>
      {/* As in PrintForms: out of sight, not hidden (a hidden frame does not load the viewer). */}
      <iframe ref={frame} className="print-frame" title="印刷する用紙" tabIndex={-1} aria-hidden="true" />
    </section>
  );
}

function saveAs(bytes: Uint8Array, name: string) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function Entry({ field, value, time, problem, onChange, onTime }: { field: FillField; value: string; time: string | undefined; problem: string | undefined; onChange: (value: string) => void; onTime: (time: string) => void }) {
  const id = `print-fill-${field.id}`;
  const wrong = problem ? { 'aria-invalid': true, 'aria-describedby': `${id}-error` } : {};
  let input: ReactNode;
  if (field.type === 'date') {
    input = (
      <span className="print-fill-when">
        <input id={id} type="date" value={value} onChange={(e) => onChange(e.target.value)} {...wrong} />
        {time !== undefined && <input type="time" aria-label={`${field.label}の時刻`} value={time} onChange={(e) => onTime(e.target.value)} />}
      </span>
    );
  } else if (field.multiline) {
    input = <textarea id={id} rows={3} maxLength={400} value={value} onChange={(e) => onChange(e.target.value)} {...wrong} />;
  } else {
    const kind = field.type === 'number' ? { type: 'number', inputMode: 'numeric' as const, min: 0 } : { type: field.type, maxLength: 100 };
    input = (
      <span className="print-fill-when">
        <input id={id} className={field.type === 'text' ? 'is-wide' : undefined} {...kind} value={value} onChange={(e) => onChange(e.target.value)} {...wrong} />
        {field.unit && <span>{field.unit}</span>}
      </span>
    );
  }
  return (
    <>
      <label htmlFor={id}>{field.label}</label>
      {input}
      {problem && (
        <p className="field-error" id={`${id}-error`} data-testid={`${id}-error`}>
          {problem}
        </p>
      )}
    </>
  );
}

function Preview({ loading, picture, page, pages, old, onPage }: { loading: boolean; picture: string | null | undefined; page: number; pages: number[]; old: boolean; onPage: (page: number) => void }) {
  const percent = useSyncExternalStore(watchFont, fontPercent);
  const none = picture === null ? 'プレビューを表示できませんでした。印刷画面で確認してください。' : loading ? `用紙と文字のデータを読み込み中… ${percent}%` : 'プレビューを作成中…';
  return (
    <div className="print-fill-preview" data-testid="print-fill-preview" data-drawn={!old}>
      <div className="print-fill-preview-head">
        <strong>プレビュー</strong>
        {pages.length > 1 &&
          pages.map((n) => (
            <button key={n} type="button" className="secondary small" aria-pressed={n === page} onClick={() => onPage(n)}>
              {n} ページ目
            </button>
          ))}
      </div>
      {picture ? (
        <img src={picture} alt={`${page} ページ目のプレビュー`} />
      ) : (
        <p className="hint">{none}</p>
      )}
    </div>
  );
}
