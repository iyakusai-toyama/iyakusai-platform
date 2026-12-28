import { useEffect, useMemo, useState } from 'react';
import { yen } from '../../../../shared/books';
import type { StatementLineView, StatementUntiedResponse, StatementUntiedTx } from '../../../../shared/books-statements';
import { api } from '../../../api';
import { failureOf } from '../common';
import { yenDigits } from '../yenText';

// 帳簿の取引から探して結び付ける (2026-12-28, 練習場の声「結びつける先の候補が違う場合はどこから選択？」): the candidates of a
// line are of the same amount and a day apart at most, and nothing else could be chosen. Here every transaction of the
// account that is tied to no line, money the same way, those of the same amount first and then the nearest day; one or
// more are checked, and tied when they add up to the line. Read when it is opened.

/** How many are drawn at first, and with each さらに表示. */
const STEP = 20;

const wordsOf = (t: StatementUntiedTx) => [t.title, t.counterparty, t.memo].filter(Boolean).join('・');
const apart = (t: StatementUntiedTx) => (t.days === 0 ? '同じ日' : `${Math.abs(t.days)} 日${t.days < 0 ? '前' : '後'}`);

export function UntiedPick({ line, busy, onMatch, onTx }: { line: StatementLineView; busy: boolean; onMatch: (txIds: string[], settleAhead: boolean) => void; /** Opens a transaction in 帳簿. */ onTx?: (txId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [txs, setTxs] = useState<StatementUntiedTx[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [shown, setShown] = useState(STEP);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!open || txs) return;
    const ac = new AbortController();
    api<StatementUntiedResponse>('GET', `/api/books/ledger/statements/untied?lineId=${encodeURIComponent(line.id)}`, undefined, ac.signal)
      .then((r) => setTxs(r.txs))
      .catch((err: unknown) => {
        if (!ac.signal.aborted) setError(failureOf(err).message);
      });
    return () => ac.abort();
  }, [open, txs, line.id]);

  const found = useMemo(() => {
    const words = typed.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
    return (txs ?? []).filter((t) => {
      const text = `${t.number} ${t.date} ${wordsOf(t)}`.normalize('NFKC').toLowerCase();
      return words.every((w) => text.includes(w) || (/^[\d,円]+$/.test(w) && String(t.amountYen).includes(yenDigits(w))));
    });
  }, [txs, typed]);
  const chosen = (txs ?? []).filter((t) => checked.has(t.id));
  const total = chosen.reduce((s, t) => s + t.amountYen, 0);
  const diff = total - line.amountYen;
  const way = line.direction === 'in' ? '入金' : '出金';

  return (
    <details className="stmt-untied" open={open} onToggle={(e) => setOpen(e.currentTarget.open)} data-testid="stmt-untied">
      <summary>候補に無い・候補が違うとき：帳簿の取引から探す</summary>
      <div className="stmt-untied-body">
      <p className="hint">{`この口座の取引のうち、まだ明細と結び付いていない${way}の取引です（金額が同じもの、日付が近いものの順）。日付が明細と違っていても結び付けられます。`}</p>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      {!txs && !error && open && (
        <p className="hint" role="status">
          帳簿の取引を読み込み中…
        </p>
      )}
      {txs && txs.length === 0 && <p className="hint">{`結び付いていない${way}の取引はありません。まだ記帳していなければ「② 新しく登録」で登録します。`}</p>}
      {txs && txs.length > 0 && (
        <>
          <label>
            探す（相手先・摘要・科目・番号・金額）
            <input
              type="search"
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                setShown(STEP);
              }}
              autoComplete="off"
              data-testid="stmt-untied-find"
            />
          </label>
          {found.length === 0 && <p className="hint">当てはまる取引はありません。</p>}
          <ul className="stmt-untied-list" aria-label="結び付ける取引">
            {found.slice(0, shown).map((t) => (
              <li key={t.id} data-testid="stmt-untied-tx">
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={checked.has(t.id)}
                    onChange={(e) =>
                      setChecked((c) => {
                        const next = new Set(c);
                        if (e.target.checked) next.add(t.id);
                        else next.delete(t.id);
                        return next;
                      })
                    }
                  />
                  <span className="stmt-untied-main">
                    <span className="stmt-untied-head">
                      <span>{t.date}</span>
                      <span className="hint">{apart(t)}</span>
                      <strong className="num">{yen(t.amountYen)}</strong>
                      {t.amountYen === line.amountYen && <span className="pay-badge paid">金額が同じ</span>}
                    </span>
                    <span className="stmt-untied-what">{wordsOf(t) || '（摘要なし）'}</span>
                    {t.ahead && <span className="hint">{`まだ${line.direction === 'in' ? '受け取って' : '払って'}いない取引です。結び付けると、日付が明細の日（${line.date}）に直ります。`}</span>}
                  </span>
                </label>
                {onTx ? (
                  <button type="button" className="ledger-tx-rowbtn" onClick={() => onTx(t.id)} aria-label={`${t.number} を帳簿で開く`}>
                    {t.number}
                  </button>
                ) : (
                  <span className="hint">{t.number}</span>
                )}
              </li>
            ))}
          </ul>
          {found.length > shown && (
            <button type="button" className="secondary" onClick={() => setShown((n) => n + STEP)} data-testid="stmt-untied-more">
              {`さらに表示（残り ${found.length - shown} 件）`}
            </button>
          )}
          <p className={chosen.length > 0 && diff !== 0 ? 'status warning' : 'hint'} role="status" data-testid="stmt-untied-sum">
            {chosen.length === 0
              ? `合計がこの行の ${yen(line.amountYen)} と同じになるように選びます（2 件以上でも構いません）。`
              : diff === 0
                ? `選んだ ${chosen.length} 件の合計 ${yen(total)} は、この行と同じです。`
                : `選んだ ${chosen.length} 件の合計は ${yen(total)} で、この行（${yen(line.amountYen)}）と ${yen(Math.abs(diff))} 違います。帳簿の金額が間違っているときは、番号を押して取引を開き、金額を直してから結び付けます。`}
          </p>
          <div className="actions">
            <button type="button" disabled={busy || chosen.length === 0 || diff !== 0} onClick={() => onMatch(chosen.map((t) => t.id), chosen.some((t) => t.ahead))} data-testid="stmt-untied-match">
              {busy ? '結び付けています…' : `選んだ取引と結び付ける${chosen.length > 1 ? `（${chosen.length} 件）` : ''}`}
            </button>
          </div>
        </>
      )}
      <p className="hint">まだ返金していない立替は、この一覧に出ません。「立替の確認・返金」で返金を記録すると出ます。</p>
      </div>
    </details>
  );
}
