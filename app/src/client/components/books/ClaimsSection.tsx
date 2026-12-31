import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { BOOKS_LIMITS, yen, type AccountView, type BooksHistoryView, type BooksMe, type ClaimsOverview, type ClaimView } from '../../../shared/books';
import { api, apiForm, fmtDate } from '../../api';
import { heldValues, useHeldForm } from '../../heldForms';
import { useLoader } from '../../useLoader';
import { HeldLine, HeldList } from '../HeldForms';
import { LoadStatus } from '../LoadStatus';
import { CLAIMS_REFUND_FEATURE, type ClaimRules, type ClaimsRefundExtra, type ClaimsRulesExtra } from '../../../shared/books-claims';
import { FILEBOX_FEATURE } from '../../../shared/books-filebox';
import { claimDepartmentOptions, defaultDepartment } from './claims/claimDepartment';
import { clearClaimsHandoff, readClaimsHandoff } from './claims/claimsHandoff';
import { ClaimOnBehalfForm } from './claims/ClaimOnBehalfForm';
import { ClaimPayBack } from './claims/ClaimPayBack';
import { ClaimReceiptPicker } from './claims/ClaimReceiptPicker';
import { ClaimRefund } from './claims/ClaimRefund';
import { claimRuleText, daysText, daysToClaim, lateClaim, noReceiptText } from './claims/claimRule';
import { RefundAccountForm, refundText } from './claims/RefundAccount';
import { ClaimBadge, Facts, failureOf, History, newClientToken, parseYen, Receipts, todayInJapan, YearSelect } from './common';
import { YenInput } from './YenInput';
import { yenProblem } from './yenText';

// 立替精算 (2026-11-05). A member files what they paid for the committee, with the receipt's photo, and follows it:
// 確認待ち → 返金待ち → 返金済み (or 差し戻し with the reason, fixed and sent again;
// one sent back by mistake: 会計課 takes that back, 2026-12-28). The accounting section checks each
// claim (the account, then 承認: the spending goes into the books), and pays back several together (返金済みにする).
// 2026-12-20 (記帳テスト B-4): [代わりに登録] says what it is for under its name (a receipt handed over, paid back on the
// spot too); 現金（金庫） opens it with その場で返金した chosen (claims/claimsHandoff.ts).

// While the refund part is on (担当 A, 2026-12-03), the answers carry the claimants' refund accounts (refunds).
// 立替の確認の決まり (2026-12-20): the days from the day paid and the words for a claim without a receipt (rules).
type Overview = ClaimsOverview & { accounts: AccountView[]; departments: string[]; preapprovalAboveYen: number; moneyAccounts: AccountView[] | null } & ClaimsRulesExtra & Partial<ClaimsRefundExtra>;
type Tab = 'mine' | 'submitted' | 'approved' | 'closed' | 'spot';
/** refundFor: 返金先を代わりに登録 (2026-12-20, K2) for a member, opened from 返金待ち or from a claim (back to it). */
type Pane =
  | { kind: 'none' }
  | { kind: 'claim'; id: string }
  | { kind: 'new' }
  | { kind: 'edit'; claim: ClaimView }
  | { kind: 'refund' }
  /** spot: その場で返金した chosen at first (opened from 現金（金庫）). */
  | { kind: 'onBehalf'; spot?: boolean }
  | { kind: 'refundFor'; member: { id: string; name: string }; from: string | null };

const TAB_LABELS: Record<Tab, string> = { submitted: '確認待ち', approved: '返金待ち', closed: '返金済み・差し戻し', spot: 'その場で返金・未承認', mine: '自分の申請' };

/**
 * 区分の再編 (2026-12-21, the chair): 版 '2' shows 立替精算 as two screens. 'apply' (申請, everyone): one's own claims, 申請する
 * and 返金先. 'review' (編集・記帳, 会計の確定): the claims of the committee to check, approve and pay back, and 代わりに登録.
 * Without it (版 '1') the screen holds both, as before.
 */
export type ClaimsView = 'apply' | 'review';

const VIEW_HEADS: Record<ClaimsView | 'both', { title: string; sub: string }> = {
  apply: { title: '立替の申請', sub: '立て替えたお金を返してもらう' },
  review: { title: '立替の確認・返金', sub: '委員の立替を確かめて承認し、返金する' },
  both: { title: '立替精算', sub: '委員が立て替えたお金の返金' },
};

export function ClaimsSection({
  me,
  year,
  onYear,
  onChanged,
  view,
  claimId = null,
  onClaimOpened,
}: {
  me: BooksMe;
  year: number;
  onYear: (year: number) => void;
  onChanged: () => void;
  view?: ClaimsView;
  /** One's own claim to open (a notification's link, 2026-12-26), whatever its fiscal year; onClaimOpened forgets it. */
  claimId?: string | null;
  onClaimOpened?: () => void;
}) {
  /** The claims of the committee (確認待ち and the rest) are listed: 会計課's screen, or 版 '1' for 会計を見る. */
  const checks = view === 'review' || (view === undefined && me.canView);
  const [tab, setTab] = useState<Tab>(checks && !claimId ? 'submitted' : 'mine');
  /** 返金先と総合振込 (担当 A): shown only while 会計の設定 switches it on. */
  const refundOn = me.features?.[CLAIMS_REFUND_FEATURE] === true;
  // 現金（金庫） may have asked for 代わりに登録 (read once: cleared after the first paint).
  const [handed] = useState(readClaimsHandoff);
  useEffect(() => clearClaimsHandoff(), []);
  const [pane, setPane] = useState<Pane>(() => (claimId ? { kind: 'claim', id: claimId } : handed.onBehalf && me.canEdit && view !== 'apply' ? { kind: 'onBehalf', spot: handed.spot } : { kind: 'none' }));
  // [返金先] pressed while a claim is being written (2026-12-12): the form's own 返金先 opens, so what was typed stays.
  const [refundAsk, setRefundAsk] = useState(0);
  // The form opened anew (破棄 of what was left, 元に戻す): its key changes.
  const [formTurn, setFormTurn] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  // After a claim of 確認待ち is approved or sent back, the next one opens in its place (2026-12-03): what was decided,
  // how many are left, and the way back to the one decided, shown above the opened claim (on a phone the list's head
  // is above the screen then).
  const [advanced, setAdvanced] = useState<{ text: string; previousId: string; left: number } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<Overview>('GET', `/api/books/claims?fiscalYear=${year}`, undefined, signal);
    },
    [year, refresh],
  );
  const overview = useLoader(load);
  const data = overview.data;
  const reload = () => {
    setRefresh((n) => n + 1);
    onChanged();
  };
  const open = (next: Pane) => {
    setNotice(null);
    setAdvanced(null);
    setPane(next);
  };
  // The link pressed while this screen is open.
  const [linked, setLinked] = useState(claimId);
  if (claimId !== linked) {
    setLinked(claimId);
    if (claimId) {
      setTab('mine');
      open({ kind: 'claim', id: claimId });
    }
  }
  useEffect(() => {
    if (claimId) onClaimOpened?.();
  }, [claimId, onClaimOpened]);
  const detailRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = detailRef.current;
    if (pane.kind === 'none' || !el || !window.matchMedia?.('(max-width: 900px)').matches) return;
    // On a phone the opened claim is under the head and the tabs: brought up unless its top is already in view.
    const top = el.getBoundingClientRect().top;
    if (top < 64 || top > window.innerHeight * 0.4) el.scrollIntoView?.({ block: 'start' });
  }, [pane]);

  // その場で返金・未承認 (2026-12-19): shown while there is one (paid back on the spot, not approved by another yet).
  const spotCount = data?.spotUnchecked?.length ?? 0;
  const committeeTabs: Tab[] = ['submitted', 'approved', 'closed', ...(spotCount > 0 || tab === 'spot' ? (['spot'] as Tab[]) : [])];
  const tabs: Tab[] = view === 'review' ? committeeTabs : checks ? [...committeeTabs, 'mine'] : ['mine'];
  const head = VIEW_HEADS[view ?? 'both'];
  // 立替の申請 is the claimant's screen: 会計課's buttons (承認の取り消し・返金の取り消し…) are in 立替の確認・返金 only.
  const paneMe = view === 'apply' ? { ...me, canEdit: false } : me;
  const listOf = (t: Tab): ClaimView[] => (!data ? [] : t === 'mine' ? data.mine : t === 'spot' ? (data.spotUnchecked ?? []) : (data[t] ?? []));

  /**
   * A claim of 確認待ち approved or sent back: the next one of the list opens (from 確認待ち only). One's own claims, and
   * those one recorded for their member (代わりに登録), are skipped: another member checks them (the server refuses), so
   * opening one would leave nothing to do.
   */
  const decided = (doneId: string, text: string, short: string) => {
    reload();
    const waiting = listOf('submitted').filter((c) => c.id === doneId || (!c.mine && !c.recordedByMe));
    const rest = waiting.filter((c) => c.id !== doneId);
    if (tab !== 'submitted' || rest.length === 0) {
      setAdvanced(null);
      setNotice(tab === 'submitted' ? `${text} 確認できる確認待ちはこれで全部です。` : text);
      return;
    }
    const at = waiting.findIndex((c) => c.id === doneId);
    const next = waiting.slice(at + 1).find((c) => c.id !== doneId) ?? rest[0]!;
    setNotice(null);
    setAdvanced({ text: short, previousId: doneId, left: rest.length });
    setPane({ kind: 'claim', id: next.id });
  };

  // A claim still open without a receipt says so in the list (§4 注意): it is sent back, or a receipt is added.
  const receiptsOf = (c: ClaimView) =>
    c.receipts.length > 0 ? <span>領収書 {c.receipts.length} 枚</span> : c.state === 'submitted' || c.state === 'rejected' ? <span className="pay-badge partial">領収書なし</span> : <span>領収書なし</span>;

  // Filed later than the committee's days allow (N7): said on the row of a claim waiting for its check.
  const lateOf = (c: ClaimView) => (!c.imported && lateClaim(daysToClaim(c.spentOn, c.submittedAt), data?.rules.deadlineDays ?? 0) ? daysToClaim(c.spentOn, c.submittedAt) : null);
  const row = (c: ClaimView) => (
    <li key={c.id}>
      <button type="button" className="row-open" aria-current={pane.kind === 'claim' && pane.id === c.id ? 'true' : undefined} onClick={() => open({ kind: 'claim', id: c.id })}>
        <span className="pay-row-top">
          <span className="row-main">{c.purpose}</span>
          <span className="pay-amount">{yen(c.amountYen)}</span>
        </span>
        <span className="row-meta">
          <ClaimBadge claim={c} />
          {c.state === 'submitted' && lateOf(c) !== null && (
            <span className="pay-badge partial" data-testid="claim-row-late">
              払った日から {lateOf(c)} 日
            </span>
          )}
          {c.imported && <span data-testid="claim-row-imported">過去分</span>}
          {c.recordedByName && <span data-testid="claim-row-onbehalf">代わりに登録</span>}
          {c.paidOnTheSpot && <span className={c.spotCheck ? undefined : 'pay-badge partial'}>{c.spotCheck ? 'その場で返金・承認済み' : 'その場で返金・未承認'}</span>}
          {tab !== 'mine' && <span>{c.claimantName}</span>}
          <span>{c.spentOn}</span>
          <span>{c.payee}</span>
          <span>{c.number}</span>
          {receiptsOf(c)}
        </span>
      </button>
    </li>
  );

  const list = () => {
    if (!data) return null;
    if (tab === 'approved' && data.moneyAccounts) {
      return (
        <ClaimPayBack
          data={data}
          onOpen={(id) => open({ kind: 'claim', id })}
          current={pane.kind === 'claim' ? pane.id : null}
          onPaid={(text) => {
            reload();
            setPane({ kind: 'none' });
            setNotice(text);
          }}
          onRefundFor={(member) => open({ kind: 'refundFor', member, from: null })}
        />
      );
    }
    const items = listOf(tab);
    if (items.length > 0) return <ul className="rows-list pay-rows" aria-label={TAB_LABELS[tab]}>{items.map(row)}</ul>;
    if (tab === 'mine') {
      return (
        <div className="list-empty">
          <p>{year}年度の申請はまだありません。</p>
          <p className="hint">委員会のために立て替えたお金は、領収書の写真を添付して申請すると返金されます。</p>
        </div>
      );
    }
    return (
      <div className="list-empty">
        <p>{tab === 'submitted' ? '確認待ちの申請はありません。' : tab === 'spot' ? 'その場で返金した立替は、全部承認済みです。' : `${year}年度の返金済み・差し戻しの申請はありません。`}</p>
      </div>
    );
  };

  // What was just done: above the claim opened (on a phone the section's head is then above the screen, 記帳テスト U4),
  // else at the top of the section.
  const noticeLine = notice && (
    <p className="status ok" role="status" data-testid="claims-notice">
      {notice}
    </p>
  );
  const detail = () => {
    if (!data) return null;
    const back = (
      <button type="button" className="back-link" onClick={() => setPane({ kind: 'none' })}>
        ← 一覧に戻る
      </button>
    );
    if (pane.kind === 'none') {
      return (
        <div className="detail-placeholder">
          <h2>申請を選択</h2>
          <p>{checks && me.canEdit ? '一覧から選ぶと、ここで中身と領収書を確認して承認できます。' : '一覧から選ぶと、ここで状況と領収書を見られます。'}</p>
        </div>
      );
    }
    if (pane.kind === 'refund') {
      return (
        <>
          {back}
          <RefundAccountForm
            onSaved={(account) => {
              reload();
              setPane({ kind: 'none' });
              setNotice(`返金先を保存しました（${account.method === 'cash' ? '現金で受け取る' : '振込'}）。`);
            }}
            onCancel={() => setPane({ kind: 'none' })}
          />
        </>
      );
    }
    if (pane.kind === 'refundFor') {
      // 返金先を代わりに登録 (2026-12-20, K2): back to the claim it was opened from, or to 返金待ち.
      const back = () => setPane(pane.from ? { kind: 'claim', id: pane.from } : { kind: 'none' });
      return (
        <>
          <button type="button" className="back-link" onClick={back}>
            ← {pane.from ? '申請に戻る' : '一覧に戻る'}
          </button>
          <RefundAccountForm
            key={pane.member.id}
            member={pane.member}
            onSaved={(account) => {
              reload();
              back();
              setNotice(`${pane.member.name}さんの返金先を代わりに登録しました（${account.method === 'cash' ? '現金で受け取る' : '振込'}）。${pane.member.name}さんへの返金は、ほかの「会計の確定」の人がします。`);
            }}
            onCancel={back}
          />
        </>
      );
    }
    if (pane.kind === 'onBehalf') {
      // 代わりに登録 (2026-12-19): a receipt handed over without a claim, recorded for the member who spent.
      return (
        <>
          {back}
          <ClaimOnBehalfForm
            key={pane.spot ? 'spot' : 'plain'}
            files={[]}
            initialSpot={pane.spot}
            withFilebox={me.features?.[FILEBOX_FEATURE] === true}
            onCancel={() => setPane({ kind: 'none' })}
            onSaved={(claim, problem) => {
              reload();
              setTab(claim.paidOnTheSpot ? 'spot' : 'submitted');
              setPane({ kind: 'claim', id: claim.id });
              setNotice(
                problem
                  ? `${claim.number}（${claim.claimantName}さん）を登録しましたが、領収書を添付できませんでした（${problem}）。下の「写真・PDF を添付」からもう一度添付してください。`
                  : claim.paidOnTheSpot
                    ? `${claim.number}（${claim.claimantName}さん）を登録し、返金済みにしました。承認は、あとでほかの「会計の確定」の人がします。`
                    : `${claim.number}（${claim.claimantName}さん）を代わりに登録しました。承認はほかの「会計の確定」の人がします。`,
              );
            }}
          />
        </>
      );
    }
    if (pane.kind === 'new' || pane.kind === 'edit') {
      return (
        <>
          {back}
          <ClaimForm
            showRefund={refundOn}
            refundAsk={refundAsk}
            rule={claimRuleText(me.fiscalYear, me.fiscalStartMonth, data.rules.deadlineDays)}
            key={`${pane.kind === 'edit' ? pane.claim.id : 'new'}#${formTurn}`}
            hold={{
              key: pane.kind === 'edit' ? `${HELD_PREFIX}edit:${pane.claim.id}:${pane.claim.version}` : `${HELD_PREFIX}new`,
              context: pane,
              onReset: () => setFormTurn((n) => n + 1),
            }}
            editing={pane.kind === 'edit' ? pane.claim : null}
            accounts={data.accounts}
            departments={data.departments}
            preapprovalAboveYen={data.preapprovalAboveYen}
            onSaved={(claim, uploadError) => {
              reload();
              setTab('mine');
              setPane({ kind: 'claim', id: claim.id });
              setNotice(
                uploadError
                  ? `${claim.number} を${pane.kind === 'edit' ? '修正して再提出しました' : '申請しました'}が、領収書を添付できませんでした（${uploadError}）。下の「写真・PDF を添付」からもう一度添付してください。`
                  : `${claim.number} を${pane.kind === 'edit' ? '修正して再提出しました' : '申請しました'}。会計課が確認すると「返金待ち」になります。`,
              );
            }}
            onCancel={() => setPane(pane.kind === 'edit' ? { kind: 'claim', id: pane.claim.id } : { kind: 'none' })}
          />
        </>
      );
    }
    const previous = advanced;
    return (
      <>
        {back}
        {noticeLine}
        {previous && (
          <div className="status ok books-advanced" role="status">
            <p>
              {previous.text} 次の確認待ちを開きました（これを含めてあと {previous.left} 件）。
            </p>
            <button type="button" className="link-button" onClick={() => open({ kind: 'claim', id: previous.previousId })}>
              前の申請に戻る
            </button>
          </div>
        )}
        <ClaimPane
          key={`${pane.id}:${refresh}`}
          id={pane.id}
          me={paneMe}
          accounts={data.accounts}
          rules={data.rules}
          hold={previous !== null}
          onRefundFor={(member) => open({ kind: 'refundFor', member, from: pane.id })}
          onChanged={(text) => {
            reload();
            setAdvanced(null);
            if (text) setNotice(text);
          }}
          onWaiting={(text) => {
            reload();
            setAdvanced(null);
            setTab('submitted');
            setNotice(text);
          }}
          onDecided={(text, short) => decided(pane.id, text, short)}
          onEdit={(claim) => open({ kind: 'edit', claim })}
        />
      </>
    );
  };

  return (
    <div className="pay-view" data-testid="books-claims" data-view={view ?? 'both'}>
      <div className="pay-head">
        <div className="pane-title">
          <h2>{head.title}</h2>
          <span className="pane-sub">{head.sub}</span>
        </div>
        <div className="actions">
          <YearSelect
            year={year}
            onChange={(y) => {
              onYear(y);
              setPane({ kind: 'none' });
            }}
          />
          {view !== 'review' && (
            <button type="button" onClick={() => open({ kind: 'new' })} data-testid="claim-new">
              立替精算を申請する
            </button>
          )}
          {me.canEdit && view !== 'apply' && (
            <button type="button" className="secondary claim-onbehalf-open" onClick={() => open({ kind: 'onBehalf' })} data-testid="claim-onbehalf">
              代わりに登録
              <span className="claim-onbehalf-sub">手渡しのレシート・その場で返金も</span>
            </button>
          )}
          {refundOn && view !== 'review' && (
            <button type="button" className="secondary" onClick={() => (pane.kind === 'new' || pane.kind === 'edit' ? setRefundAsk((n) => n + 1) : open({ kind: 'refund' }))} data-testid="claim-refund">
              返金先
            </button>
          )}
        </div>
      </div>
      {pane.kind !== 'claim' && noticeLine}
      {view !== 'review' && pane.kind !== 'new' && pane.kind !== 'edit' && <HeldList prefix={HELD_PREFIX} onResume={(e) => open(e.context as Pane)} />}
      {tabs.length > 1 && (
        <div className="pay-tabs filter-chips" role="group" aria-label="申請の切り替え">
          {tabs.map((t) => (
            <button
              key={t}
              type="button"
              className="filter-chip"
              aria-pressed={tab === t}
              onClick={() => {
                setTab(t);
                if (pane.kind === 'claim') setPane({ kind: 'none' });
              }}
            >
              {TAB_LABELS[t]} <span className="option-count">{data ? listOf(t).length : '…'}</span>
            </button>
          ))}
        </div>
      )}
      <div style={{ position: 'relative' }}>
        <LoadStatus loader={overview} what="立替精算" />
      </div>
      {data && (
        <div className={`pay-body ${pane.kind !== 'none' ? 'has-detail' : ''}`}>
          <div className="pay-list">{list()}</div>
          <div className="pay-detail" aria-label="申請の詳細" ref={detailRef}>
            {detail()}
          </div>
        </div>
      )}
    </div>
  );
}

// ---- the form (a new claim, or one sent back to fix)
// The order (2026-12-12, 見直し R6・§5.3 (d)): the year's closing and the payday in one line, the receipts (the camera
// first on a phone, with small pictures), then 金額・払った日・払った先 read off the receipt, 何を, 部局, 科目, and
// 返金先 (registered here when there is none). Before, the receipts were last and a member without 返金先 was sent to
// another screen.
// 2026-12-20 (記帳テスト K8・U4): 部局 offers the committee's departments (as 記帳 does), the member's own first chosen;
// a refused 申請する brings the field refused into view with the keyboard on it and says so by the button too (on a phone
// the field was off the screen and the button seemed to do nothing); 今は登録しない takes away the line about 返金先.

/** The names of the claim form's fields, for the line by the button when one is refused. */
const CLAIM_FIELD_LABELS: Record<string, string> = { amountYen: '金額', spentOn: '払った日', payee: '払った先', purpose: '何を、何のために', preapproval: '事前の承認' };

/** 書きかけ of 立替の申請 (heldForms.ts): the start of their keys, and what is kept of the form. 返金先 is not: it is saved by itself. */
const HELD_PREFIX = 'books-claim:';
interface ClaimHeld {
  spentOn: string;
  amount: string;
  payee: string;
  purpose: string;
  department: string;
  accountId: string;
  preapproval: string;
  files: File[];
  token: string;
}

function ClaimForm({
  showRefund,
  refundAsk,
  rule,
  editing,
  accounts,
  departments,
  preapprovalAboveYen,
  hold,
  onSaved,
  onCancel,
}: {
  /** 返金先と総合振込 (担当 A) is switched on: the form shows the member's own way of taking the money. */
  showRefund: boolean;
  /** Counts the presses of [返金先] at the top of the screen while this form is open (the form's 返金先 opens). */
  refundAsk: number;
  /** The year's closing and the payday (claims/claimRule.ts). */
  rule: string;
  editing: ClaimView | null;
  accounts: AccountView[];
  departments: string[];
  preapprovalAboveYen: number;
  /** 書きかけを残す (2026-12-26): its key, what opens the form again, and how the form opens anew. */
  hold: { key: string; context: unknown; onReset: () => void };
  onSaved: (claim: ClaimView, uploadError: string | null) => void;
  onCancel: () => void;
}) {
  const [left] = useState(() => heldValues<ClaimHeld>(hold.key));
  const [spentOn, setSpentOn] = useState(left?.spentOn ?? editing?.spentOn ?? todayInJapan());
  const [amount, setAmount] = useState(left?.amount ?? (editing ? String(editing.amountYen) : ''));
  const [payee, setPayee] = useState(left?.payee ?? editing?.payee ?? '');
  const [purpose, setPurpose] = useState(left?.purpose ?? editing?.purpose ?? '');
  const [department, setDepartment] = useState(left?.department ?? editing?.department ?? defaultDepartment(departments));
  const [accountId, setAccountId] = useState(left?.accountId ?? editing?.accountId ?? '');
  const [preapproval, setPreapproval] = useState(left?.preapproval ?? editing?.preapproval ?? '');
  const [files, setFiles] = useState<File[]>(left?.files ?? []);
  const [busy, setBusy] = useState(false);
  // refund: the line about 返金先 not saved (taken away when its fields are closed).
  const [error, setError] = useState<{ message: string; field: string | null; refund?: boolean } | null>(null);
  // Counts the refusals of a field of this form: each brings that field into view with the keyboard on it.
  const [refused, setRefused] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const [token] = useState(() => left?.token ?? newClientToken());
  const refundStep = useRef<(() => Promise<boolean>) | null>(null);
  const amountYen = parseYen(amount);
  const heldNow: ClaimHeld = { spentOn, amount, payee, purpose, department, accountId, preapproval, files, token };
  const held = useHeldForm(hold.key, heldNow, {
    what: '立替の申請',
    label: [editing ? `${editing.number} の修正` : '', payee.trim() || purpose.trim(), amountYen === null ? '' : yen(amountYen)].filter(Boolean).join('・'),
    context: hold.context,
  });
  const needsPreapproval = amountYen !== null && amountYen > preapprovalAboveYen;
  // Accounts in 弥生 are grouped (事務費用 › 消耗品費…): the list shows the name and the 補助科目.
  const choices = useMemo(() => accounts.filter((a) => a.active).sort((a, b) => a.title.localeCompare(b.title, 'ja')), [accounts]);
  const departmentOptions = useMemo(() => claimDepartmentOptions(editing?.department), [editing]);
  const accountNote = accountId ? (accounts.find((a) => a.id === accountId)?.note ?? '') : '';
  const shownRefusal = useRef(0);
  useEffect(() => {
    if (refused === shownRefusal.current) return;
    shownRefusal.current = refused;
    // Only this form's own fields (返金先 brings its own into view: ClaimRefund.tsx).
    const field = formRef.current?.querySelector<HTMLElement>(':scope > label [aria-invalid="true"]');
    field?.scrollIntoView?.({ block: 'center' });
    field?.focus({ preventScroll: true });
  }, [refused]);
  const refuse = (message: string, field: string | null) => {
    setError({ message, field });
    if (field) setRefused((n) => n + 1);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (amountYen === null) {
      refuse(yenProblem(amount, '1980'), 'amountYen');
      return;
    }
    setBusy(true);
    setError(null);
    // 返金先 typed or changed in the form is saved first: a refused save leaves the claim unsent and everything typed.
    if (refundStep.current && !(await refundStep.current())) {
      setError({ message: '返金先を保存できませんでした。返金先の欄を確認してください（申請はまだ送信していません）。', field: null, refund: true });
      setBusy(false);
      return;
    }
    const claim = { spentOn, amountYen, payee, purpose, department, accountId: accountId || null, preapproval: needsPreapproval ? preapproval : '' };
    let saved: ClaimView;
    try {
      saved = editing
        ? (await api<{ claim: ClaimView }>('PUT', `/api/books/claims/${encodeURIComponent(editing.id)}`, { expectedVersion: editing.version, claim })).claim
        : (await api<{ claim: ClaimView }>('POST', '/api/books/claims', { clientToken: token, claim })).claim;
    } catch (err) {
      const f = failureOf(err);
      refuse(f.conflict ? `${f.message}（入力した内容は残っています）` : f.message, f.field && CLAIM_FIELD_LABELS[f.field] ? f.field : null);
      setBusy(false);
      return;
    }
    // Sent: left from here on (the files are still being sent), it is not offered to be written again.
    held.finish();
    let uploadError: string | null = null;
    for (const file of files) {
      try {
        const form = new FormData();
        form.append('file', file, file.name);
        await apiForm(`/api/books/claims/${encodeURIComponent(saved.id)}/receipts`, form);
      } catch (err) {
        uploadError = failureOf(err).message;
        break;
      }
    }
    setBusy(false);
    onSaved(saved, uploadError);
  };

  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;

  return (
    <form className="pay-form" ref={formRef} onSubmit={(e) => void submit(e)} noValidate data-testid="claim-form">
      <h2>{editing ? `${editing.number} を修正して再提出` : '立替精算を申請する'}</h2>
      <HeldLine form={held} disabled={busy} onReset={hold.onReset} />
      <p className="status info claim-rule" data-testid="claim-rule">
        {rule}
      </p>
      {editing?.state === 'rejected' && editing.note && (
        <p className="status warning" role="note">
          差し戻しの理由: {editing.note}
        </p>
      )}
      <ClaimReceiptPicker
        files={files}
        onFiles={setFiles}
        max={Math.max(0, BOOKS_LIMITS.receipts - (editing?.receipts.length ?? 0))}
        hint={editing ? '添付済みの領収書はそのまま残ります。追加するものだけ選んでください。' : undefined}
      />
      <label>
        金額（円）
        <YenInput value={amount} onValue={setAmount} required aria-invalid={error?.field === 'amountYen'} data-testid="claim-amount" />
      </label>
      {fieldError('amountYen')}
      <label>
        払った日
        <input type="date" value={spentOn} onChange={(e) => setSpentOn(e.target.value)} required aria-invalid={error?.field === 'spentOn'} />
      </label>
      {fieldError('spentOn')}
      <label>
        払った先（店・サービス）
        <input type="text" value={payee} maxLength={BOOKS_LIMITS.counterparty} onChange={(e) => setPayee(e.target.value)} required aria-invalid={error?.field === 'payee'} data-testid="claim-payee" />
      </label>
      {fieldError('payee')}
      <label>
        何を、何のために
        <input type="text" value={purpose} maxLength={BOOKS_LIMITS.purpose} onChange={(e) => setPurpose(e.target.value)} required aria-invalid={error?.field === 'purpose'} data-testid="claim-purpose" />
        <span className="hint">例: 受付で使うペンとクリップ</span>
      </label>
      {fieldError('purpose')}
      <label>
        部局
        <select value={department} onChange={(e) => setDepartment(e.target.value)} data-testid="claim-department">
          <option value="">（選ばない）</option>
          {departmentOptions.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
        <span className="hint">何のために使ったお金か（ほかの部局のための買い物なら、その部局）。</span>
      </label>
      <label>
        科目（分かれば）
        <select value={accountId} onChange={(e) => setAccountId(e.target.value)} aria-describedby={accountNote ? 'claim-account-note' : undefined} data-testid="claim-account">
          <option value="">分からない（会計課が決めます）</option>
          {choices.map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
            </option>
          ))}
        </select>
      </label>
      {/* 科目の説明 (2026-12-11, R12): what the 科目 chosen is for, as 設定 › 科目 says. */}
      {accountNote && (
        <p className="hint" id="claim-account-note" data-testid="claim-account-note">
          {accountNote}
        </p>
      )}
      {needsPreapproval && (
        <>
          <label>
            事前の承認（{yen(preapprovalAboveYen)}を超える買い物）
            <input type="text" value={preapproval} maxLength={BOOKS_LIMITS.note} onChange={(e) => setPreapproval(e.target.value)} aria-invalid={error?.field === 'preapproval'} />
            <span className="hint">誰がいつ認めたか（例: 部長 10/1、役員会 10/3）。無ければ空のままで構いません。</span>
          </label>
          {fieldError('preapproval')}
        </>
      )}
      {showRefund && <ClaimRefund stepRef={refundStep} ask={refundAsk} disabled={busy} onClose={() => setError((e) => (e?.refund ? null : e))} />}
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      {error && error.field !== null && (
        <p className="status error" data-testid="claim-form-refused">
          申請していません。「{CLAIM_FIELD_LABELS[error.field] ?? error.field}」の欄を確認してください。
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="claim-submit">
          {busy ? '送信中…' : editing ? '修正して再提出' : '申請する'}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => {
            held.discard();
            onCancel();
          }}
        >
          キャンセル
        </button>
      </div>
    </form>
  );
}

// ---- one claim

/** How long the buttons of the next claim opened by itself wait before they can be pressed (N7). */
const HOLD_MS = 1000;

function ClaimPane({
  id,
  me,
  accounts,
  rules,
  hold,
  onRefundFor,
  onChanged,
  onDecided,
  onWaiting,
  onEdit,
}: {
  id: string;
  me: BooksMe;
  accounts: AccountView[];
  /** 立替の確認の決まり: the days from the day paid, the words for a claim without a receipt. */
  rules: ClaimRules;
  /**
   * Opened by itself after the claim before was approved or sent back (記帳テスト N7): its 承認 and 差し戻す wait a
   * moment, so a second press meant for the claim before does not decide this one.
   */
  hold: boolean;
  /** 返金先を代わりに登録 for the claimant (会計の確定, 2026-12-20). */
  onRefundFor: (member: { id: string; name: string }) => void;
  onChanged: (notice: string | null) => void;
  /** Approved or sent back (the section opens the next claim waiting). */
  onDecided: (notice: string, short: string) => void;
  /** 差し戻し taken back: the claim waits for its check again (the list goes to 確認待ち with it). */
  onWaiting: (notice: string) => void;
  onEdit: (claim: ClaimView) => void;
}) {
  const load = useCallback((signal: AbortSignal) => api<{ claim: ClaimView; history: BooksHistoryView[] } & Partial<ClaimsRefundExtra>>('GET', `/api/books/claims/${encodeURIComponent(id)}`, undefined, signal), [id]);
  const loader = useLoader(load);
  const [asking, setAsking] = useState<'reject' | 'withdraw' | 'unapprove' | 'unpay' | null>(null);
  const [note, setNote] = useState('');
  const [accountId, setAccountId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = loader.data;
  // Held from the moment the claim is shown (not while it is read), for HOLD_MS.
  const [held, setHeld] = useState(hold);
  const shown = data !== null;
  useEffect(() => {
    if (!held || !shown) return;
    const timer = setTimeout(() => setHeld(false), HOLD_MS);
    return () => clearTimeout(timer);
  }, [held, shown]);
  if (!data) return <LoadStatus loader={loader} what="申請" />;
  const c = data.claim;
  // Days from the day paid to the day filed (or recorded for its member): the committee's rule counts them (N7).
  const days = c.imported ? null : daysToClaim(c.spentOn, c.submittedAt);
  const late = lateClaim(days, rules.deadlineDays);
  const refund = data.refunds?.[c.claimantId];
  const chosenAccount = accountId ?? c.accountId ?? '';
  const chosenNote = chosenAccount ? (accounts.find((a) => a.id === chosenAccount)?.note ?? '') : '';
  // A claim recorded for its member (代わりに登録): 会計課 changes and withdraws it, its member follows it.
  const recorded = Boolean(c.recordedByName);
  const ownOpen = c.mine && !recorded && (c.state === 'submitted' || c.state === 'rejected');
  const recordedOpen = recorded && me.canEdit && !c.mine && (c.state === 'submitted' || c.state === 'rejected');
  // The single-entry book (版 '2') keeps why an approval or a payment was taken back: the reason is required there.
  const ledger = me.bookMode === 'ledger';

  const act = async (path: string, body: unknown, done: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/api/books/claims/${encodeURIComponent(c.id)}/${path}`, body);
      setAsking(null);
      setNote('');
      // Approved or sent back: the next claim waiting opens, under a short line of what was done to this one.
      if (path === 'approve') onDecided(done, `${c.number} を承認して帳簿に登録しました。`);
      else if (path === 'reject') onDecided(done, `${c.number} を差し戻しました。`);
      else if (path === 'unreject') onWaiting(done);
      else onChanged(done);
    } catch (err) {
      const f = failureOf(err);
      setError(f.message);
      if (f.conflict) loader.retry();
    } finally {
      setBusy(false);
    }
  };

  // Where the claimant reads it and what comes back (2026-12-28, 練習場の声「差し戻しを受けた人はどこで確認？」).
  const rejectHint = recorded
    ? `${c.claimantName}さんの「立替の申請」に、この理由が出ます。代わりに登録した立替なので、直すときは会計課が取り下げて、もう一度登録します。`
    : `${c.claimantName}さんのホームに「差し戻し」と出て、「立替の申請」で開くとこの理由が読めます。直して再提出されると、ここの確認待ちに戻ります。`;

  const reasonForm = (label: string, button: string, path: string, done: string, required: boolean, hint?: string) => (
    <div className="pay-row-extra">
      <label>
        {label}
        <input type="text" value={note} maxLength={BOOKS_LIMITS.note} onChange={(e) => setNote(e.target.value)} aria-describedby={hint ? 'claim-reason-hint' : undefined} autoFocus />
      </label>
      {hint && (
        <p className="hint" id="claim-reason-hint" data-testid="claim-reason-hint">
          {hint}
        </p>
      )}
      <div className="actions">
        <button type="button" className="danger" disabled={busy || (required && note.trim() === '')} onClick={() => void act(path, { expectedVersion: c.version, note }, done)}>
          {button}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={() => setAsking(null)}>
          キャンセル
        </button>
      </div>
    </div>
  );

  return (
    <div className="books-pane" data-testid="claim-pane">
      <div className="pane-title">
        <h2>{c.purpose}</h2>
        <ClaimBadge claim={c} />
      </div>
      {c.state === 'rejected' && c.note && (
        <p className="status warning" role="note">
          差し戻しの理由: {c.note}
          {c.mine && !recorded && '（修正して再提出してください）'}
          {recorded && '（代わりに登録した立替です。直すときは取り下げて、もう一度登録してください）'}
        </p>
      )}
      {c.mine && recorded && (
        <p className="hint" data-testid="claim-recorded-note">
          会計課が受け取ったレシートから、あなたの立替として登録しました。内容が違うときは会計課に連絡してください。
        </p>
      )}
      <Facts
        items={[
          ['番号', c.number],
          ['金額', <span className="pay-amount">{yen(c.amountYen)}</span>],
          ['払った日', c.spentOn],
          ['払った先', c.payee],
          [recorded ? '立て替えた人' : '申請した人', c.claimantName],
          ['登録', c.recordedByName ? <span data-testid="claim-recorded-by">{`${c.recordedByName}さんが代わりに登録`}</span> : ''],
          ['部局', c.department],
          ['科目', c.accountTitle ?? '（会計課が決めます）'],
          ['事前の承認', c.preapproval],
          [
            '返金先',
            data.refunds && (c.state === 'submitted' || c.state === 'approved') ? (
              <span className="claim-refund-fact">
                <span data-testid="claim-refund-line">{refundText(refund)}</span>
                {/* 会計の確定 saves it for the member (2026-12-20, K2): not one's own (that is 返金先 at the top). */}
                {me.canEdit && !c.mine && (
                  <button type="button" className="link-button pay-link" onClick={() => onRefundFor({ id: c.claimantId, name: c.claimantName })} data-testid="claim-refund-for">
                    {refund?.method ? '返金先を代わりに変更' : '返金先を代わりに登録'}
                  </button>
                )}
              </span>
            ) : (
              ''
            ),
          ],
          ['申請した日', c.imported ? `過去分（${fmtDate(c.imported.at)} に帳簿から記録）` : fmtDate(c.submittedAt)],
          ['申請まで', days !== null && days >= 0 ? <span data-testid="claim-days">{daysText(days, recorded)}</span> : ''],
          ['帳簿', c.imported ? <span data-testid="claim-imported-refs">{`立替 ${c.imported.accrualRef}・返金 ${c.imported.paymentRef}`}</span> : ''],
          // Paid back on the spot: the 承認 is the other member's, afterwards (the recorder only booked it).
          ['承認', c.paidOnTheSpot ? (c.spotCheck ? `${fmtDate(c.spotCheck.at)}・${c.spotCheck.byName}` : 'まだ（その場で返金したため、あとで承認）') : c.approvedAt ? `${fmtDate(c.approvedAt)}・${c.approvedByName ?? ''}` : ''],
          ['返金', c.paidOn ? `${c.paidOn}・${c.paidFromTitle ?? ''}${c.paidOnTheSpot ? '（その場で返金）' : ''}` : ''],
        ]}
      />
      <Receipts receipts={c.receipts} uploadUrl={`/api/books/claims/${encodeURIComponent(c.id)}/receipts`} canChange={ownOpen || (me.canEdit && !(c.mine && recorded))} onChanged={() => { loader.retry(); onChanged(null); }} />

      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}

      {/* One's own claim is checked and paid back by another member with 会計の確定 (2026-12-03): said where the buttons would be. */}
      {me.canEdit && c.mine && !c.imported && (c.state === 'submitted' || c.state === 'approved' || c.state === 'paid') && (
        <p className="hint" data-testid="claim-own-note">
          ご自身の申請なので、承認・返金はほかの「会計の確定」の権限がある人が行います。
        </p>
      )}

      {/* The chair's decision (a), 2026-12-19: whoever recorded a claim for its member leaves its approval to another. */}
      {me.canEdit && !c.mine && c.recordedByMe && c.state === 'submitted' && (
        <p className="hint" data-testid="claim-recorder-note">
          あなたが代わりに登録した立替なので、承認はほかの「会計の確定」の権限がある人が行います。
        </p>
      )}

      {me.canEdit && !c.mine && !c.recordedByMe && c.state === 'submitted' && (
        <section className="pay-section" aria-label="確認">
          <h3>確認する</h3>
          {late && (
            <p className="status warning" data-testid="claim-late">
              払った日から {rules.deadlineDays} 日を過ぎた申請です（委員会の決まり）。差し戻すかどうかを決めてください。
            </p>
          )}
          {c.receipts.length === 0 && (
            <p className="status warning" data-testid="claim-no-receipt">
              {noReceiptText(rules.noReceipt)}
            </p>
          )}
          <label className="books-inline-field">
            科目
            <select value={chosenAccount} onChange={(e) => setAccountId(e.target.value)} aria-describedby={chosenNote ? 'claim-approve-note' : undefined} data-testid="claim-approve-account">
              <option value="">選んでください</option>
              {accounts
                .filter((a) => a.active)
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title}
                  </option>
                ))}
            </select>
          </label>
          {chosenNote && (
            <p className="hint" id="claim-approve-note" data-testid="claim-approve-note">
              {chosenNote}
            </p>
          )}
          {asking === 'reject' ? (
            reasonForm('差し戻しの理由（申請した人に見えます）', '差し戻す', 'reject', `${c.number} を差し戻しました。`, true, rejectHint)
          ) : (
            <div className="actions">
              <button type="button" disabled={busy || held || !chosenAccount} onClick={() => void act('approve', { expectedVersion: c.version, accountId: chosenAccount }, `${c.number} を承認して帳簿に登録しました。`)} data-testid="claim-approve">
                承認して帳簿に登録
              </button>
              <button type="button" className="secondary" disabled={busy || held} onClick={() => setAsking('reject')} data-testid="claim-reject">
                差し戻す…
              </button>
            </div>
          )}
        </section>
      )}

      {/* Paid back on the spot by the one who recorded it (2026-12-19): another member of 会計の確定 looks at it. */}
      {c.paidOnTheSpot && !c.spotCheck && (
        <section className="pay-section" aria-label="承認" data-testid="claim-spot">
          {me.canEdit && !c.mine && !c.recordedByMe ? (
            <>
              <h3>承認する</h3>
              <p className="hint">{c.recordedByName}さんが登録して、その場で返金した立替です。領収書・金額・科目を確かめて、よければ承認してください。違っていれば［返金を取り消す…］から直します。</p>
              <div className="actions">
                <button type="button" disabled={busy} onClick={() => void act('spot-approve', {}, `${c.number} を承認しました。`)} data-testid="claim-spot-approve">
                  承認する
                </button>
              </div>
            </>
          ) : (
            <p className="hint" data-testid="claim-spot-waiting">
              その場で返金した立替です。ほかの「会計の確定」の人が承認するまで、その月は締められません。
            </p>
          )}
        </section>
      )}

      {/* Sent back by mistake (2026-12-28): it waits for its check again, without its member filing it anew. */}
      {me.canEdit && !c.mine && c.state === 'rejected' && (
        <section className="pay-section" aria-label="差し戻しの取り消し">
          <p className="hint">間違えて差し戻したときは、取り消すと「確認待ち」に戻ります。申請した人が再提出する必要はありません。</p>
          <div className="actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => void act('unreject', { expectedVersion: c.version }, `${c.number} の差し戻しを取り消し、確認待ちに戻しました。`)} data-testid="claim-unreject">
              差し戻しを取り消す
            </button>
          </div>
        </section>
      )}

      {me.canEdit && c.state === 'approved' && (
        <section className="pay-section" aria-label="承認の取り消し">
          <p className="hint">返金は「返金待ち」で、ほかの申請とまとめて返金済みにできます。</p>
          {asking === 'unapprove' ? (
            reasonForm('取り消しの理由', '承認を取り消す', 'unapprove', `${c.number} の承認を取り消しました（${ledger ? '返金待ち（未払）から外しました' : '帳簿の仕訳も取り消しました'}）。`, ledger)
          ) : (
            <div className="actions">
              <button type="button" className="secondary" onClick={() => setAsking('unapprove')}>
                承認を取り消す…
              </button>
            </div>
          )}
        </section>
      )}

      {c.imported && (
        <p className="hint" data-testid="claim-imported-note">
          帳簿の仕訳（立替 {c.imported.accrualRef}・返金 {c.imported.paymentRef}）から記録した過去分のため、ここでは取り消せません。修正は帳簿の仕訳で行ってください。
        </p>
      )}

      {me.canEdit && !c.mine && !c.imported && c.state === 'paid' && (
        <section className="pay-section" aria-label="返金の取り消し">
          {asking === 'unpay' ? (
            reasonForm('取り消しの理由', '返金を取り消す', 'unpay', `${c.number} の返金を取り消し、返金待ちに戻しました。`, ledger)
          ) : (
            <div className="actions">
              <button type="button" className="secondary" onClick={() => setAsking('unpay')}>
                返金を取り消す…
              </button>
            </div>
          )}
        </section>
      )}

      {recordedOpen && (
        <section className="pay-section" aria-label="代わりに登録した立替">
          {asking === 'withdraw' ? (
            <div className="pay-row-extra">
              <p>この立替を取り下げます。取り下げた立替は元に戻せません。証憑から付けた領収書は証憑の「未処理」に戻ります。</p>
              <div className="actions">
                <button type="button" className="danger" disabled={busy} onClick={() => void act('withdraw', { expectedVersion: c.version }, `${c.number} を取り下げました。`)}>
                  取り下げる
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setAsking(null)}>
                  戻る
                </button>
              </div>
            </div>
          ) : (
            <div className="actions">
              <span className="hint">代わりに登録した立替は編集できません。直すときは取り下げて、もう一度登録してください。</span>
              <button type="button" className="secondary" onClick={() => setAsking('withdraw')} data-testid="claim-onbehalf-withdraw">
                取り下げる…
              </button>
            </div>
          )}
        </section>
      )}

      {ownOpen && (
        <section className="pay-section" aria-label="自分の申請">
          {asking === 'withdraw' ? (
            <div className="pay-row-extra">
              <p>この申請を取り下げます。取り下げた申請は元に戻せません。</p>
              <div className="actions">
                <button type="button" className="danger" disabled={busy} onClick={() => void act('withdraw', { expectedVersion: c.version }, `${c.number} を取り下げました。`)}>
                  取り下げる
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setAsking(null)}>
                  戻る
                </button>
              </div>
            </div>
          ) : (
            <div className="actions">
              <button type="button" onClick={() => onEdit(c)}>
                {c.state === 'rejected' ? '修正して再提出' : '編集'}
              </button>
              <button type="button" className="secondary" onClick={() => setAsking('withdraw')}>
                取り下げる…
              </button>
            </div>
          )}
        </section>
      )}
      <History items={data.history} />
    </div>
  );
}
