import { useEffect, useMemo, useRef, useState } from 'react';
import { yen, type AccountView, type ClaimView } from '../../../../shared/books';
import type { RefundSummary } from '../../../../shared/books-claims';
import type { ApiError } from '../../../../shared/api';
import { api, ApiFailure, toFailure } from '../../../api';
import { failureOf, LateReceipts, todayInJapan } from '../common';
import { payBackBlocked, payBackReachText } from './payBackReach';
import { refundText } from './RefundAccount';
import './claims-refund.css';

// 返金待ち: pick the claims, the day and the account, and mark them paid together (moved here from ClaimsSection.tsx,
// 2026-12-20). What changed then (記帳テスト N6・K2):
// - 「返金した口座」 starts empty and must be chosen (it was the first money account, 現金: a transfer forgotten to be
//   changed was booked as cash). Once the bank's transfer file is made, the transfer's account goes in
//   (transferMoneyAccountId: 入金確認の入金先, or the only bank account).
// - The transfer file is fetched here, not by a link: a refusal is said on the screen, and once made the screen says
//   how many, the sum and for whom, and the next step (振り込んだら［返金済みにする］). The claims chosen become those
//   in the file, so 返金済みにする marks paid back what was transferred (not a claim left out of it).
// - The footer stays low (it is sticky over the list, 記帳テスト H2): the sum and 返金済みにする only. The day, the account
//   and the bank's file are under the list, not in it (2026-12-28, 練習場の試し: with them it hid the second member on a
//   laptop); while the account is still to be chosen, a button in the footer goes to it.
// - Members whose claims are not in the file are named beside it with the reason (現金・未登録・コード未入力・あなたが
//   代わりに登録した): they are left out of it, not refused all at once.
// - A member without an account (or without its codes) has 返金先を代わりに登録 (会計の確定, refund-routes.ts); a member
//   whose account the person asking saved is paid back by another member (not chosen here, the server refuses too).
// - Above the list (2026-12-20, 記帳テスト B-3), one line of how many members' claims the person may mark paid back and
//   who pays back the rest (payBackReach.ts): it was found out after pressing.

/**
 * Keeps the bar at the foot of what is seen. On a wide screen the list scrolls on its own and reaches below the window
 * until the page has scrolled (headRoom.ts): stuck to the list's own foot, a low bar was not seen while choosing.
 */
function useBarInView(shown: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = ref.current;
    const pane = bar?.closest<HTMLElement>('.pay-list');
    if (!shown || !bar || !pane) return;
    const place = () => {
      // On a phone the page itself scrolls: the bar sticks to the window as it is. In a list that scrolls on its own,
      // `bottom` is counted from inside the list's padding: without taking it off, rows showed below the bar.
      const style = getComputedStyle(pane);
      const own = style.overflowY !== 'visible';
      bar.style.bottom = own ? `${Math.max(0, Math.round(pane.getBoundingClientRect().bottom - document.documentElement.clientHeight)) - Math.round(parseFloat(style.paddingBottom) || 0)}px` : '';
    };
    const sizes = new ResizeObserver(place);
    sizes.observe(pane);
    sizes.observe(document.body);
    window.addEventListener('scroll', place, { passive: true });
    window.addEventListener('resize', place);
    place();
    return () => {
      sizes.disconnect();
      window.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
    };
  }, [shown]);
  return ref;
}

export interface PayBackData {
  approved: ClaimView[] | null;
  moneyAccounts: AccountView[] | null;
  refunds?: Record<string, RefundSummary>;
  refundAvailable?: boolean;
  transferMoneyAccountId: string | null;
}

/** Why a claim is not in the bank's transfer file; null when it is. */
export function outOfFile(c: ClaimView, r: RefundSummary | undefined): string | null {
  if (c.mine) return 'ご自身の申請';
  if (!r || !r.method) return '返金先が未登録';
  if (r.method === 'cash') return '現金で受け取る';
  if (r.unreadable) return '返金先の登録し直しが必要';
  if (!r.registered) return '返金先が未登録';
  if (r.codesMissing) return '金融機関コードか支店コードが未入力';
  if (r.setByYou) return 'あなたが返金先を代わりに登録した';
  return null;
}

/** The bank's file of these claims, saved to the downloads; a refusal throws with the server's words. */
async function saveTransferFile(ids: string[]): Promise<void> {
  let res: Response;
  try {
    res = await fetch('/api/books/claims/transfer-file', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-SMM-CSRF': '1' }, body: JSON.stringify({ claims: ids }) });
  } catch (err) {
    throw toFailure(err);
  }
  if (!res.ok) {
    let json: ApiError | null = null;
    try {
      json = (await res.json()) as ApiError;
    } catch {
      // not JSON
    }
    throw new ApiFailure(res.status, json, json?.message ?? `サーバーがエラーを返しました（${res.status}）。`);
  }
  const href = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = href;
  link.download = `総合振込_立替精算_${todayInJapan().replace(/-/g, '')}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

type Made = { people: { name: string; amountYen: number }[]; count: number; totalYen: number; narrowed: boolean };

/** 「委員Dさん 1,001円、編集担当Aさん 1,003円」, the first three and how many more. */
const peopleText = (people: Made['people']) => {
  const shown = people.slice(0, 3).map((p) => `${p.name}さん ${yen(p.amountYen)}`);
  return people.length > 3 ? `${shown.join('、')}、ほか ${people.length - 3} 人` : shown.join('、');
};

export function ClaimPayBack({
  data,
  onOpen,
  current,
  onPaid,
  onRefundFor,
}: {
  data: PayBackData;
  onOpen: (id: string) => void;
  current: string | null;
  onPaid: (notice: string) => void;
  /** 返金先を代わりに登録 for a member (会計の確定). */
  onRefundFor: (member: { id: string; name: string }) => void;
}) {
  const approved = useMemo(() => data.approved ?? [], [data.approved]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [paidOn, setPaidOn] = useState(todayInJapan());
  const money = data.moneyAccounts ?? [];
  const [moneyId, setMoneyId] = useState('');
  const moneyRef = useRef<HTMLSelectElement>(null);
  const barRef = useBarInView(approved.length > 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<Made | null>(null);
  const chosen = approved.filter((c) => picked.has(c.id));
  const total = chosen.reduce((s, c) => s + c.amountYen, 0);
  const refunds = data.refunds;
  const inFile = chosen.filter((c) => outOfFile(c, refunds?.[c.claimantId]) === null);
  // The members chosen whose claims stay out of the file, once each, with the reason.
  const leftOutBy = new Map<string, string>();
  for (const c of chosen) {
    const why = outOfFile(c, refunds?.[c.claimantId]);
    if (why && !leftOutBy.has(c.claimantId)) leftOutBy.set(c.claimantId, `${c.claimantName}さん（${why}）`);
  }
  const leftOut = [...leftOutBy.values()];
  const byClaimant = useMemo(() => {
    const groups = new Map<string, ClaimView[]>();
    for (const c of approved) groups.set(c.claimantId, [...(groups.get(c.claimantId) ?? []), c]);
    return [...groups.values()].sort((a, b) => a[0]!.claimantName.localeCompare(b[0]!.claimantName, 'ja'));
  }, [approved]);
  const reach = payBackReachText(byClaimant.map((g) => ({ claims: g.length, blocked: payBackBlocked(g[0]!, refunds?.[g[0]!.claimantId]) })));

  if (approved.length === 0) {
    return (
      <div className="list-empty">
        <p>返金待ちの申請はありません。</p>
      </div>
    );
  }
  const toggle = (ids: string[], on: boolean) => {
    setMade(null);
    setPicked((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const pay = async () => {
    if (busy || chosen.length === 0 || !moneyId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ totalYen: number; claims: ClaimView[] }>('POST', '/api/books/claims/pay', { paidOn, moneyAccountId: moneyId, claims: chosen.map((c) => ({ id: c.id, expectedVersion: c.version })) });
      setPicked(new Set());
      setMade(null);
      onPaid(`${res.claims.length} 件（${yen(res.totalYen)}）を返金済みにして、帳簿に登録しました。`);
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  const makeFile = async () => {
    if (busy || inFile.length === 0) return;
    setBusy(true);
    setError(null);
    setMade(null);
    try {
      await saveTransferFile(inFile.map((c) => c.id));
      const people = new Map<string, { name: string; amountYen: number }>();
      for (const c of inFile) {
        const p = people.get(c.claimantId) ?? { name: c.claimantName, amountYen: 0 };
        p.amountYen += c.amountYen;
        people.set(c.claimantId, p);
      }
      // What is marked paid back next is what the file transfers.
      setPicked(new Set(inFile.map((c) => c.id)));
      setMade({ people: [...people.values()], count: inFile.length, totalYen: inFile.reduce((s, c) => s + c.amountYen, 0), narrowed: inFile.length < chosen.length });
      if (data.transferMoneyAccountId && money.some((a) => a.id === data.transferMoneyAccountId)) setMoneyId(data.transferMoneyAccountId);
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };
  const moneyTitle = money.find((a) => a.id === moneyId)?.title ?? null;

  return (
    <>
      {reach && (
        <p className="status info books-payback-reach" data-testid="payback-reach">
          {reach}
        </p>
      )}
      {byClaimant.map((group) => {
        const ids = group.map((c) => c.id);
        const all = ids.every((id) => picked.has(id));
        const first = group[0]!;
        const refund = refunds?.[first.claimantId];
        // One's own claims, and those of a member whose 返金先 one saved for them, are paid back by another member
        // (the server refuses them): shown, not chosen.
        const why = payBackBlocked(first, refund);
        const own = why === 'own';
        const proxied = why === 'proxied';
        const blocked = why !== null;
        // No account to transfer to yet (or no codes): 会計の確定 may save it for the member.
        const needsAccount = refunds && !own && (!refund?.method || refund.unreadable || (refund.method === 'transfer' && (!refund.registered || refund.codesMissing)));
        return (
          <section key={first.claimantId} className="books-owed" aria-label={`${first.claimantName}さんへの返金`}>
            <label className="books-owed-head">
              <input type="checkbox" checked={all} disabled={blocked} onChange={(e) => toggle(ids, e.target.checked)} />
              <span className="row-main">{first.claimantName}</span>
              <span className="pay-amount">{yen(group.reduce((s, c) => s + c.amountYen, 0))}</span>
              <span className="hint">
                {own
                  ? `${group.length} 件・ご自身の申請なので、ほかの「会計の確定」の権限がある人が返金済みにします`
                  : proxied
                    ? `${group.length} 件・あなたが返金先を代わりに登録したので、ほかの「会計の確定」の権限がある人が返金済みにします`
                    : `${group.length} 件`}
              </span>
              {refunds && (
                <span className="hint books-refund-line" data-testid="payback-refund">
                  {refundText(refund)}
                </span>
              )}
            </label>
            {needsAccount && (
              <div className="books-refund-for">
                <button type="button" className="secondary" onClick={() => onRefundFor({ id: first.claimantId, name: first.claimantName })} data-testid="payback-refund-for">
                  {refund?.registered ? '返金先を代わりに変更' : '返金先を代わりに登録'}
                </button>
                <span className="hint">本人から口座を聞いて入力します。登録した人は、この人への返金をしません（ほかの「会計の確定」の人がします）。</span>
              </div>
            )}
            <ul className="pay-picks">
              {group.map((c) => (
                <li key={c.id} className="pay-pick books-pick">
                  <label>
                    <input type="checkbox" checked={picked.has(c.id)} disabled={blocked} onChange={(e) => toggle([c.id], e.target.checked)} aria-label={`${c.number} ${c.purpose}`} />
                    <span className="pay-pick-main">
                      <span className="pay-row-top">
                        <span>{c.purpose}</span>
                        <span className="pay-amount">{yen(c.amountYen)}</span>
                      </span>
                      <span className="row-meta">
                        <span>{c.spentOn}</span>
                        <span>{c.number}</span>
                        <LateReceipts claim={c} />
                      </span>
                    </span>
                  </label>
                  <button type="button" className="link-button pay-link" aria-current={current === c.id ? 'true' : undefined} onClick={() => onOpen(c.id)}>
                    開く
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <section className="books-payback-how" aria-label="返金した日と口座" data-testid="claims-pay-how">
        <div className="books-sum-fields">
          <label>
            返金した日
            <input type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
          </label>
          <label>
            返金した口座
            <select ref={moneyRef} value={moneyId} onChange={(e) => setMoneyId(e.target.value)} aria-describedby={moneyId ? undefined : 'claims-pay-money-hint'} data-testid="claims-pay-money">
              <option value="">{money.length === 0 ? '口座の科目がありません' : '選んでください'}</option>
              {money.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title}
                </option>
              ))}
            </select>
          </label>
        </div>
        {!moneyId && money.length > 0 && (
          <p className="hint" id="claims-pay-money-hint">
            振り込んで返したなら銀行の口座、金庫のお金で返したなら現金を選びます。
          </p>
        )}
        {/* The bank's bulk transfer file (担当 A) for the chosen claims of members who take the money by transfer:
            made here, uploaded to the bank, and the claims marked paid back once the money has gone. */}
        {refunds && (
          <div className="books-transfer">
            {data.refundAvailable === false ? (
              <span className="hint">総合振込のファイルを作成できません。システム課に連絡してください。</span>
            ) : inFile.length > 0 ? (
              <button type="button" className="secondary" disabled={busy} onClick={() => void makeFile()} data-testid="claims-transfer-file">
                総合振込のファイルを作成（{new Set(inFile.map((c) => c.claimantId)).size} 人・{yen(inFile.reduce((s, c) => s + c.amountYen, 0))}）
              </button>
            ) : (
              <span className="hint">振込で受け取る人の申請を選ぶと、総合振込のファイルを作成できます。</span>
            )}
            {!made && <span className="hint">GMO あおぞらネット銀行の「総合振込」に読み込む CSV です。</span>}
            {leftOut.length > 0 && (
              <p className="hint books-transfer-out" data-testid="claims-transfer-out">
                ファイルに入らない人：{leftOut.join('、')}
              </p>
            )}
          </div>
        )}
        {made && (
          <p className="status ok" role="status" data-testid="claims-transfer-made">
            総合振込のファイルを作成しました（{made.people.length} 人・{made.count} 件・{yen(made.totalYen)}：{peopleText(made.people)}）。{made.narrowed ? `選んだ申請を、ファイルに入れた ${made.count} 件だけにしました。` : ''}銀行で振り込んだら［返金済みにする］を押します{moneyTitle ? `（返金した口座は「${moneyTitle}」）` : '（返金した口座を選んでから）'}。
          </p>
        )}
      </section>
      <div className="pay-sum books-payback-sum" aria-label="返金" ref={barRef} data-testid="claims-pay-bar">
        {error && (
          <p className="status error" role="alert">
            {error}
          </p>
        )}
        <p>
          選んだ申請 {chosen.length} 件・合計 <strong className="pay-amount">{yen(total)}</strong>
        </p>
        <div className="actions">
          {chosen.length > 0 && !moneyId && money.length > 0 && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                moneyRef.current?.scrollIntoView?.({ block: 'center' });
                moneyRef.current?.focus({ preventScroll: true });
              }}
              data-testid="claims-pay-to-money"
            >
              口座の欄へ
            </button>
          )}
          <button type="button" disabled={busy || chosen.length === 0 || !moneyId} onClick={() => void pay()} data-testid="claims-pay">
            {chosen.length === 0 ? '返金した申請を選んでください' : !moneyId ? '返金した口座を選んでください' : `${chosen.length} 件を返金済みにする`}
          </button>
        </div>
      </div>
    </>
  );
}
