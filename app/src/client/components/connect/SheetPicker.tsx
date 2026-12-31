import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { columnNames, guessColumns, guessHeader, parsePastedTable, TABLE_ROWS_MAX, tablePeople, tableWidth, type BatchSkipped, type ConnectView, type SheetReadResponse, type TablePerson, type TableRow } from '../../../shared/connect';
import { CsvError } from '../../../shared/organizations';
import { api, toFailure } from '../../api';
import { n } from './count';
import { carryOff, contentKey } from './sheetRows';

// 「シートから選ぶ」 under the 宛先 of the mail and the official LINE forms (2026-12-31), folded like 「ラベルで選ぶ」: the
// address of a Google spreadsheet, or a table pasted from one → which columns hold what (guessed, and changed here) →
// the rows with ticks → what to do with them, which the form around it gives (MailSheetPicker, LineSheetPicker).
// Nothing is sent from here. What was read is kept by the form (useSheetPick), so it is still there after the form
// showed what will be sent and came back.

export interface PickedTable {
  /** Where the rows are from: 「協賛先一覧 › シート1」 or 「貼り付けた表」. */
  source: string;
  columns: string[];
  people: TablePerson[];
  /** Rows that cannot be sent to (no address, no conversation), with the reason. */
  skipped: BatchSkipped[];
}

/** One row as the list shows it: whom it goes to, or why it cannot be ticked. */
export interface RowState {
  ok: boolean;
  detail: string;
  /** Whom it goes to, to tell rows of the same recipient (an address in lower case, a conversation). */
  who: string[];
}

interface Loaded {
  title: string;
  source: string;
  url: string | null;
  tabs: { id: number; title: string }[];
  tabId: number | null;
  rows: TableRow[];
}

const FILTER_FROM = 12;
/** Rows drawn at once; the rest with a button (all of them are counted and ticked). */
const SHOWN = 200;
const fold = (s: string) => s.normalize('NFKC').toLowerCase();

type ColumnOf = 'address' | 'name';
const NOT_CHOSEN = { address: false, name: false };

/** What the picker holds, kept by the form around it. `isRecipient`: a cell that names one, for a table without addresses. */
export function useSheetPick(sheetAccount: string | null, isRecipient?: (cell: string) => boolean) {
  const [open, setOpen] = useState(false);
  // Until the person picks one: the URL where a sheet can be read (the LINE form learns that only after it opened).
  const [chosenHow, setHow] = useState<'url' | 'paste' | null>(null);
  const how = chosenHow ?? (sheetAccount ? 'url' : 'paste');
  const [url, setUrl] = useState('');
  const [pasted, setPasted] = useState('');
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [header, setHeader] = useState<number | null>(null);
  const [columns, setColumns] = useState<Record<ColumnOf, number | null>>({ address: null, name: null });
  // The columns a person chose: another header row does not change them.
  const [chosen, setChosen] = useState(NOT_CHOSEN);
  // What stayed and what did not when the same sheet was read again.
  const [note, setNote] = useState<string | null>(null);
  const last = useRef<Loaded | null>(null);
  const [filter, setFilter] = useState('');
  const [off, setOff] = useState<ReadonlySet<number>>(new Set());
  const [shown, setShown] = useState(SHOWN);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function take(next: Loaded) {
    // The same sheet again: what was chosen stays, as far as it is still there.
    const before = last.current && next.url !== null && last.current.url === next.url && last.current.tabId === next.tabId ? last.current : null;
    last.current = next;
    const names = before && header !== null ? contentKey(before.rows[header]?.cells ?? []) : null;
    const found = names === null ? -1 : next.rows.findIndex((r) => contentKey(r.cells) === names);
    const same = before !== null && (header === null || found >= 0);
    const at = same ? (header === null ? null : found) : guessHeader(next.rows, isRecipient);
    const carried = before ? carryOff(before.rows.slice(header === null ? 0 : header + 1), off, next.rows.slice(at === null ? 0 : at + 1)) : null;
    setLoaded(next);
    setHeader(at);
    if (!same) {
      setColumns(guessColumns(next.rows, at));
      setChosen(NOT_CHOSEN);
    }
    setOff(carried?.off ?? new Set());
    setNote(
      carried &&
        `再読み込みしました。${same ? '' : '見出しの行が変わったため、列を選び直しました。確認してください。'}${carried.added > 0 ? `新しい行が ${n(carried.added)} 行あります${carried.off.size > 0 ? '（選択していません）' : ''}。` : ''}`,
    );
    setFilter('');
    setShown(SHOWN);
    setError(next.rows.length === 0 ? `「${next.title}」には、読み取れる行がありません。` : null);
  }

  function chooseHeader(at: number | null) {
    const guess = guessColumns(loaded?.rows ?? [], at);
    setHeader(at);
    setColumns({ address: chosen.address ? columns.address : guess.address, name: chosen.name ? columns.name : guess.name });
    setNote(null);
  }

  function chooseColumn(which: ColumnOf, at: number | null) {
    setColumns({ ...columns, [which]: at });
    setChosen({ ...chosen, [which]: true });
    setNote(null);
  }

  /** As before anything was read. */
  function clear() {
    last.current = null;
    setLoaded(null);
    setError(null);
    setNote(null);
    setOpen(false);
  }

  async function readSheet(address: string, tab?: number) {
    if (busy) return;
    if (tab === undefined) setLoaded(null);
    if (!address.trim()) {
      setError('スプレッドシートの URL を貼り付けてください。');
      return;
    }
    // What was pressed is disabled while the sheet is read, and loses the keyboard: it gets it back.
    const pressed = document.activeElement;
    setBusy(true);
    setError(null);
    try {
      const r = await api<SheetReadResponse>('POST', '/api/connect/sheet', { url: address.trim(), ...(tab === undefined ? {} : { tab }) });
      take({ title: r.title || 'スプレッドシート', source: `${r.title || 'スプレッドシート'} › ${r.tab.title}`.slice(0, 400), url: address.trim(), tabs: r.tabs, tabId: r.tab.id, rows: r.rows });
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && pressed instanceof HTMLElement) pressed.focus({ preventScroll: true });
      });
    }
  }

  function readPasted(text: string) {
    setLoaded(null);
    try {
      const rows = parsePastedTable(text);
      if (rows.length === 0) setError('表を貼り付けてください。スプレッドシートで範囲を選んでコピーすると、そのまま貼り付けられます。');
      else take({ title: '貼り付けた表', source: '貼り付けた表', url: null, tabs: [], tabId: null, rows });
    } catch (err) {
      setError(err instanceof CsvError ? err.message : '表として読み取れませんでした。スプレッドシートからコピーして貼り付けてください。');
    }
  }

  return { open, setOpen, how, setHow, url, setUrl, pasted, setPasted, loaded, header, chooseHeader, columns, chooseColumn, note, filter, setFilter, off, setOff, shown, setShown, busy, error, setError, readSheet, readPasted, clear };
}
export type SheetPick = ReturnType<typeof useSheetPick>;

/**
 * What was read as rows with their recipients, and those that are ticked as a table. The form asks for it, so that it
 * can go by the ticks as they are now. `rowState`: stable while its answers are the same.
 */
export function useSheetTable({ loaded, header, columns, off }: SheetPick, rowState: (person: TablePerson) => RowState) {
  const names = useMemo(() => (loaded ? columnNames(header === null ? null : (loaded.rows[header]?.cells ?? []), tableWidth(loaded.rows)) : []), [loaded, header]);
  const people = useMemo(() => (loaded ? tablePeople(loaded.rows, header, columns) : []), [loaded, header, columns]);
  const states = useMemo(() => people.map((person) => ({ person, ...rowState(person) })), [people, rowState]);
  return useMemo(() => {
    const usable = states.filter((s) => s.ok);
    const picked = usable.filter((s) => !off.has(s.person.line));
    const table: PickedTable | null = loaded && { source: loaded.source, columns: names, people: picked.map((s) => s.person), skipped: states.filter((s) => !s.ok).map((s) => ({ line: s.person.line, title: s.person.title, reason: s.detail })) };
    const seen = new Set<string>();
    let repeated = 0;
    for (const s of picked) {
      if (s.who.some((w) => seen.has(w))) repeated += 1;
      for (const w of s.who) seen.add(w);
    }
    return { names, states, usable, picked, repeated, table };
  }, [loaded, names, states, off]);
}
export type SheetTable = ReturnType<typeof useSheetTable>;

/** Under the rows, once the form goes to them: a tick changes whom it goes to. */
export function MergingHint({ rows, people = '' }: { rows: number; people?: string }) {
  return (
    <p className="field-hint" data-testid="sheet-live">
      {rows > 0 ? `選んだ ${n(rows)} 行${people}が、そのまま差し込み送信の宛先になります。` : '行を選ぶと、そのまま差し込み送信の宛先になります。'}
    </p>
  );
}

export function SheetPicker({
  testId,
  view,
  pick,
  sheet,
  mail,
  nameLabel,
  chooser,
  renderUse,
  disabled,
}: {
  testId: string;
  view: ConnectView;
  pick: SheetPick;
  sheet: SheetTable;
  /** Asks for the column of the mail addresses (the official LINE has none). */
  mail: boolean;
  nameLabel: string;
  /** Shown under a row: a way to say who it is (the official LINE). */
  chooser?: (person: TablePerson, state: RowState) => ReactNode;
  /** What can be done with the ticked rows. */
  renderUse: (table: PickedTable) => ReactNode;
  disabled: boolean;
}) {
  const { how, url, pasted, loaded, header, columns, filter, off, shown, busy, error } = pick;
  const [copied, setCopied] = useState(false);
  const id = useId();
  // What was read is under what was pressed, often below the edge of the compose window: it is brought into view.
  const loadedLine = useRef<HTMLParagraphElement>(null);
  const before = useRef(loaded);
  useEffect(() => {
    if (loaded && loaded !== before.current) loadedLine.current?.scrollIntoView({ block: 'start' });
    before.current = loaded;
  }, [loaded]);

  const { names, states, usable, picked, repeated, table } = sheet;
  const q = fold(filter.trim());
  const matching = q ? states.filter((s) => s.person.cells.some((c) => fold(c).includes(q)) || fold(s.detail).includes(q)) : states;
  const left = states.length - usable.length;
  const headerRow = header === null ? null : loaded?.rows[header];
  const firstRow = loaded?.rows[0];

  /** Ticks exactly these rows. */
  function tickOnly(lines: Set<number>) {
    pick.setOff(new Set(usable.map((s) => s.person.line).filter((l) => !lines.has(l))));
  }
  function tick(line: number, on: boolean) {
    const next = new Set(off);
    if (on) next.delete(line);
    else next.add(line);
    pick.setOff(next);
  }

  const locked = disabled || busy;
  const columnOptions = names.map((name, i) => (
    <option key={i} value={i}>
      {name}
    </option>
  ));
  const at = (value: string) => (value === '' ? null : Number(value));
  const tabPicker = loaded?.url && loaded.tabs.length > 1 && (
    <div>
      <label htmlFor={`${id}-tab`}>シート（タブ）</label>
      <select id={`${id}-tab`} value={loaded.tabId ?? ''} onChange={(e) => void pick.readSheet(loaded.url!, Number(e.target.value))} disabled={locked} data-testid="sheet-tab">
        {loaded.tabs.map((t) => (
          <option key={t.id} value={t.id}>
            {t.title}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <details className="line-to-list label-pick sheet-pick" data-testid={testId} open={pick.open} onToggle={(e) => pick.setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary id={`${testId}-open`}>シートから選ぶ</summary>
      {view.sheetAccount && (
        <fieldset className="label-pick-source" disabled={locked}>
          <legend>読み込み方</legend>
          {(
            [
              ['url', 'スプレッドシートの URL'],
              ['paste', '表を貼り付ける'],
            ] as const
          ).map(([value, label]) => (
            <label key={value} className="confirm-check plain">
              <input
                type="radio"
                name={`${id}-how`}
                checked={how === value}
                onChange={() => {
                  pick.setHow(value);
                  pick.setError(null);
                }}
                data-testid={`sheet-how-${value}`}
              />
              {label}
            </label>
          ))}
        </fieldset>
      )}
      {how === 'url' && view.sheetAccount ? (
        <div className="sheet-pick-load">
          <label htmlFor={`${id}-url`}>スプレッドシートの URL</label>
          <div className="sheet-pick-row">
            <input
              id={`${id}-url`}
              type="url"
              inputMode="url"
              autoComplete="off"
              value={url}
              placeholder="https://docs.google.com/spreadsheets/d/…"
              onChange={(e) => pick.setUrl(e.target.value)}
              onKeyDown={(e) => {
                // Enter reads the sheet; it never sends the form around it.
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                e.preventDefault();
                void pick.readSheet(url);
              }}
              disabled={locked}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-error` : `${id}-share`}
              data-testid="sheet-url"
            />
            <button type="button" className="secondary" onClick={() => void pick.readSheet(url)} disabled={locked} data-testid="sheet-load">
              {busy ? '読み込み中…' : '読み込む'}
            </button>
          </div>
          <div className="field-hint" id={`${id}-share`}>
            先に、スプレッドシートの［共有］で、次のアドレスを「閲覧者」に追加してください。
            <span className="sheet-pick-account">
              <code data-testid="sheet-account">{view.sheetAccount}</code>
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  void navigator.clipboard?.writeText(view.sheetAccount!).then(
                    () => setCopied(true),
                    () => setCopied(false),
                  );
                }}
              >
                {copied ? 'コピーしました' : 'コピー'}
              </button>
            </span>
            追加したシートは、URL を知っていて、メールか公式LINE を送信できる委員なら、ここから読み込めます。
          </div>
        </div>
      ) : (
        <div className="sheet-pick-load">
          <label htmlFor={`${id}-paste`}>表（見出しの行も一緒にコピーします）</label>
          <textarea
            id={`${id}-paste`}
            rows={4}
            value={pasted}
            onChange={(e) => pick.setPasted(e.target.value)}
            onPaste={(e) => {
              // Into an empty field, the table is read at once.
              const text = e.clipboardData.getData('text/plain');
              if (pasted.trim() !== '' || !text.trim()) return;
              e.preventDefault();
              pick.setPasted(text);
              pick.readPasted(text);
            }}
            disabled={locked}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            data-testid="sheet-paste"
          />
          <button type="button" className="secondary" onClick={() => pick.readPasted(pasted)} disabled={locked} data-testid="sheet-read-pasted">
            読み込む
          </button>
        </div>
      )}
      {error && (
        <p className="field-error" role="alert" id={`${id}-error`} data-testid="sheet-error">
          {error}
        </p>
      )}
      {!loaded && <p className="field-hint">一度に {n(TABLE_ROWS_MAX)} 行まで読み込めます。読み込んだだけでは送信されません。</p>}
      {loaded && (
        <p className="sheet-pick-loaded" role="status" ref={loadedLine} data-testid="sheet-loaded">
          <strong>「{loaded.title}」を読み込みました</strong>
          {loaded.url && (
            <button type="button" className="quiet" onClick={() => void pick.readSheet(loaded.url!, loaded.tabId ?? undefined)} disabled={locked}>
              再読み込み
            </button>
          )}
        </p>
      )}
      {loaded && pick.note && (
        <p className="field-hint" role="status" data-testid="sheet-note">
          {pick.note}
        </p>
      )}
      {loaded?.rows.length === 0 && tabPicker && <div className="sheet-pick-columns">{tabPicker}</div>}
      {loaded && loaded.rows.length > 0 && table && (
        <>
          <div className="sheet-pick-columns">
            {tabPicker}
            <div>
              <label htmlFor={`${id}-header`}>見出しの行</label>
              <select
                id={`${id}-header`}
                value={header ?? ''}
                onChange={(e) => pick.chooseHeader(at(e.target.value))}
                disabled={locked}
                aria-describedby={headerRow ? `${id}-header-hint` : undefined}
                data-testid="sheet-header"
              >
                <option value="">なし（1 行目から宛先）</option>
                {loaded.rows.slice(0, 10).map((r, i) => (
                  <option key={r.line} value={i}>
                    {r.line} 行目：{r.cells.filter((c) => c !== '').join('・').slice(0, 40)}
                  </option>
                ))}
              </select>
            </div>
            {mail && (
              <div>
                <label htmlFor={`${id}-address`}>メールアドレスの列</label>
                <select id={`${id}-address`} value={columns.address ?? ''} onChange={(e) => pick.chooseColumn('address', at(e.target.value))} disabled={locked} data-testid="sheet-address-column">
                  <option value="">（選んでください）</option>
                  {columnOptions}
                </select>
              </div>
            )}
            <div>
              <label htmlFor={`${id}-name`}>{nameLabel}</label>
              <select id={`${id}-name`} value={columns.name ?? ''} onChange={(e) => pick.chooseColumn('name', at(e.target.value))} disabled={locked} data-testid="sheet-name-column">
                <option value="">{mail ? '（なし）' : '（選んでください）'}</option>
                {columnOptions}
              </select>
            </div>
          </div>
          {headerRow && firstRow && (
            <p className="field-hint" id={`${id}-header-hint`} data-testid="sheet-header-hint">
              見出しの行{firstRow.line < headerRow.line ? `と、その上の行（${n(firstRow.line)}〜${n(headerRow.line)} 行目）` : `（${n(headerRow.line)} 行目）`}には送信しません。
            </p>
          )}
          {states.length > FILTER_FROM && (
            <>
              <label className="sr-only" htmlFor={`${id}-filter`}>
                行を中身で絞り込む
              </label>
              <input
                id={`${id}-filter`}
                type="search"
                value={filter}
                placeholder="行を中身で絞り込む（どの列でも）"
                onChange={(e) => {
                  pick.setFilter(e.target.value);
                  pick.setShown(SHOWN);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.preventDefault();
                }}
                disabled={locked}
                data-testid="sheet-filter"
              />
            </>
          )}
          <p className="label-pick-count" role="status" data-testid="sheet-count">
            {n(states.length)} 行のうち {n(picked.length)} 行を選択中
            {left > 0 && (
              <span className="hint">
                （{mail ? 'アドレスを読み取れない' : '相手が決まっていない'} {n(left)} 行は入りません）
              </span>
            )}
          </p>
          {repeated > 0 && (
            <p className="field-hint caution" data-testid="sheet-repeated">
              同じ宛先の行が {n(repeated)} 行あります。1 行に 1 通ずつ送信すると、同じ相手に 2 通以上届きます。
            </p>
          )}
          {usable.length > 1 && (
            <div className="label-pick-bulk">
              {q !== '' && (
                <button type="button" className="quiet" onClick={() => tickOnly(new Set(matching.filter((s) => s.ok).map((s) => s.person.line)))} disabled={locked || !matching.some((s) => s.ok)} data-testid="sheet-only-shown">
                  絞り込んだ {n(matching.filter((s) => s.ok).length)} 行だけ選ぶ
                </button>
              )}
              <button type="button" className="quiet" onClick={() => pick.setOff(new Set())} disabled={locked || picked.length === usable.length}>
                すべて選ぶ
              </button>
              <button type="button" className="quiet" onClick={() => tickOnly(new Set())} disabled={locked || picked.length === 0} data-testid="sheet-none">
                すべて解除
              </button>
            </div>
          )}
          {states.length === 0 ? (
            <p className="hint" role="status">
              見出しの行より下に、宛先の行がありません。
            </p>
          ) : matching.length === 0 ? (
            <p className="hint" role="status">
              「{filter.trim()}」を含む行はありません。
            </p>
          ) : (
            <ul className="broadcast-list" aria-label="読み込んだ行">
              {matching.slice(0, shown).map((s) => (
                <li key={s.person.line}>
                  <label>
                    <input type="checkbox" checked={s.ok && !off.has(s.person.line)} onChange={(e) => tick(s.person.line, e.target.checked)} disabled={locked || !s.ok} data-testid="sheet-row" />
                    {s.person.title}
                    <span className="hint">
                      {' '}
                      {n(s.person.line)} 行目・{s.detail}
                    </span>
                  </label>
                  {chooser?.(s.person, s)}
                </li>
              ))}
              {matching.length > shown && (
                <li>
                  <button type="button" className="quiet" onClick={() => pick.setShown((v) => v + SHOWN)}>
                    続きを表示（残り {n(matching.length - shown)} 行）
                  </button>
                </li>
              )}
            </ul>
          )}
          {!busy && !error && renderUse(table)}
        </>
      )}
    </details>
  );
}
