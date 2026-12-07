import { useCallback, useRef, useState } from 'react';
import { ACCOUNT_KIND_LABELS, ACCOUNT_KINDS, type AccountKind, type AccountView } from '../../../../shared/books';
import { YAYOI_IMPORT_ACTION_LABELS, YAYOI_IMPORT_ACTIONS, YAYOI_IMPORT_CHOICE_LABELS, type YayoiImportAction, type YayoiImportDecision, type YayoiImportRowView, type YayoiLedgerImportPreview } from '../../../../shared/books-yayoi';
import { api, apiForm } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';
import { ImportRow } from './YayoiLedgerImportRow';
import { choicesText, EMPTY_DRAFT, importButton, rowsIn, unknownKindNames, withDecision, withKind, withoutDecision, type ImportDraft } from './yayoiImportDraft';
import { YayoiImportRecords } from './YayoiLedgerImportParts';

// The import from 弥生 after the switch (版 '2', P1y-4, 2026-12-04), under the export on 弥生's section. A file is
// chosen and its preview read at once (POST …/yayoi/import?dryRun=1: reads only). The preview says how many journals
// of each kind, what the book gets, and lists first what needs a person: the kinds of new 科目, the journals that do not
// fit (組む・科目を決める・あとで・基盤で記録済み), the journals changed in 弥生 since they were imported (fixed here by
// hand); then the journals to import (closed when long), those left for later or matched, the unreadable and the
// skipped ones; the button last. Each choice reads the preview again with every choice made (the draft), and the
// import sends the very choices and token of the preview on the screen (409 when the book changed since: the preview is
// read again and the choices kept). Choices are not saved: picking another file starts again.
// The API: app/docs/books-p1y.md §7. The design: P1y_弥生との往復の形_v1.md §5 (the committee's drive).

/** Rows shown at first in a long list (then by this many more). */
const PAGE = 50;

const COUNT_NOTES: Partial<Record<YayoiImportAction, string>> = {
  mismatch: '（扱いを決めると取り込めます）',
  changed: '（登録しません。基盤で修正してください）',
  ours: '（登録しません）',
  duplicate: '（登録しません）',
  later: '（今回は登録しません）',
  matched: '（登録しません）',
  unreadable: '（登録しません）',
};

interface Shown {
  /** The choices text the preview was read with (sent again with the import). */
  text: string;
  preview: YayoiLedgerImportPreview;
  fileName: string;
}

export function YayoiLedgerImport({ onImported }: { onImported: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const [draft, setDraft] = useState<ImportDraft>(EMPTY_DRAFT);
  const [shown, setShown] = useState<Shown | null>(null);
  const [reading, setReading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [done, setDone] = useState<{ result: YayoiLedgerImportPreview; fileName: string } | null>(null);
  const [records, setRecords] = useState(0);
  /** The preview asked last: an older answer that comes back later is dropped. */
  const asked = useRef(0);

  // The 科目 (for 科目を決める and the money accounts' side of a settlement), read once a preview is there.
  const previewing = shown !== null;
  const loadAccounts = useCallback((signal: AbortSignal) => (previewing ? api<{ accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal) : Promise.resolve(null)), [previewing]);
  const accountsLoader = useLoader(loadAccounts);
  const accounts = accountsLoader.data?.accounts ?? [];

  /** Reads the preview of the file with these choices. `keepError`: the message above stays (after a 409). */
  const read = async (f: File, d: ImportDraft, opts: { after?: string; keepError?: boolean } = {}) => {
    const n = ++asked.current;
    const text = choicesText(d);
    setReading(true);
    if (!opts.keepError) setError(null);
    try {
      const form = new FormData();
      form.append('file', f, f.name);
      if (text) form.append('choices', text);
      const preview = await apiForm<YayoiLedgerImportPreview>('/api/books/ledger/yayoi/import?dryRun=1', form);
      if (n !== asked.current) return;
      setShown({ text, preview, fileName: f.name });
      setRowErrors({});
      setNotice(opts.after ?? null);
    } catch (err) {
      if (n !== asked.current) return;
      const failure = failureOf(err);
      const ref = refOfField(failure.field);
      if (ref) {
        setRowErrors({ [ref]: failure.message });
        setError({ message: rowPointer(ref), field: null });
      } else setError({ message: failure.message, field: failure.field });
      setNotice(null);
    } finally {
      if (n === asked.current) setReading(false);
    }
  };

  const pick = (f: File | null) => {
    asked.current += 1;
    setFile(f);
    setDraft(EMPTY_DRAFT);
    setShown(null);
    setReading(false);
    setError(null);
    setRowErrors({});
    setNotice(null);
    setDone(null);
    if (f) void read(f, EMPTY_DRAFT);
  };

  /** A choice changed: the preview is read again with every choice (the import waits for it). */
  const change = (next: ImportDraft, after: string) => {
    setDraft(next);
    setNotice(null);
    if (file) void read(file, next, { after });
  };
  const rowOf = (ref: string) => shown?.preview.rows.find((r) => r.ref === ref);
  /** The row a refused choice belongs to (422 with the field decisions.<ref>), and the line said above. */
  const refOfField = (field: string | null) => (field?.startsWith('decisions.') ? field.slice('decisions.'.length) : null);
  const rowPointer = (ref: string) => `${rowOf(ref)?.line ?? '？'} 行目の選んだ扱いを受け付けられませんでした。その行のそばの説明を見て、選び直してください。`;
  const choose = (d: YayoiImportDecision) => change(withDecision(draft, d), `${rowOf(d.ref)?.line ?? ''} 行目を「${YAYOI_IMPORT_CHOICE_LABELS[d.kind]}」にして、プレビューを作り直しました。`);
  const unchoose = (ref: string) => change(withoutDecision(draft, ref), `${rowOf(ref)?.line ?? ''} 行目の選んだ扱いを解除して、プレビューを作り直しました。`);
  const setKind = (name: string, kind: AccountKind | null) => change(withKind(draft, name, kind), `「${name}」の種類を${kind ? `「${ACCOUNT_KIND_LABELS[kind]}」に` : '未選択に'}して、プレビューを作り直しました。`);

  const cancel = () => {
    pick(null);
    setInputKey((k) => k + 1);
  };

  const dirty = shown !== null && choicesText(draft) !== shown.text;
  const button = shown ? importButton(shown.preview) : null;

  const importNow = async () => {
    if (!file || !shown || dirty || reading || importing || !button?.can) return;
    setImporting(true);
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      if (shown.text) form.append('choices', shown.text);
      const q = new URLSearchParams({ dryRun: '0', planToken: shown.preview.planToken });
      const result = await apiForm<YayoiLedgerImportPreview>(`/api/books/ledger/yayoi/import?${q.toString()}`, form);
      setDone({ result, fileName: file.name });
      asked.current += 1;
      setFile(null);
      setShown(null);
      setDraft(EMPTY_DRAFT);
      setInputKey((k) => k + 1);
      setRecords((n) => n + 1);
      onImported();
    } catch (err) {
      const failure = failureOf(err);
      const ref = refOfField(failure.field);
      if (failure.conflict) {
        // The book (or another import of the same file) changed since the preview: read it again, choices kept.
        setError({ message: 'プレビューのあとで帳簿が変わったため（ほかの人の記帳や取り込みなど）、取り込みませんでした。今の帳簿でプレビューを作り直したので、確認してから、もう一度押してください。', field: null });
        void read(file, draft, { keepError: true });
      } else if (ref) {
        setRowErrors({ [ref]: failure.message });
        setError({ message: rowPointer(ref), field: null });
      } else setError({ message: failure.message, field: failure.field });
    } finally {
      setImporting(false);
    }
  };

  const p = shown?.preview ?? null;
  const fileError = error?.field === 'file' ? error.message : null;
  const busy = reading || importing;

  return (
    <section className="books-report yl-import" aria-labelledby="yl-in" data-testid="yayoi-import">
      <h3 id="yl-in">弥生から取り込む</h3>
      <p className="hint">弥生会計だけで記帳した仕訳を、帳簿に登録します。弥生会計から「弥生インポート形式」で書き出した仕訳のファイルを選ぶと、プレビューを表示します。帳簿にもうある仕訳（ここから書き出したもの・取り込み済みのもの）は入りません。</p>
      <label className="yl-file">
        弥生の仕訳のファイル（CSV・5 MB まで）
        <input key={inputKey} type="file" accept=".csv,.txt,text/csv" aria-invalid={fileError ? true : undefined} onChange={(e) => pick(e.target.files?.[0] ?? null)} data-testid="yayoi-import-file" />
      </label>
      {fileError && (
        <p className="status error" role="alert">
          {fileError}
        </p>
      )}
      {done && <DoneMessage done={done} />}
      {reading && !p && (
        <p className="status loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          プレビューを読み込み中…
        </p>
      )}
      {!reading && !p && file && error && !fileError && (
        // The first preview failed (the network, the server): the same file stays chosen, so it is read again from here.
        <div className="status error yl-first-error" role="alert" data-testid="yayoi-import-error">
          <p>プレビューを読み込めませんでした：{error.message}</p>
          <button type="button" className="secondary" onClick={() => void read(file, draft)} data-testid="yayoi-import-retry">
            もう一度プレビューを表示
          </button>
        </div>
      )}
      {p && shown && (
        <div className="yl-preview" aria-busy={reading} data-testid="yayoi-import-preview">
          <div className="books-export" data-testid="yayoi-import-summary">
            <p>
              {shown.fileName}（{p.encoding === 'shift_jis' ? 'Shift_JIS・弥生の標準' : 'UTF-8'}）の仕訳 <strong>{p.rows.length} 件</strong>
            </p>
            <ul className="books-counts">
              {YAYOI_IMPORT_ACTIONS.filter((a) => a === 'new' || p.counts[a] > 0).map((a) => (
                <li key={a} className={a === 'mismatch' || a === 'changed' ? 'yl-attn-text' : undefined} data-testid={`yayoi-import-count-${a}`}>
                  {YAYOI_IMPORT_ACTION_LABELS[a]} {p.counts[a]} 件{COUNT_NOTES[a] ?? ''}
                </li>
              ))}
            </ul>
            {p.writes.journals > 0 && (
              <p className="hint" data-testid="yayoi-import-writes">
                帳簿に入るもの：取引 {p.writes.txs} 件（うち未払・未収の項目を減らすもの {p.writes.settled} 件）・未払・未収の項目 {p.writes.items} 件
              </p>
            )}
          </div>
          {reading && (
            <p className="status loading" role="status" aria-live="polite">
              <span className="spinner" aria-hidden="true" />
              選んだ扱いでプレビューを作り直し中…
            </p>
          )}
          {notice && !reading && (
            <p className="status ok" role="status" data-testid="yayoi-import-notice">
              {notice}
            </p>
          )}
          {accountsLoader.error && <LoadStatus loader={accountsLoader} what="科目（「科目を決める」で選ぶもの）" compact />}
          {error && !fileError && (
            <p className="status error" role="alert" data-testid="yayoi-import-error">
              {error.message}
            </p>
          )}
          <KindsPick preview={p} draft={draft} busy={busy} onKind={setKind} />
          <RowGroup
            title="扱いを決める"
            testId="yayoi-import-mismatches"
            attention
            hint="このままでは帳簿に登録できない仕訳です。1 件ずつ扱いを選ぶと、プレビューを作り直します。決済（立替金／口座など）は、組む発生を選ぶか、科目を決めて収入・支出にできます。どれも、あとでにするか、基盤にもう同じ取引があれば基盤で記録済みにできます。"
            rows={rowsIn(p, ['mismatch'])}
            open
            {...{ preview: p, draft, accounts, rowErrors, busy, onChoose: choose, onRemove: unchoose }}
          />
          <RowGroup
            title="弥生で変わった仕訳"
            testId="yayoi-import-changed"
            attention
            hint="取り込んだあとで、弥生で直された仕訳です（日付を直したものも、ここに出ます）。自動では修正しません。「基盤では」にある取引・項目を、帳簿の画面で弥生に合わせて修正してください。"
            rows={rowsIn(p, ['changed'])}
            open
            {...{ preview: p, draft, accounts, rowErrors, busy, onChoose: choose, onRemove: unchoose }}
          />
          <RowGroup
            title="取り込む仕訳"
            testId="yayoi-import-new"
            hint="「帳簿では」が、取り込んだあとの形です。決済は、金額の合計が合う発生と組む案を出しています。違うときや、基盤にもう同じ取引があるときは「扱いを変更」から選び直してください。"
            rows={rowsIn(p, ['new'])}
            {...{ preview: p, draft, accounts, rowErrors, busy, onChoose: choose, onRemove: unchoose }}
          />
          <RowGroup
            title="あとで・基盤で記録済みにした仕訳"
            testId="yayoi-import-decided"
            hint="今回は帳簿に登録しません。あとでにした仕訳は、次に同じ仕訳を読むとまた出ます。基盤に同じ日・同じ口座・同じ金額の取引がある仕訳は、自動で基盤で記録済みにしています（「自動で選びました」）。別のお金の動きなら「扱いを変更」→「新しく取り込む」。"
            rows={rowsIn(p, ['later', 'matched'])}
            open
            {...{ preview: p, draft, accounts, rowErrors, busy, onChoose: choose, onRemove: unchoose }}
          />
          <RowGroup title="読めない行" testId="yayoi-import-unreadable" hint="帳簿に登録しません。弥生から書き出し直すか、ファイルを確認してください。" rows={rowsIn(p, ['unreadable'])} open {...{ preview: p, draft, accounts, rowErrors, busy, onChoose: choose, onRemove: unchoose }} />
          <RowGroup
            title="入れない仕訳（基盤から書き出したもの・取り込み済み）"
            testId="yayoi-import-skipped"
            hint="帳簿にもうあるので登録しません。基盤から書き出した仕訳は、取り込むと弥生での番号だけを控えます。"
            rows={rowsIn(p, ['ours', 'duplicate'])}
            {...{ preview: p, draft, accounts, rowErrors, busy, onChoose: choose, onRemove: unchoose }}
          />
          <NewAccounts preview={p} draft={draft} />
          <div className="books-export yl-import-go">
            {dirty ? (
              <>
                <p className="hint" id="yl-import-why">
                  {reading ? '選んだ扱いでプレビューを作り直しています。終わると取り込めます。' : '選んだ扱いをプレビューに入れられませんでした。上の説明を見て選び直すか、もう一度プレビューを作成してください。'}
                </p>
                <span className="actions">
                  <button type="button" disabled={reading || !file} onClick={() => file && void read(file, draft)} data-testid="yayoi-import-reread">
                    {reading ? 'プレビューを作り直し中…' : '選んだ扱いでプレビューを作り直す'}
                  </button>
                  <button type="button" className="secondary" disabled={busy} onClick={cancel}>
                    キャンセル
                  </button>
                </span>
              </>
            ) : (
              <>
                {button?.why && (
                  <p className="hint" id="yl-import-why">
                    {button.why}
                  </p>
                )}
                <span className="actions">
                  <button type="button" disabled={!button?.can || busy} aria-describedby={button?.why ? 'yl-import-why' : undefined} onClick={() => void importNow()} data-testid="yayoi-import-run">
                    {importing ? '取り込んでいます…' : button?.label}
                  </button>
                  <button type="button" className="secondary" disabled={busy} onClick={cancel} data-testid="yayoi-import-cancel">
                    キャンセル
                  </button>
                </span>
              </>
            )}
          </div>
        </div>
      )}
      <YayoiImportRecords refresh={records} />
    </section>
  );
}

function DoneMessage({ done }: { done: { result: YayoiLedgerImportPreview; fileName: string } }) {
  const w = done.result.writes;
  if (w.journals === 0) {
    const kept = [w.ours > 0 ? `基盤から書き出したもの ${w.ours} 件` : '', w.matched > 0 ? `基盤で記録済みにしたもの ${w.matched} 件` : ''].filter(Boolean).join('・');
    return (
      <p className="status ok yl-done" role="status" data-testid="yayoi-import-done">
        {done.fileName} の、{kept}の弥生での番号を控えました（帳簿に登録した仕訳はありません）。
      </p>
    );
  }
  const parts = [`取引 ${w.txs} 件`, `未払・未収の項目 ${w.items} 件`];
  if (w.matched > 0) parts.push(`基盤で記録済み ${w.matched} 件`);
  if (w.ours > 0) parts.push(`基盤から書き出したもの ${w.ours} 件の番号を控えた`);
  if (done.result.counts.later > 0) parts.push(`あとで ${done.result.counts.later} 件`);
  return (
    <p className="status ok yl-done" role="status" data-testid="yayoi-import-done">
      <span>
        {done.fileName} から、仕訳 {w.journals} 件を取り込みました（{parts.join('・')}）。
      </span>
      {w.txs > 0 && (
        <a className="link-button pay-link" href="#/books/ledger">
          帳簿で確認
        </a>
      )}
    </p>
  );
}

/** The kinds of the new 科目 nothing tells (by name: a 補助科目 takes its 科目's kind). */
function KindsPick({ preview, draft, busy, onKind }: { preview: YayoiLedgerImportPreview; draft: ImportDraft; busy: boolean; onKind: (name: string, kind: AccountKind | null) => void }) {
  const names = unknownKindNames(preview);
  if (names.length === 0) return null;
  const subs = (name: string) => preview.newAccounts.filter((a) => a.name === name && a.sub).length;
  const missing = names.filter((n) => !draft.kinds[n]).length;
  return (
    <fieldset className="books-forms yl-kinds" data-testid="yayoi-import-kinds">
      <legend>名前から種類が分からない科目</legend>
      <p className="hint">
        種類を選ぶと、その科目の仕訳を取り込めます。補助科目も同じ種類になります。取り込んだあとでも「科目と設定」で変更できます。
        {missing > 0 ? `あと ${missing} つです。` : ''}
      </p>
      {names.map((n) => (
        <label key={n} className="yl-kind">
          <span>
            {n}
            {subs(n) > 0 && <span className="hint">（補助科目 {subs(n)} 件も）</span>}
          </span>
          <select value={draft.kinds[n] ?? ''} disabled={busy} aria-label={`${n}の種類`} onChange={(e) => onKind(n, (e.target.value || null) as AccountKind | null)} data-testid="yayoi-import-kind" data-name={n}>
            <option value="">選んでください</option>
            {ACCOUNT_KINDS.map((k) => (
              <option key={k} value={k}>
                {ACCOUNT_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
      ))}
    </fieldset>
  );
}

/** The 科目 the import adds (the kind each gets). */
function NewAccounts({ preview, draft }: { preview: YayoiLedgerImportPreview; draft: ImportDraft }) {
  if (preview.newAccounts.length === 0) return null;
  return (
    <details className="books-more" data-testid="yayoi-import-new-accounts">
      <summary>帳簿にまだ無い科目 {preview.newAccounts.length} 件を追加します</summary>
      <ul className="pay-plan">
        {preview.newAccounts.map((a) => {
          const kind = a.kind ?? draft.kinds[a.name] ?? null;
          return (
            <li key={`${a.name}\u001f${a.sub}`}>
              {a.name}
              {a.sub ? `（${a.sub}）` : ''} · {kind ? ACCOUNT_KIND_LABELS[kind] : <span className="books-over">種類を選んでください</span>}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

interface GroupProps {
  title: string;
  testId: string;
  hint: string;
  rows: YayoiImportRowView[];
  /** Opened at first even when long (what needs a person). */
  open?: boolean;
  attention?: boolean;
  preview: YayoiLedgerImportPreview;
  draft: ImportDraft;
  accounts: readonly AccountView[];
  rowErrors: Record<string, string>;
  busy: boolean;
  onChoose: (d: YayoiImportDecision) => void;
  onRemove: (ref: string) => void;
}

/** A group of rows: opened at first when it needs a person or is short; 50 rows at a time. */
function RowGroup({ title, testId, hint, rows, open, attention, preview, draft, accounts, rowErrors, busy, onChoose, onRemove }: GroupProps) {
  const [shownRows, setShownRows] = useState(PAGE);
  if (rows.length === 0) return null;
  return (
    <details className={`books-more yl-group${attention ? ' yl-attn' : ''}`} open={open || rows.length <= 20 ? true : undefined} data-testid={testId}>
      <summary>
        {title}（{rows.length} 件）
      </summary>
      <p className="hint">{hint}</p>
      <ul className="yl-rows">
        {rows.slice(0, shownRows).map((r) => (
          <ImportRow key={`${r.line}:${r.ref ?? ''}`} row={r} preview={preview} draft={draft} accounts={accounts} error={r.ref ? (rowErrors[r.ref] ?? null) : null} busy={busy} onChoose={onChoose} onRemove={onRemove} />
        ))}
      </ul>
      {rows.length > shownRows && (
        <button type="button" className="secondary" onClick={() => setShownRows((n) => n + PAGE)}>
          さらに表示（あと {rows.length - shownRows} 件）
        </button>
      )}
    </details>
  );
}
