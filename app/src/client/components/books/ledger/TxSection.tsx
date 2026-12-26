import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { yen, type AccountView, type BooksMe, type BooksSettings } from '../../../../shared/books';
import { isSuspenseAccount, TX_KIND_LABELS, TX_KINDS, TX_SOURCE_LABELS, TX_SOURCES, type TxKind, type TxSource } from '../../../../shared/books-ledger';
import type { TxDetailResponse, TxListResponse, TxView } from '../../../../shared/books-ledger-tx';
import { departmentChoices } from '../../../../shared/departments';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { HeldList } from '../../HeldForms';
import { LoadStatus } from '../../LoadStatus';
import { TxForm } from './TxForm';
import { afterError, savedWords } from '../filebox/FileboxPick';
import { TxPane } from './TxPane';
import { flowLine, txAmount } from './txText';
import { TxTable, UpcomingBadge } from './TxTable';
import type { BooksSection } from '../booksSections';
import { BooksPageHeader } from '../ui/BooksPageHeader';
import { saveText, txCsv } from './txCsv';
import { clearLedgerFilter, openLedgerWith, readLedgerFilter } from './ledgerHandoff';
import './tx.css';

// 帳簿 after the switch (版 '2', the single-entry book, 担当 P1-4, 2026-12-04): the year's transactions (by 発生日),
// newest first, as the journals' screen showed them — the list on the left and the opened one on the right (one column
// on a phone: the list, then the opened one with ← 一覧に戻る). A search and the kind and the account above the list;
// the 科目, the department, where it came from and the withdrawn ones under ほかの条件. 記帳する opens the form where an
// opened transaction would be. No 借方・貸方, and no totals of the old journals (残高と予算 counts the new book).
// 2026-12-11 (R4・R9・委員長の決定 Q2): on a wide screen the list is a table (TxTable.tsx) over the whole width until a row is
// opened, with the totals of what is listed and a CSV file of it; a phone keeps the cards. 証憑 (with or without) and an
// amount at least under ほかの条件. レポート's names open it narrowed to their account or 科目 (ledgerHandoff.ts, R7).
// 2026-12-20 (記帳テスト N9・H3): a period of 日付 (from・to) under ほかの条件, the totals of the period; the table takes the
// layout that fits the list's width (full → compact → the cards), so it never runs past its box.
// 2026-12-20 (記帳テスト B-6・C-5): a transaction whose money moves after today says so (「未払・1/15 に払う予定」, the
// server's day), and ほかの条件 narrows to those (まだ払っていない・入っていない) and to those without a 部局; 部局ごとの収支
// of レポート opens the list narrowed to a 部局 (ledgerHandoff.ts).
// 2026-12-21 (区分の再編, the chair): two screens of the same list. 閲覧's 帳簿（取引一覧） (readOnly) changes nothing: no 記帳,
// no 変更・取り消し・複製, no 証憑 to add; 会計課 opens a transaction from there in 取引の記帳・修正 (編集・記帳) to change it.
// 2026-12-26 (書きかけを残す): the form left for another transaction, section or tab is kept (heldForms.ts); the list says there
// is one and opens it again. A 複製 and each transaction being changed are kept apart from a new one.

/** `from`: 複製 of an opened transaction (2026-12-11): the new entry starts with its values. */
type Pane = { kind: 'none' } | { kind: 'tx'; id: string } | { kind: 'new'; from?: TxView } | { kind: 'edit'; detail: TxDetailResponse };

interface Filters {
  kind: TxKind | '';
  accountId: string;
  categoryId: string;
  department: string;
  source: TxSource | '';
  voided: boolean;
  receipts: '' | 'with' | 'without';
  /** Yen, as applied (digits only, or empty). */
  minYen: string;
  /** 日付 (the day the money moved) from and to, YYYY-MM-DD or empty. */
  from: string;
  to: string;
  /** Only those whose money moves after today (日付が明日以降: 未収・未払 and what is only to come). */
  upcoming: boolean;
}

const NO_FILTERS: Filters = { kind: '', accountId: '', categoryId: '', department: '', source: '', voided: false, receipts: '', minYen: '', from: '', to: '', upcoming: false };

/** 書きかけ of this section: the start of their keys (heldForms.ts). Each keeps the pane that opens it again. */
const HELD_PREFIX = 'books-tx:';

/** The 部局 filter's choice of those without a 部局 (no 部局 is named so: the writes trim the spaces around a 部局). */
const NO_DEPARTMENT = ' 部局なし';

/** The list as a table with 口座 and 科目 as columns, as a table with them under 摘要, or as the cards (a phone's). */
type Layout = 'full' | 'compact' | 'cards';

/**
 * The widest layout whose table does not run past the list's box (2026-12-20, H3). Started again from the widest one the
 * pane allows (`full` while nothing is open) whenever the width, the list or the pane changes, then narrowed before the
 * paint while the table is wider than its box (layout effects: the wider one is never shown).
 */
function useFittingLayout(widest: Layout, data: TxListResponse | null) {
  const listRef = useRef<HTMLDivElement | null>(null);
  // The list's outer width (its own scroll bar inside it does not change it: no back and forth as the layout changes).
  const [width, setWidth] = useState(0);
  const listed = data !== null;
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.round(el.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el, { box: 'border-box' });
    return () => ro.disconnect();
  }, [listed]);
  const [fit, setFit] = useState<{ widest: Layout; width: number; data: TxListResponse | null; layout: Layout }>({ widest, width, data, layout: widest });
  const layout = fit.widest === widest && fit.width === width && fit.data === data ? fit.layout : widest;
  useLayoutEffect(() => {
    const box = listRef.current?.querySelector('.ledger-tx-scroll');
    const next: Layout = box && box.scrollWidth > box.clientWidth ? (layout === 'full' ? 'compact' : 'cards') : layout;
    if (fit.widest !== widest || fit.width !== width || fit.data !== data || fit.layout !== next) setFit({ widest, width, data, layout: next });
  }, [fit, layout, widest, width, data]);
  return [listRef, layout] as const;
}

const WIDE = '(min-width: 901px)';
/** Whether the screen is wide enough for the table (the cards below, as the rest of the app's lists at 900px). */
function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia?.(WIDE).matches ?? true);
  useEffect(() => {
    const m = window.matchMedia?.(WIDE);
    if (!m) return;
    const changed = () => setWide(m.matches);
    m.addEventListener('change', changed);
    return () => m.removeEventListener('change', changed);
  }, []);
  return wide;
}

export function TxSection({
  me,
  year,
  onChanged,
  sections,
  onSection,
  readOnly = false,
}: {
  me: BooksMe;
  /** 閲覧's 帳簿（取引一覧）: nothing here changes a record, whatever this person may do elsewhere. */
  readOnly?: boolean;
  year: number;
  onYear: (year: number) => void;
  onChanged: () => void;
  /** The 会計 screens this person has, and the way to one (an opened transaction of another screen links to it). */
  sections?: readonly { key: BooksSection }[];
  onSection?: (section: BooksSection) => void;
}) {
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  // レポート may have asked for an account or a 科目 (read once: cleared after the first paint).
  const [handed] = useState(readLedgerFilter);
  useEffect(() => clearLedgerFilter(), []);
  const [filters, setFilters] = useState<Filters>(() => ({
    ...NO_FILTERS,
    accountId: handed.accountId ?? '',
    categoryId: handed.categoryId ?? '',
    department: handed.noDepartment ? NO_DEPARTMENT : (handed.department ?? ''),
  }));
  const [minTyped, setMinTyped] = useState('');
  // The other conditions are folded (the list first); the button says how many are set (open when one came set).
  const [more, setMore] = useState(handed.categoryId !== undefined || handed.department !== undefined || handed.noDepartment === true);
  const wide = useWide();
  const canEdit = me.canEdit && !readOnly;
  const [pane, setPane] = useState<Pane>(() => (handed.openNew && canEdit ? { kind: 'new' } : handed.txId ? { kind: 'tx', id: handed.txId } : { kind: 'none' }));
  /** 会計課 reading 閲覧's list: the opened transaction goes to 取引の記帳・修正 to be changed there. */
  const editThere = readOnly && me.canEdit && onSection && sections?.some((s) => s.key === 'ledger') ? onSection : undefined;
  const [notice, setNotice] = useState<{ text: string; again?: boolean; error?: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), 250);
    return () => clearTimeout(t);
  }, [typed]);
  // The smallest amount: digits (commas and 円 left out), applied as the words are. The same filters when it did not
  // change: new ones would read the list again (it was read twice each time the screen opened, 2026-12-25).
  useEffect(() => {
    const digits = minTyped.normalize('NFKC').replace(/[,円\s]/g, '');
    const minYen = /^\d{1,9}$/.test(digits) ? String(Number(digits)) : '';
    const t = setTimeout(() => setFilters((f) => (f.minYen === minYen ? f : { ...f, minYen })), 250);
    return () => clearTimeout(t);
  }, [minTyped]);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (q) p.set('q', q);
      if (filters.kind) p.set('kind', filters.kind);
      if (filters.accountId) p.set('accountId', filters.accountId);
      if (filters.categoryId) p.set('categoryId', filters.categoryId);
      if (filters.department === NO_DEPARTMENT) p.set('noDepartment', '1');
      else if (filters.department) p.set('department', filters.department);
      if (filters.source) p.set('source', filters.source);
      if (filters.voided) p.set('voided', '1');
      if (filters.receipts) p.set('receipts', filters.receipts);
      if (filters.minYen) p.set('minYen', filters.minYen);
      if (filters.from) p.set('from', filters.from);
      if (filters.to) p.set('to', filters.to);
      if (filters.upcoming) p.set('upcoming', '1');
      return api<TxListResponse>('GET', `/api/books/ledger/tx?${p.toString()}`, undefined, signal);
    },
    [year, q, filters, refresh],
  );
  const list = useLoader(load);
  const loadSettings = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<{ settings: BooksSettings; accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal);
    },
    [refresh],
  );
  const accounts = useLoader(loadSettings).data?.accounts ?? [];
  const reload = () => {
    setRefresh((n) => n + 1);
    onChanged();
  };
  const open = (next: Pane) => {
    setNotice(null);
    setPane(next);
  };
  // The form opened anew (破棄 of what was left, 元に戻す): its key changes.
  const [formTurn, setFormTurn] = useState(0);
  const set = <K extends keyof Filters>(key: K, value: Filters[K]) => setFilters((f) => ({ ...f, [key]: value }));
  /** A day of the period: the other one follows when they would cross (the period stays in order, as 仕訳帳's does). */
  const setDay = (which: 'from' | 'to', value: string) => {
    if (value !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
    setFilters((f) => {
      const next = { ...f, [which]: value };
      if (next.from && next.to && next.from > next.to) next[which === 'from' ? 'to' : 'from'] = value;
      return next;
    });
  };
  const detailRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = detailRef.current;
    if (pane.kind === 'none' || !el || !window.matchMedia?.('(max-width: 900px)').matches) return;
    // On a phone the opened transaction is under the head and the filters: brought up unless its top is in view.
    const top = el.getBoundingClientRect().top;
    if (top < 64 || top > window.innerHeight * 0.4) el.scrollIntoView?.({ block: 'start' });
  }, [pane]);

  const data = list.data;
  const [listRef, fitted] = useFittingLayout(pane.kind === 'none' ? 'full' : 'compact', data ?? null);
  const layout: Layout = wide ? fitted : 'cards';
  const moneyAccounts = accounts.filter((a) => a.money);
  const categories = accounts.filter((a) => !a.money && (a.kind === 'income' || a.kind === 'expense' || isSuspenseAccount(a)));
  const period = filters.from !== '' || filters.to !== '';
  const otherCount = [filters.categoryId, filters.department, filters.source, filters.receipts, filters.minYen].filter(Boolean).length + (filters.voided ? 1 : 0) + (period ? 1 : 0) + (filters.upcoming ? 1 : 0);
  const filtered = q !== '' || otherCount > 0 || filters.kind !== '' || filters.accountId !== '';
  // The one handed over by レポート stays a choice even when no transaction of the year has it (its figures may be all 未払).
  const departments = [...new Set([...departmentChoices(), ...(data?.departments ?? []), ...(filters.department && filters.department !== NO_DEPARTMENT ? [filters.department] : [])])];
  const clear = () => {
    setTyped('');
    setQ('');
    setMinTyped('');
    setFilters(NO_FILTERS);
  };
  const saveCsv = () => {
    const days = period ? `_${filters.from || '年度の初め'}から${filters.to || '年度の終わり'}まで` : '';
    if (data) saveText(`帳簿_${data.fiscalYear}年度${days}${filtered ? '_絞り込み' : ''}.csv`, txCsv(data));
  };

  const row = (t: TxView) => (
    <li key={t.id}>
      <button type="button" className="row-open" aria-current={pane.kind === 'tx' && pane.id === t.id ? 'true' : undefined} onClick={() => open({ kind: 'tx', id: t.id })} data-testid="ledger-tx-row">
        <span className="pay-row-top">
          <span className="row-main">{t.memo || t.counterparty || t.categoryTitle || t.number}</span>
          <span className={`pay-amount ${t.kind === 'income' ? 'books-in' : 'books-out'}`}>{txAmount(t)}</span>
        </span>
        <span className="row-meta">
          <span>{t.date}</span>
          <span>{t.kindLabel}</span>
          <span className="ledger-tx-flow">{flowLine(t)}</span>
          {t.counterparty && t.memo && <span>{t.counterparty}</span>}
          {t.accrualDate !== t.date && <span>発生日 {t.accrualDate}</span>}
          <span>{t.number}</span>
          <span className={t.source === 'manual' ? undefined : 'pay-badge'}>{t.sourceLabel}</span>
          {t.voided && <span className="pay-badge short">取り消し</span>}
          <UpcomingBadge t={t} />
          {(t.receiptCount ?? 0) > 0 && <span>領収書 {t.receiptCount}</span>}
          {/* On a PC the list falls back to these cards when it is narrow: the balance the table would show stays (a phone's card is as it was). */}
          {wide && t.balanceYen !== undefined && <span>残高 {yen(t.balanceYen)}</span>}
        </span>
      </button>
    </li>
  );

  const detail = () => {
    const back = (
      <button type="button" className="back-link" onClick={() => setPane({ kind: 'none' })}>
        ← 一覧に戻る
      </button>
    );
    if (pane.kind === 'none') {
      return (
        <div className="detail-placeholder">
          <h2>取引を選択</h2>
          <p>一覧から選ぶと、取引の中身と変更した記録を見られます。</p>
        </div>
      );
    }
    if (pane.kind === 'new' || pane.kind === 'edit') {
      const editing = pane.kind === 'edit' ? pane.detail : null;
      const from = pane.kind === 'new' ? pane.from : undefined;
      return (
        <>
          {back}
          <TxForm
            // A new form stays mounted across 記帳して続ける (the list reloads under it); a 複製 starts a form of its own.
            key={`${editing ? `${editing.tx.id}:${editing.tx.version}` : `new:${from?.id ?? ''}`}#${formTurn}`}
            hold={{
              key: editing ? `${HELD_PREFIX}edit:${editing.tx.id}:${editing.tx.version}` : `${HELD_PREFIX}new:${from?.id ?? ''}`,
              context: pane,
              onReset: () => setFormTurn((n) => n + 1),
            }}
            accounts={accounts}
            editing={editing?.tx ?? null}
            locks={editing ? { item: editing.tx.itemId !== null, linked: editing.link !== null } : undefined}
            initial={
              from
                ? { kind: from.kind, amountYen: from.amountYen, accountId: from.accountId, toAccountId: from.toAccountId, categoryId: from.categoryId, toCategoryId: from.toCategoryId, counterparty: from.counterparty, memo: from.memo, department: from.department }
                : undefined
            }
            copiedFrom={from?.number}
            filebox={canEdit && (me.features as Record<string, boolean> | undefined)?.filebox === true}
            onSaved={(saved, after) => {
              reload();
              setPane({ kind: 'tx', id: saved.tx.id });
              const where = saved.tx.fiscalYear !== year ? `発生日が ${saved.tx.fiscalYear}年度なので、${saved.tx.fiscalYear}年度の一覧に出ます。` : '';
              const failed = afterError(after, '取引');
              setNotice({
                text: `${saved.tx.number} を${editing ? '変更しました' : '記帳しました'}（${yen(saved.tx.amountYen)}）。${where}${savedWords(after)}`,
                again: !editing,
                ...(failed ? { error: failed } : {}),
              });
            }}
            onContinue={() => {
              // The form says what it saved and stays open for the next one.
              reload();
              setNotice(null);
            }}
            onCancel={() => setPane(editing ? { kind: 'tx', id: editing.tx.id } : { kind: 'none' })}
          />
        </>
      );
    }
    return (
      <>
        {back}
        <TxPane
          key={`${pane.id}:${refresh}`}
          id={pane.id}
          accounts={accounts}
          canEdit={canEdit}
          onEditThere={
            editThere
              ? () => {
                  openLedgerWith({ txId: pane.id });
                  editThere('ledger');
                }
              : undefined
          }
          onChanged={(text) => {
            reload();
            // A receipt added or taken off says nothing more than the pane shows.
            if (text) setNotice({ text });
          }}
          onEdit={(d) => open({ kind: 'edit', detail: d })}
          onDuplicate={canEdit ? (tx) => open({ kind: 'new', from: tx }) : undefined}
          sections={sections}
          onSection={onSection}
        />
      </>
    );
  };

  return (
    // On a phone an opened transaction or the form is shown alone: the search and the conditions wait in the list.
    <div className={`pay-view ${pane.kind !== 'none' ? 'ledger-tx-open' : ''}`} data-testid="ledger-tx">
      <BooksPageHeader
        title={readOnly ? '帳簿（取引一覧）' : '取引の記帳・修正'}
        purpose={readOnly ? 'お金の出入りを検索して見ます。口座を 1 つ選ぶと出納帳モードになり、印刷できます' : 'お金の出入りを記帳し、検索して直します。口座を 1 つ選ぶと出納帳モードになります'}
        primary={
          canEdit ? (
            <button type="button" onClick={() => open({ kind: 'new' })} data-testid="ledger-tx-new">
              ＋ 取引を記帳
            </button>
          ) : undefined
        }
        help={[
          '1 件の取引が 1 行です。「収入」「支出」は口座のお金の増減、「移動」は口座間の預入・引出、「付け替え」はお金を動かさずに科目を振り替えます。',
          '下のフィルタで「口座」を 1 つ選ぶと、残高列つきの出納帳モードに切り替わり、そのまま印刷できます。',
        ]}
      />
      {readOnly ? (
        <p className="hint" data-testid="ledger-tx-readonly">
          見るだけの帳簿です（記帳・修正・取り消しはできません）。
          {editThere ? (
            <>
              記帳と修正は
              <a
                href="#/books/ledger"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                  e.preventDefault();
                  editThere('ledger');
                }}
              >
                取引の記帳・修正
              </a>
              でします。
            </>
          ) : (
            '記帳と修正は会計課がします。'
          )}
        </p>
      ) : (
        !me.canEdit && <p className="hint">閲覧の権限だけがあります。記帳するのは「会計の確定」の権限がある人です。</p>
      )}
      {data?.closedThrough && <p className="hint">{data.closedThrough} までは締めてあります。</p>}
      {filters.accountId && (
        <div className="books-v2-status-bar is-info" data-testid="ledger-tx-cashbook-bar">
          <div>
            <strong>出納帳モード：{accounts.find((a) => a.id === filters.accountId)?.title ?? '選択中の口座'}</strong>
            <span style={{ marginLeft: 8, fontSize: 13, color: 'var(--muted)' }}>残高列つきで表示しています</span>
          </div>
          <button type="button" className="secondary" onClick={() => window.print()} data-testid="ledger-tx-cashbook-print">
            出納帳を印刷
          </button>
        </div>
      )}
      {notice?.error && (
        <p className="status error" role="alert" data-testid="ledger-tx-receipt-error">
          {notice.error}
        </p>
      )}
      {notice && (
        <p className="status ok" role="status">
          {notice.text}
          {notice.again && (
            <button type="button" className="secondary" onClick={() => open({ kind: 'new' })} data-testid="ledger-tx-again">
              続けて記帳する
            </button>
          )}
        </p>
      )}
      {canEdit && pane.kind !== 'new' && pane.kind !== 'edit' && <HeldList prefix={HELD_PREFIX} onResume={(e) => open(e.context as Pane)} />}
      <div className="list-tools ledger-tx-tools">
        <label htmlFor="ledger-tx-search" className="sr-only">
          帳簿を検索
        </label>
        <input id="ledger-tx-search" className="list-search" type="search" value={typed} placeholder="摘要・相手先・科目・金額・番号" maxLength={100} onChange={(e) => setTyped(e.target.value)} data-testid="ledger-tx-search" />
        <label className="books-inline-field">
          区分
          <select value={filters.kind} onChange={(e) => set('kind', e.target.value as TxKind | '')} data-testid="ledger-tx-kind">
            <option value="">すべて</option>
            {TX_KINDS.map((k) => (
              <option key={k} value={k}>
                {TX_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <label className="books-inline-field">
          口座
          <select value={filters.accountId} onChange={(e) => set('accountId', e.target.value)} data-testid="ledger-tx-account">
            <option value="">すべて</option>
            {moneyAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="secondary ledger-tx-toggle" aria-expanded={more} aria-controls="ledger-tx-more" onClick={() => setMore((m) => !m)} data-testid="ledger-tx-more">
          {more ? 'ほかの条件をしまう' : `ほかの条件${otherCount > 0 ? `（${otherCount}）` : ''}`}
        </button>
        {more && (
          <div className="ledger-tx-more" id="ledger-tx-more">
            <label className="books-inline-field">
              科目
              <select value={filters.categoryId} onChange={(e) => set('categoryId', e.target.value)} data-testid="ledger-tx-category">
                <option value="">すべて</option>
                {(['expense', 'income', 'held'] as const).map((kind) => (
                  <optgroup key={kind} label={kind === 'income' ? '収入の科目' : kind === 'expense' ? '支出の科目' : '預り金・仮受金・仮払金'}>
                    {categories
                      .filter((a) => (isSuspenseAccount(a) ? 'held' : a.kind) === kind)
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.title}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <label className="books-inline-field">
              部局
              <select value={filters.department} onChange={(e) => set('department', e.target.value)} data-testid="ledger-tx-department">
                <option value="">すべて</option>
                {departments.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
                <option value={NO_DEPARTMENT}>（部局なし）</option>
              </select>
            </label>
            <label className="books-inline-field">
              出どころ
              <select value={filters.source} onChange={(e) => set('source', e.target.value as TxSource | '')} data-testid="ledger-tx-source">
                <option value="">すべて</option>
                {TX_SOURCES.map((s) => (
                  <option key={s} value={s}>
                    {TX_SOURCE_LABELS[s]}
                  </option>
                ))}
              </select>
            </label>
            <label className="books-inline-field">
              証憑
              <select value={filters.receipts} onChange={(e) => set('receipts', e.target.value as Filters['receipts'])} data-testid="ledger-tx-receipts">
                <option value="">すべて</option>
                <option value="with">あり</option>
                <option value="without">なし</option>
              </select>
            </label>
            <div className="ledger-tx-period" role="group" aria-label="期間（日付＝お金が動いた日）">
              <label className="books-inline-field">
                日付（この日から）
                <input type="date" value={filters.from} onChange={(e) => setDay('from', e.target.value)} data-testid="ledger-tx-from" />
              </label>
              <label className="books-inline-field">
                日付（この日まで）
                <input type="date" value={filters.to} onChange={(e) => setDay('to', e.target.value)} data-testid="ledger-tx-to" />
              </label>
            </div>
            <label className="books-inline-field">
              金額（この額以上）
              <input type="text" inputMode="numeric" value={minTyped} maxLength={14} onChange={(e) => setMinTyped(e.target.value)} data-testid="ledger-tx-min" />
            </label>
            <label className="ledger-tx-check">
              <input type="checkbox" checked={filters.upcoming} onChange={(e) => set('upcoming', e.target.checked)} data-testid="ledger-tx-upcoming-only" />
              まだ払っていない・入っていない（日付が明日以降）
            </label>
            <label className="ledger-tx-check">
              <input type="checkbox" checked={filters.voided} onChange={(e) => set('voided', e.target.checked)} data-testid="ledger-tx-voided" />
              取り消した取引も出す
            </label>
          </div>
        )}
      </div>
      <div style={{ position: 'relative' }}>
        <LoadStatus loader={list} what="帳簿" />
      </div>
      {data && (
        <div className={`pay-body ${pane.kind !== 'none' ? 'has-detail' : ''} ${wide ? 'ledger-tx-tabled' : ''} ${pane.kind === 'new' || pane.kind === 'edit' ? 'ledger-tx-forming' : ''}`}>
          <div className="pay-list" ref={listRef}>
            <div className="ledger-tx-sum">
              <p className="hint" data-testid="ledger-tx-total">
                {data.total} 件{filtered ? '（条件で絞っています）' : ''}
                {layout === 'cards' && data.total > 0 && `・入金 ${yen(data.totals.inYen)}・出金 ${yen(data.totals.outYen)}`}
              </p>
              {filtered && (
                <button type="button" className="link-button ledger-tx-clear" onClick={clear} data-testid="ledger-tx-clear">
                  条件を解除
                </button>
              )}
              {data.txs.length > 0 && (
                <button type="button" className="secondary" onClick={saveCsv} data-testid="ledger-tx-csv">
                  CSV に書き出す
                </button>
              )}
            </div>
            {period && (
              <p className="ledger-rep-note ledger-tx-period-note" data-testid="ledger-tx-period-note">
                {`${filters.from || '年度の初め'}から${filters.to || '年度の終わり'}までの日付（お金が動いた日）で絞っています。合計もこの期間の分です。発生日で数えた月ごとの収支は「分析・レポート」の「予算と実績」にあります。`}
              </p>
            )}
            {data.txs.length > 0 && layout !== 'cards' ? (
              <TxTable data={data} openId={pane.kind === 'tx' ? pane.id : pane.kind === 'edit' ? pane.detail.tx.id : null} compact={layout === 'compact'} onOpen={(id) => open({ kind: 'tx', id })} />
            ) : data.txs.length > 0 ? (
              <ul className="rows-list pay-rows" aria-label="取引">
                {data.txs.map(row)}
              </ul>
            ) : filtered ? (
              <div className="list-empty">
                <p>条件に合う取引はありません。</p>
                <button type="button" className="secondary" onClick={clear}>
                  条件を解除
                </button>
              </div>
            ) : (
              <div className="list-empty">
                <p>{year}年度の取引はまだありません。</p>
              </div>
            )}
          </div>
          {/* On a wide screen nothing is shown at the right until a row is opened: the table takes the width. */}
          {(!wide || pane.kind !== 'none') && (
            <div className="pay-detail" aria-label="取引の詳細" ref={detailRef}>
              {detail()}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
