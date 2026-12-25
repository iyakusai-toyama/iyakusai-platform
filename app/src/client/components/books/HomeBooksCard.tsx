import { claimHref } from '../../../shared/books-claims';
import { HOME_BOOKS_WORDS, type HomeBooks } from '../../../shared/books-home';
import type { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import './home-books.css';

/** Every count of 会計's work together, for the home's line of counts. */
export const homeBooksWaiting = (b: HomeBooks): number => b.waiting.reduce((n, w) => n + w.n, 0);

/**
 * 会計 on the home (2026-12-26): 会計課 sees what waits in 会計, screen by screen; every member how their own 立替 stand.
 * Counts only (shared/books-home.ts). Each line opens its screen, which may ask for the confirmation first.
 */
export function HomeBooksCard({ loader }: { loader: ReturnType<typeof useLoader<HomeBooks | null>> }) {
  const b = loader.data;
  const keeps = b !== null && (b.works || b.waiting.length > 0);
  const own = b ? b.claims.rejected + b.claims.submitted + b.claims.approved : 0;
  return (
    <section className="panel home-books" id="home-books" tabIndex={-1} aria-labelledby="home-books-title" data-testid="home-books">
      <div className="panel-head">
        <h2 id="home-books-title">{b && !keeps ? '自分の立替' : '会計'}</h2>
        {b && (
          <a className="button secondary" href={keeps ? '#/books' : claimHref(null)}>
            {keeps ? '会計を開く' : '立替の申請を開く'}
          </a>
        )}
      </div>
      <LoadStatus loader={loader} what="会計の件数" compact />
      {b && keeps && b.waiting.length === 0 && <p className="empty">未処理のものはありません。</p>}
      {b && b.waiting.length > 0 && (
        <ul className="rows">
          {b.waiting.map((w) => (
            <Line key={w.section} href={`#/books/${w.section}`} label={HOME_BOOKS_WORDS[w.section]} n={w.n} testId={`home-books-${w.section}`} />
          ))}
        </ul>
      )}
      {b && keeps && own > 0 && <h3>自分の立替</h3>}
      {b && !keeps && own === 0 && (
        <>
          <p className="empty">申請中の立替はありません。</p>
          <p className="hint">委員会のために立て替えたお金は、領収書の写真を添付して申請すると返金されます。</p>
        </>
      )}
      {b && own > 0 && (
        <ul className="rows" data-testid="home-own-claims">
          {b.claims.rejected > 0 && <Line href={claimHref(null)} label="差し戻し" note="理由を確認して、再提出してください" n={b.claims.rejected} warning testId="home-claims-rejected" />}
          {b.claims.submitted > 0 && <Line href={claimHref(null)} label="確認待ち" note="会計課が確認します" n={b.claims.submitted} testId="home-claims-submitted" />}
          {b.claims.approved > 0 && <Line href={claimHref(null)} label="返金待ち" note="承認済みです" n={b.claims.approved} testId="home-claims-approved" />}
        </ul>
      )}
    </section>
  );
}

function Line({ href, label, note, n, warning = false, testId }: { href: string; label: string; note?: string; n: number; warning?: boolean; testId: string }) {
  return (
    <li>
      <a href={href} data-testid={testId}>
        <span className="home-books-what">
          {warning ? <strong>{label}</strong> : <span>{label}</span>}
          {note && <span className="row-sub">{note}</span>}
        </span>
        <span className="home-books-count">{n} 件</span>
      </a>
    </li>
  );
}
