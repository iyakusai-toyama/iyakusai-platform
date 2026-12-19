import { useState } from 'react';
import type { FileboxItemView as Item } from '../../../../shared/books-filebox';
import { yen, type BooksMe, type ClaimView } from '../../../../shared/books';
import type { FileboxItemView, FileboxTarget } from '../../../../shared/books-filebox';
import { api } from '../../../api';
import { ClaimOnBehalfForm } from '../claims/ClaimOnBehalfForm';
import { failureOf } from '../common';
import { Candidates } from './Candidates';
import { NewEntryFromFiles } from './NewEntryFromFiles';
import { bundleFields, fileUrl, numbersOf, shownOf, Thumb } from './parts';

// まとめて記帳 (2026-12-19, the chair: "その案で作る"): several files of 証憑 chosen in the list become one entry or one
// claim, as 弥生 had them (新歓費用 15,740円 = 5 receipts). The files on the left, the form on the right, filled with
// their sum and the latest day; saved, every file goes on it at once (POST /api/books/filebox/attach-many, all or
// none). A claim takes its files in the same request (claims/on-behalf.ts fileboxItems).
// An entry is made and then the files attached (two requests): when the attach is refused, the entry stays, and is
// kept by the list (unfinished) so that coming back offers to attach to it rather than a second entry; the files are
// read again first, so a file changed meanwhile goes with its new version.
// 既存にまとめて添付 (2026-12-19, the chair: "未実装のものを仕上げましょう"): the chosen files onto one journal, transaction or
// open claim already there, found by their sum and latest day (GET /api/books/filebox/bundle-candidates).

export type BundleHow = 'new' | 'claim' | 'existing';

/** An entry made from the chosen files whose attach was refused. */
export interface Unfinished {
  target: FileboxTarget;
  number: string;
}

export function FileboxBundle({
  items,
  start,
  me,
  unfinished,
  onUnfinished,
  onBack,
  onDone,
}: {
  items: FileboxItemView[];
  start: BundleHow;
  me: BooksMe;
  unfinished: Unfinished | null;
  onUnfinished: (u: Unfinished | null) => void;
  onBack: () => void;
  /** Done: back to the list with what was done. */
  onDone: (message: string) => void;
}) {
  const [how, setHow] = useState<BundleHow>(unfinished ? 'new' : start);
  // The files as last read (a refused attach reads them again).
  const [current, setCurrent] = useState<Item[]>(items);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ledger = me.bookMode === 'ledger';
  const thing = ledger ? '取引' : '仕訳';
  const b = bundleFields(items);

  /** `made`: the target was just made from these files (an attach refused then leaves it unfinished). */
  const attachAll = async (target: FileboxTarget, number: string, made: boolean) => {
    setBusy(true);
    setError(null);
    if (made) onUnfinished({ target, number });
    try {
      await api('POST', '/api/books/filebox/attach-many', { items: current.map((i) => ({ id: i.id, expectedVersion: i.version })), target });
      if (made) onUnfinished(null);
      onDone(`${numbersOf(current)}（${current.length} 件）を ${number} に添付しました。`);
    } catch (err) {
      setError(failureOf(err).message);
      // Read the files again: one changed meanwhile goes with its new version next time; one attached elsewhere is named.
      const again = await Promise.all(current.map((i) => api<{ item: Item }>('GET', `/api/books/filebox/${encodeURIComponent(i.id)}?state=all`).then((r) => r.item, () => i)));
      setCurrent(again);
    } finally {
      setBusy(false);
    }
  };
  const taken = current.filter((i) => i.state !== 'open');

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
              <button type="button" aria-pressed={how === 'existing'} onClick={() => setHow('existing')} data-testid="filebox-bundle-how-existing">
                既存にまとめて添付
              </button>
            </div>
            <p className="hint">{how === 'new' ? `1 件の${thing}として記帳し、選んだ証憑を全部その${thing}に添付します。` : how === 'claim' ? '1 件の立替として登録し、選んだ証憑を全部その立替に付けます。' : `帳簿にもうある${thing}か、まだ返金の済んでいない立替を選び、選んだ証憑を全部それに添付します。`}</p>
            {how === 'new' && unfinished ? (
              <div className="filebox-attached" data-testid="filebox-bundle-unfinished">
                <p>
                  <strong>{unfinished.number}</strong> は記帳してあります。証憑はまだ付いていません。
                </p>
                {taken.length > 0 ? (
                  <p className="hint">
                    {numbersOf(taken)} はもう未処理ではありません（ほかに添付されたか、対象外になった）。一覧に戻って選択から外してから、ここに戻ってください。
                  </p>
                ) : (
                  <p className="hint">選んだ証憑を {unfinished.number} に付けます（もう一度記帳はしません）。</p>
                )}
                <button type="button" disabled={busy || taken.length > 0} onClick={() => void attachAll(unfinished.target, unfinished.number, true)} data-testid="filebox-bundle-retry">
                  {unfinished.number} に添付する
                </button>
              </div>
            ) : how === 'new' ? (
              <NewEntryFromFiles items={current} ledger={ledger} busy={busy} onAttach={(target, number) => void attachAll(target, number, true)} />
            ) : how === 'claim' ? (
              <ClaimOnBehalfForm files={current} withFilebox={false} onSaved={recorded} />
            ) : (
              <Candidates
                base="/api/books/filebox/bundle-candidates"
                params={{ ids: current.map((i) => i.id).join(',') }}
                amountYen={b.missing === 0 ? b.amountYen : null}
                adding={current.length}
                busy={busy}
                onAttach={(target, number) => void attachAll(target, number, false)}
                thing={`${thing}・立替精算`}
              />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
