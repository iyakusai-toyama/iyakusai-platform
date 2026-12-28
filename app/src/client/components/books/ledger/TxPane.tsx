import { useCallback, useState, type ReactNode } from 'react';
import { yen, type AccountView } from '../../../../shared/books';
import { isHeldAccount, isSuspenseAccount, LEDGER_LIMITS, reclassSide, type TxSource } from '../../../../shared/books-ledger';
import type { TxDetailResponse, TxRevisionView, TxView } from '../../../../shared/books-ledger-tx';
import { api, fmtDate } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import type { BooksSection } from '../booksSections';
import { Facts, failureOf, Receipts } from '../common';
import { SettleTxForm } from './OpenItemActions';
import { UpcomingBadge } from './TxTable';
import { accountsLine, categoriesLine, txAmount } from './txText';

// One transaction of the single-entry book (版 '2', 担当 P1-4): what it is, the item it paid (未収・未払) and its
// statement line, and what was changed, by whom and why. 直す・取り消す・取り消しを戻す are for what this screen made
// (手入力) and what the switch converted (移行); a transaction of another screen says where it is changed, with the
// buttons shown but not pressable. 科目を直す is for any transaction but a 移動. Every change asks for its reason.
// 複製 (2026-12-11, R5) opens a new entry with its kind, amount, accounts, 科目, 相手先, 摘要 and 部局 (today's date,
// no receipts), for any transaction, a withdrawn one too.
// 清算済にする (2026-12-28): a 収入・支出 whose day has not come is put on the day it was paid (OpenItemActions SettleTxForm).
// 2026-12-20 (記帳テスト U3): the note of a transaction of another screen links to that screen (when this person has
// it), and an empty reason is asked for by the field before anything is sent.

type Asking = null | 'void' | 'restore' | 'recategorize' | 'settle';

/** The 会計 screens where a transaction of another screen is changed or withdrawn (the server's editElsewhere names them). */
const CHANGED_ON: Partial<Record<TxSource, { key: BooksSection; label: string }[]>> = {
  statement: [{ key: 'statements', label: '銀行明細を開く' }],
  payments: [
    { key: 'deposits', label: '未記帳の入金（移行回収）を開く' },
    { key: 'payments', label: '請求管理を開く' },
  ],
  claim: [{ key: 'claims-review', label: '立替の確認・返金を開く' }],
  cash: [{ key: 'cash', label: '現金（金庫）を開く' }],
};

const REASON_ASKED: Record<'void' | 'restore' | 'recategorize', string> = {
  void: '取り消す理由を書いてください。',
  restore: '取り消しを戻す理由を書いてください。',
  recategorize: '科目を変更する理由を書いてください。',
};

export function TxPane({
  id,
  accounts,
  canEdit,
  onChanged,
  onEdit,
  onDuplicate,
  sections,
  onSection,
  onEditThere,
}: {
  id: string;
  accounts: AccountView[];
  canEdit: boolean;
  onChanged: (notice: string) => void;
  onEdit: (detail: TxDetailResponse) => void;
  /** 複製: a new entry from this one (absent: no such button). */
  onDuplicate?: (tx: TxView) => void;
  /** The 会計 screens this person has, and the way to one (the links of a transaction of another screen). */
  sections?: readonly { key: BooksSection }[];
  onSection?: (section: BooksSection) => void;
  /** 閲覧's 帳簿（取引一覧） for 会計課 (2026-12-21): this transaction, opened in 取引の記帳・修正 to change it. */
  onEditThere?: () => void;
}) {
  const load = useCallback((signal: AbortSignal) => api<TxDetailResponse>('GET', `/api/books/ledger/tx/${encodeURIComponent(id)}`, undefined, signal), [id]);
  const loader = useLoader(load);
  const [asking, setAsking] = useState<Asking>(null);
  const [reason, setReason] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [toCategoryId, setToCategoryId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const data = loader.data;
  if (!data) return <LoadStatus loader={loader} what="取引" />;
  const t = data.tx;

  const ask = (next: Asking) => {
    setError(null);
    setReason('');
    setCategoryId(t.categoryId ?? '');
    setToCategoryId(t.toCategoryId ?? '');
    setAsking(next);
  };
  const act = async (path: 'void' | 'restore' | 'recategorize', body: Record<string, unknown>, done: string) => {
    if (busy) return;
    // The button can be pressed with the field empty: it says why nothing happened, at the field (not a disabled button).
    if (reason.trim() === '') {
      setError({ message: REASON_ASKED[path], field: 'reason' });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/api/books/ledger/tx/${encodeURIComponent(t.id)}/${path}`, { expectedVersion: t.version, reason, ...body });
      setAsking(null);
      setReason('');
      onChanged(done);
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.conflict ? `${f.message}（書いた理由は残っています）` : f.message, field: f.field });
      if (f.conflict) loader.retry();
    } finally {
      setBusy(false);
    }
  };

  // 科目 of income and spending, and 預り金・仮受金 (2026-12-12: a converted 雑収入 that was found money becomes 預り金
  // here); a 付け替え keeps its two on the same side (収入 with 預り金・仮受金, 支出 with 仮払金).
  const categories = accounts.filter(
    (a) => !a.money && (a.kind === 'income' || a.kind === 'expense' || isSuspenseAccount(a)) && (a.active || a.id === t.categoryId || a.id === t.toCategoryId),
  );
  const kindOf = (accountId: string) => {
    const a = accounts.find((x) => x.id === accountId);
    return a ? reclassSide(a) : undefined;
  };
  const groupOf = (a: AccountView) => (isSuspenseAccount(a) ? 'held' : a.kind);
  const options = (list: AccountView[]) =>
    (['expense', 'income', 'held'] as const).map((kind) => {
      const items = list.filter((a) => groupOf(a) === kind);
      return items.length === 0 ? null : (
        <optgroup key={kind} label={kind === 'income' ? '収入の科目' : kind === 'expense' ? '支出の科目' : '預り金・仮受金・仮払金（収支に入らない）'}>
          {items.map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
            </option>
          ))}
        </optgroup>
      );
    });

  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  /** 科目を直す: checked here first (an empty 先 or nothing changed would only be a bare refusal of the server). */
  const recategorize = () => {
    if (categoryId === (t.categoryId ?? '') && (t.kind !== 'reclass' || toCategoryId === (t.toCategoryId ?? ''))) {
      setError({ message: '科目が今と同じです。変更先の科目を選んでください。', field: 'categoryId' });
      return;
    }
    if (t.kind === 'reclass' && !toCategoryId) {
      setError({ message: '付け替える先の科目を選んでください。', field: 'toCategoryId' });
      return;
    }
    void act('recategorize', t.kind === 'reclass' ? { categoryId, toCategoryId } : { categoryId }, `${t.number} の科目を変更しました。`);
  };
  const shownFields = ['reason', 'categoryId', 'toCategoryId'];

  const reasonField = (label: string): ReactNode => (
    <>
      <label>
        {label}（記録に残ります）
        <input type="text" value={reason} maxLength={LEDGER_LIMITS.reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} autoFocus={asking !== 'recategorize'} data-testid="tx-reason-input" />
      </label>
      {fieldError('reason')}
    </>
  );
  const cancel = (
    <button
      type="button"
      className="secondary"
      disabled={busy}
      onClick={() => {
        setAsking(null);
        setError(null);
      }}
    >
      戻る
    </button>
  );
  const linkedNote = data.link ? '明細の行と結び付いているため、取り消せません。先に明細との結び付けを解除してください。' : null;
  const blockedNote = t.editableHere ? null : t.editElsewhere;
  const elsewhere = blockedNote && onSection ? (CHANGED_ON[t.source] ?? []).filter((s) => sections?.some((x) => x.key === s.key)) : [];
  const closed = data.closedThrough && (t.date <= data.closedThrough || t.accrualDate <= data.closedThrough) ? data.closedThrough : null;

  // Its money has not moved yet (the server says so), and this screen may change it.
  const unpaid = t.upcoming !== undefined && (t.kind === 'income' || t.kind === 'expense') && t.editableHere && !t.voided;
  const paidWord = t.kind === 'income' ? '受け取った' : '払った';

  const actions = () => {
    if (asking === 'settle' && unpaid) {
      return (
        <SettleTxForm
          key={t.version}
          id="tx-settle"
          tx={{ id: t.id, number: t.number, version: t.version, income: t.kind === 'income', amountYen: t.amountYen, name: t.counterparty || t.memo || t.categoryTitle || t.number, plannedDate: t.date, accountId: t.accountId }}
          accounts={accounts.filter((a) => a.money && (a.active || a.id === t.accountId)).map((a) => ({ id: a.id, title: a.title }))}
          onDone={(notice) => {
            setAsking(null);
            onChanged(notice);
          }}
          onCancel={() => setAsking(null)}
          onReload={() => loader.retry()}
        />
      );
    }
    if (asking === 'void') {
      return (
        <div className="ledger-tx-ask" data-testid="tx-ask">
          {reasonField('取り消す理由')}
          <div className="actions">
            <button type="button" className="danger" disabled={busy} onClick={() => void act('void', {}, `${t.number} を取り消しました（合計と残高には入りません）。`)} data-testid="tx-confirm">
              取り消す
            </button>
            {cancel}
          </div>
        </div>
      );
    }
    if (asking === 'restore') {
      return (
        <div className="ledger-tx-ask" data-testid="tx-ask">
          {reasonField('取り消しを戻す理由')}
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => void act('restore', {}, `${t.number} の取り消しを戻しました。`)} data-testid="tx-confirm">
              取り消しを戻す
            </button>
            {cancel}
          </div>
        </div>
      );
    }
    if (asking === 'recategorize') {
      const sameKind = kindOf(categoryId);
      return (
        <div className="ledger-tx-ask" data-testid="tx-ask">
          <label>
            {t.kind === 'reclass' ? '付け替える元の科目' : '科目'}
            <select
              value={categoryId}
              onChange={(e) => {
                // A 付け替え keeps its two 科目 on the same kind.
                if (t.kind === 'reclass' && kindOf(e.target.value) !== kindOf(toCategoryId)) setToCategoryId('');
                setCategoryId(e.target.value);
              }}
              aria-invalid={error?.field === 'categoryId'}
              autoFocus
              data-testid="tx-recategorize-category"
            >
              {options(categories)}
            </select>
          </label>
          {fieldError('categoryId')}
          {t.kind === 'reclass' && (
            <label>
              付け替える先の科目
              <select value={toCategoryId} onChange={(e) => setToCategoryId(e.target.value)} aria-invalid={error?.field === 'toCategoryId'} data-testid="tx-recategorize-to">
                <option value="">選んでください</option>
                {options(categories.filter((a) => a.id !== categoryId && (!sameKind || reclassSide(a) === sameKind)))}
              </select>
            </label>
          )}
          {t.kind === 'reclass' && fieldError('toCategoryId')}
          {reasonField('科目を変更する理由')}
          <p className="hint">金額の一部だけを別の科目に移すときは、「記帳する」の付け替えを使います。</p>
          {t.kind !== 'reclass' && categories.some((a) => isHeldAccount(a)) && (
            <p className="hint">拾ったお金や何のお金か分からない入金のように、委員会の収入でないものは「預り金」「仮受金」にします（収支に入らず、貸借対照表の預りに出ます）。</p>
          )}
          <div className="actions">
            <button type="button" disabled={busy} onClick={recategorize} data-testid="tx-confirm">
              科目を変更
            </button>
            {cancel}
          </div>
        </div>
      );
    }
    const duplicate = onDuplicate && (
      <button type="button" className="secondary" onClick={() => onDuplicate(t)} data-testid="tx-duplicate">
        複製
      </button>
    );
    if (t.voided) {
      return (
        <div className="actions">
          <button type="button" className="secondary" disabled={!t.editableHere} aria-describedby={blockedNote ? 'tx-blocked' : undefined} onClick={() => ask('restore')} data-testid="tx-restore">
            取り消しを戻す…
          </button>
          {duplicate}
        </div>
      );
    }
    return (
      <>
      {unpaid && <p className="hint" id="tx-unpaid">{`まだ${t.kind === 'income' ? '受け取って' : '払って'}いない取引です。${paidWord}ら「清算済にする」で${paidWord}日を入れます。`}</p>}
      <div className="actions">
        {unpaid && (
          <button type="button" aria-describedby="tx-unpaid" onClick={() => ask('settle')} data-testid="tx-settle">
            清算済にする…
          </button>
        )}
        <button type="button" className={unpaid ? 'secondary' : undefined} disabled={!t.editableHere} aria-describedby={blockedNote ? 'tx-blocked' : undefined} onClick={() => onEdit(data)} data-testid="tx-edit">
          編集
        </button>
        {t.recategorizable && (
          <button type="button" className="secondary" onClick={() => ask('recategorize')} data-testid="tx-recategorize">
            科目を変更…
          </button>
        )}
        <button
          type="button"
          className="secondary"
          disabled={!t.editableHere || data.link !== null}
          aria-describedby={blockedNote ? 'tx-blocked' : linkedNote ? 'tx-linked' : undefined}
          onClick={() => ask('void')}
          data-testid="tx-void"
        >
          取り消す…
        </button>
        {duplicate}
      </div>
      </>
    );
  };

  const item = data.item;
  const link = data.link;
  return (
    <div className="books-pane ledger-tx-pane" data-testid="tx-pane">
      <div className="pane-title">
        <h2>{t.memo || t.counterparty || t.categoryTitle || t.number}</h2>
        {t.voided && <span className="pay-badge short">取り消し</span>}
      </div>
      {t.voided && (
        <p className="status warning">
          取り消しました{t.voidedByName ? `（${t.voidedByName}・${t.voidedAt ? fmtDate(t.voidedAt) : ''}）` : ''}。理由: {t.voidReason}
        </p>
      )}
      {error && (error.field === null || !shownFields.includes(error.field) || asking === null) && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      {/* The actions at the head: the facts and the revisions run longer than a phone's screen. */}
      {!canEdit && onEditThere && (
        <section className="pay-section books-pane-actions" aria-label="取引の操作">
          <button type="button" className="secondary" onClick={onEditThere} data-testid="tx-edit-there">
            この取引を「取引の記帳・修正」で開く
          </button>
        </section>
      )}
      {canEdit && (
        <section className="pay-section books-pane-actions" aria-label="取引の操作">
          {blockedNote && (
            <p className="hint" id="tx-blocked">
              {blockedNote}
              {elsewhere.map((s) => (
                <a
                  key={s.key}
                  className="ledger-tx-elsewhere"
                  href={`#/books/${s.key}`}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                    e.preventDefault();
                    onSection!(s.key);
                  }}
                  data-testid={`tx-elsewhere-${s.key}`}
                >
                  {s.label}
                </a>
              ))}
            </p>
          )}
          {!blockedNote && linkedNote && !t.voided && (
            <p className="hint" id="tx-linked">
              {linkedNote}
            </p>
          )}
          {closed && <p className="hint">{closed} までは締めてあります。その日までの日付・発生日の取引は、締めを解除するまで変えられません。</p>}
          {actions()}
        </section>
      )}
      <Facts
        items={[
          ['番号', t.number],
          ['区分', t.kindLabel],
          // 未収・未払 (2026-12-20, B-6): the server says whether its money moves after today.
          ['日付', t.upcoming ? <span>{t.date} <UpcomingBadge t={t} /></span> : t.date],
          ['発生日', t.accrualDate !== t.date ? `${t.accrualDate}（${t.fiscalYear}年度）` : null],
          ['金額', <span className="pay-amount">{txAmount(t)}</span>],
          [t.kind === 'move' ? '口座（元 → 先）' : '口座', accountsLine(t)],
          [t.kind === 'reclass' ? '科目（元 → 先）' : '科目', categoriesLine(t)],
          ['相手先', t.counterparty],
          ['摘要', t.memo],
          ['部局', t.department],
          ['出どころ', t.sourceRef ? `${t.sourceLabel}（${t.sourceRef}）` : t.sourceLabel],
          ['記帳した人', `${t.createdByName}（${fmtDate(t.createdAt)}）`],
          ['最後に変えた人', t.version > 1 ? `${t.updatedByName}（${fmtDate(t.updatedAt)}）` : null],
        ]}
      />
      {item && (
        <section className="pay-section" aria-label={`減らした${item.kindLabel}`} data-testid="tx-item">
          <h3>減らした{item.kindLabel}</h3>
          {/* 手入力 pays an item only by 清算済にする on 未収・未払 (P1-9): its way back is to withdraw this transaction. */}
          <p className="hint">
            {t.source === 'manual'
              ? `この取引は、${item.ownerLabel}の${item.kindLabel}を「未収・未払」で清算済にしたときに記帳したものです。${t.voided ? `取り消したので、${item.kindLabel}に戻っています。` : `取り消すと、${item.kindLabel}に戻ります。`}`
              : `この取引は、${item.ownerLabel}の${item.kindLabel}を${item.kind === 'payable' ? '払った' : '受け取った'}ものです。`}
          </p>
          <Facts
            items={[
              ['相手先', item.counterparty],
              ['摘要', item.memo],
              ['発生日', item.accrualDate],
              ['金額', <span className="pay-amount">{yen(item.amountYen)}</span>],
              [item.kind === 'payable' ? '払った合計' : '受け取った合計', <span className="pay-amount">{yen(item.settledYen)}</span>],
              ['残り', item.state === 'voided' ? '取り消し' : item.state === 'settled' ? <span className="pay-amount">{`${yen(0)}（清算済）`}</span> : <span className="pay-amount">{yen(item.openYen)}</span>],
            ]}
          />
        </section>
      )}
      {link && (
        <section className="pay-section" aria-label="明細との結び付け" data-testid="tx-link">
          <h3>明細との結び付け</h3>
          <Facts
            items={[
              ['行', `${link.lineKindLabel}・${link.lineDate}・${link.direction === 'in' ? '入金' : '出金'} ${yen(link.lineAmountYen)}`],
              ['メモ', link.note],
              ['結び付けた人', `${link.linkedByName}（${fmtDate(link.linkedAt)}）`],
            ]}
          />
        </section>
      )}
      {/* Its receipts (2026-12-05), as on a journal: added and taken off here by 会計の確定 while it stands. */}
      <Receipts title="領収書・請求書" receipts={data.receipts} uploadUrl={`/api/books/ledger/tx/${encodeURIComponent(t.id)}/receipts`} canChange={canEdit && !t.voided} onChanged={() => { loader.retry(); onChanged(''); }} />
      <Revisions items={data.revisions} />
    </div>
  );
}

function Revisions({ items }: { items: TxRevisionView[] }) {
  if (items.length === 0) return null;
  return (
    <details className="books-history" data-testid="tx-revisions">
      <summary>変更した記録（{items.length} 件）</summary>
      <ul className="ledger-tx-revisions">
        {items.map((r) => (
          <li key={r.id}>
            <span className="hint">
              {fmtDate(r.at)} · {r.actorName}
            </span>
            <span>
              <strong>{r.actionLabel}</strong>
              {r.reason && `（理由: ${r.reason}）`}
            </span>
            {r.changes.length > 0 && (
              <ul>
                {r.changes.map((c) => (
                  <li key={c.field}>
                    {c.label}: {c.before} → {c.after}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

