import { useState } from 'react';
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
// their sum and the latest day. The entry or the claim is made with every file on it in one request, or nothing is
// made (`filebox` of POST /api/books/ledger/tx and /api/books/journals, `fileboxItems` of claims/on-behalf.ts).
// A refusal names the file; ［証憑を読み直す］ takes the files as they are now (a file changed meanwhile goes with its
// new version), the form keeping what was typed.
// 既存にまとめて添付 (2026-12-19, the chair: "未実装のものを仕上げましょう"): the chosen files onto one journal, transaction or
// open claim already there, found by their sum and latest day (GET /api/books/filebox/bundle-candidates).

export type BundleHow = 'new' | 'claim' | 'existing';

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
  /** Back to the list, with the files as last read (those no longer 未処理 leave the choice there). */
  onBack: (files: FileboxItemView[]) => void;
  /** Done: back to the list with what was done. */
  onDone: (message: string) => void;
}) {
  const [how, setHow] = useState<BundleHow>(start);
  // The files as last read (a refused attach, or ［証憑を読み直す］, reads them again).
  const [current, setCurrent] = useState<FileboxItemView[]>(items);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ledger = me.bookMode === 'ledger';
  const thing = ledger ? '取引' : '仕訳';
  const b = bundleFields(current);

  /** The files as they are now: one changed meanwhile goes with its new version; one attached elsewhere is named. */
  const reread = async () => {
    const again = await Promise.all(current.map((i) => api<{ item: FileboxItemView }>('GET', `/api/books/filebox/${encodeURIComponent(i.id)}?state=all`).then((r) => r.item, () => i)));
    setCurrent(again);
  };
  /** 既存にまとめて添付: every file onto what was chosen, all or none. */
  const attachAll = async (target: FileboxTarget, number: string) => {
    setBusy(true);
    setError(null);
    try {
      await api('POST', '/api/books/filebox/attach-many', { items: current.map((i) => ({ id: i.id, expectedVersion: i.version })), target });
      onDone(`${numbersOf(current)}（${current.length} 件）を ${number} に添付しました。`);
    } catch (err) {
      setError(failureOf(err).message);
      await reread();
    } finally {
      setBusy(false);
    }
  };
  const taken = current.filter((i) => i.state !== 'open');

  const recorded = (claim: ClaimView, problem: string | null) => {
    const what = `${numbersOf(current)}（${current.length} 件）を ${claim.claimantName}さんの立替 ${claim.number} として登録しました。`;
    const next = claim.paidOnTheSpot ? '返金済みにしました。承認は、あとでほかの「会計の確定」の人がします。' : '承認はほかの「会計の確定」の人がします。';
    onDone(problem ? `${what}${problem}` : `${what}${next}`);
  };

  return (
    <section className="filebox-detail filebox-bundle" aria-labelledby="filebox-bundle-title" data-testid="filebox-bundle">
      <div className="filebox-detail-bar">
        <button type="button" className="secondary" disabled={busy} onClick={() => onBack(current)} data-testid="filebox-bundle-back">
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
          {taken.length > 0 && (
            <p className="status warning" data-testid="filebox-bundle-taken">
              {numbersOf(taken)} はもう未処理ではありません（ほかに添付されたか、帳簿に付けない証憑になった）。［← 一覧］に戻ると選択から外れます。
            </p>
          )}
          <ul className="filebox-bundle-list">
            {current.map((item) => {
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
          <p className="filebox-bundle-reread">
            <button type="button" className="link-button" disabled={busy} onClick={() => void reread()} data-testid="filebox-bundle-reread">
              証憑を読み直す
            </button>
            <span className="hint">「ほかの人がこの証憑を先に変えました」と出たとき（入力した内容は残ります）</span>
          </p>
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
            {how === 'new' ? (
              <NewEntryFromFiles items={current} ledger={ledger} onSaved={(number) => onDone(`${numbersOf(current)}（${current.length} 件）を ${number} として記帳し、添付しました。`)} />
            ) : how === 'claim' ? (
              <ClaimOnBehalfForm files={current} withFilebox={false} onSaved={recorded} />
            ) : (
              <Candidates
                base="/api/books/filebox/bundle-candidates"
                params={{ ids: current.map((i) => i.id).join(',') }}
                amountYen={b.missing === 0 ? b.amountYen : null}
                adding={current.length}
                busy={busy}
                onAttach={(target, number) => void attachAll(target, number)}
                thing={`${thing}・立替精算`}
              />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
