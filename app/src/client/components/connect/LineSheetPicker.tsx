import { useCallback, useId, useMemo, useState } from 'react';
import { lineMatcher, type BatchSkipped, type ConnectView, type TablePerson } from '../../../shared/connect';
import type { BroadcastRecipientView } from '../../../shared/line';
import { n } from './count';
import { MergingHint, SheetPicker, useSheetPick, useSheetTable, type RowState, type SheetPick, type SheetTable } from './SheetPicker';
import { contentKey } from './sheetRows';

// 「シートから選ぶ」 of the official LINE form (2026-12-31). A sheet does not know who a LINE conversation is: the name of
// each row is looked for among the conversations' names and labels, and what is not found (or is found more than once)
// is settled here by a person, row by row. The rows then become one message each, or recipients of the one text.

export interface LineTableRow {
  line: number;
  title: string;
  cells: string[];
  conversationId: string;
}

/** The rows as the form holds them: one entry for each conversation (a row can be sent to several people). */
export interface LineTable {
  source: string;
  columns: string[];
  rows: LineTableRow[];
  /** Rows of the sheet that are sent to. */
  count: number;
  skipped: BatchSkipped[];
}

/** The same people of the same rows: the conversations were only read again. */
export const sameLineTable = (a: LineTable, b: LineTable) =>
  a.source === b.source && a.columns === b.columns && a.skipped.length === b.skipped.length && a.rows.length === b.rows.length && a.rows.every((r, i) => r.line === b.rows[i]!.line && r.cells === b.rows[i]!.cells && r.title === b.rows[i]!.title && r.conversationId === b.rows[i]!.conversationId);

const noChoices: ReadonlyMap<string, string> = new Map();
/** What a column is called may be someone's label as well (代表): it is no recipient all the same. */
const HEADER_WORD = /^(?:団体|企業|会社|代表|担当|氏名|名前|お名前|部署|区分|種別|備考|時間|場所)(?:名|者|者名)?$/;
/** Chosen for a row in place of one conversation: everyone its name or label means (代表 and 副代表 of one group). */
const EVERYONE = '*';

/** The conversations a row goes to: the person's own choice, else those the row's name means. */
interface Found {
  ids: string[];
  near: string[];
  own: boolean;
  several: boolean;
}

/**
 * What the picker holds, kept by the form around it (as useSheetPick), and its ticked rows as people. Who a row is, once
 * a person said so, goes with the row's content: it stays when the same sheet is read again, not in another table.
 */
export function useLineSheetPick(sheetAccount: string | null, recipients: BroadcastRecipientView[]) {
  const byId = useMemo(() => new Map(recipients.map((r) => [r.conversationId, r])), [recipients]);
  const match = useMemo(() => lineMatcher(recipients), [recipients]);
  const pick = useSheetPick(sheetAccount, (cell) => !HEADER_WORD.test(cell.trim()) && match(cell).exact.length > 0);
  const [choices, setChoices] = useState<{ of: SheetPick['loaded'] | string; column: number | null; rows: ReadonlyMap<string, string> } | null>(null);
  const { loaded } = pick;
  const of = loaded?.url ? `${loaded.url} ${loaded.tabId}` : loaded;
  const column = pick.columns.name;
  const chosen = choices?.of === of && choices.column === column ? choices.rows : noChoices;
  const choose = useCallback(
    (person: TablePerson, conversationId: string | null) => {
      setChoices((previous) => {
        const next = new Map(previous?.of === of && previous.column === column ? previous.rows : noChoices);
        if (conversationId) next.set(contentKey(person.cells), conversationId);
        else next.delete(contentKey(person.cells));
        return { of, column, rows: next };
      });
    },
    [of, column],
  );

  const found = useCallback(
    (p: TablePerson): Found => {
      const { exact, near } = column === null ? { exact: [], near: [] } : match(p.cells[column] ?? '');
      const several = exact.length > 1;
      const choice = chosen.get(contentKey(p.cells));
      const own = choice === EVERYONE ? several : !!choice && byId.has(choice);
      // Several people are never sent to unasked: the row waits until one of them, or all, is chosen.
      const ids = !own ? (several ? [] : exact) : choice === EVERYONE ? exact : [choice!];
      return { ids, near: several ? exact : near, own, several };
    },
    [chosen, byId, match, column],
  );
  const rowState = useCallback(
    (p: TablePerson): RowState => {
      const { ids, own, several } = found(p);
      if (ids.length === 0) return { ok: false, detail: column === null ? '相手の名前の列を選んでください' : several ? '同じ名前・ラベルの会話が複数あります' : '名前の合う会話がありません', who: [] };
      const names = ids.map((c) => `「${byId.get(c)!.title}」${byId.get(c)!.friend ? '' : '（友だち未確認）'}`).join('');
      return { ok: true, detail: `会話${names}${own ? (ids.length > 1 ? `の ${n(ids.length)} 人` : '（選んだ相手）') : ''}`, who: ids };
    },
    [found, byId, column],
  );
  const sheet = useSheetTable(pick, rowState);
  const table = useMemo<LineTable | null>(() => {
    if (!sheet.table) return null;
    const { source, columns, people, skipped } = sheet.table;
    return { source, columns, count: people.length, skipped, rows: people.flatMap((p) => found(p).ids.map((conversationId) => ({ line: p.line, title: p.title, cells: p.cells, conversationId }))) };
  }, [sheet.table, found]);
  return { pick, sheet, table, byId, found, choiceOf: (p: TablePerson) => chosen.get(contentKey(p.cells)) ?? null, choose };
}
export type LineSheetPick = { pick: SheetPick; sheet: SheetTable; table: LineTable | null; byId: ReadonlyMap<string, BroadcastRecipientView>; found: (person: TablePerson) => Found; choiceOf: (person: TablePerson) => string | null; choose: (person: TablePerson, conversationId: string | null) => void };

const NEAR_SHOWN = 3;

/** Under a row: who it is, when the names do not say it (or say several). */
function RowPerson({ person, near, current, several, recipients, byId, onChoose, disabled }: { person: TablePerson; near: string[]; /** A conversation, or EVERYONE. */ current: string | null; several: boolean; recipients: BroadcastRecipientView[]; byId: ReadonlyMap<string, BroadcastRecipientView>; onChoose: (conversationId: string | null) => void; disabled: boolean }) {
  // The whole list is put into the page only for the rows it is asked for.
  const [listing, setListing] = useState(false);
  const id = useId();
  const name = (conversationId: string) => byId.get(conversationId)?.title ?? '';
  const nearest = near.slice(0, NEAR_SHOWN);
  const option = (r: BroadcastRecipientView) => (
    <option key={r.conversationId} value={r.conversationId}>
      {r.title}（ID {r.maskedId}）
    </option>
  );
  return (
    <div className="sheet-pick-who">
      {!current && nearest.length > 0 && (
        <>
          <span className="hint">{several ? '同じ名前・ラベル：' : '似た名前：'}</span>
          {nearest.map((c) => (
            <button key={c} type="button" className="secondary" onClick={() => onChoose(c)} disabled={disabled} aria-label={`「${person.title}」の相手を「${name(c)}」にする`} data-testid="sheet-near">
              {name(c)}
            </button>
          ))}
          {several && (
            <button type="button" className="secondary" onClick={() => onChoose(EVERYONE)} disabled={disabled} aria-label={`「${person.title}」の相手を、合う ${near.length} 人全員にする`} data-testid="sheet-everyone">
              {n(near.length)} 人全員
            </button>
          )}
        </>
      )}
      {listing ? (
        <>
          <label className="sr-only" htmlFor={id}>
            「{person.title}」の相手
          </label>
          <select id={id} value={current ?? ''} onChange={(e) => onChoose(e.target.value || null)} disabled={disabled} data-testid="sheet-who">
            <option value="">（会話を選んでください）</option>
            {several && <option value={EVERYONE}>同じ名前・ラベルの {n(near.length)} 人全員</option>}
            {near.length > 0 && <optgroup label={several ? '同じ名前・ラベル' : '似た名前'}>{near.map((c) => option(byId.get(c)!))}</optgroup>}
            <optgroup label="ほかの送信できる相手">{recipients.filter((r) => !near.includes(r.conversationId)).map(option)}</optgroup>
          </select>
        </>
      ) : (
        <button type="button" className="quiet" onClick={() => setListing(true)} disabled={disabled} aria-label={`「${person.title}」の${current ? '相手を変更' : '会話を選ぶ'}`} data-testid="sheet-who-open">
          {current ? '相手を変更' : nearest.length > 0 ? 'ほかの会話を選ぶ' : '会話を選ぶ'}
        </button>
      )}
    </div>
  );
}

export function LineSheetPicker({
  view,
  held,
  recipients,
  selected,
  onSelected,
  onMerge,
  merging,
  disabled,
}: {
  view: ConnectView;
  held: LineSheetPick;
  /** The conversations the account can send to. */
  recipients: BroadcastRecipientView[];
  selected: string[];
  onSelected: (ids: string[]) => void;
  /** One message for each of these rows. */
  onMerge: (table: LineTable) => void;
  /** The form already sends to the rows of a table: it takes every change of the ticks at once. */
  merging: boolean;
  disabled: boolean;
}) {
  const { pick, sheet, table: merged, byId, found, choiceOf, choose } = held;
  const [each, setEach] = useState(true);
  const [added, setAdded] = useState<string[] | null>(null);

  const use = () => {
    if (!merged) return null;
    const { rows } = merged;
    const people = rows.length === merged.count ? '' : `（${n(rows.length)} 人）`;
    if (merging) return <MergingHint rows={merged.count} people={people} />;
    const already = new Set(selected);
    const ids = [...new Set(rows.map((r) => r.conversationId))].filter((c) => !already.has(c));
    const shownAdded = added && added.some((c) => already.has(c)) ? added : null;
    return (
      <>
        <fieldset className="label-pick-source sheet-pick-use" disabled={disabled}>
          <legend>送信のしかた</legend>
          <label className="confirm-check plain">
            <input type="radio" name="line-sheet-use" checked={each} onChange={() => setEach(true)} data-testid="sheet-use-each" />
            <span>
              1 人ずつ内容を変えて送信する（差し込み送信）<span className="hint">本文に、団体名などの列の内容を入れられます。</span>
            </span>
          </label>
          <label className="confirm-check plain">
            <input type="radio" name="line-sheet-use" checked={!each} onChange={() => setEach(false)} data-testid="sheet-use-one" />
            <span>
              同じ内容を送信する<span className="hint">選んだ行の相手を、宛先に入れます。</span>
            </span>
          </label>
        </fieldset>
        <div className="label-pick-actions">
          {each ? (
            <button type="button" className="secondary" onClick={() => onMerge(merged)} disabled={disabled || rows.length === 0} data-testid="sheet-merge">
              選んだ {n(merged.count)} 行{people}への差し込み送信にする
            </button>
          ) : (
            <>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  onSelected([...selected, ...ids]);
                  setAdded(ids);
                }}
                disabled={disabled || ids.length === 0}
                data-testid="sheet-add"
              >
                {n(ids.length)} 人を宛先に入れる
              </button>
              {rows.length > 0 && ids.length === 0 && !shownAdded && <p className="hint">選んだ行の相手は、もう宛先に入っています。</p>}
            </>
          )}
        </div>
        {shownAdded && (
          <p className="status ok compose-bot-used label-pick-added" role="status" data-testid="sheet-added">
            <span>シートの {n(shownAdded.length)} 人を宛先に入れました。</span>
            <button
              type="button"
              className="quiet"
              onClick={() => {
                const back = new Set(shownAdded);
                onSelected(selected.filter((c) => !back.has(c)));
                setAdded(null);
              }}
              disabled={disabled}
            >
              取り消す
            </button>
          </p>
        )}
      </>
    );
  };

  return (
    <SheetPicker
      testId="line-sheet"
      view={view}
      pick={pick}
      sheet={sheet}
      mail={false}
      nameLabel="相手の名前の列（会話名・LINE の名前・ラベルと照らし合わせます）"
      chooser={(p) => {
        const { ids, near, own, several } = found(p);
        // A row whose name is one conversation needs nothing.
        if (ids.length === 1 && !own) return null;
        return <RowPerson person={p} near={near} current={own ? choiceOf(p) : null} several={several} recipients={recipients} byId={byId} onChoose={(c) => choose(p, c)} disabled={disabled || pick.busy} />;
      }}
      renderUse={use}
      disabled={disabled}
    />
  );
}
