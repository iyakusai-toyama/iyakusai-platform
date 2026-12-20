import { useState } from 'react';
import { CsvError, decodeCsvBytes, parseCsvRecords } from '../../../../shared/organizations';
import { guessHeaderRow, guessStatementMapping, PAYMENT_LIMITS, STATEMENT_FIELD_LABELS, STATEMENT_FIELDS, yen, type StatementField, type StatementMapping } from '../../../../shared/payments';
import { STATEMENT_LIMITS, type StatementImportResponse, type StatementImportView, type StatementPlanLine } from '../../../../shared/books-statements';
import { api } from '../../../api';
import { failureOf } from '../common';
import { inJapan } from './statementActions';

// 明細を取り込む for one account (口座, A-3): the bank's 入出金明細 as CSV, read as 入金確認 reads it (the same header
// guess and columns; only the chosen columns leave the browser), money in and out. The preview sorts every row into a
// new line, one the account has already, and one that cannot be read, and marks the new lines already in the books
// (入金確認) or in another account's statement; nothing is written until 取り込む, with that preview's token. Below it,
// the account's imports, each taken back while nothing was done with it.
// The import made, and the one taken back, are named to the list (2026-12-20): it shows the last import's lines only.

const ACTION_LABEL: Record<StatementPlanLine['action'], string> = { new: '新しい行', duplicate: '取り込み済み', unreadable: '読めない行' };
const FIELD_LABEL: Record<StatementField, string> = { ...STATEMENT_FIELD_LABELS, deposit: '入金額（入金と出金が 1 列なら、その列）', withdrawal: '出金額' };

interface Sheet {
  fileName: string;
  encoding: 'utf-8' | 'shift_jis';
  records: { line: number; cells: string[] }[];
}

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
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [headerRow, setHeaderRow] = useState(0);
  const [mapping, setMapping] = useState<StatementMapping>({});
  const [plan, setPlan] = useState<StatementImportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const readFile = async (file: File) => {
    setPlan(null);
    setError(null);
    try {
      const { text, encoding } = decodeCsvBytes(new Uint8Array(await file.arrayBuffer()));
      const records = parseCsvRecords(text).map((r) => ({ line: r.line, cells: r.cells.slice(0, 40) }));
      if (records.length < 2) throw new CsvError('見出しの行のほかに、取り込む行が 1 行以上必要です。');
      const head = guessHeaderRow(records.map((r) => r.cells));
      setSheet({ fileName: file.name, encoding, records });
      setHeaderRow(head);
      setMapping(guessStatementMapping(records[head]?.cells ?? []));
    } catch (err) {
      setSheet(null);
      setError(err instanceof CsvError ? err.message : 'CSV を読めませんでした。銀行の画面から「CSV」で保存したファイルか確認してください。');
    }
  };

  const headers = sheet?.records[headerRow]?.cells ?? [];
  const body = sheet ? sheet.records.slice(headerRow + 1) : [];
  const chosen = (f: StatementField) => mapping[f] !== undefined && mapping[f] !== null;
  const missing = [...(['date', 'description'] as const).filter((f) => !chosen(f)), ...(!chosen('deposit') && !chosen('withdrawal') ? (['deposit'] as const) : [])];
  const cell = (cells: string[], field: StatementField) => {
    const i = mapping[field];
    return i === undefined || i === null ? '' : (cells[i] ?? '').slice(0, PAYMENT_LIMITS.statementCell * 2);
  };
  const rows = body
    .map((r) => ({ line: r.line, date: cell(r.cells, 'date'), description: cell(r.cells, 'description'), deposit: cell(r.cells, 'deposit'), withdrawal: cell(r.cells, 'withdrawal'), balance: cell(r.cells, 'balance') }))
    .filter((r) => `${r.date}${r.description}${r.deposit}${r.withdrawal}${r.balance}`.trim() !== '');
  const tooMany = rows.length > STATEMENT_LIMITS.rows;

  const send = async (dryRun: boolean) => {
    if (!sheet || busy) return;
    if (missing.length > 0) {
      setError(`${missing.map((f) => (f === 'deposit' ? '入金額か出金額' : FIELD_LABEL[f].replace(/（.*$/, ''))).join('・')}の列を選んでください。`);
      return;
    }
    if (rows.length === 0 || tooMany) {
      setError(tooMany ? `一度に取り込めるのは ${STATEMENT_LIMITS.rows} 行までです。期間を分けて保存してください。` : '取り込む行がありません。見出しの行を確認してください。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const answer = await api<StatementImportResponse>('POST', '/api/books/ledger/statements/import', { accountId, dryRun, label: sheet.fileName, rows, ...(dryRun ? {} : { planToken: plan?.planToken }) });
      if (dryRun) setPlan(answer);
      else onDone(`${accountName}に明細を ${answer.counts.new} 行取り込みました（入金 ${answer.counts.newIn}・出金 ${answer.counts.newOut}）。`, answer.importId);
    } catch (err) {
      // Refused: the account's statement or the books changed since the preview. It is made again.
      if (!dryRun) setPlan(null);
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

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

  const mine = imports.filter((i) => i.accountId === accountId);
  return (
    <section className="stmt-import" aria-labelledby="stmt-import-head" data-testid="stmt-import">
      <h3 id="stmt-import-head">{accountName}の明細を取り込む</h3>
      <p className="hint">ネットバンキングの入出金明細を CSV で保存して選んでください。入金も出金も取り込みます。同じ行は 2 回取り込まれません。</p>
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
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void readFile(f);
          }}
          data-testid="stmt-import-file"
        />
      </label>
      {sheet && (
        <>
          <p className="status info" role="status">
            {sheet.fileName}（{sheet.encoding === 'utf-8' ? 'UTF-8' : 'Shift_JIS'}）· 見出しのあと {rows.length} 行
          </p>
          <label>
            見出しの行（銀行によっては上に口座の情報の行があります）
            <select
              value={headerRow}
              onChange={(e) => {
                const next = Number(e.target.value);
                setHeaderRow(next);
                setMapping(guessStatementMapping(sheet.records[next]?.cells ?? []));
                setPlan(null);
              }}
            >
              {sheet.records.slice(0, 10).map((r, i) => (
                <option key={r.line} value={i}>
                  {r.line} 行目: {r.cells.filter(Boolean).slice(0, 4).join('・').slice(0, 40) || '（空）'}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="stmt-mapping">
            <legend>列の対応（どの列をどの項目に使うか）</legend>
            <div className="orgs-mapping">
              {STATEMENT_FIELDS.map((field) => (
                <label key={field}>
                  {FIELD_LABEL[field]}
                  <select
                    value={chosen(field) ? String(mapping[field]) : ''}
                    onChange={(e) => {
                      setMapping((m) => ({ ...m, [field]: e.target.value === '' ? null : Number(e.target.value) }));
                      setPlan(null);
                    }}
                    data-testid={`stmt-map-${field}`}
                  >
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
          {!plan && (
            <div className="actions">
              <button type="button" disabled={busy} onClick={() => void send(true)} data-testid="stmt-import-check">
                {busy ? 'プレビューを作成中…' : 'プレビューを表示（まだ取り込みません）'}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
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
      {plan && <Plan plan={plan} busy={busy} onCommit={() => void send(false)} onBack={() => setPlan(null)} />}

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

function Plan({ plan, busy, onCommit, onBack }: { plan: StatementImportResponse; busy: boolean; onCommit: () => void; onBack: () => void }) {
  const c = plan.counts;
  const listed = plan.rows.filter((r) => r.action !== 'duplicate');
  const folded = plan.rows.filter((r) => r.action === 'duplicate');
  return (
    <section className="pay-section" aria-labelledby="stmt-plan-title" data-testid="stmt-plan">
      <h3 id="stmt-plan-title">プレビューの結果</h3>
      <p className="status info" role="status" data-testid="stmt-plan-counts">
        新しい行 {c.new} 件（入金 {c.newIn}・出金 {c.newOut}）· 取り込み済み {c.duplicate} 件 · 読めない行 {c.unreadable} 件
      </p>
      {c.booked > 0 && <p className="hint">新しい行のうち {c.booked} 件は、入金確認の「入金から記帳」でもう帳簿に入っています。登録済みとして入ります。</p>}
      {c.otherAccount > 0 && (
        <p className="status error" role="alert" data-testid="stmt-plan-other">
          新しい行のうち {c.otherAccount} 件は、ほかの口座の明細にも同じ行があります。取り込む口座を間違えていないか確かめてください。
        </p>
      )}
      {listed.length > 0 && (
        <ul className="pay-plan" aria-label="新しい行と読めない行">
          {listed.map((r) => (
            <li key={r.line}>
              <span className="pay-plan-head">
                <span>{r.line} 行目</span>
                <span className={`pay-badge ${r.action === 'unreadable' ? 'short' : ''}`}>{ACTION_LABEL[r.action]}</span>
                {r.date && <span>{r.date}</span>}
                {r.amountYen !== null && <span className="pay-amount">{`${r.direction === 'out' ? '出金' : '入金'} ${yen(r.amountYen)}`}</span>}
                {r.booked && <span className="pay-badge paid">帳簿に記帳済み</span>}
                {r.otherAccount && <span className="pay-badge partial">{`${r.otherAccount}にもある`}</span>}
              </span>
              {r.description && <span className="pay-desc">{r.description}</span>}
              {r.reason && <span className="hint">{r.reason}</span>}
            </li>
          ))}
        </ul>
      )}
      {folded.length > 0 && (
        <details>
          <summary>取り込み済みの行（{folded.length} 件）</summary>
          <ul className="pay-plan">
            {folded.map((r) => (
              <li key={r.line}>
                <span className="pay-plan-head">
                  <span>{r.line} 行目</span>
                  {r.date && <span>{r.date}</span>}
                  {r.amountYen !== null && <span className="pay-amount">{yen(r.amountYen)}</span>}
                </span>
                {r.description && <span className="pay-desc">{r.description}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="actions">
        <button type="button" disabled={busy || c.new === 0} onClick={onCommit} data-testid="stmt-import-commit">
          {busy ? '取り込み中…' : `新しい行 ${c.new} 件を取り込む`}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onBack}>
          列の対応を修正
        </button>
      </div>
      {c.new === 0 && <p className="hint">新しい行がないため、取り込むものがありません。</p>}
    </section>
  );
}
