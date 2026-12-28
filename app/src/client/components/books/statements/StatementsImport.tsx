import { useEffect, useRef, useState } from 'react';
import { CsvError, decodeCsvBytes, parseCsvRecords } from '../../../../shared/organizations';
import { guessHeaderRow, guessStatementMapping, PAYMENT_LIMITS, STATEMENT_FIELD_LABELS, STATEMENT_FIELDS, type StatementField, type StatementMapping } from '../../../../shared/payments';
import { STATEMENT_LIMITS, type StatementBankAvailability, type StatementImportResponse, type StatementImportView } from '../../../../shared/books-statements';
import { api } from '../../../api';
import { failureOf } from '../common';
import { inJapan } from './statementActions';
import { StatementsBankImport } from './StatementsBankImport';
import { StatementsPlan } from './StatementsPlan';

// 明細を取り込む for one account (口座, A-3): the bank's 入出金明細 as CSV, read as 入金確認 reads it (the same header
// guess and columns; only the chosen columns leave the browser), money in and out. The preview sorts every row into a
// new line, one the account has already, and one that cannot be read, and marks the new lines already in the books
// (入金確認) or in another account's statement; nothing is written until 取り込む, with that preview's token. Below it,
// the account's imports, each taken back while nothing was done with it.
// From the bank (2026-12-24): where the bank connection is set up, 銀行から（API） comes first and is chosen when this
// account can be read; when it cannot, the reason is said and the CSV is as before.
// The import made, and the one taken back, are named to the list (2026-12-20): it shows the last import's lines only.
// Choosing the file makes the preview (2026-12-28, 練習場の声「明細を取り込むとき、１行目に戻らないといけないのがわかりにくかった」):
// the header row and the columns are found by themselves nearly always, so they are folded (open when a column was not
// found), and [取り込む] is under the counts, above the lines — it was below the end of a laptop's window, and a preview
// was taken for the import.

const FIELD_LABEL: Record<StatementField, string> = { ...STATEMENT_FIELD_LABELS, deposit: '入金額（入金と出金が 1 列なら、その列）', withdrawal: '出金額' };

/** The columns that must be chosen before a preview: 日付・摘要 and one of 入金・出金. */
const missingOf = (m: StatementMapping): StatementField[] => {
  const has = (f: StatementField) => m[f] !== undefined && m[f] !== null;
  return [...(['date', 'description'] as const).filter((f) => !has(f)), ...(!has('deposit') && !has('withdrawal') ? (['deposit'] as const) : [])];
};
const missingWords = (fields: StatementField[]) => fields.map((f) => (f === 'deposit' ? '入金額か出金額' : FIELD_LABEL[f].replace(/（.*$/, ''))).join('・');

/** The rows after the header with only the columns chosen (nothing else leaves the browser). */
function rowsOf(sheet: Sheet, headerRow: number, mapping: StatementMapping) {
  const cell = (cells: string[], field: StatementField) => {
    const i = mapping[field];
    return i === undefined || i === null ? '' : (cells[i] ?? '').slice(0, PAYMENT_LIMITS.statementCell * 2);
  };
  return sheet.records
    .slice(headerRow + 1)
    .map((r) => ({ line: r.line, date: cell(r.cells, 'date'), description: cell(r.cells, 'description'), deposit: cell(r.cells, 'deposit'), withdrawal: cell(r.cells, 'withdrawal'), balance: cell(r.cells, 'balance') }))
    .filter((r) => `${r.date}${r.description}${r.deposit}${r.withdrawal}${r.balance}`.trim() !== '');
}

interface Sheet {
  fileName: string;
  encoding: 'utf-8' | 'shift_jis';
  records: { line: number; cells: string[] }[];
}

/** The bank's CSV: the file, its header row and columns, the preview, 取り込む. */
function CsvImport({ accountId, onBusy, onDone, onCancel }: { accountId: string; onBusy: (busy: boolean) => void; onDone: (answer: StatementImportResponse) => void; onCancel: () => void }) {
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [headerRow, setHeaderRow] = useState(0);
  const [mapping, setMapping] = useState<StatementMapping>({});
  const [plan, setPlan] = useState<StatementImportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [columnsOpen, setColumnsOpen] = useState(false);
  /** Counts the previews asked for: the answer of one overtaken by another choice is not shown. */
  const turn = useRef(0);

  const send = async (dryRun: boolean, of: { sheet: Sheet; headerRow: number; mapping: StatementMapping }) => {
    const missing = missingOf(of.mapping);
    if (missing.length > 0) {
      setColumnsOpen(true);
      setError(`${missingWords(missing)}の列が見つかりません。「列の対応」で選んでください。`);
      return;
    }
    const rows = rowsOf(of.sheet, of.headerRow, of.mapping);
    if (rows.length === 0 || rows.length > STATEMENT_LIMITS.rows) {
      setColumnsOpen(rows.length === 0);
      setError(rows.length > 0 ? `一度に取り込めるのは ${STATEMENT_LIMITS.rows} 行までです。期間を分けて保存してください。` : '取り込む行がありません。「列の対応」の見出しの行を確認してください。');
      return;
    }
    const mine = ++turn.current;
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      const answer = await api<StatementImportResponse>('POST', '/api/books/ledger/statements/import', { accountId, dryRun, label: of.sheet.fileName, rows, ...(dryRun ? {} : { planToken: plan?.planToken }) });
      if (!dryRun) onDone(answer);
      else if (mine === turn.current) setPlan(answer);
    } catch (err) {
      if (mine !== turn.current) return;
      // Refused: the account's statement or the books changed since the preview. It is made again.
      if (!dryRun) setPlan(null);
      setError(failureOf(err).message);
    } finally {
      if (mine === turn.current) {
        setBusy(false);
        onBusy(false);
      }
    }
  };

  /** The header row or a column chosen: the preview is made again with it. */
  const choose = (of: Sheet, row: number, columns: StatementMapping) => {
    setHeaderRow(row);
    setMapping(columns);
    setPlan(null);
    void send(true, { sheet: of, headerRow: row, mapping: columns });
  };

  const readFile = async (file: File) => {
    setPlan(null);
    setError(null);
    setColumnsOpen(false);
    try {
      const { text, encoding } = decodeCsvBytes(new Uint8Array(await file.arrayBuffer()));
      const records = parseCsvRecords(text).map((r) => ({ line: r.line, cells: r.cells.slice(0, 40) }));
      if (records.length < 2) throw new CsvError('見出しの行のほかに、取り込む行が 1 行以上必要です。');
      const head = guessHeaderRow(records.map((r) => r.cells));
      const read: Sheet = { fileName: file.name, encoding, records };
      setSheet(read);
      choose(read, head, guessStatementMapping(records[head]?.cells ?? []));
    } catch (err) {
      setSheet(null);
      setError(err instanceof CsvError ? err.message : 'CSV を読めませんでした。銀行の画面から「CSV」で保存したファイルか確認してください。');
    }
  };

  const headers = sheet?.records[headerRow]?.cells ?? [];
  const chosen = (f: StatementField) => mapping[f] !== undefined && mapping[f] !== null;
  const rowCount = sheet ? rowsOf(sheet, headerRow, mapping).length : 0;

  return (
    <div className="stmt-import" data-testid="stmt-csv">
      <p className="hint">ネットバンキングの入出金明細を CSV で保存して選んでください。選ぶとプレビューが出ます（まだ取り込みません）。入金も出金も取り込みます。同じ行は 2 回取り込まれません。</p>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <label>
        CSV ファイル
        <input
          type="file"
          accept=".csv,text/csv"
          disabled={busy && plan !== null}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void readFile(f);
          }}
          data-testid="stmt-import-file"
        />
      </label>
      {sheet && (
        <>
          <p className="hint" role="status" data-testid="stmt-import-read">
            {sheet.fileName}（{sheet.encoding === 'utf-8' ? 'UTF-8' : 'Shift_JIS'}）· 見出しのあと {rowCount} 行{busy && !plan ? ' · プレビューを作成中…' : ''}
          </p>
          {!plan && !busy && (
            <div className="actions">
              <button type="button" onClick={() => void send(true, { sheet, headerRow, mapping })} data-testid="stmt-import-check">
                プレビューを表示（まだ取り込みません）
              </button>
              <button type="button" className="secondary" onClick={onCancel}>
                キャンセル
              </button>
            </div>
          )}
        </>
      )}
      {!sheet && (
        <div className="actions">
          <button type="button" className="secondary" onClick={onCancel}>
            キャンセル
          </button>
        </div>
      )}
      {sheet && plan && <StatementsPlan plan={plan} unit="行目" busy={busy} onCommit={() => void send(false, { sheet, headerRow, mapping })} onBack={onCancel} backLabel="キャンセル" />}
      {sheet && (
        <details className="stmt-columns" open={columnsOpen} onToggle={(e) => setColumnsOpen(e.currentTarget.open)} data-testid="stmt-columns">
          <summary>列の対応（{missingOf(mapping).length > 0 ? '選んでください' : '自動で見つけました。違うときだけ直します'}）</summary>
          <label>
            見出しの行（銀行によっては上に口座の情報の行があります）
            <select value={headerRow} disabled={busy} onChange={(e) => choose(sheet, Number(e.target.value), guessStatementMapping(sheet.records[Number(e.target.value)]?.cells ?? []))} data-testid="stmt-import-header">
              {sheet.records.slice(0, 10).map((r, i) => (
                <option key={r.line} value={i}>
                  {r.line} 行目: {r.cells.filter(Boolean).slice(0, 4).join('・').slice(0, 40) || '（空）'}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="stmt-mapping" disabled={busy}>
            <legend>どの列をどの項目に使うか</legend>
            <div className="orgs-mapping">
              {STATEMENT_FIELDS.map((field) => (
                <label key={field}>
                  {FIELD_LABEL[field]}
                  <select value={chosen(field) ? String(mapping[field]) : ''} onChange={(e) => choose(sheet, headerRow, { ...mapping, [field]: e.target.value === '' ? null : Number(e.target.value) })} data-testid={`stmt-map-${field}`}>
                    <option value="">使わない</option>
                    {headers.map((h, i) => (
                      <option key={i} value={i}>
                        {i + 1}列目: {h || '（見出しなし）'}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </fieldset>
        </details>
      )}
    </div>
  );
}

/** Rendered with the account as its key: another account starts afresh (its own bank question, no file or preview left). */
export function StatementsImport({
  accountId,
  accountName,
  imports,
  onDone,
  onCancel,
  onRemoved,
}: {
  accountId: string;
  accountName: string;
  imports: StatementImportView[];
  /** Imported: what to say, and the import made (null when nothing was new). */
  onDone: (text: string, importId: string | null) => void;
  onCancel: () => void;
  onRemoved: (text: string, importId: string) => void;
}) {
  // undefined: not answered yet (nothing is chosen, so the form does not change under the person's hands).
  const [bank, setBank] = useState<StatementBankAvailability | null | undefined>(undefined);
  const [picked, setPicked] = useState<'bank' | 'csv' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A preview or an import on its way: the source stays, or its answer (a refusal too) would have no place to show. */
  const [sending, setSending] = useState(false);
  useEffect(() => {
    let live = true;
    api<StatementBankAvailability>('GET', `/api/books/ledger/statements/bank?accountId=${encodeURIComponent(accountId)}`).then(
      (b) => live && setBank(b),
      // The CSV needs no bank: a failed question leaves it as the only way.
      () => live && setBank(null),
    );
    return () => {
      live = false;
    };
  }, [accountId]);

  const remove = async (i: StatementImportView) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/api/books/ledger/statements/imports/${encodeURIComponent(i.id)}/remove`);
      onRemoved(`取り込み「${i.label}」（${i.added} 行）を取り消しました。`, i.id);
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  const done = (answer: StatementImportResponse) => onDone(`${accountName}に明細を ${answer.counts.new} 行取り込みました（入金 ${answer.counts.newIn}・出金 ${answer.counts.newOut}）。`, answer.importId);
  const source = bank?.available ? (picked ?? 'bank') : 'csv';
  const mine = imports.filter((i) => i.accountId === accountId);
  return (
    <section className="stmt-import" aria-labelledby="stmt-import-head" data-testid="stmt-import">
      <h3 id="stmt-import-head">{accountName}の明細を取り込む</h3>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      {bank === undefined && (
        <p className="hint" role="status">
          銀行から読めるかを確認中…
        </p>
      )}
      {/* No bank connection set up (environmentLabel null): the CSV is the only way, as before. */}
      {bank?.environmentLabel && (
        <>
          <fieldset className="theme-choice">
            <legend className="sr-only">取り込み元</legend>
            <label className="status-option">
              <input type="radio" name="stmt-source" value="bank" checked={source === 'bank'} disabled={!bank.available || sending} onChange={() => setPicked('bank')} data-testid="stmt-source-bank" />
              銀行から（API）
            </label>
            <label className="status-option">
              <input type="radio" name="stmt-source" value="csv" checked={source === 'csv'} disabled={sending} onChange={() => setPicked('csv')} data-testid="stmt-source-csv" />
              CSV ファイルから
            </label>
          </fieldset>
          {!bank.available && bank.message && (
            <p className="hint" data-testid="stmt-bank-refusal">
              銀行から：{bank.message}
            </p>
          )}
        </>
      )}
      {bank !== undefined && (source === 'bank' && bank ? <StatementsBankImport accountId={accountId} bank={bank} onBusy={setSending} onDone={done} onCancel={onCancel} /> : <CsvImport accountId={accountId} onBusy={setSending} onDone={done} onCancel={onCancel} />)}

      {mine.length > 0 && (
        <details className="stmt-imports" data-testid="stmt-imports">
          <summary>この口座の取り込みの記録（{mine.length} 件）</summary>
          <ul className="pay-plan">
            {mine.map((i) => (
              <li key={i.id} data-testid="stmt-imports-row">
                <span className="pay-plan-head">
                  <span>{inJapan(i.at)}</span>
                  <span>{i.label}</span>
                  <span>{i.added} 行</span>
                  {i.removed && <span className="pay-badge">取り消し済み</span>}
                </span>
                <span className="hint">{i.actorName}</span>
                {i.removable && (
                  <button type="button" className="secondary" disabled={busy} onClick={() => void remove(i)} data-testid="stmt-imports-remove">
                    この取り込みを取り消す
                  </button>
                )}
                {!i.removed && !i.removable && <span className="hint">登録した行か、帳簿に入れない行にした行があるので取り消せません（先に未処理に戻します）。</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
