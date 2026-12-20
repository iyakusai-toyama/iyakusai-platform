import { useCallback, useMemo, useState } from 'react';
import { yen, type BooksMe } from '../../../../shared/books';
import type { LedgerReport } from '../../../../shared/books-ledger-reports';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';

// 会計設定 › 予算 (版 '2', 2026-12-21): the budget of each 科目 for the year shown. The chair made 分析・レポート a screen
// to read only, so its 予算を編集 (予算と実績, until then) moved here. Viewers read the budget; 会計の確定 changes it.
// The same budget as before the switch: PUT /api/books/budget (the `budgets` table, by 科目名, 補助科目 together). The
// names and the budget are read from GET /api/books/ledger/report (budgetNames: the income and spending 科目 that are
// not money accounts) and read again after a save (the rows PUT answers are counted from the journals).

type BudgetNames = LedgerReport['budgetNames'];
type BudgetLines = LedgerReport['budgetLines'];

const KINDS = ['income', 'expense'] as const;
const kindLabel = (kind: 'income' | 'expense') => (kind === 'income' ? '収入' : '支出');

/** The names shown: those in use, and any with a budget (an inactive 科目 keeps its budget until it is cleared). */
const shownNames = (names: BudgetNames, lines: BudgetLines) => {
  const budgeted = new Set(lines.map((l) => l.accountName));
  return names.filter((a) => a.active || budgeted.has(a.name));
};

export function BudgetSettings({ me, year, onChanged }: { me: BooksMe; year: number; onChanged: () => void }) {
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<LedgerReport>('GET', `/api/books/ledger/report?fiscalYear=${year}`, undefined, signal);
    },
    [year, refresh],
  );
  const loader = useLoader(load);
  const r = loader.data;

  return (
    <section className="books-report books-budget-settings" aria-labelledby="budget-head" data-testid="books-budget">
      <div className="books-report-head">
        <h3 id="budget-head">{`${year}年度の予算`}</h3>
        {me.canEdit && r && !editing && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setNotice(null);
              setEditing(true);
            }}
            data-testid="books-budget-edit"
          >
            編集
          </button>
        )}
      </div>
      <p className="hint">科目ごとの 1 年の予算です（補助科目は科目ごとにまとめます）。実績と並べた表は「分析・レポート › 予算と実績」にあります。</p>
      {notice && (
        <p className="status ok" role="status" data-testid="books-budget-notice">
          {notice}
        </p>
      )}
      <LoadStatus loader={loader} what="予算" />
      {r &&
        (editing ? (
          <BudgetEditor
            report={r}
            onCancel={() => setEditing(false)}
            onSaved={() => {
              setEditing(false);
              setNotice(`${r.fiscalYear}年度の予算を保存しました。`);
              setRefresh((n) => n + 1);
              onChanged();
            }}
          />
        ) : (
          <BudgetList report={r} />
        ))}
    </section>
  );
}

function BudgetList({ report }: { report: LedgerReport }) {
  const amounts = new Map(report.budgetLines.map((l) => [l.accountName, l.amountYen]));
  const names = shownNames(report.budgetNames, report.budgetLines);
  if (names.length === 0) return <p className="hint">収入・支出の科目がまだありません。「科目と口座」で科目を追加してください。</p>;
  return (
    <>
      {report.budgetLines.length === 0 && <p className="hint">{`${report.fiscalYear}年度の予算はまだありません。`}</p>}
      {KINDS.map((kind) => {
        const rows = names.filter((a) => a.kind === kind);
        if (rows.length === 0) return null;
        const total = rows.reduce((sum, a) => sum + (amounts.get(a.name) ?? 0), 0);
        return (
          <table key={kind} className="books-table" data-testid={`books-budget-${kind}`}>
            <caption>{kindLabel(kind)}</caption>
            <thead>
              <tr>
                <th scope="col">科目</th>
                <th scope="col" className="num">
                  予算
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.name}>
                  <th scope="row">{a.active ? a.name : `${a.name}（無効）`}</th>
                  <td className="num">{amounts.has(a.name) ? yen(amounts.get(a.name)!) : '予算なし'}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">合計</th>
                <td className="num">{yen(total)}</td>
              </tr>
            </tfoot>
          </table>
        );
      })}
    </>
  );
}

/** The budget of the year, per 科目 name (補助科目 together): an empty field is no budget. */
function BudgetEditor({ report, onCancel, onSaved }: { report: LedgerReport; onCancel: () => void; onSaved: () => void }) {
  const initial = useMemo(() => new Map(report.budgetLines.map((l) => [l.accountName, String(l.amountYen)])), [report]);
  const [values, setValues] = useState<Map<string, string>>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const names = shownNames(report.budgetNames, report.budgetLines);
  const save = async () => {
    if (busy) return;
    const lines: { accountName: string; amountYen: number }[] = [];
    for (const a of names) {
      const text = (values.get(a.name) ?? '').normalize('NFKC').replace(/[,円\s]/g, '');
      if (text === '') continue;
      if (!/^\d{1,9}$/.test(text)) {
        setError(`「${a.name}」の予算は数字で入力してください（空にすると予算なし）。`);
        return;
      }
      lines.push({ accountName: a.name, amountYen: Number(text) });
    }
    setBusy(true);
    setError(null);
    try {
      await api('PUT', '/api/books/budget', { fiscalYear: report.fiscalYear, lines });
      onSaved();
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };
  const group = (kind: 'income' | 'expense') => (
    <fieldset className="books-budget-group">
      <legend>{kindLabel(kind)}</legend>
      {names
        .filter((a) => a.kind === kind)
        .map((a) => (
          <label key={a.name} className="books-budget-line">
            <span>{a.name}</span>
            <input type="text" inputMode="numeric" autoComplete="off" value={values.get(a.name) ?? ''} placeholder="予算なし" onChange={(e) => setValues(new Map(values).set(a.name, e.target.value))} />
            <span aria-hidden="true">円</span>
          </label>
        ))}
    </fieldset>
  );
  return (
    <form
      className="pay-form books-budget"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="books-budget-form"
    >
      <p className="hint">{`${report.fiscalYear}年度の予算を科目ごとに入力します。空の科目は予算なしになります。`}</p>
      {group('income')}
      {group('expense')}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="books-budget-save">
          {busy ? '保存中…' : '予算を保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}
