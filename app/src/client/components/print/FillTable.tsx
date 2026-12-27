import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { monthLabel, type PassUse } from '../../../shared/pass-uses';
import type { PrintFormFill, PrintFormMember, PrintFormMembersResponse } from '../../../shared/print-forms';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import type { FillValues } from './fill';
import { countWord, daysLabel, initialRepeat, maxRows, memberChoices, memberOf, nextRow, pageOfRow, repeatDates, repeatProblem, reportsLeft, reportsProblem, ROWS_FROM, totalCount, undoRows, WEEKDAYS, withMember, withRepeat, withRepeatFrom, withReports, withRows, type FillRow, type Repeat } from './fillRows';

/**
 * The table of a form in 入力して印刷 (2026-12-27): its lines one by one, and 繰り返しで追加 for a use that comes every
 * week. The adding of many is above the lines, so that nothing under the pointer moves when they come.
 */

/** The members' reports of a month, to copy into the lines (白パス, docs/pass-uses.md). */
export interface Reported {
  month: string;
  uses: PassUse[];
}

interface FillTableProps {
  fill: PrintFormFill;
  values: FillValues;
  /** What was typed in 繰り返しで追加; null: nothing yet, it follows the lines and the day of use. */
  repeat: Repeat | null;
  today: string;
  reported: Reported | undefined;
  problem: string | undefined;
  onChange: (change: (values: FillValues) => FillValues) => void;
  onRepeat: (repeat: Repeat) => void;
  /** The page of the form to show beside what is being typed. */
  onPage: (page: number) => void;
}

/** The members to choose from, and their options: made once for all the lines. */
interface Choices {
  members: PrintFormMember[];
  options: ReactNode;
}

const NO_MEMBERS: PrintFormMember[] = [];
/** Only a list asks who used what. */
export const loadMembers = (signal: AbortSignal) => api<PrintFormMembersResponse>('GET', '/api/print-forms/members', undefined, signal);
const loadNone = async (): Promise<PrintFormMembersResponse> => ({ members: NO_MEMBERS });

function useChoices(fill: PrintFormFill, rows: FillRow[]) {
  const { data, error, retry } = useLoader(fill.lines ? loadMembers : loadNone);
  const members = data?.members ?? NO_MEMBERS;
  // The options change only with the people on the lines, not with every letter typed.
  const key = JSON.stringify(memberChoices(members, rows));
  const options = useMemo(
    () =>
      (JSON.parse(key) as ReturnType<typeof memberChoices>).map((group) => (
        <optgroup key={group.label} label={group.label}>
          {group.at.map((i) => (
            <option key={i} value={i}>
              {members[i]!.name}
              {members[i]!.studentId === null && '（番号は未登録）'}
            </option>
          ))}
        </optgroup>
      )),
    [key, members],
  );
  return { choices: useMemo(() => ({ members, options }), [members, options]), error, retry };
}

/** A change to many lines at once, for 元に戻す. */
interface Done {
  text: string;
  before: FillValues;
  after: FillValues;
}

export function FillTable({ fill, values, repeat, today, reported, problem, onChange, onRepeat, onPage }: FillTableProps) {
  const table = (fill.lines ?? fill.days)!;
  const { rows } = values;
  const full = rows.length >= maxRows(fill);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<Done | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const adder = useRef<HTMLButtonElement | null>(null);
  const { choices, error: membersError, retry } = useChoices(fill, rows);

  const change = (next: (v: FillValues) => FillRow[]) => onChange((v) => withRows(fill, v, next(v)));
  // The same functions for every line and at every letter, so that only the line typed in is drawn again (FillLine).
  const editRow = useCallback((index: number, typed: Partial<FillRow>) => onChange((v) => withRows(fill, v, v.rows.map((row, i) => (i === index ? { ...row, ...typed } : row)))), [fill, onChange]);
  const removeRow = useCallback(
    (index: number) => {
      onChange((v) => withRows(fill, v, v.rows.filter((_, i) => i !== index)));
      // The button pressed goes with its line: the focus goes to the one that is always there.
      adder.current?.focus();
    },
    [fill, onChange],
  );
  const latest = useRef(values);
  useEffect(() => {
    latest.current = values;
  }, [values]);
  const showRow = useCallback((index: number) => onPage(pageOfRow(fill, latest.current, latest.current.rows[index]!)), [fill, onPage]);
  const changeMany = (after: FillValues, text: string) => {
    onChange(() => after);
    setDone({ text, before: values, after });
    setOpen(false);
    opener.current?.focus();
  };
  const shown = repeat ?? initialRepeat(fill, values, today);
  const into = fill.days?.into;
  const says = (id: string | null | undefined, what: string) => fill.fields.filter((f) => f.id === id).map((f) => `「${f.label}」に${what}`);
  const filled = [...says(into?.first, 'その月の 1 日'), ...says(into?.last, 'その月の末日'), ...says(into?.count, '合計')];

  return (
    <fieldset className="print-fill-table" onFocus={() => onPage(table.page)} data-testid="print-fill-table">
      <legend>{table.label}</legend>
      {table.note && <p className="hint">{table.note}</p>}
      {fill.lines && (
        <p className="hint">
          使用日と開始時刻の順に並べて印刷します。用紙 1 枚に {fill.lines.rows} 行まで入り、続きは次の用紙に印刷します。
        </p>
      )}
      {reported && <ReportedLine fill={fill} values={values} reported={reported} onAdd={(left) => changeMany(withReports(fill, values, left), `使用報告の ${left.length} 件を追加しました。`)} />}
      {filled.length > 0 && (
        <p className="hint">
          空欄のときは、{filled.join('、')}を自動で入力します。
          {into?.first && into.last && '開始と終了が同じ日で、表に別の日があるときも、1 日と末日に変わります。'}
        </p>
      )}
      {membersError && (
        <p className="status warning held-line" role="status" data-testid="print-fill-members-error">
          <span>委員の一覧を読み込めませんでした。学籍番号と氏名は直接入力できます。</span>
          <button type="button" className="secondary" onClick={retry}>
            再試行
          </button>
        </p>
      )}
      <div>
        <button ref={opener} type="button" className="secondary" aria-expanded={open} onClick={() => setOpen((now) => !now)} data-testid="print-fill-repeat">
          {open ? '繰り返しで追加を閉じる' : '繰り返しで追加'}
        </button>
      </div>
      {open && (
        <RepeatPanel
          fill={fill}
          values={values}
          repeat={shown}
          choices={choices}
          onChange={onRepeat}
          onAdd={(dates) => {
            onRepeat(shown);
            changeMany(withRepeat(fill, values, shown), `${dates.length} 行を追加しました（${daysLabel(dates)}）。`);
          }}
        />
      )}
      {done && done.after.rows === rows && (
        <p className="status info held-line" role="status" data-testid="print-fill-done">
          <span>{done.text}</span>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              onChange((v) => undoRows(v, done.before, done.after));
              setDone(null);
              opener.current?.focus();
            }}
          >
            元に戻す
          </button>
        </p>
      )}
      {rows.map((row, i) => (
        <FillLine key={i} fill={fill} row={row} index={i} choices={choices} onChange={editRow} onRemove={removeRow} onShow={showRow} />
      ))}
      {problem && (
        <p className="field-error" role="alert" data-testid="print-fill-rows-error">
          {problem}
        </p>
      )}
      <div className="print-fill-table-foot">
        <button ref={adder} type="button" className="secondary" aria-disabled={full} onClick={() => change((v) => (v.rows.length < maxRows(fill) ? [...v.rows, nextRow(fill, v)] : v.rows))} data-testid="print-fill-add-row">
          行を追加
        </button>
        {rows.length > 1 && (
          <button type="button" className="secondary" onClick={() => changeMany(withRows(fill, values, []), `${rows.length} 行を削除しました。`)} data-testid="print-fill-clear">
            すべての行を削除
          </button>
        )}
        {rows.length > 0 && (
          <span data-testid="print-fill-total">
            合計 <strong className="num">{totalCount(rows)}</strong> {countWord(fill).unit}
          </span>
        )}
        {full && <span className="hint">行は {maxRows(fill)} 行までです。</span>}
      </div>
    </fieldset>
  );
}

/** How the lines stand to the members' reports: all of them are there, or some are still to be added. */
function ReportedLine({ fill, values, reported, onAdd }: { fill: PrintFormFill; values: FillValues; reported: Reported; onAdd: (left: PassUse[]) => void }) {
  const month = monthLabel(reported.month);
  const left = reportsLeft(values, reported.uses);
  const problem = reportsProblem(fill, values, left);
  if (left.length === 0) {
    return (
      <p className="hint" data-testid="print-fill-reported">
        {reported.uses.length === 0
          ? `${month}の使用報告はありません。使用した分は、行を追加して入力してください。`
          : `${month}の使用報告 ${reported.uses.length} 件を読み込みました。足りない分は行を追加してください。ここでの変更は、元の使用報告には反映されません。`}
      </p>
    );
  }
  return (
    <p className={`status ${problem ? 'warning' : 'info'} held-line`} role="status" data-testid="print-fill-reported">
      <span>
        {month}の使用報告のうち {left.length} 件は、まだこの表にありません。{problem}
      </span>
      {!problem && (
        <button type="button" className="secondary" onClick={() => onAdd(left)} data-testid="print-fill-reported-add">
          {left.length} 件を追加
        </button>
      )}
    </p>
  );
}

interface FillLineProps {
  fill: PrintFormFill;
  row: FillRow;
  index: number;
  choices: Choices;
  onChange: (index: number, typed: Partial<FillRow>) => void;
  onRemove: (index: number) => void;
  onShow: (index: number) => void;
}

/** One line. A month has had 139 of them, each with all the members to choose from: a line is drawn only when it changes. */
const FillLine = memo(function FillLine({ fill, row, index, choices, onChange, onRemove, onShow }: FillLineProps) {
  return (
    <div
      className="print-fill-row"
      role="group"
      aria-label={`${index + 1} 行目`}
      onFocus={(e) => {
        e.stopPropagation();
        onShow(index);
      }}
      data-testid="print-fill-row"
    >
      <label className="is-date">
        使用日
        <input id={index === 0 ? `print-fill-${ROWS_FROM}` : undefined} type="date" value={row.date} onChange={(e) => onChange(index, { date: e.target.value })} />
      </label>
      <RowEntries fill={fill} row={row} choices={choices} onChange={(typed) => onChange(index, typed)} />
      <button type="button" className="secondary" aria-label={`${index + 1} 行目を削除`} onClick={() => onRemove(index)}>
        削除
      </button>
    </div>
  );
});

function RepeatPanel({ fill, values, repeat, choices, onChange, onAdd }: { fill: PrintFormFill; values: FillValues; repeat: Repeat; choices: Choices; onChange: (repeat: Repeat) => void; onAdd: (dates: string[]) => void }) {
  const [pressed, setPressed] = useState(false);
  const problem = repeatProblem(fill, values, repeat);
  const { dates, taken } = repeatDates(fill, values, repeat);
  const toggle = (day: number) => onChange({ ...repeat, weekdays: repeat.weekdays.includes(day) ? repeat.weekdays.filter((d) => d !== day) : [...repeat.weekdays, day] });
  return (
    <div className="print-fill-repeat" role="group" aria-label="繰り返しで追加" data-testid="print-fill-repeat-panel">
      <div className="print-fill-weekdays" role="group" aria-label="曜日">
        <span className="print-fill-label" aria-hidden="true">
          曜日（いくつでも選べます）
        </span>
        <div className="filter-chips">
          {[...WEEKDAYS].map((name, day) => (
            <button key={name} type="button" className="filter-chip" aria-label={`${name}曜日`} aria-pressed={repeat.weekdays.includes(day)} onClick={() => toggle(day)}>
              {name}
            </button>
          ))}
        </div>
      </div>
      <div className="print-fill-row-entries">
        <label className="is-date">
          開始日
          <input type="date" value={repeat.from} onChange={(e) => onChange(withRepeatFrom(repeat, e.target.value))} />
        </label>
        <label className="is-date">
          終了日
          <input type="date" value={repeat.to} onChange={(e) => onChange({ ...repeat, to: e.target.value })} />
        </label>
      </div>
      <div className="print-fill-row-entries">
        <RowEntries fill={fill} row={repeat.row} choices={choices} onChange={(typed) => onChange({ ...repeat, row: { ...repeat.row, ...typed } })} />
      </div>
      {problem === null ? (
        <p className="hint" role="status" data-testid="print-fill-repeat-days">
          {daysLabel(dates)}の {dates.length} 行を追加します。{taken.length > 0 && `${daysLabel(taken)}は、すでに行があるので追加しません。`}
        </p>
      ) : (
        <p className={pressed ? 'field-error' : 'hint'} role={pressed ? 'alert' : 'status'} data-testid="print-fill-repeat-problem">
          {problem}
        </p>
      )}
      <div>
        <button type="button" className="secondary" onClick={() => (problem === null ? onAdd(dates) : setPressed(true))} data-testid="print-fill-repeat-add">
          {problem === null ? `${dates.length} 行を追加` : '追加'}
        </button>
      </div>
    </div>
  );
}

/** The user of a line, for one of the committee: their student ID and name are filled in, and can still be typed over. */
function MemberSelect({ row, choices, onChange }: { row: FillRow; choices: Choices; onChange: (typed: Partial<FillRow>) => void }) {
  const at = memberOf(choices.members, row);
  const nobody = at < 0 && row.number === '' && row.name === '';
  return (
    <label className="is-member">
      委員から選択
      <select value={at < 0 ? '' : at} onChange={(e) => onChange(withMember(row, choices.members, e.target.value === '' ? null : choices.members[Number(e.target.value)]!))}>
        <option value="">{nobody ? '選択してください' : '委員以外（直接入力）'}</option>
        {choices.options}
      </select>
    </label>
  );
}

/** The entries of a line but its day, which a repeat gives by itself. */
function RowEntries({ fill, row, choices, onChange }: { fill: PrintFormFill; row: FillRow; choices: Choices; onChange: (typed: Partial<FillRow>) => void }) {
  const count = (
    <label className="is-count">
      {countWord(fill).label}
      <input type="number" inputMode="numeric" min={0} value={row.count} onChange={(e) => onChange({ count: e.target.value })} />
    </label>
  );
  if (!fill.lines) {
    return (
      <>
        <label className="is-times">
          使用時間（例 13:00～17:00）
          <input type="text" maxLength={60} value={row.time} onChange={(e) => onChange({ time: e.target.value })} />
        </label>
        {count}
        <label className="is-purpose">
          使用目的
          <input type="text" maxLength={100} value={row.purpose} onChange={(e) => onChange({ purpose: e.target.value })} />
        </label>
      </>
    );
  }
  return (
    <>
      <label className="is-clock">
        開始時刻
        <input type="time" value={row.start} onChange={(e) => onChange({ start: e.target.value })} />
      </label>
      <label className="is-clock">
        終了時刻
        <input type="time" value={row.end} onChange={(e) => onChange({ end: e.target.value })} />
      </label>
      {count}
      {choices.members.length > 0 && <MemberSelect row={row} choices={choices} onChange={onChange} />}
      <label className="is-number">
        学籍番号
        <input type="text" maxLength={20} value={row.number} onChange={(e) => onChange({ number: e.target.value })} />
      </label>
      <label className="is-name">
        氏名
        <input type="text" maxLength={60} value={row.name} onChange={(e) => onChange({ name: e.target.value })} />
      </label>
      <label className="is-group">
        所属（委員以外のとき）
        <input type="text" maxLength={60} value={row.group} onChange={(e) => onChange({ group: e.target.value })} />
      </label>
      <label className="is-purpose">
        使用理由
        <input type="text" maxLength={100} value={row.purpose} onChange={(e) => onChange({ purpose: e.target.value })} />
      </label>
    </>
  );
}
