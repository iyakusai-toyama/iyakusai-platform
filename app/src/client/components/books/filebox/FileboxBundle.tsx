import { useState } from 'react';
import { yen, type BooksMe, type ClaimView } from '../../../../shared/books';
import type { FileboxItemView, FileboxTarget } from '../../../../shared/books-filebox';
import { api } from '../../../api';
import { ClaimOnBehalfForm } from '../claims/ClaimOnBehalfForm';
import { failureOf } from '../common';
import { NewEntryFromFiles } from './NewEntryFromFiles';
import { bundleFields, fileUrl, numbersOf, shownOf, Thumb } from './parts';

// まとめて記帳 (2026-12-19, the chair: "その案で作る"): several files of 証憑 chosen in the list become one entry or one
// claim, as 弥生 had them (新歓費用 15,740円 = 5 receipts). The files on the left, the form on the right, filled with
// their sum and the latest day; saved, every file goes on it at once (POST /api/books/filebox/attach-many, all or
// none). A claim takes its files in the same request (claims/on-behalf.ts fileboxItems).

export type BundleHow = 'new' | 'claim';

export function FileboxBundle({
  items,
  start,
  me,
  onBack,
  onDone,
}: {
  items: FileboxItemView[];
  start: BundleHow;
  me: BooksMe;
  onBack: () => void;
  /** Done: back to the list with what was done. */
  onDone: (message: string) => void;
}) {
  const [how, setHow] = useState<BundleHow>(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ledger = me.bookMode === 'ledger';
  const thing = ledger ? '取引' : '仕訳';
  const b = bundleFields(items);

  const attachAll = async (target: FileboxTarget, number: string) => {
    setBusy(true);
    setError(null);
    try {
      await api('POST', '/api/books/filebox/attach-many', { items: items.map((i) => ({ id: i.id, expectedVersion: i.version })), target });
      onDone(`${numbersOf(items)}（${items.length} 件）を ${number} に添付しました。`);
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  const recorded = (claim: ClaimView, problem: string | null) => {
    const what = `${numbersOf(items)}（${items.length} 件）を ${claim.claimantName}さんの立替 ${claim.number} として登録しました。`;
    const next = claim.paidOnTheSpot ? '返金済みにしました。承認は、あとでほかの「会計の確定」の人がします。' : '承認はほかの「会計の確定」の人がします。';
    onDone(problem ? `${what}${problem}` : `${what}${next}`);
  };

  return (
    <section className="filebox-detail filebox-bundle" aria-labelledby="filebox-bundle-title" data-testid="filebox-bundle">
      <div className="filebox-detail-bar">
        <button type="button" className="secondary" disabled={busy} onClick={onBack} data-testid="filebox-bundle-back">
          ← 一覧（選び直す）
        </button>
        <h2 id="filebox-bundle-title">選んだ証憑 {items.length} 件をまとめる</h2>
      </div>
      <div className="filebox-detail-body">
        <div className="filebox-bundle-files">
          <p className="filebox-bundle-sum" data-testid="filebox-bundle-sum">
            合計 <strong className="num">{b.amountYen !== null ? yen(b.amountYen) : '—'}</strong>
            {b.date && <span className="hint">（いちばん遅い日付 {b.date}）</span>}
          </p>
          {b.missing > 0 && (
            <p className="status warning" data-testid="filebox-bundle-missing">
              金額が入っていない証憑が {b.missing} 件あります（合計に入っていません）。フォームの金額を確かめて直してください。
            </p>
          )}
          <ul className="filebox-bundle-list">
            {items.map((item) => {
              const shown = shownOf(item);
              return (
                <li key={item.id}>
                  <span className="filebox-bundle-thumb">
                    <Thumb item={item} />
                  </span>
                  <span className="filebox-bundle-text">
                    <strong className="filebox-no">No.{item.no}</strong>
                    <span className="num">{shown.amountYen !== null ? yen(shown.amountYen) : '金額は未入力'}</span>
                    <span className="hint">{[shown.date, shown.partner, shown.memo].filter(Boolean).join('・') || '日付は未入力'}</span>
                    {item.canOpenFile && (
                      <a href={fileUrl(item)} target="_blank" rel="noopener noreferrer" className="filebox-open">
                        新しいタブで開く
                      </a>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="filebox-panel">
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
          <div className="filebox-attach">
            <div className="filebox-segment" role="group" aria-label="まとめ方">
              <button type="button" aria-pressed={how === 'new'} onClick={() => setHow('new')} data-testid="filebox-bundle-how-new">
                まとめて記帳
              </button>
              <button type="button" aria-pressed={how === 'claim'} onClick={() => setHow('claim')} data-testid="filebox-bundle-how-claim">
                まとめて立替として登録
              </button>
            </div>
            <p className="hint">{how === 'new' ? `1 件の${thing}として記帳し、選んだ証憑を全部その${thing}に添付します。` : '1 件の立替として登録し、選んだ証憑を全部その立替に付けます。'}</p>
            {how === 'new' ? (
              <NewEntryFromFiles items={items} ledger={ledger} busy={busy} onAttach={(target, number) => void attachAll(target, number)} />
            ) : (
              <ClaimOnBehalfForm files={items} withFilebox={false} onSaved={recorded} />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
