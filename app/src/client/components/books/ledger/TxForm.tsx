import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { BOOKS_LIMITS, yen, type AccountView } from '../../../../shared/books';
import { isAdvanceAccount, isSuspenseAccount, LEDGER_LIMITS, reclassSide, type TxKind } from '../../../../shared/books-ledger';
import type { TxDetailResponse, TxDraft, TxView } from '../../../../shared/books-ledger-tx';
import { counterpartyKey, type TxSuggestion, type TxSuggestionsResponse } from '../../../../shared/books-tx-suggest';
import { departmentChoices } from '../../../../shared/departments';
import { api, apiForm } from '../../../api';
import type { FileboxItemView } from '../../../../shared/books-filebox';
import { heldValues, useHeldForm } from '../../../heldForms';
import { HeldLine } from '../../HeldForms';
import { failureOf, newClientToken, parseYen, ReceiptPicker, todayInJapan } from '../common';
import { YenInput } from '../YenInput';
import { yenProblem } from '../yenText';
import { afterError, attachPicked, fieldsOf, FileboxPick, savedWords, type AfterSave } from '../filebox/FileboxPick';
import './tx-form.css';

// 記帳 on the single-entry book (版 '2', 担当 P1-4, 2026-12-04): the four kinds, without 借方・貸方 — 支出 (money paid
// from an account), 収入 (money came into one), 移動 (from an account to another: a deposit, a withdrawal) and 付け替え
// (no money moves; an amount goes from one 科目 to another of the same kind, the old 振替). The kind comes first, as on
// freee's entry, then the day, the amount and the accounts. 発生日 opens only when it is not the day the money moved (a
// cost of last month paid now): the year and the number go by it. 直す keeps the number and needs a reason.
// Shorter to fill (2026-12-11, R5 of 会計の使いやすさ見直し): the kind is one row of small choices; the day and the
// amount share a row on a wide screen; the 相手先 comes next and offers those written before — one chosen fills the
// 口座・科目・部局 not touched yet from its last transaction of the same kind (as 証憑から選ぶ does); the 科目 says what
// it is for (its 説明); 記帳して続ける keeps the kind, the day and the account for the next one; Ctrl+Enter (⌘+Enter)
// saves.
// 練習場の声 (2026-12-28): a missing account is asked for by its field's own name (払う口座 when it is paid later, not
// 「支払った口座」); 相手先 and 部局 say whom and what they are for, and that they may stay empty; a day still to come says
// that the balance waits for it (収入・移動 too); a move does not offer the same account on both sides.

const KINDS: { key: TxKind; label: string; hint: string }[] = [
  { key: 'expense', label: '支出', hint: '口座からお金を払った' },
  { key: 'income', label: '収入', hint: '口座にお金が入った' },
  { key: 'move', label: '移動', hint: '口座から口座へ移した（預け入れ・引き出し）' },
  { key: 'reclass', label: '付け替え', hint: 'お金は動かさず、科目から科目へ金額を移す' },
];

const DATE_LABELS: Record<TxKind, string> = { expense: '払った日', income: '入った日', move: '移した日', reclass: '付け替える日' };

/** Whom 相手先 is, by the kind. */
const COUNTERPARTY_HINTS: Record<TxKind, string> = {
  expense: '払った相手（店・会社・人）。',
  income: 'お金をくれた相手（会社・人。利息なら銀行）。分からなければ空のままで構いません。',
  move: '口座の間の移動では、空のままで構いません。',
  reclass: '付け替えでは、空のままで構いません。',
};

/** The fields a 相手先 written before fills (when not touched yet). */
type Fillable = 'accountId' | 'categoryId' | 'department';
const FILLABLE: { field: Fillable; label: string }[] = [
  { field: 'accountId', label: '口座' },
  { field: 'categoryId', label: '科目' },
  { field: 'department', label: '部局' },
];

/** Cmd on a Mac and an iPad, Ctrl elsewhere (the words of the hint only; both keys save everywhere). */
const SAVE_KEYS = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? '⌘+Enter' : 'Ctrl+Enter';

/** The groups of a 科目 select: 預り金・仮受金・仮払金 (2026-12-12) come last, apart: they are no 収入 or 支出. */
type CategoryGroup = 'income' | 'expense' | 'held';
const GROUP_LABELS: Record<CategoryGroup, string> = { income: '収入の科目', expense: '支出の科目', held: '預り金・仮受金・仮払金（収支に入らない）' };
const groupOf = (a: AccountView): CategoryGroup => (isSuspenseAccount(a) ? 'held' : a.kind === 'income' ? 'income' : 'expense');

/**
 * The 科目 of a select, the likely kind first, each under its heading. `only` keeps one side of a 付け替え: 'income'
 * is 収入 and 預り金・仮受金 (both grow on the credit side), 'expense' is 支出 and 仮払金 (both on the debit side).
 */
function CategoryOptions({ categories, first, only }: { categories: AccountView[]; first: 'income' | 'expense'; only?: 'income' | 'expense' | null }) {
  const order: CategoryGroup[] = first === 'income' ? ['income', 'expense', 'held'] : ['expense', 'income', 'held'];
  return (
    <>
      {order.map((kind) => {
        const items = categories.filter((a) => groupOf(a) === kind && (!only || reclassSide(a) === only));
        if (items.length === 0) return null;
        return (
          <optgroup key={kind} label={GROUP_LABELS[kind]}>
            {items.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title}
              </option>
            ))}
          </optgroup>
        );
      })}
    </>
  );
}

export interface TxLocks {
  /** It paid or received an item (立替・請求): its kind, amount and 発生日 stay. */
  item: boolean;
  /** It is tied to a statement line: its kind, amount, day and accounts stay. */
  linked: boolean;
}

/** A new transaction's values: from a file of 証憑 (its 記帳して添付), or from a transaction copied (複製). */
export interface TxPrefill {
  kind?: TxKind;
  date?: string;
  amountYen?: number;
  accountId?: string | null;
  toAccountId?: string | null;
  categoryId?: string | null;
  toCategoryId?: string | null;
  counterparty?: string;
  memo?: string;
  department?: string;
}

/**
 * A new transaction takes its receipts' photos or PDFs in the form (2026-12-05, after freee's 取引の登録), sent once it is
 * saved; the form closes whatever the files did (sending again from here would make a second transaction), and one
 * not sent is said and added from the opened transaction. Not when 直す.
 */
/** A statement line the form registers (口座): what stays as the line has it. */
export interface StatementLineFixed {
  date: string;
  amountYen: number;
  accountId: string;
  direction: 'in' | 'out';
}

/** Values offered by a candidate of 口座 (前例・ルール), or a file of 証憑 to pick; `label` says where they came from. */
export interface TxOffer {
  seq: number;
  label: string;
  values: { categoryId?: string | null; counterparty?: string; department?: string; memo?: string };
  picked?: FileboxItemView | null;
}

/** What is kept of the form when it is left for another screen (heldForms.ts). */
interface TxHeld {
  kind: TxKind;
  date: string;
  ownAccrual: boolean;
  accrualDate: string;
  later: boolean;
  amount: string;
  accountId: string;
  toAccountId: string;
  categoryId: string;
  toCategoryId: string;
  counterparty: string;
  memo: string;
  department: string;
  reason: string;
  files: File[];
  picked: FileboxItemView | null;
  filled: string[];
  dateTouched: boolean;
  touched: ReadonlySet<Fillable>;
  token: string;
}

export function TxForm({
  accounts,
  editing,
  locks,
  onSaved,
  onContinue,
  onCancel,
  initial,
  copiedFrom,
  heading,
  submitLabel,
  kindNote,
  withReceipts = true,
  filebox = false,
  attachFiles,
  line,
  send,
  offer,
  fromInvoice = false,
  hold,
}: {
  accounts: AccountView[];
  editing: TxView | null;
  locks?: TxLocks;
  /** `after`: what happened to the files and the file of 証憑 chosen in the form (a new transaction only). */
  onSaved: (saved: TxDetailResponse, after?: AfterSave) => void;
  /**
   * 記帳して続ける (a new transaction only; absent: no such button): saved, the form stays open for the next one with the
   * kind, the day and the account, and says what it saved itself; the screen only reloads its list.
   */
  onContinue?: (saved: TxDetailResponse, after?: AfterSave) => void;
  /** Absent: no やめる (the form is one of the choices on its screen, as in 証憑). */
  onCancel?: () => void;
  initial?: TxPrefill;
  /** The number of the transaction copied (複製): said at the head of the form. */
  copiedFrom?: string;
  heading?: string;
  /** The button's words; from the 区分 chosen when it is a function (a statement line's: 「移動」で登録). */
  submitLabel?: string | ((kind: TxKind) => string);
  /** Why the form starts at the 区分 it does, under the choices (a statement line whose 摘要 was a move before). */
  kindNote?: string;
  /** The receipts' photos chosen in the form (帳簿's 記帳する); not in 証憑's own 記帳して添付. */
  withReceipts?: boolean;
  /** 証憑から選ぶ (2026-12-05): the part 証憑 is on and this person attaches (会計の確定). */
  filebox?: boolean;
  /** Files of 証憑 that go on the new transaction in the same request (証憑's 記帳して添付, 2026-12-19): all or nothing. */
  attachFiles?: { id: string; expectedVersion: number }[];
  /**
   * 明細の行から登録 (口座, 2026-12-12 A-3): the day, the amount and this account are the line's and stay; the kind is
   * the line's way (収入 for money in, 支出 for money out) or a move to or from another account (`initial.kind` 'move'
   * starts it there).
   */
  line?: StatementLineFixed;
  /** Sends the form instead of 帳簿's 記帳 (口座 registers the line): answers the saved transaction. */
  send?: (tx: TxDraft) => Promise<TxDetailResponse>;
  /** Values a candidate offers (前例・ルール・証憑), put into the fields still empty each time `seq` changes. */
  offer?: TxOffer | null;
  /** The document is a 請求書 (証憑の種類): an unpaid bill goes under まだ払っていない, which the form says (2026-12-19). */
  fromInvoice?: boolean;
  /**
   * 書きかけを残す (2026-12-26): the key what is typed is kept by when the screen is left, what the screen needs to open
   * the form again, and how it opens the form anew (破棄・元に戻す). Absent: nothing is kept.
   */
  hold?: { key: string; context?: unknown; onReset: () => void };
}) {
  const [left] = useState(() => heldValues<TxHeld>(hold?.key));
  const lineKind: TxKind | null = line ? (line.direction === 'in' ? 'income' : 'expense') : null;
  const [kind, setKind] = useState<TxKind>(left?.kind ?? editing?.kind ?? (initial?.kind === 'move' ? 'move' : null) ?? lineKind ?? initial?.kind ?? 'expense');
  const [date, setDate] = useState(left?.date ?? editing?.date ?? line?.date ?? initial?.date ?? todayInJapan());
  const [ownAccrual, setOwnAccrual] = useState(left?.ownAccrual ?? (editing ? editing.accrualDate !== editing.date : false));
  const [accrualDate, setAccrualDate] = useState(left?.accrualDate ?? editing?.accrualDate ?? '');
  /**
   * まだ払っていない・まだ受け取っていない (K1, 2026-12-19): a cost or an income that arose (請求書が届いた) and is paid or
   * received later. Kept as before — the day is the planned one and the 発生日 the day it arose — so the book counts it
   * as 未収・未払 until that day; paid on another day, 銀行明細 offers it on the bank's line and moves its day there.
   */
  const [later, setLater] = useState(left?.later ?? (editing ? editing.accrualDate !== editing.date && editing.date > todayInJapan() : false));
  const [amount, setAmount] = useState(left?.amount ?? (editing ? String(editing.amountYen) : line ? String(line.amountYen) : initial?.amountYen !== undefined ? String(initial.amountYen) : ''));
  const [accountId, setAccountId] = useState(left?.accountId ?? editing?.accountId ?? initial?.accountId ?? '');
  const [toAccountId, setToAccountId] = useState(left?.toAccountId ?? editing?.toAccountId ?? initial?.toAccountId ?? '');
  const [categoryId, setCategoryId] = useState(left?.categoryId ?? editing?.categoryId ?? initial?.categoryId ?? '');
  const [toCategoryId, setToCategoryId] = useState(left?.toCategoryId ?? editing?.toCategoryId ?? initial?.toCategoryId ?? '');
  const [counterparty, setCounterparty] = useState(left?.counterparty ?? editing?.counterparty ?? initial?.counterparty ?? '');
  const [memo, setMemo] = useState(left?.memo ?? editing?.memo ?? initial?.memo ?? '');
  const [department, setDepartment] = useState(left?.department ?? editing?.department ?? initial?.department ?? '');
  const [reason, setReason] = useState(left?.reason ?? '');
  const [pending, setPending] = useState<'open' | 'continue' | null>(null);
  const busy = pending !== null;
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const [token, setToken] = useState(() => left?.token ?? newClientToken());
  const [files, setFiles] = useState<File[]>(left?.files ?? []);
  const takesFiles = withReceipts && !editing;
  const picks = takesFiles && filebox;
  const [picked, setPicked] = useState<FileboxItemView | null>(left?.picked ?? null);
  const [filled, setFilled] = useState<string[]>(left?.filled ?? []);
  const [dateTouched, setDateTouched] = useState(left?.dateTouched ?? false);
  /** The fields the person chose or cleared: a 相手先 written before no longer fills them. */
  const [touched, setTouched] = useState<ReadonlySet<Fillable>>(() => left?.touched ?? new Set());
  const [suggestions, setSuggestions] = useState<TxSuggestion[]>([]);
  /** What 記帳して続ける saved (said at the head of the form, which stays open). */
  const [continued, setContinued] = useState<{ text: string; error: string | null } | null>(null);
  const [showCopied, setShowCopied] = useState(copiedFrom !== undefined);
  const amountRef = useRef<HTMLInputElement>(null);
  const ids = useId();
  const heldNow: TxHeld = { kind, date, ownAccrual, accrualDate, later, amount, accountId, toAccountId, categoryId, toCategoryId, counterparty, memo, department, reason, files, picked, filled, dateTouched, touched, token };
  const heldYen = parseYen(amount);
  const held = useHeldForm(hold?.key, heldNow, {
    what: '取引',
    label: [editing ? `${editing.number} の編集` : KINDS.find((k) => k.key === kind)?.label, counterparty.trim() || memo.trim(), heldYen === null ? '' : yen(heldYen)].filter(Boolean).join('・'),
    context: hold?.context,
  });

  // The 相手先 written before (read once; the form works without them when they cannot be read).
  useEffect(() => {
    if (editing) return;
    const ac = new AbortController();
    api<TxSuggestionsResponse>('GET', '/api/books/ledger/tx/suggestions', undefined, ac.signal)
      .then((r) => setSuggestions(r.suggestions))
      .catch(() => undefined);
    return () => ac.abort();
  }, [editing]);
  const byCounterparty = useMemo(() => {
    const out = new Map<string, Partial<Record<'income' | 'expense', TxSuggestion>>>();
    for (const s of suggestions) {
      const key = counterpartyKey(s.counterparty);
      out.set(key, { ...out.get(key), [s.kind]: out.get(key)?.[s.kind] ?? s });
    }
    return out;
  }, [suggestions]);
  const flows = kind === 'income' || kind === 'expense';
  const written = flows && !editing ? byCounterparty.get(counterpartyKey(counterparty)) : undefined;
  const match = flows ? (written?.[kind] ?? null) : null;
  /** A field's value from the 相手先 written before: only while it is empty and not touched. */
  const auto = (field: Fillable, own: string): string | null => (match && own === '' && !touched.has(field) && match[field] ? match[field] : null);
  // A line's own account is never filled from a 相手先 written before.
  const autoAccount = line ? null : auto('accountId', accountId);
  const autoCategory = auto('categoryId', categoryId);
  const autoDepartment = auto('department', department);
  const shownAccountId = autoAccount ?? accountId;
  const shownCategoryId = autoCategory ?? categoryId;
  const shownDepartment = autoDepartment ?? department;
  const autoFilled = FILLABLE.filter((f) => ({ accountId: autoAccount, categoryId: autoCategory, department: autoDepartment })[f.field] !== null).map((f) => f.label);
  /** Written before with the other kind only (a 協賛 typed while 支出 is chosen, say): said, nothing filled. */
  const otherKind = flows && !match && written ? (written[kind === 'income' ? 'expense' : 'income'] ?? null) : null;
  const touch = (field: Fillable) => setTouched((t) => (t.has(field) ? t : new Set([...t, field])));
  // A line's account stays where the line has it: the account of 収入・支出, the side of a move it is on (the money left
  // it on a line of money out, came into it on a line of money in); the other side of a move is chosen.
  const moveIn = line !== undefined && kind === 'move' && line.direction === 'in';
  const fixedFrom = line !== undefined && !moveIn;
  const fixedTo = moveIn;
  const formAccountId = line ? (moveIn ? accountId : line.accountId) : shownAccountId;
  const formToAccountId = moveIn ? line!.accountId : toAccountId;
  // A move from a statement line, its way in one line beside the bank's (2026-12-20): 普通預金 → 現金（この行は出金）.
  const moveWay = (() => {
    if (!line || kind !== 'move') return '';
    const titleOf = (id: string) => accounts.find((a) => a.id === id)?.title ?? '';
    const from = titleOf(formAccountId);
    const to = titleOf(formToAccountId);
    const way = line.direction === 'in' ? '入金' : '出金';
    return from && to ? `${from} → ${to}（この行は${way}）` : `${from || '？'} → ${to || '？'}（この行は${way}。${from ? '移す先' : '移す元'}の口座を選んでください）`;
  })();

  // A candidate's values (口座): into the fields that show nothing, never over what was typed or chosen (pressed on
  // purpose, so a field emptied by hand takes it too).
  const [offered, setOffered] = useState<string | null>(null);
  useEffect(() => {
    if (!offer) return;
    const v = offer.values;
    const done: string[] = [];
    if (v.categoryId && (autoCategory ?? categoryId) === '') {
      setCategoryId(v.categoryId);
      touch('categoryId');
      done.push('科目');
    }
    if (v.counterparty && counterparty.trim() === '') {
      setCounterparty(v.counterparty);
      done.push('相手先');
    }
    if (v.department && (autoDepartment ?? department).trim() === '') {
      setDepartment(v.department);
      touch('department');
      done.push('部局');
    }
    if (v.memo && memo.trim() === '') {
      setMemo(v.memo);
      done.push('摘要');
    }
    if (offer.picked && picks) pick(offer.picked);
    if (Object.values(v).some((x) => x)) setOffered(done.length > 0 ? `${offer.label}から${done.join('・')}を入力しました。` : `${offer.label}の値は、入力済みの欄には入力していません（そのままです）。`);
    // Only when a new candidate is chosen (`seq`); the fields' values are read as they are then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offer?.seq]);

  /** A file of 証憑 chosen: the fields not touched yet take its values (what was typed stays), and the form says which. */
  const pick = (item: FileboxItemView | null) => {
    setPicked(item);
    if (!item) {
      setFilled([]);
      return;
    }
    const f = fieldsOf(item);
    const done: string[] = [];
    if (f.date && isLater && !accrualDate) {
      // まだ払っていない: the document's day is the day the cost arose (請求日), not the planned one.
      setAccrualDate(f.date);
      done.push('費用が立った日');
    } else if (f.date && !isLater && !dateTouched && !line) {
      setDate(f.date);
      done.push('日付');
    }
    if (f.amountYen !== null && amount.trim() === '') {
      setAmount(String(f.amountYen));
      done.push('金額');
    }
    if (f.partner && counterparty.trim() === '') {
      setCounterparty(f.partner);
      done.push('相手先');
    }
    if (f.memo && memo.trim() === '') {
      setMemo(f.memo);
      done.push('摘要');
    }
    setFilled(done);
  };
  const chosen = [shownAccountId, toAccountId, shownCategoryId, toCategoryId];
  // In use, or already on the transaction (an account turned off since stays choosable for it).
  const usable = accounts.filter((a) => a.active || chosen.includes(a.id));
  const money = usable.filter((a) => a.money);
  const categories = usable.filter((a) => !a.money && (a.kind === 'income' || a.kind === 'expense' || isSuspenseAccount(a)));
  const sideOf = (id: string) => {
    const a = accounts.find((x) => x.id === id);
    const s = a ? reclassSide(a) : null;
    return s === 'income' || s === 'expense' ? s : null;
  };
  const sameKind = sideOf(shownCategoryId);
  /** 預り金・仮受金・仮払金 chosen for a 収入・支出: it moves money on its own day only (no 発生日 apart). */
  const chosenCategory = accounts.find((a) => a.id === shownCategoryId);
  const heldChosen = flows && isSuspenseAccount(chosenCategory);
  const advanceChosen = flows && isAdvanceAccount(chosenCategory);
  const itemLocked = locks?.item === true;
  const moneyLocked = locks?.linked === true;
  /** Whether 払った／まだ払っていない is asked: a 支出 (not 預り金…), not from a line, not locked. Money to come in is 請求管理's invoices. */
  const laterAsked = kind === 'expense' && !heldChosen && !line && !itemLocked && !moneyLocked;
  const isLater = laterAsked && later;
  const today = todayInJapan();
  const chooseLater = (on: boolean) => {
    setLater(on);
    if (on) {
      if (!accrualDate) setAccrualDate(date && date <= today ? date : today);
      // A day already gone is no planned day: it is chosen again.
      if (date <= today) setDate('');
    } else if (!date) {
      setDate(today);
    }
  };
  const noteOf = (id: string) => (id ? (accounts.find((a) => a.id === id)?.note ?? '') : '');

  /** After 記帳して続ける: the kind, the day and the account stay; the rest is emptied for the next one. */
  const next = (saved: TxDetailResponse, after: AfterSave | undefined) => {
    setAccountId(shownAccountId);
    setAmount('');
    setCounterparty('');
    setMemo('');
    setCategoryId('');
    setToCategoryId('');
    setDepartment('');
    setOwnAccrual(false);
    setAccrualDate('');
    setLater(false);
    setTouched(new Set());
    setFiles([]);
    setPicked(null);
    setFilled([]);
    setShowCopied(false);
    held.again();
    setContinued({ text: `${saved.tx.number} を記帳しました（${yen(saved.tx.amountYen)}）。${savedWords(after)}続けて次の取引を入力できます。`, error: afterError(after, '取引') });
    amountRef.current?.focus();
  };

  const save = async (mode: 'open' | 'continue') => {
    if (busy) return;
    const amountYen = parseYen(amount);
    if (amountYen === null) {
      setError({ message: yenProblem(amount, '3300'), field: 'amountYen' });
      return;
    }
    if (isLater) {
      if (!date || date <= today) {
        setError({ message: '払う予定の日は、明日以降の日付にしてください（今日までに払ったなら「払った」を選びます）。', field: 'date' });
        return;
      }
      if (!accrualDate || accrualDate >= date) {
        setError({ message: '費用が立った日（品物が届いた日・利用した日。分からなければ請求書の日付）を、払う予定の日より前の日付で入力してください。', field: 'accrualDate' });
        return;
      }
    } else if (flows && ownAccrual && !heldChosen && !accrualDate) {
      setError({ message: '発生日を入力してください（日付と同じなら「発生日が日付と違う」を外します）。', field: 'accrualDate' });
      return;
    }
    if (isLater && !formAccountId) {
      setError({ message: '払う口座を選んでください（決まっていなければ、払うつもりの口座で構いません。あとで直せます）。', field: 'accountId' });
      return;
    }
    const tx: TxDraft = {
      kind,
      date,
      accrualDate: isLater || (flows && ownAccrual && !heldChosen) ? accrualDate : null,
      amountYen,
      accountId: kind === 'reclass' ? null : formAccountId || null,
      toAccountId: kind === 'move' ? formToAccountId || null : null,
      categoryId: kind === 'move' ? null : shownCategoryId || null,
      toCategoryId: kind === 'reclass' ? toCategoryId || null : null,
      counterparty,
      memo,
      department: shownDepartment,
    };
    setPending(mode);
    setError(null);
    try {
      const saved = editing
        ? await api<TxDetailResponse>('PUT', `/api/books/ledger/tx/${encodeURIComponent(editing.id)}`, { expectedVersion: editing.version, reason, tx })
        : send
          ? await send(tx)
          : await api<TxDetailResponse>('POST', '/api/books/ledger/tx', { clientToken: token, tx, ...(attachFiles && attachFiles.length > 0 ? { filebox: attachFiles } : {}) });
      // Recorded: left from here on (the files are still being sent), it is not offered to be written again.
      held.finish();
      setToken(newClientToken());
      let after: AfterSave | undefined;
      if (takesFiles && (files.length > 0 || picked)) {
        let sent = 0;
        let uploadError: string | null = null;
        for (const file of files) {
          try {
            const body = new FormData();
            body.append('file', file, file.name);
            await apiForm(`/api/books/ledger/tx/${encodeURIComponent(saved.tx.id)}/receipts`, body);
            sent += 1;
          } catch (err) {
            uploadError = failureOf(err).message;
            break;
          }
        }
        // The file of 証憑 last: taken by another person since, it fails alone (the transaction and the files stay).
        const pickedError = picked ? await attachPicked(picked, { kind: 'tx', id: saved.tx.id }) : null;
        after = { sent, error: uploadError, picked: picked ? { item: picked, error: pickedError } : null };
      }
      if (mode === 'continue' && onContinue && !editing) {
        next(saved, after);
        onContinue(saved, after);
      } else {
        onSaved(saved, after);
      }
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.conflict ? `${f.message}（入力した内容は残っています）` : f.message, field: f.field });
    } finally {
      setPending(null);
    }
  };
  /** Ctrl+Enter (⌘+Enter on a Mac) saves from any field, as the main button does; not while a word is being converted. */
  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void save('open');
  };

  const fieldError = (...fields: string[]) =>
    error && error.field !== null && fields.includes(error.field) ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  /** A select of 口座 or 科目; `note`: the chosen 科目's 説明, under it. */
  const select = (label: string, value: string, set: (v: string) => void, field: string, options: ReactNode, testId: string, disabled = false, note = '') => (
    <>
      <label>
        {label}
        <select value={value} onChange={(e) => set(e.target.value)} aria-invalid={error?.field === field} aria-describedby={note ? `${ids}-${field}-note` : undefined} disabled={disabled} data-testid={testId}>
          <option value="">選んでください</option>
          {options}
        </select>
      </label>
      {note && (
        <p className="hint ledger-tx-note" id={`${ids}-${field}-note`} data-testid={`${testId}-note`}>
          {note}
        </p>
      )}
      {fieldError(field)}
    </>
  );
  const chooseAccount = (v: string) => {
    setAccountId(v);
    touch('accountId');
  };
  const chooseCategory = (v: string) => {
    setCategoryId(v);
    touch('categoryId');
  };
  /** The accounts of a select; a move's two sides each leave out the other's. */
  const moneyOptions = (except = '') =>
    money
      .filter((a) => a.id !== except)
      .map((a) => (
        <option key={a.id} value={a.id}>
          {a.title}
        </option>
      ));
  // The 相手先 written before, those of this kind first (a datalist filters them by what is typed).
  const counterpartyChoices = useMemo(() => {
    const first = suggestions.filter((s) => s.kind === kind);
    const seen = new Set<string>();
    return [...first, ...suggestions.filter((s) => s.kind !== kind)].filter((s) => {
      const key = counterpartyKey(s.counterparty);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [suggestions, kind]);
  // The fields shown for this kind; an error of another field is shown above the buttons.
  const shownErrorFields = ['kind', 'date', 'amountYen', 'counterparty', 'memo', 'department', ...(flows ? ['accrualDate', 'accountId', 'categoryId'] : kind === 'move' ? ['accountId', 'toAccountId'] : ['categoryId', 'toCategoryId']), ...(editing ? ['reason'] : [])];
  const kindHint = KINDS.find((k) => k.key === kind)?.hint ?? '';
  const submitWord = editing ? '変更を保存' : ((typeof submitLabel === 'function' ? submitLabel(kind) : submitLabel) ?? '記帳する');

  return (
    <form
      className="pay-form ledger-tx-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save('open');
      }}
      onKeyDown={onKeyDown}
      noValidate
      data-testid="tx-form"
    >
      <h2>{editing ? `${editing.number} を編集` : (heading ?? '記帳する')}</h2>
      {hold && <HeldLine form={held} disabled={busy} onReset={hold.onReset} />}
      {continued && (
        <p className="status ok" role="status" data-testid="tx-continued">
          {continued.text}
        </p>
      )}
      {continued?.error && (
        <p className="status error" role="alert">
          {continued.error}
        </p>
      )}
      {showCopied && copiedFrom && (
        <p className="hint" data-testid="tx-copied">
          {copiedFrom} の区分・金額・口座・科目・相手先・摘要・部局を入力しました。日付は今日です。元の取引の領収書は付きません。
        </p>
      )}
      {itemLocked && <p className="hint">立替・請求の返金や入金でできた取引です。区分・金額・発生日を変更するときは、取り消してもう一度返金・入金してください。</p>}
      {moneyLocked && <p className="hint">明細の行と結び付いています。区分・金額・日付・口座を変更するときは、先に結び付けを解除してください。</p>}
      {line && (
        <p className="hint" data-testid="tx-line-fixed">
          明細の行から登録します。日付・金額・口座は明細のとおりです。口座の間の移動（引き出し・振替）なら「移動」を選びます。
        </p>
      )}
      {offered && (
        <p className="status info" role="status" data-testid="tx-offered">
          {offered}
        </p>
      )}
      <fieldset className="ledger-tx-kinds" disabled={itemLocked || moneyLocked} aria-describedby={`${ids}-kind-hint`}>
        <legend>区分</legend>
        <div className="ledger-tx-kind-row">
          {KINDS.filter((k) => !line || k.key === lineKind || k.key === 'move').map((k) => (
            <label key={k.key} className="ledger-tx-kind">
              <input type="radio" name="tx-kind" value={k.key} checked={kind === k.key} onChange={() => setKind(k.key)} data-testid={`tx-kind-${k.key}`} />
              <span>{k.label}</span>
            </label>
          ))}
        </div>
        <p className="hint" id={`${ids}-kind-hint`} data-testid="tx-kind-hint">
          {kindHint}
        </p>
        {kindNote && (
          <p className="hint" data-testid="tx-kind-note">
            {kindNote}
          </p>
        )}
      </fieldset>
      {fieldError('kind')}
      {laterAsked && (
        <fieldset className="ledger-tx-kinds ledger-tx-paid" aria-describedby={`${ids}-later-hint`} data-testid="tx-paid">
          <legend>お金を払ったか</legend>
          <div className="ledger-tx-paid-row">
            <label className="ledger-tx-paid-opt">
              <input type="radio" name="tx-paid" checked={!later} onChange={() => chooseLater(false)} data-testid="tx-paid-done" />
              <span>払った</span>
            </label>
            <label className="ledger-tx-paid-opt">
              <input type="radio" name="tx-paid" checked={later} onChange={() => chooseLater(true)} data-testid="tx-paid-later" />
              <span>まだ払っていない（後で払う）</span>
            </label>
          </div>
          <p className="hint" id={`${ids}-later-hint`} data-testid="tx-later-hint">
            {later
              ? '届いた請求書など、費用は立ったがまだ払っていないもの。払う予定の日までは「未払」として数え、その日が来ると口座から払ったものとして数えます。払ったら、この取引を開いて「清算済にする」を押し、払った日を入れます（銀行明細を使っているなら、明細の行と結び付けるだけで払った日に直ります）。'
              : 'もう口座や現金から払ったもの。届いた請求書をまだ払っていないなら「まだ払っていない」を選びます。'}
          </p>
          {!later && (fromInvoice || picked?.kind === 'invoice') && (
            <p className="hint" data-testid="tx-invoice-later">
              証憑は請求書です。まだ払っていないなら「まだ払っていない」を選びます（請求書の日付が、費用が立った日に入ります。品物が届いた日が違うときは、その日に直します）。
            </p>
          )}
        </fieldset>
      )}
      <div className="ledger-tx-pair">
        <div className="ledger-tx-cell">
          <label>
            {isLater ? '払う予定の日（支払期限など）' : `${DATE_LABELS[kind]}（日付）`}
            <input
              type="date"
              value={date}
              onChange={(e) => {
                setDate(e.target.value);
                setDateTouched(true);
              }}
              aria-invalid={error?.field === 'date'}
              disabled={moneyLocked || line !== undefined}
              data-testid="tx-date"
            />
            <span className="hint">{isLater ? 'この日まで未払として数えます。' : 'お金が動いた日。出納帳と口座の残高はこの日で数えます。'}</span>
          </label>
          {laterAsked && !later && date > today && (
            <p className="hint" data-testid="tx-future-note">
              未来の日付です。まだ払っていないなら、上で「まだ払っていない」を選びます。
            </p>
          )}
          {!isLater && !line && !moneyLocked && kind !== 'reclass' && date > today && (
            <p className="hint" data-testid="tx-future-balance">
              口座の残高には、この日が来てから入ります（今日の残高は変わりません）。
            </p>
          )}
          {fieldError('date')}
        </div>
        <div className="ledger-tx-cell">
          <label>
            金額（円）
            <YenInput ref={amountRef} value={amount} onValue={setAmount} aria-invalid={error?.field === 'amountYen'} disabled={itemLocked || moneyLocked || line !== undefined} data-testid="tx-amount" />
          </label>
          {fieldError('amountYen')}
        </div>
      </div>
      {heldChosen && (
        <p className="hint" data-testid="tx-held-note">
          {advanceChosen
            ? `仮払金は収支に入りません。${kind === 'income' ? 'お釣りなどが戻った' : '渡した'}日を日付にして記帳し、貸借対照表の「仮払」に出ます。精算したら、付け替えで仮払金から支出の科目へ移します。`
            : `預り金・仮受金は収支に入りません。${kind === 'income' ? '預かった' : '渡した・返した'}日を日付にして記帳し、貸借対照表の「預り」に出ます。`}
        </p>
      )}
      {isLater && (
        <>
          <label>
            費用が立った日（品物が届いた日・利用した日）
            <input type="date" value={accrualDate} onChange={(e) => setAccrualDate(e.target.value)} aria-invalid={error?.field === 'accrualDate'} data-testid="tx-accrual" />
            <span className="hint">分からなければ、請求書の日付を入力します。年度と番号はこの日で決まります。</span>
          </label>
          {fieldError('accrualDate')}
        </>
      )}
      {flows && !heldChosen && !isLater && (
        <>
          <label className="ledger-tx-check">
            <input
              type="checkbox"
              checked={ownAccrual}
              disabled={itemLocked}
              onChange={(e) => {
                setOwnAccrual(e.target.checked);
                if (e.target.checked && !accrualDate) setAccrualDate(date);
              }}
              data-testid="tx-accrual-toggle"
            />
            発生日が日付と違う（先月の費用を今月払った、など）
          </label>
          {ownAccrual && (
            <label>
              発生日
              <input type="date" value={accrualDate} onChange={(e) => setAccrualDate(e.target.value)} aria-invalid={error?.field === 'accrualDate'} disabled={itemLocked} data-testid="tx-accrual" />
              <span className="hint">費用・収入が立った日。年度と番号はこの日で決まります。</span>
            </label>
          )}
          {fieldError('accrualDate')}
        </>
      )}
      <div className="ledger-tx-cell">
        <label>
          相手先
          <input
            type="text"
            value={counterparty}
            maxLength={BOOKS_LIMITS.counterparty}
            onChange={(e) => setCounterparty(e.target.value)}
            aria-invalid={error?.field === 'counterparty'}
            list={counterpartyChoices.length > 0 ? `${ids}-counterparties` : undefined}
            autoComplete="off"
            aria-describedby={`${ids}-counterparty-note`}
            data-testid="tx-counterparty"
          />
          {counterpartyChoices.length > 0 && (
            <datalist id={`${ids}-counterparties`} data-testid="tx-counterparty-choices">
              {counterpartyChoices.map((s) => (
                <option key={`${s.kind}:${s.counterparty}`} value={s.counterparty} />
              ))}
            </datalist>
          )}
          <span className="hint">{COUNTERPARTY_HINTS[kind]}</span>
        </label>
        {/* What the 相手先 written before put in (read out when it changes), or that it was written with the other kind. */}
        <p className="hint ledger-tx-note" id={`${ids}-counterparty-note`} aria-live="polite" data-testid="tx-suggested">
          {match && autoFilled.length > 0
            ? `前回の「${match.counterparty}」（${match.date}・${match.number}）から${autoFilled.join('・')}を入力しました。`
            : otherKind
              ? `「${otherKind.counterparty}」は前回、${otherKind.kind === 'income' ? '収入' : '支出'}で記帳しています（${otherKind.date}・${otherKind.number}）。区分を確認してください。`
              : ''}
        </p>
        {fieldError('counterparty')}
      </div>
      {kind === 'expense' && (
        <>
          {select(isLater ? '払う口座' : '払った口座', formAccountId, chooseAccount, 'accountId', moneyOptions(), 'tx-account', moneyLocked || fixedFrom)}
          {select('科目', shownCategoryId, chooseCategory, 'categoryId', <CategoryOptions categories={categories} first="expense" />, 'tx-category', false, noteOf(shownCategoryId))}
        </>
      )}
      {kind === 'income' && (
        <>
          {select('入った口座', formAccountId, chooseAccount, 'accountId', moneyOptions(), 'tx-account', moneyLocked || fixedFrom)}
          {select('科目', shownCategoryId, chooseCategory, 'categoryId', <CategoryOptions categories={categories} first="income" />, 'tx-category', false, noteOf(shownCategoryId))}
        </>
      )}
      {kind === 'move' && (
        <>
          {select('移す元の口座', line ? formAccountId : accountId, chooseAccount, 'accountId', moneyOptions(formToAccountId), 'tx-account', moneyLocked || fixedFrom)}
          {select('移す先の口座', formToAccountId, setToAccountId, 'toAccountId', moneyOptions(line ? formAccountId : accountId), 'tx-to-account', moneyLocked || fixedTo)}
          {moveWay && (
            <p className="hint" data-testid="tx-move-way">
              {moveWay}
            </p>
          )}
        </>
      )}
      {kind === 'reclass' && (
        <>
          {select(
            '付け替える元の科目',
            categoryId,
            (v) => {
              // The other side stays on the same side (income or 預り金・仮受金 together, spending with spending).
              if (toCategoryId && sideOf(toCategoryId) !== sideOf(v)) setToCategoryId('');
              chooseCategory(v);
            },
            'categoryId',
            <CategoryOptions categories={categories} first="expense" />,
            'tx-category',
            false,
            noteOf(categoryId),
          )}
          {select(
            '付け替える先の科目',
            toCategoryId,
            setToCategoryId,
            'toCategoryId',
            <CategoryOptions categories={categories.filter((a) => a.id !== categoryId)} first={sameKind ?? 'expense'} only={sameKind} />,
            'tx-to-category',
            false,
            noteOf(toCategoryId),
          )}
          <p className="hint">収入どうし・支出どうしの科目のあいだで移します。金額の一部だけを移すときにも使います。仮受金の中身が分かったら仮受金から収入の科目へ、仮払金を精算したら仮払金から支出の科目へ移します。</p>
        </>
      )}
      <label>
        摘要
        <input type="text" value={memo} maxLength={BOOKS_LIMITS.memo} onChange={(e) => setMemo(e.target.value)} aria-invalid={error?.field === 'memo'} data-testid="tx-memo" />
        <span className="hint">何のお金か</span>
      </label>
      {fieldError('memo')}
      <label>
        部局
        <input
          type="text"
          value={shownDepartment}
          maxLength={BOOKS_LIMITS.department}
          onChange={(e) => {
            setDepartment(e.target.value);
            touch('department');
          }}
          list="ledger-tx-departments"
          autoComplete="off"
          aria-invalid={error?.field === 'department'}
          data-testid="tx-department"
        />
        <datalist id="ledger-tx-departments">
          {departmentChoices().map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
        <span className="hint">どの部局・課のお金か。利息や手数料のような委員会全体のお金は、空のままで構いません。</span>
      </label>
      {fieldError('department')}
      {picks && <FileboxPick picked={picked} onPick={pick} filled={filled} />}
      {takesFiles && <ReceiptPicker files={files} onFiles={setFiles} max={BOOKS_LIMITS.receipts - (picked ? 1 : 0)} hint="記帳したあとで、この取引に付けます。" testId="tx-files" />}
      {editing && (
        <>
          <label>
            変更する理由（記録に残ります）
            <input type="text" value={reason} maxLength={LEDGER_LIMITS.reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} data-testid="tx-reason" />
          </label>
          {fieldError('reason')}
        </>
      )}
      {error && (error.field === null || !shownErrorFields.includes(error.field)) && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} aria-keyshortcuts="Control+Enter Meta+Enter" data-testid="tx-submit">
          {pending === 'open' ? (takesFiles && (files.length > 0 || picked) ? '保存して領収書を添付中…' : '保存中…') : submitWord}
        </button>
        {onContinue && !editing && (
          <button type="button" className="secondary" disabled={busy} onClick={() => void save('continue')} data-submits data-testid="tx-submit-continue">
            {pending === 'continue' ? '保存中…' : '記帳して続ける'}
          </button>
        )}
        {onCancel && (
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
        )}
      </div>
      <p className="hint ledger-tx-keys">{SAVE_KEYS} でも「{submitWord}」を押したことになります。</p>
    </form>
  );
}
