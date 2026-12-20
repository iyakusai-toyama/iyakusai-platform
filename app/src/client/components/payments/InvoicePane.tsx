import { useEffect, useRef, useState } from 'react';
import { INVOICE_BANK_MISSING, type InvoiceIssuer } from '../../../shared/books-invoice-print';
import type { InvoiceBookedResponse, InvoiceBookedTx, InvoiceConfirmBookResponse, InvoiceUnconfirmResponse } from '../../../shared/books-invoices';
import type { StatementLegacyDepositsResponse } from '../../../shared/books-statements';
import { CANDIDATE_MIN_SCORE, yen, type ConfirmResponse, type DepositCandidate, type InvoiceDetailResponse } from '../../../shared/payments';
import { api, fmtDate } from '../../api';
import { failureOf, InvoiceBadges, ORG_AFTER_CHANGE, remainingOf } from './common';
import { InvoiceConfirmBook, type ConfirmBookRequest, type ConfirmOnlyRequest } from './InvoiceConfirmBook';
import { InvoiceForm } from './InvoiceForm';
import { InvoicePrintScreen } from './InvoicePrint';
import { InvoiceSettleIntegrated, type IntegratedBooksOptions } from './InvoiceSettleIntegrated';

// 記帳テストの指摘 (2026-12-20):
// - K4: in the 会計 tab on the single-entry book, 確定を解除 of a deposit the books have a transaction of (its 収入, and
//   a 支払手数料 booked with it) asks whether to withdraw them too — yes by default — and says the bank line goes back
//   to 未処理 (books/ledger-screens/invoice-cash-routes.ts). Before, the 収入 stayed counted for the invoice.
// - K5: while 銀行明細 is on, the deposits are chosen on the bank's lines (InvoiceSettleIntegrated), and 入金確認's own
//   list is limited to its deposits no statement line has (imported before the statements): they were nowhere.
// - N11: while the books keep the difference as 支払手数料, 「不足の承認を取り消す」 is replaced by what to do instead.
// - C-1: on the single-entry book the chosen deposits are confirmed and booked in one press (InvoiceConfirmBook:
//   請求の扱い, 口座・科目, 支払手数料 asked in the same place; before, 確定 → 不足を認める → 未記帳の入金 on another screen).
//   ［記帳せずに確定］stays for a payment booked elsewhere. ［請求書を印刷］opens the invoice as a sheet to print or
//   save as PDF (InvoicePrint.tsx); it says when 振込先 is not set (会計設定 › 請求書の発行者と振込先).

// One invoice: what was asked and what came in, the deposits that may be its payment (best first, chosen with a tap
// on the whole row), and 確定 at the foot of the list (it stays in view while choosing). A shortfall is closed only
// when someone accepts it with a reason (also when no deposit is left to choose); a confirmation is taken off with
// 確定を外す (recorded). The version sent with each write stops a second click from an older screen: the latest is
// loaded, and the screen says which of the chosen deposits could no longer be kept.
// The answer of 確定 shows next to the button (the foot of the list stays in view on a phone); the others show at the
// top of the invoice, which is scrolled into view.

type Message = { text: string; tone: 'ok' | 'warning' | 'error'; near: 'sum' | 'top' };

/** 確定して帳簿に記帳する confirmed the invoice and could not book (409, details.confirmed): said as it is, then read again. */
class ConfirmedNotBooked extends Error {}

/** What 確定して帳簿に記帳する wrote, in words (the invoice, then each 収入 and 支払手数料 with its number). */
function bookedWords(r: InvoiceConfirmBookResponse): string {
  const txs = r.booked.map((b) => (b.fee ? `収入 ${b.income.number}（${yen(b.income.amountYen)}）と支払手数料 ${b.fee.number}（${yen(b.fee.amountYen)}）` : `収入 ${b.income.number}（${yen(b.income.amountYen)}）`)).join('・');
  const head = r.state === 'paid' ? `請求 ${r.invoiceNumber} を入金済みにし、` : `請求 ${r.invoiceNumber} の入金を確定し（残り ${yen(r.remainingYen)}）、`;
  return `${head}帳簿に${txs}を登録しました。${r.feeNote ?? ''}`;
}

const ORG_RESULT: Record<ConfirmResponse['org'], string> = {
  advanced: '団体の状態を「入金済み」にしました。',
  reverted: '団体の状態を元に戻しました。',
  unchanged: '',
  failed: '団体の状態は変えられませんでした。団体の画面で状態を確認してください。',
};

export function InvoicePane({
  id,
  canConfirm,
  onChanged,
  onOpenDeposit,
  integratedBooks,
}: {
  id: string;
  canConfirm: boolean;
  onChanged: () => void;
  onOpenDeposit: (id: string) => void;
  integratedBooks?: IntegratedBooksOptions;
}) {
  const [detail, setDetail] = useState<InvoiceDetailResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [acceptShort, setAcceptShort] = useState(false);
  const [shortNote, setShortNote] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [editing, setEditing] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [voidNote, setVoidNote] = useState('');
  /** K4: the deposit whose 確定を解除 is being asked about, whether to withdraw its transactions, and the reason. */
  const [undoing, setUndoing] = useState<string | null>(null);
  const [voidBooked, setVoidBooked] = useState(true);
  const [undoReason, setUndoReason] = useState('');
  /** K4: what the books made from each deposit on the invoice (the single-entry book only). */
  const [booked, setBooked] = useState<Map<string, InvoiceBookedTx[]>>(new Map());
  /** Read: 確定を解除 waits for it (it asks only when the books have a transaction of the deposit). */
  const [bookedRead, setBookedRead] = useState(false);
  /** K5: 入金確認's deposits no statement line has (銀行明細 on). null: not read. */
  const [legacy, setLegacy] = useState<Set<string> | null>(null);
  /** C-1: the print screen of the invoice is open. */
  const [printing, setPrinting] = useState(false);
  /** C-1: whether 請求書の発行者と振込先 has 振込先 (null: not read, e.g. no 会計を見る: nothing is said). */
  const [bankSet, setBankSet] = useState<boolean | null>(null);
  const topMessage = useRef<HTMLParagraphElement>(null);
  const withBooks = integratedBooks?.canConfirmBooks === true;
  const statementsOn = integratedBooks?.statementsOn === true;

  useEffect(() => {
    const controller = new AbortController();
    api<InvoiceDetailResponse>('GET', `/api/payments/invoices/${encodeURIComponent(id)}`, undefined, controller.signal)
      .then((d) => {
        setDetail(d);
        setLoadError(null);
        // A deposit chosen before a reload stays chosen only while it can still be chosen.
        setPicked((prev) => new Set([...prev].filter((p) => d.candidates.some((c) => c.deposit.id === p))));
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setLoadError(failureOf(err).message);
      });
    if (withBooks) {
      api<InvoiceBookedResponse>('GET', `/api/books/ledger/invoices/${encodeURIComponent(id)}/booked`, undefined, controller.signal)
        .then((r) => setBooked(new Map(r.deposits.map((x) => [x.depositId, x.txs]))))
        .catch(() => setBooked(new Map()))
        .finally(() => {
          if (!controller.signal.aborted) setBookedRead(true);
        });
    }
    if (statementsOn) {
      api<StatementLegacyDepositsResponse>('GET', '/api/books/ledger/statements/legacy-deposits', undefined, controller.signal)
        .then((r) => setLegacy(new Set(r.depositIds)))
        .catch(() => setLegacy(new Set()));
    }
    return () => controller.abort();
  }, [id, reloadKey, withBooks, statementsOn]);

  // Read again when the print screen is closed (振込先 may have been set in another tab meanwhile).
  useEffect(() => {
    if (printing) return;
    const controller = new AbortController();
    api<{ issuer: InvoiceIssuer }>('GET', '/api/books/invoice-issuer', undefined, controller.signal)
      .then((r) => setBankSet(r.issuer.bank !== ''))
      .catch(() => setBankSet(null));
    return () => controller.abort();
  }, [printing]);

  // A message at the top of the invoice may be above the screen (a phone, after scrolling the list of deposits).
  useEffect(() => {
    topMessage.current?.scrollIntoView?.({ block: 'nearest' });
  }, [message]);

  if (loadError && !detail) {
    return (
      <div className="status error" role="alert">
        請求を読めませんでした（{loadError}）。
        <button type="button" className="secondary" onClick={() => setReloadKey((n) => n + 1)}>
          再読み込み
        </button>
      </div>
    );
  }
  if (!detail) {
    return (
      <p className="status loading" role="status">
        読み込み中…
      </p>
    );
  }

  const inv = detail.invoice;
  if (editing) {
    return (
      <InvoiceForm
        mode={{ kind: 'edit', invoice: inv, issuedOnHints: detail.issuedOnHints }}
        onSaved={(saved) => {
          setDetail(saved);
          setEditing(false);
          setMessage({ text: `請求を保存しました。${ORG_AFTER_CHANGE[saved.org ?? 'unchanged']}`, tone: saved.org === 'failed' ? 'warning' : 'ok', near: 'top' });
          onChanged();
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }

  if (printing) return <InvoicePrintScreen invoiceId={inv.id} onClose={() => setPrinting(false)} />;

  const open = inv.state === 'open' || inv.state === 'partial';
  // K5: with 銀行明細 on, only 入金確認's deposits no statement line has (the others are chosen on the bank's lines).
  const candidates = statementsOn ? detail.candidates.filter((c) => legacy?.has(c.deposit.id) === true) : detail.candidates;
  const good = candidates.filter((c) => c.score >= CANDIDATE_MIN_SCORE);
  const rest = candidates.filter((c) => c.score < CANDIDATE_MIN_SCORE);
  const pickedSum = candidates.filter((c) => picked.has(c.deposit.id)).reduce((sum, c) => sum + c.deposit.amountYen, 0);
  const after = inv.paidYen + pickedSum;
  const diff = after - inv.amountYen;
  const canAcceptShort = diff < 0 && after > 0;
  const shortOn = acceptShort && canAcceptShort;
  const ready = open && (picked.size > 0 || shortOn) && (!shortOn || shortNote.trim().length > 0);
  // 確定 is offered while there is a deposit to choose, and for a part payment also without one (to accept the rest).
  const sumShown = open && canConfirm && (candidates.length > 0 || (inv.state === 'partial' && !statementsOn));
  // K5: the section of 入金確認's deposits, shown with 銀行明細 on only when there is one to choose.
  const legacyShown = statementsOn && good.length > 0;
  const messageAtSum = message !== null && message.near === 'sum' && sumShown;
  /** N11: the 支払手数料 the books booked from this invoice's deposits (a 支出 of a deposit is its fee taken off). */
  const heldFees = [...booked.values()].flat().filter((t) => t.kind === 'expense');

  /** After a conflict: the latest invoice, and the chosen deposits that can still be chosen (said when some could not). */
  const reloadAfterConflict = async (): Promise<string> => {
    try {
      const latest = await api<InvoiceDetailResponse>('GET', `/api/payments/invoices/${encodeURIComponent(inv.id)}`);
      const usable = new Set(latest.candidates.map((c) => c.deposit.id));
      const kept = [...picked].filter((p) => usable.has(p));
      const dropped = picked.size - kept.length;
      setDetail(latest);
      setPicked(new Set(kept));
      if (dropped > 0) return `最新の内容を読み込みました。選んでいた入金のうち ${dropped} 件の選択を解除しました`;
      return picked.size > 0 ? '最新の内容を読み込みました。選んだ入金はそのままです' : '最新の内容を読み込みました';
    } catch {
      setReloadKey((n) => n + 1);
      return '再読み込み中';
    }
  };

  /** Writes and shows the answer; a conflict loads the latest version. */
  const write = async (near: Message['near'], run: () => Promise<{ detail: InvoiceDetailResponse; message: Omit<Message, 'near'> }>) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const next = await run();
      setDetail(next.detail);
      setMessage({ ...next.message, near });
      onChanged();
    } catch (err) {
      if (err instanceof ConfirmedNotBooked) {
        // The invoice changed (confirmed): the latest is read, and the chosen deposits are on it now.
        setPicked(new Set());
        setReloadKey((n) => n + 1);
        onChanged();
        setMessage({ text: err.message, tone: 'warning', near });
        return;
      }
      const f = failureOf(err);
      const reloaded = f.conflict ? `（${await reloadAfterConflict()}）` : '';
      setMessage({ text: `${f.message}${reloaded}`, tone: 'error', near });
    } finally {
      setBusy(false);
    }
  };

  /** 入金確認's own 確定 (no books): the old way, and ［記帳せずに確定］ beside 確定して帳簿に記帳する. */
  const confirmOnly = (r: ConfirmOnlyRequest) =>
    write('sum', async () => {
      const res = await api<ConfirmResponse>('POST', `/api/payments/invoices/${encodeURIComponent(inv.id)}/confirm`, {
        expectedVersion: inv.version,
        depositIds: r.depositIds,
        ...(r.acceptShort ? { acceptShort: r.acceptShort } : {}),
      });
      setPicked(new Set());
      setAcceptShort(false);
      setShortNote('');
      const paid = res.invoice.invoice.state === 'paid';
      // On the single-entry book a deposit confirmed so is not in the books (the next step said).
      const next = withBooks && r.depositIds.length > 0 ? '帳簿には記帳していません。「未記帳の入金（移行回収）」で、記帳するか「別に記帳済み」の印を付けます。' : '';
      const text = `${paid ? '入金済みにしました。' : `入金を確定しました（残り ${yen(remainingOf(res.invoice.invoice))}）。`}${ORG_RESULT[res.org]}${next}`;
      return { detail: res.invoice, message: { text, tone: res.org === 'failed' ? 'warning' : 'ok' } };
    });
  const confirm = () => confirmOnly({ depositIds: [...picked], ...(shortOn ? { acceptShort: { note: shortNote.trim() } } : {}) });

  /** C-1: 確定して帳簿に記帳する — 入金確認's 確定, then the books, in one press (books/ledger-screens/invoice-book-routes.ts). */
  const confirmBook = (r: ConfirmBookRequest) =>
    write('sum', async () => {
      let res: InvoiceConfirmBookResponse;
      try {
        res = await api<InvoiceConfirmBookResponse>('POST', '/api/books/ledger/invoices/confirm-and-book', { invoiceId: inv.id, expectedVersion: inv.version, ...r });
      } catch (err) {
        const f = failureOf(err);
        if (f.details?.confirmed === true) throw new ConfirmedNotBooked(f.message);
        throw err;
      }
      setPicked(new Set());
      const latest = await api<InvoiceDetailResponse>('GET', `/api/payments/invoices/${encodeURIComponent(inv.id)}`);
      // What the books made (帳簿 T-… on the deposits) is read again too.
      setReloadKey((n) => n + 1);
      return { detail: latest, message: { text: `${bookedWords(res)}${ORG_RESULT[res.org]}`, tone: res.org === 'failed' ? 'warning' : 'ok' } };
    });

  const unconfirm = (depositIds: string[]) =>
    write('top', async () => {
      const res = await api<ConfirmResponse>('POST', `/api/payments/invoices/${encodeURIComponent(inv.id)}/unconfirm`, { expectedVersion: inv.version, depositIds });
      const text = `${depositIds.length > 0 ? '入金の確定を解除しました。' : '不足の承認を取り消しました。'}${ORG_RESULT[res.org]}`;
      return { detail: res.invoice, message: { text, tone: res.org === 'failed' ? 'warning' : 'ok' } };
    });

  /** K4: 確定を解除 with the books — the transactions withdrawn too unless the person unchecked it. */
  const unconfirmWithBooks = (depositId: string, txs: InvoiceBookedTx[]) =>
    write('top', async () => {
      const withdraw = voidBooked && txs.length > 0 && !txs.some((t) => t.closed);
      let res: InvoiceUnconfirmResponse;
      try {
        res = await api<InvoiceUnconfirmResponse>('POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: inv.id, expectedVersion: inv.version, depositIds: [depositId], voidBooked: withdraw, reason: undoReason.trim() });
      } catch (err) {
        // What the books made is read again too (the take-back may have been written before the books refused).
        setReloadKey((n) => n + 1);
        throw err;
      }
      setUndoing(null);
      setUndoReason('');
      const latest = await api<InvoiceDetailResponse>('GET', `/api/payments/invoices/${encodeURIComponent(inv.id)}`);
      setReloadKey((n) => n + 1);
      const books =
        res.voided.length > 0
          ? `帳簿の ${res.voided.join('・')} を取り消しました。${res.linesReopened > 0 ? `銀行明細の行 ${res.linesReopened} 件を未処理に戻しました（銀行明細で、もう一度帳簿の記録と結び付けられます）。` : ''}`
          : txs.length > 0
            ? `帳簿の ${txs.map((t) => t.number).join('・')} はそのまま残しています（「未記帳の入金（移行回収）」に「帳簿に残っています」と出ます）。`
            : '';
      return { detail: latest, message: { text: `入金の確定を解除しました。${books}${ORG_RESULT[res.org]}`, tone: res.org === 'failed' ? 'warning' : 'ok' } };
    });

  const setVoid = (on: boolean) =>
    write('top', async () => {
      const detail = on
        ? await api<InvoiceDetailResponse>('POST', `/api/payments/invoices/${encodeURIComponent(inv.id)}/void`, { expectedVersion: inv.version, note: voidNote.trim() })
        : await api<InvoiceDetailResponse>('POST', `/api/payments/invoices/${encodeURIComponent(inv.id)}/restore`, { expectedVersion: inv.version });
      setVoiding(false);
      setVoidNote('');
      const text = `${on ? '請求を取り消しました。' : '請求の取り消しを戻しました。'}${ORG_AFTER_CHANGE[detail.org ?? 'unchanged']}`;
      return { detail, message: { text, tone: detail.org === 'failed' ? 'warning' : 'ok' } };
    });

  const toggle = (depositId: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(depositId);
      else next.delete(depositId);
      return next;
    });

  const statusLine = (m: Message) => (
    <p className={`status ${m.tone}`} role={m.tone === 'error' ? 'alert' : 'status'}>
      {m.text}
    </p>
  );

  const pickRow = (c: DepositCandidate) => (
    <li key={c.deposit.id} className="pay-pick">
      <label>
        <input type="checkbox" checked={picked.has(c.deposit.id)} disabled={busy} onChange={(e) => toggle(c.deposit.id, e.target.checked)} aria-label={`${c.deposit.bookedOn} ${yen(c.deposit.amountYen)} ${c.deposit.description} を選ぶ`} />
        <span className="pay-pick-main">
          <span className="pay-row-top">
            <span className="pay-desc">{c.deposit.description}</span>
            <span className="pay-amount">{yen(c.deposit.amountYen)}</span>
          </span>
          <span className="row-meta">
            <span>{c.deposit.bookedOn}</span>
          </span>
          {c.reasons.length > 0 && (
            <span className="pay-reasons">
              {c.reasons.map((r) => (
                <span key={r}>{r}</span>
              ))}
            </span>
          )}
        </span>
      </label>
    </li>
  );

  return (
    <div className="pay-invoice" data-testid="accounting-invoice">
      <div className="pane-head">
        <div className="pane-title">
          <h2>{inv.orgName}</h2>
          <span className="pane-sub">請求 {inv.number}</span>
        </div>
        <span className="row-meta">
          <InvoiceBadges invoice={inv} />
        </span>
      </div>
      {message && !messageAtSum && (
        <p ref={topMessage} className={`status ${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {!inv.orgExists && <p className="status warning">この請求の団体は台帳から削除されています。</p>}

      <dl className="pay-facts">
        <dt>請求額</dt>
        <dd className="pay-amount">{yen(inv.amountYen)}</dd>
        <dt>入金額</dt>
        <dd className="pay-amount">
          {yen(inv.paidYen)}
          {inv.state === 'partial' && `（残り ${yen(remainingOf(inv))}）`}
          {inv.differenceYen > 0 && `（過払い ${yen(inv.differenceYen)}）`}
        </dd>
        {inv.shortAccepted && (
          <>
            <dt>不足を認めた理由</dt>
            <dd>
              {yen(-inv.differenceYen)}：{inv.shortNote}
            </dd>
          </>
        )}
        <dt>請求日</dt>
        <dd>{inv.issuedOn ?? '—'}</dd>
        <dt>支払の期限</dt>
        <dd>{inv.dueOn ?? '—'}</dd>
        <dt>振込名義</dt>
        <dd>{inv.payerKana || '—'}</dd>
        {inv.memo && (
          <>
            <dt>メモ</dt>
            <dd style={{ whiteSpace: 'pre-wrap' }}>{inv.memo}</dd>
          </>
        )}
        {inv.state === 'void' && (
          <>
            <dt>取り消した理由</dt>
            <dd>{inv.voidNote || '—'}</dd>
          </>
        )}
        <dt>更新</dt>
        <dd>
          {fmtDate(inv.updatedAt)} · {inv.updatedByName}
        </dd>
      </dl>
      {inv.state !== 'void' && (
        <div className="pay-print-row">
          <button type="button" className="secondary" onClick={() => setPrinting(true)} data-testid="accounting-invoice-print">
            請求書を印刷
          </button>
          {bankSet === false && (
            <span className="hint" data-testid="accounting-invoice-bank-missing">
              {INVOICE_BANK_MISSING}
            </span>
          )}
        </div>
      )}

      {detail.allocations.length > 0 && (
        <section className="pay-section" aria-labelledby="pay-allocations-title">
          <h3 id="pay-allocations-title">この請求に充てた入金</h3>
          <ul className="pay-picks">
            {detail.allocations.map((a) => {
              const txs = booked.get(a.transactionId) ?? [];
              const closedTxs = txs.filter((t) => t.closed);
              return (
                <li key={a.transactionId} className="pay-pick-row">
                  <span className="pay-pick-main">
                    <span className="pay-row-top">
                      <button type="button" className="link-button pay-link pay-desc" onClick={() => onOpenDeposit(a.transactionId)}>
                        {a.description || '（摘要なし）'}
                      </button>
                      <span className="pay-amount">{yen(a.amountYen)}</span>
                    </span>
                    <span className="hint">
                      {a.bookedOn} · 確定 {fmtDate(a.confirmedAt)} {a.confirmedByName}
                      {txs.length > 0 && ` · 帳簿 ${txs.map((t) => t.number).join('・')}`}
                    </span>
                  </span>
                  {canConfirm && undoing !== a.transactionId && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy || (withBooks && !bookedRead)}
                      aria-label={`${a.bookedOn} ${yen(a.amountYen)} の確定を解除`}
                      onClick={() => {
                        // With the books: asked first (K4). Without a transaction of it there is nothing to ask.
                        if (withBooks && txs.length > 0) {
                          setUndoing(a.transactionId);
                          setVoidBooked(closedTxs.length === 0);
                          setUndoReason('');
                        } else void unconfirm([a.transactionId]);
                      }}
                      data-testid="accounting-unconfirm"
                    >
                      {withBooks && txs.length > 0 ? '確定を解除…' : '確定を解除'}
                    </button>
                  )}
                  {canConfirm && undoing === a.transactionId && (
                    <div className="pay-row-extra status warning" role="group" aria-label={`${a.bookedOn} ${yen(a.amountYen)} の確定を解除`} data-testid="accounting-unconfirm-ask">
                      <p className="pay-unconfirm-what">{`この入金は、帳簿に ${txs.map((t) => `${t.number}（${t.kind === 'income' ? '収入' : '支払手数料'} ${yen(t.amountYen)}・${t.date}）`).join('・')} として記帳済みです。`}</p>
                      <label className="pay-check-line">
                        <input type="checkbox" checked={voidBooked && closedTxs.length === 0} disabled={busy || closedTxs.length > 0} onChange={(e) => setVoidBooked(e.target.checked)} data-testid="accounting-unconfirm-void" />
                        帳簿の取引も取り消す
                        <span className="hint">
                          {closedTxs.length > 0
                            ? `${closedTxs.map((t) => t.number).join('・')} は締めた期間の取引なので取り消せません。確定だけを解除します。`
                            : voidBooked
                              ? `取り消すと、請求の入金としても帳簿のお金としても数えなくなります。${txs.some((t) => t.onLine) ? '結び付けていた銀行明細の行は未処理に戻ります（銀行明細で、もう一度帳簿の記録と結び付けられます）。' : ''}`
                              : '取り消さないと、帳簿にはこのお金が残ります（「未記帳の入金（移行回収）」に「帳簿に残っています」と出ます）。'}
                        </span>
                      </label>
                      {voidBooked && closedTxs.length === 0 && (
                        <label>
                          取り消す理由（記録に残ります。空なら「請求 {inv.number} の入金の確定を解除したため」）
                          <input type="text" value={undoReason} maxLength={200} onChange={(e) => setUndoReason(e.target.value)} data-testid="accounting-unconfirm-reason" />
                        </label>
                      )}
                      <span className="actions">
                        <button type="button" className="danger" disabled={busy} onClick={() => void unconfirmWithBooks(a.transactionId, txs)} data-testid="accounting-unconfirm-run">
                          {busy ? '解除中…' : voidBooked && closedTxs.length === 0 ? '確定を解除して取引も取り消す' : '確定だけを解除する'}
                        </button>
                        <button type="button" className="secondary" disabled={busy} onClick={() => setUndoing(null)}>
                          戻る
                        </button>
                      </span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {canConfirm && inv.shortAccepted && heldFees.length > 0 && (
            // N11: the books keep the difference as 支払手数料: taking the acceptance back alone would leave the invoice
            // asking for it (the server refuses it too: payments/routes.ts feeHeld).
            <p className="hint" data-testid="accounting-short-fee-held">
              {`この請求の差額は、帳簿に支払手数料（${heldFees.map((t) => t.number).join('・')}）として記帳しています。不足の承認だけを取り消すと、請求と帳簿が食い違います。先に［確定を解除…］で入金の確定と取引を取り消してください。`}
            </p>
          )}
          {canConfirm && inv.shortAccepted && heldFees.length === 0 && (
            <div className="actions">
              <button type="button" className="secondary" disabled={busy || (withBooks && !bookedRead)} onClick={() => void unconfirm([])} data-testid="accounting-short-unconfirm">
                不足の承認を取り消す
              </button>
            </div>
          )}
        </section>
      )}

      {open && canConfirm && integratedBooks?.canConfirmBooks && (
        <InvoiceSettleIntegrated
          invoiceId={inv.id}
          invoiceVersion={inv.version}
          invoiceNumber={inv.number}
          remainingYen={Math.max(0, inv.amountYen - inv.paidYen)}
          orgName={inv.orgName}
          statementsOn={integratedBooks.statementsOn}
          onDone={(text) => {
            setReloadKey((n) => n + 1);
            onChanged();
            setMessage({ text, tone: 'ok', near: 'top' });
          }}
        />
      )}

      {open && canConfirm && (!statementsOn || legacyShown) && (
        <section className="pay-section" aria-labelledby="pay-candidates-title" data-testid={statementsOn ? 'accounting-legacy-candidates' : undefined}>
          <h3 id="pay-candidates-title">{statementsOn ? '移行前の請求に充てていない入金から選ぶ' : 'この請求の入金を選ぶ'}</h3>
          {statementsOn && (
            <p className="hint">
              {withBooks
                ? '銀行明細を使い始める前に「入金確認」で取り込んだ入金（銀行明細には無い入金）のうち、この請求に近いものです。選んで［確定して帳簿に記帳する］を押すと、確定と帳簿への記帳を一度に済ませます。'
                : '銀行明細を使い始める前に「入金確認」で取り込んだ入金（銀行明細には無い入金）のうち、この請求に近いものです。確定すると、帳簿には「未記帳の入金（移行回収）」で記帳します。'}
            </p>
          )}
          {candidates.length === 0 ? (
            <p className="hint">請求に充てていない入金がありません。</p>
          ) : (
            <>
              {!statementsOn && detail.candidatesTotal > detail.candidates.length && (
                <p className="hint">
                  請求に充てていない入金 {detail.candidatesTotal} 件のうち、近い順に {detail.candidates.length} 件を表示しています。
                </p>
              )}
              {good.length > 0 ? (
                <ul className="pay-picks" aria-label="入金の候補">
                  {good.map(pickRow)}
                </ul>
              ) : (
                <p className="hint">金額や振込名義が近い入金はありません。</p>
              )}
              {rest.length > 0 &&
                (showAll || good.length === 0 ? (
                  <>
                    <p className="hint">そのほかの、請求に充てていない入金（{rest.length} 件）</p>
                    <ul className="pay-picks" aria-label="そのほかの入金">
                      {rest.map(pickRow)}
                    </ul>
                  </>
                ) : (
                  <button type="button" className="secondary" onClick={() => setShowAll(true)}>
                    ほかの入金も表示する（{rest.length} 件）
                  </button>
                ))}
            </>
          )}
          {sumShown && withBooks && (
            <InvoiceConfirmBook
              key={inv.version}
              invoice={inv}
              allocationsCount={detail.allocations.length}
              picked={candidates.filter((c) => picked.has(c.deposit.id))}
              hasCandidates={candidates.length > 0}
              busy={busy}
              message={messageAtSum ? statusLine(message) : null}
              onBook={(r) => void confirmBook(r)}
              onConfirmOnly={(r) => void confirmOnly(r)}
            />
          )}
          {sumShown && !withBooks && (
            <div className="pay-sum" role="region" aria-label="確定">
              <p>
                {candidates.length > 0 && (
                  <>
                    選んだ入金 <strong className="pay-amount">{yen(pickedSum)}</strong>（{picked.size} 件）→{' '}
                  </>
                )}
                入金の合計 {yen(after)}／請求 {yen(inv.amountYen)}
                {(picked.size > 0 || inv.paidYen > 0) && (diff === 0 ? '：ちょうど' : diff > 0 ? `：過払い ${yen(diff)}` : `：不足 ${yen(-diff)}`)}
              </p>
              {canAcceptShort && (
                <>
                  <label className="checkbox">
                    <input type="checkbox" checked={acceptShort} disabled={busy} onChange={(e) => setAcceptShort(e.target.checked)} />
                    不足 {yen(-diff)} を認めて入金済みにする
                  </label>
                  {acceptShort && (
                    <label>
                      理由（振込手数料を引かれた、など）
                      <input type="text" value={shortNote} maxLength={200} onChange={(e) => setShortNote(e.target.value)} />
                    </label>
                  )}
                </>
              )}
              {messageAtSum && statusLine(message)}
              <div className="actions">
                <button type="button" disabled={!ready || busy} onClick={() => void confirm()} data-testid="accounting-confirm">
                  {busy ? '確定中…' : shortOn ? '不足を認めて入金済みにする' : '選んだ入金で確定'}
                </button>
              </div>
              {!ready && !busy && (
                <p className="hint">
                  {shortOn && !shortNote.trim()
                    ? '不足を認める理由を書いてください。'
                    : picked.size === 0 && !shortOn
                      ? candidates.length > 0
                        ? '入金を選ぶと確定できます。'
                        : '不足を認めるときは、上の印を付けて理由を書いてください。'
                      : ''}
                </p>
              )}
            </div>
          )}
        </section>
      )}
      {open && !canConfirm && <p className="hint">入金を確定するのは「請求と入金の確定」の権限がある人です。</p>}

      <details className="history pay-section">
        <summary>この請求の記録（{detail.history.length} 件）</summary>
        <ul>
          {detail.history.map((h) => (
            <li key={h.id}>
              <span>
                {fmtDate(h.at)} · {h.actorName}
              </span>
              <span className="history-meta">{h.text}</span>
            </li>
          ))}
        </ul>
      </details>

      {canConfirm && (
        <div className="pay-danger-zone">
          {inv.state !== 'void' && (
            <div className="actions">
              <button type="button" className="secondary" disabled={busy} onClick={() => setEditing(true)}>
                請求を編集する
              </button>
            </div>
          )}
          {inv.state === 'void' ? (
            <div className="actions">
              <button type="button" className="secondary" disabled={busy} onClick={() => void setVoid(false)}>
                取り消しを戻す
              </button>
            </div>
          ) : detail.allocations.length > 0 ? (
            <p className="hint">確定した入金がある請求は取り消せません。先に入金の確定を解除してください。</p>
          ) : voiding ? (
            <div className="status warning" role="group" aria-label="請求の取り消し">
              <label style={{ display: 'grid', gap: 4, width: '100%' }}>
                取り消す理由（二重に作成した、など）
                <input type="text" value={voidNote} maxLength={200} onChange={(e) => setVoidNote(e.target.value)} />
              </label>
              <button type="button" className="danger" disabled={busy} onClick={() => void setVoid(true)}>
                請求を取り消す
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setVoiding(false)}>
                戻る
              </button>
            </div>
          ) : (
            <div className="actions">
              <button type="button" className="secondary" disabled={busy} onClick={() => setVoiding(true)}>
                この請求を取り消す…
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
