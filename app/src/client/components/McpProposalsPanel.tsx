import { Fragment, useCallback, useEffect, useState } from 'react';
import { tokyoDate, type AccountView, type ClaimsOverview, type ClaimView } from '../../shared/books';
import type { ClaimsRefundExtra, ClaimsRulesExtra } from '../../shared/books-claims';
import type { InvoiceBookedResponse } from '../../shared/books-invoices';
import type { TxDetailResponse } from '../../shared/books-ledger-tx';
import type { StatementCandidatesResponse, StatementLinesResponse } from '../../shared/books-statements';
import type { MonthCloseView } from '../../shared/books-month-close';
import type { AssignmentsResponse } from '../../shared/assignments';
import type { FeatureSettingsResponse, MinutesRetentionPreview, RestrictedSenderPreview } from '../../shared/feature-settings';
import type { MailAccessResponse, MailApprovalDetail } from '../../shared/mailbox';
import type { RentalAccessResponse } from '../../shared/rental-access';
import { PROPOSAL_KIND_LABELS, proposalRequest, rentalLevelOf, type McpPermissionChange, type McpAssignmentProposal, type McpPermissionProposal, type McpSettingProposal, type McpClaimProposal, type McpInvoiceProposal, type McpLineProposal, type McpMailProposal, type McpMonthProposal, type McpNewInvoiceProposal, type McpPaybackProposal, type McpProposalOutcome, type McpTxProposal, type McpUnreceiveProposal, type McpProposalView, type McpProposalsDismissed, type McpProposalsResponse } from '../../shared/mcpProposals';
import type { OrgDetailResponse } from '../../shared/organizations';
import type { AccountingAccessResponse, InvoiceDetailResponse, OrgPaymentStatus } from '../../shared/payments';
import { api, ApiFailure, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import { ACCOUNTING_TERM_TEXT, LINE_TERM_TEXT, MAIL_TERM_TEXT, RENTAL_ROLE_TEXT } from './settingsHelp';
import { shownAssignment, shownPermission, shownSetting, type AccessNow, shownChange, shownClaim, shownClose, shownInvoice, shownLine, shownMail, shownNewInvoice, shownNotice, shownPayback, shownReopen, shownUnreceive, shownVoid, type LineFacts, type ShownProposal } from './mcpProposals';

/** More than this many are one line with their kinds, until the member opens the list: the home screen has other parts. */
const LISTED = 3;

const kindsOf = (proposals: McpProposalView[]): string => {
  const counts = new Map<string, number>();
  for (const p of proposals) counts.set(PROPOSAL_KIND_LABELS[p.body.kind], (counts.get(PROPOSAL_KIND_LABELS[p.body.kind]) ?? 0) + 1);
  return [...counts].map(([label, n]) => `${label} ${n} 件`).join('、');
};

/**
 * AI からの確認待ち (2027-01-01, ../../../docs/mcp.md §5.9): what the member's own AI prepared and only they may finish.
 * Each is shown whole before it can be pressed: a notice as it would be on the board, and a mail, a claim, a transaction
 * or a month to close as the server has it now (never as the AI told it), with what decides at the top. The press is this browser's ordinary request to the
 * route the screen always uses. Nothing is shown while nothing waits.
 */
export function McpProposalsPanel({ refresh, onCount }: { refresh: number; onCount: (count: number | null) => void }) {
  const [again, setAgain] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void again;
      return api<McpProposalsResponse>('GET', '/api/mcp/proposals', undefined, signal).catch((err: unknown): McpProposalsResponse => {
        // No connections from AI assistants on this server (404), or not for this person: no part on the home screen.
        if (err instanceof ApiFailure && [401, 403, 404].includes(err.status)) return { proposals: [] };
        throw err;
      });
    },
    [refresh, again],
  );
  const loader = useLoader(load);
  const waiting = loader.data?.proposals ?? null;
  const count = loader.loading && !waiting ? undefined : (waiting?.length ?? null);
  useEffect(() => {
    if (count !== undefined) onCount(count);
  }, [count, onCount]);
  const [last, setLast] = useState<string | null>(null);
  // The member opened the list, or one on it: more that arrive do not fold it away under them.
  const [kept, setKept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const many = waiting !== null && waiting.length > LISTED;

  const settled = (text: string) => {
    setError(null);
    setLast(text);
    setAgain((n) => n + 1);
  };

  async function dismissAll(shown: McpProposalView[]) {
    if (!window.confirm(`確認待ち ${shown.length} 件を、すべて取りやめますか？ 何も実行されません。\n元には戻せません。必要になったら、AI に用意し直すよう頼んでください。`)) return;
    setBusy(true);
    setError(null);
    try {
      const { dismissed } = await api<McpProposalsDismissed>('POST', '/api/mcp/proposals/dismiss', { ids: shown.map((p) => p.id) });
      setKept(false);
      settled(`${dismissed} 件を取りやめました。何も実行していません。`);
    } catch (err) {
      setError(toFailure(err).message);
    }
    setBusy(false);
  }

  if (!last && (!waiting || waiting.length === 0)) return null;
  return (
    <section className="panel home-ai" id="home-ai" tabIndex={-1} aria-labelledby="home-ai-title" data-testid="home-ai">
      <div className="panel-head">
        <h2 id="home-ai-title">AI からの確認待ち{waiting && waiting.length > 0 && `（${waiting.length} 件）`}</h2>
      </div>
      <p className="hint">あなたの AI が用意したものです。押すまで、何も起きません。24 時間たつか、対象が先に済んだり変わったりすると、自動で消えます。</p>
      {last && (
        <p className="status ok" role="status" data-testid="home-ai-last">
          {last}
        </p>
      )}
      {many && (
        <>
          <p data-testid="home-ai-kinds">{kindsOf(waiting)}</p>
          <div className="actions">
            <button type="button" className={kept ? 'secondary' : undefined} aria-expanded={kept} aria-controls="home-ai-list" onClick={() => setKept(!kept)} data-testid="home-ai-fold">
              {kept ? '一覧を閉じる' : '一覧を開く'}
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void dismissAll(waiting)} data-testid="home-ai-dismiss-all">
              {busy ? '取りやめています…' : 'すべて取りやめる'}
            </button>
          </div>
          {error && (
            <p className="status error" role="alert" data-testid="home-ai-error">
              {error}
            </p>
          )}
        </>
      )}
      <ul className="rows home-ai-list" id="home-ai-list" hidden={many && !kept}>
        {(waiting ?? []).map((p) => (
          <li key={p.id}>
            <Proposal proposal={p} onOpen={() => setKept(true)} onSettled={settled} />
          </li>
        ))}
      </ul>
    </section>
  );
}

const DONE: Record<McpProposalView['body']['kind'], string> = {
  board_post: '掲示板に出しました。',
  mail_approve: 'メールを承認しました。',
  mail_return: 'メールを差し戻しました。',
  claim_approve: '立替を承認して、帳簿に登録しました。',
  claim_reject: '立替を差し戻しました。',
  claims_pay: '立替を返金済みにしました。',
  claim_unapprove: '立替の承認を取り消して、確認待ちに戻しました。',
  claim_unpay: '立替の返金を取り消して、返金待ちに戻しました。',
  tx_update: '取引を変更しました。',
  tx_void: '取引を取り消しました。',
  month_close: '月を締めました。',
  month_reopen: '月の締めを解除しました。',
  invoice_create: '請求を作成しました。',
  invoice_update: '請求を変更しました。',
  invoice_void: '請求を取り消しました。',
  invoice_restore: '請求の取り消しを戻しました。',
  invoice_unreceive: '入金の確定を解除しました。',
  line_invoice: '入金を確定して、帳簿に記帳しました。',
  line_claims: '立替を返金済みにして、銀行の行と結び付けました。',
  line_item: '清算済みにして、銀行の行と結び付けました。',
  line_planned: '取引の日付を直して、銀行の行と結び付けました。',
  line_deposit: '入金を帳簿に記帳しました。',
  line_unlink: '結び付けを解除して、行を未処理に戻しました。',
  org_assignment: '所属と役職を変えました。',
  feature_setting: '機能の設定を変えました。',
  permission_change: '権限を変えました。',
};

function Proposal({ proposal, onOpen, onSettled }: { proposal: McpProposalView; onOpen: () => void; onSettled: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const settle = (outcome: McpProposalOutcome) => api('POST', `/api/mcp/proposals/${proposal.id}/settle`, { outcome });

  async function press() {
    setBusy(true);
    setError(null);
    const request = proposalRequest(proposal);
    try {
      await api(request.method, request.url, request.body);
    } catch (err) {
      setError(toFailure(err).message);
      setBusy(false);
      return;
    }
    // Done: a note that could not be written only leaves it on the list (pressed again, the route says it was done).
    await settle('done').catch(() => undefined);
    onSettled(DONE[proposal.body.kind]);
  }

  async function dismiss() {
    if (!window.confirm('この確認待ちを取りやめますか？ 何も実行されません。')) return;
    setBusy(true);
    setError(null);
    try {
      await settle('dismissed');
      onSettled('取りやめました。何も実行していません。');
    } catch (err) {
      setError(toFailure(err).message);
      setBusy(false);
    }
  }

  return (
    <div data-testid="ai-proposal">
      <p>
        <strong>{PROPOSAL_KIND_LABELS[proposal.body.kind]}</strong>
        {proposal.body.kind === 'board_post' && <>：{proposal.body.notice.title}</>}
        <span className="hint">
          {' '}
          {proposal.clientName}・{fmtDate(proposal.createdAt)}
        </span>
      </p>
      {!open ? (
        <button
          type="button"
          onClick={() => {
            setOpen(true);
            onOpen();
          }}
          data-testid="ai-proposal-open"
        >
          内容を確かめる
        </button>
      ) : (
        <>
          <Body body={proposal.body} busy={busy} onPress={() => void press()} />
          {error && (
            <p className="status error" role="alert" data-testid="ai-proposal-error">
              {error}
            </p>
          )}
          <div className="actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => void dismiss()} data-testid="ai-proposal-dismiss">
              取りやめる
            </button>
            <button type="button" className="quiet" disabled={busy} onClick={() => setOpen(false)}>
              閉じる
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Whole, then the one press: only after the box is ticked, and what is ticked says what will happen. */
function Shown({ shown, busy, onPress }: { shown: ShownProposal; busy: boolean; onPress: () => void }) {
  const [sure, setSure] = useState(false);
  return (
    <>
      <div className="compose-preview">
        <dl>
          {shown.rows.map((r) => (
            <Fragment key={r.label}>
              <dt>{r.label}</dt>
              <dd>{r.strong ? <strong>{r.value}</strong> : r.value}</dd>
            </Fragment>
          ))}
        </dl>
        <div className="compose-preview-body mail-text">{shown.text}</div>
      </div>
      {shown.warnings.length > 0 && (
        <div className="status warning" role="status" data-testid="ai-proposal-warnings">
          <ul>
            {shown.warnings.map((w) => (
              <li key={w}>
                <strong>注意</strong> {w}
              </li>
            ))}
          </ul>
        </div>
      )}
      {shown.blocked ? (
        <p className="status warning" role="status" data-testid="ai-proposal-blocked">
          {shown.blocked}
        </p>
      ) : (
        <>
          <label className="confirm-check">
            <input type="checkbox" checked={sure} disabled={busy} onChange={(e) => setSure(e.target.checked)} data-testid="ai-proposal-sure" />
            {shown.says}
          </label>
          <div className="actions">
            <button type="button" disabled={!sure || busy} onClick={onPress} data-testid="ai-proposal-press">
              {busy ? '実行中…' : shown.press}
            </button>
          </div>
        </>
      )}
    </>
  );
}

interface BodyProps<T> {
  body: T;
  busy: boolean;
  onPress: () => void;
}

function Body({ body, busy, onPress }: BodyProps<McpProposalView['body']>) {
  switch (body.kind) {
    case 'board_post':
      return <Shown shown={shownNotice(body.notice)} busy={busy} onPress={onPress} />;
    case 'mail_approve':
    case 'mail_return':
      return <MailProposal body={body} busy={busy} onPress={onPress} />;
    case 'claim_approve':
    case 'claim_reject':
    case 'claim_unapprove':
    case 'claim_unpay':
      return <ClaimProposal body={body} busy={busy} onPress={onPress} />;
    case 'claims_pay':
      return <PaybackProposal body={body} busy={busy} onPress={onPress} />;
    case 'tx_update':
    case 'tx_void':
      return <TxProposal body={body} busy={busy} onPress={onPress} />;
    case 'month_close':
    case 'month_reopen':
      return <MonthProposal body={body} busy={busy} onPress={onPress} />;
    case 'invoice_create':
      return <NewInvoiceProposal body={body} busy={busy} onPress={onPress} />;
    case 'invoice_update':
    case 'invoice_void':
    case 'invoice_restore':
      return <InvoiceProposal body={body} busy={busy} onPress={onPress} />;
    case 'invoice_unreceive':
      return <UnreceiveProposal body={body} busy={busy} onPress={onPress} />;
    case 'line_invoice':
    case 'line_claims':
    case 'line_item':
    case 'line_planned':
    case 'line_deposit':
    case 'line_unlink':
      return <LineProposal body={body} busy={busy} onPress={onPress} />;
    case 'org_assignment':
      return <AssignmentProposal body={body} busy={busy} onPress={onPress} />;
    case 'feature_setting':
      return <SettingProposal body={body} busy={busy} onPress={onPress} />;
    case 'permission_change':
      return <PermissionProposal body={body} busy={busy} onPress={onPress} />;
  }
}

function ClaimProposal({ body, busy, onPress }: BodyProps<McpClaimProposal>) {
  const id = body.claimId;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [one, all] = await Promise.all([
        api<{ claim: ClaimView }>('GET', `/api/books/claims/${encodeURIComponent(id)}`, undefined, signal),
        api<ClaimsOverview & { accounts: AccountView[] } & ClaimsRulesExtra>('GET', '/api/books/claims', undefined, signal),
      ]);
      return { claim: one.claim, accounts: all.accounts, rules: all.rules };
    },
    [id],
  );
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="立替の申請" compact />
      {loader.data && <Shown shown={shownClaim(body, loader.data.claim, loader.data.accounts, loader.data.rules)} busy={busy} onPress={onPress} />}
      <p className="hint">
        <a href="#/books/claims-review">会計の画面で開く</a>（領収書の中身はこちらで確かめてください）
      </p>
    </>
  );
}

function PaybackProposal({ body, busy, onPress }: BodyProps<McpPaybackProposal>) {
  const load = useCallback((signal: AbortSignal) => api<ClaimsOverview & { moneyAccounts: AccountView[] | null } & Partial<ClaimsRefundExtra>>('GET', '/api/books/claims', undefined, signal), []);
  const loader = useLoader(load);
  const d = loader.data;
  return (
    <>
      <LoadStatus loader={loader} what="立替の申請" compact />
      {d && <Shown shown={shownPayback(body, d.approved ?? [], d.moneyAccounts ?? [], d.refunds ?? {}, tokyoDate())} busy={busy} onPress={onPress} />}
      <p className="hint">
        <a href="#/books/claims-review">会計の画面で開く</a>
      </p>
    </>
  );
}

function TxProposal({ body, busy, onPress }: BodyProps<McpTxProposal>) {
  const id = body.txId;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [detail, settings] = await Promise.all([api<TxDetailResponse>('GET', `/api/books/ledger/tx/${encodeURIComponent(id)}`, undefined, signal), api<{ accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal)]);
      return { detail, accounts: settings.accounts };
    },
    [id],
  );
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="取引" compact />
      {loader.data && <Shown shown={body.kind === 'tx_void' ? shownVoid(body, loader.data.detail) : shownChange(body, loader.data.detail, loader.data.accounts)} busy={busy} onPress={onPress} />}
    </>
  );
}

function MonthProposal({ body, busy, onPress }: BodyProps<McpMonthProposal>) {
  // A closed month is not one the close can go up to: a 解除 reads the view of itself.
  const query = body.kind === 'month_close' ? `?month=${encodeURIComponent(body.month)}` : '';
  const load = useCallback((signal: AbortSignal) => api<MonthCloseView>('GET', `/api/books/ledger/month-close${query}`, undefined, signal), [query]);
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="月の締め" compact />
      {loader.data && <Shown shown={body.kind === 'month_close' ? shownClose(body, loader.data) : shownReopen(body, loader.data)} busy={busy} onPress={onPress} />}
    </>
  );
}

const invoicesOf = async (orgId: string, signal: AbortSignal) =>
  ((await api<OrgPaymentStatus>('GET', `/api/payments/organizations/${encodeURIComponent(orgId)}`, undefined, signal)).detail?.invoices ?? []).filter((i) => i.state !== 'void');

const INVOICES_LINK = (
  <p className="hint">
    <a href="#/books/payments">請求管理の画面で開く</a>
  </p>
);

function NewInvoiceProposal({ body, busy, onPress }: BodyProps<McpNewInvoiceProposal>) {
  const orgId = body.invoice.orgId;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [one, live] = await Promise.all([api<OrgDetailResponse>('GET', `/api/organizations/${encodeURIComponent(orgId)}`, undefined, signal), invoicesOf(orgId, signal)]);
      return { org: one.org, live };
    },
    [orgId],
  );
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="請求先の団体" compact />
      {loader.data && <Shown shown={shownNewInvoice(body, loader.data.org, loader.data.live)} busy={busy} onPress={onPress} />}
      {INVOICES_LINK}
    </>
  );
}

function InvoiceProposal({ body, busy, onPress }: BodyProps<McpInvoiceProposal>) {
  const id = body.invoiceId;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const { invoice } = await api<InvoiceDetailResponse>('GET', `/api/payments/invoices/${encodeURIComponent(id)}`, undefined, signal);
      return { invoice, others: (await invoicesOf(invoice.orgId, signal)).filter((i) => i.id !== invoice.id) };
    },
    [id],
  );
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="請求" compact />
      {loader.data && <Shown shown={shownInvoice(body, loader.data.invoice, loader.data.others)} busy={busy} onPress={onPress} />}
      {INVOICES_LINK}
    </>
  );
}

function UnreceiveProposal({ body, busy, onPress }: BodyProps<McpUnreceiveProposal>) {
  const { invoiceId, depositId } = body;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [detail, booked] = await Promise.all([
        api<InvoiceDetailResponse>('GET', `/api/payments/invoices/${encodeURIComponent(invoiceId)}`, undefined, signal),
        api<InvoiceBookedResponse>('GET', `/api/books/ledger/invoices/${encodeURIComponent(invoiceId)}/booked`, undefined, signal),
      ]);
      return { invoice: detail.invoice, deposit: detail.allocations.find((a) => a.transactionId === depositId) ?? null, txs: booked.deposits.find((d) => d.depositId === depositId)?.txs ?? [] };
    },
    [invoiceId, depositId],
  );
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="請求" compact />
      {loader.data && <Shown shown={shownUnreceive(body, loader.data.invoice, loader.data.deposit, loader.data.txs)} busy={busy} onPress={onPress} />}
      {INVOICES_LINK}
    </>
  );
}

const LINES = '/api/books/ledger/statements';

function LineProposal({ body, busy, onPress }: BodyProps<McpLineProposal>) {
  const load = useCallback(
    async (signal: AbortSignal): Promise<LineFacts> => {
      const get = <T,>(url: string) => api<T>('GET', url, undefined, signal);
      const { accountId, lineId, date } = body.line;
      const [lines, settings] = await Promise.all([get<StatementLinesResponse>(`${LINES}/lines?accountId=${accountId}&state=all&from=${date}&to=${date}`), get<{ accounts: AccountView[] }>('/api/books/settings')]);
      const facts: LineFacts = { line: lines.lines.find((l) => l.id === lineId) ?? null, accounts: settings.accounts, candidates: [] };
      if (body.kind === 'line_invoice') return { ...facts, invoice: (await get<InvoiceDetailResponse>(`/api/payments/invoices/${body.invoiceId}`)).invoice };
      if (body.kind === 'line_claims') {
        const all = await get<ClaimsOverview & Partial<ClaimsRefundExtra>>('/api/books/claims');
        return { ...facts, approved: all.approved ?? [], refunds: all.refunds ?? {} };
      }
      if (body.kind === 'line_unlink') return { ...facts, txs: await Promise.all((facts.line?.booked?.txs ?? []).map((t) => get<TxDetailResponse>(`/api/books/ledger/tx/${t.id}`))) };
      return { ...facts, candidates: (await get<StatementCandidatesResponse>(`${LINES}/candidates?accountId=${accountId}&lineId=${lineId}`)).lines.find((l) => l.lineId === lineId)?.candidates ?? [] };
    },
    [body],
  );
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="銀行明細の行" compact />
      {loader.data && <Shown shown={shownLine(body, loader.data)} busy={busy} onPress={onPress} />}
      <p className="hint">
        <a href="#/books/statements">銀行明細の画面で開く</a>
      </p>
    </>
  );
}

function AssignmentProposal({ body, busy, onPress }: BodyProps<McpAssignmentProposal>) {
  const load = useCallback((signal: AbortSignal) => api<AssignmentsResponse>('GET', '/api/assignments', undefined, signal), []);
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="部署の割り振り" compact />
      {loader.data && <Shown shown={shownAssignment(body, loader.data)} busy={busy} onPress={onPress} />}
    </>
  );
}

function SettingProposal({ body, busy, onPress }: BodyProps<McpSettingProposal>) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      const url = '/api/feature-settings';
      const now = await api<FeatureSettingsResponse>('GET', url, undefined, signal);
      const c = body.change;
      // What it would remove or hide, when the server can say; the change itself is judged without it.
      if (c.item === 'minutesAudioRetentionDays' && now.minutes) {
        const days = c.value ?? now.minutes.retention.file;
        const preview = await api<MinutesRetentionPreview>('GET', `${url}/minutes-retention/preview?days=${days}`, undefined, signal).catch(() => null);
        return { now, more: preview ? { deleted: preview.deleted } : {} };
      }
      if (c.item === 'restrictedSenderDomains') return { now, more: { sender: await api<RestrictedSenderPreview>('GET', `${url}/restricted-senders/preview?domain=${encodeURIComponent(c.domain)}`, undefined, signal) } };
      return { now, more: {} };
    },
    [body],
  );
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="機能の設定" compact />
      {loader.data && <Shown shown={shownSetting(body, loader.data.now, loader.data.more)} busy={busy} onPress={onPress} />}
    </>
  );
}

function permissionMeaning(c: McpPermissionChange): string {
  if (c.part === 'items') return RENTAL_ROLE_TEXT[rentalLevelOf(c.permissions)] ?? '';
  return (c.part === 'books' ? ACCOUNTING_TERM_TEXT[c.permission] : (c.part === 'line' ? LINE_TERM_TEXT : MAIL_TERM_TEXT)[c.permission]) ?? '';
}

function PermissionProposal({ body, busy, onPress }: BodyProps<McpPermissionProposal>) {
  const { part } = body.change;
  const load = useCallback(
    async (signal: AbortSignal): Promise<AccessNow> => {
      const get = <T,>(url: string) => api<T>('GET', url, undefined, signal);
      if (part === 'books') return { part, access: await get<AccountingAccessResponse>('/api/payments/admin/access') };
      if (part === 'items') return { part, access: await get<RentalAccessResponse>('/api/rental/admin/access') };
      return { part, access: await get<MailAccessResponse>(`/api/${part}/admin/access`) };
    },
    [part],
  );
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="権限" compact />
      {loader.data && <Shown shown={shownPermission(body, loader.data, permissionMeaning(body.change))} busy={busy} onPress={onPress} />}
    </>
  );
}

function MailProposal({ body, busy, onPress }: BodyProps<McpMailProposal>) {
  const id = body.approvalId;
  const load = useCallback((signal: AbortSignal) => api<MailApprovalDetail>('GET', `/api/mail/approvals/${encodeURIComponent(id)}`, undefined, signal), [id]);
  const loader = useLoader(load);
  return (
    <>
      <LoadStatus loader={loader} what="メール" compact />
      {loader.data && <Shown shown={shownMail(body, loader.data)} busy={busy} onPress={onPress} />}
      <p className="hint">
        <a href={`#/all?approval=${encodeURIComponent(id)}`}>メールの画面で開く</a>（本文の修正や、添付の確認はこちら）
      </p>
    </>
  );
}
