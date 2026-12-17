import { useState } from 'react';
import { RACI_HINTS, RACI_LABELS, RACI_MAX, RACI_ROLES, raciLabel, type Department, type RaciEntry, type RaciRef, type RaciRole, type TaskMember, type TaskView } from '../../../shared/tasks';
import { deadlineInfo, StatusChip } from './common';
import { departmentLetters, parseRaciKey, personLetters, raciKey, raciPeople, refName, roleText, type RaciDraft, type RaciLetter } from './raci';

// RACI (2026-12-14): the pickers of the task detail, its facts, and the RACI table (a view of the list).
// R is the assignee and the helpers; these add who approves (A), is consulted (C) and is informed (I).

/**
 * One role's entries: the chosen people and departments as names with a remove button, and one list to add a
 * person or a department. Approve takes one: choosing another replaces it.
 */
export function RaciPicker({
  role,
  value,
  onChange,
  members,
  departments,
  known,
  id,
  disabled,
}: {
  role: RaciRole;
  value: RaciRef[];
  onChange: (value: RaciRef[]) => void;
  members: readonly TaskMember[];
  departments: readonly Department[];
  /** The names the task already shows (a former member, a retired department). */
  known: readonly RaciEntry[];
  id: string;
  disabled?: boolean;
}) {
  const max = RACI_MAX[role];
  const single = max === 1;
  const chosen = new Set(value.map(raciKey));
  const name = (ref: RaciRef) => refName(ref, members, departments, known);
  const inactive = (ref: RaciRef) => ref.kind === 'person' && !members.some((m) => m.userId === ref.id && m.active);
  const people = members.filter((m) => m.active && !chosen.has(`p:${m.userId}`));
  const others = departments.filter((d) => !chosen.has(`d:${d.key}`));
  const full = !single && value.length >= max;
  const add = (key: string) => {
    const ref = parseRaciKey(key);
    if (ref) onChange(single ? [ref] : [...value, ref]);
  };
  return (
    <div className="raci-picker">
      {value.length > 0 && (
        <ul className="helper-list" aria-label={raciLabel(role)}>
          {value.map((ref) => (
            <li key={raciKey(ref)} className={`chip helper-chip ${ref.kind === 'department' ? 'raci-department' : ''}`}>
              {name(ref)}
              {inactive(ref) && '（無効な所属）'}
              <button type="button" className="helper-remove" disabled={disabled} aria-label={`${name(ref)}を${RACI_LABELS[role]}から削除`} onClick={() => onChange(value.filter((v) => raciKey(v) !== raciKey(ref)))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {!full && (
        <select id={id} value="" disabled={disabled} onChange={(e) => e.target.value && add(e.target.value)}>
          <option value="">{single ? (value.length > 0 ? '別の人・部署に変更' : '＋ 選ぶ') : '＋ 追加'}</option>
          {people.length > 0 && (
            <optgroup label="人">
              {people.map((m) => (
                <option key={m.userId} value={`p:${m.userId}`}>
                  {m.displayName}
                </option>
              ))}
            </optgroup>
          )}
          {others.length > 0 && (
            <optgroup label="部署">
              {others.map((d) => (
                <option key={d.key} value={`d:${d.key}`}>
                  {d.label}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      )}
      {full && <p className="hint">{RACI_LABELS[role]}は {max} までです。</p>}
    </div>
  );
}

/** The three pickers with what each role means. Saved together (one button), by the caller. */
export function RaciEditor({
  value,
  onChange,
  members,
  departments,
  known,
  disabled,
}: {
  value: RaciDraft;
  onChange: (value: RaciDraft) => void;
  members: readonly TaskMember[];
  departments: readonly Department[];
  known: readonly RaciEntry[];
  disabled?: boolean;
}) {
  return (
    <div className="raci-editor">
      <p className="hint raci-intro">
        実行（R）は上の主担当・副担当です。人を設定すると、その人に Discord で知らせが届きます（報告の人には、完了したときにも）。部署を設定したときは知らせません。
      </p>
      <div className="raci-grid">
        {RACI_ROLES.map((role) => (
          <div key={role} className="raci-role" data-role={role}>
            <label htmlFor={`task-raci-${role}`}>
              {raciLabel(role)}
              <span className="raci-hint">{RACI_HINTS[role]}</span>
            </label>
            <RaciPicker id={`task-raci-${role}`} role={role} value={value[role]} onChange={(next) => onChange({ ...value, [role]: next })} members={members} departments={departments} known={known} disabled={disabled} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** The facts of a task's head: each role that has someone. */
export function RaciFacts({ task }: { task: TaskView }) {
  if (!task.raci) return null;
  return (
    <>
      {RACI_ROLES.filter((r) => task.raci![r].length > 0).map((role) => (
        <div key={role} data-raci-fact={role}>
          <dt>{RACI_LABELS[role]}</dt>
          <dd>{roleText(task, role)}</dd>
        </div>
      ))}
    </>
  );
}

type Columns = 'departments' | 'people';

/**
 * The RACI table (a view of the list, 2026-12-14): the rows the list shows (its filters and order), one column
 * per department being shown or per person with a letter on these rows. Read only; a row opens the task.
 */
export function RaciTable({
  rows,
  departments,
  today,
  userId,
  selectedId,
  onOpen,
}: {
  rows: TaskView[];
  /** The department columns: the departments being shown, in the committee's order. */
  departments: readonly Department[];
  today: string;
  userId: string | null;
  selectedId: string | null;
  onOpen: (taskId: string) => void;
}) {
  const [columns, setColumns] = useState<Columns>('departments');
  const cols: { id: string; label: string; letters: (t: TaskView) => RaciLetter[] }[] =
    columns === 'departments'
      ? departments.map((d) => ({ id: d.key, label: d.label, letters: (t: TaskView) => departmentLetters(t, d.key) }))
      : raciPeople(rows).map((p) => ({ id: p.id, label: p.id === userId ? `${p.name}（自分）` : p.name, letters: (t: TaskView) => personLetters(t, p.id) }));
  return (
    <div className="task-raci" data-testid="task-raci">
      <div className="raci-tools">
        <div className="view-switch raci-columns" role="group" aria-label="RACI 表の列">
          <button type="button" aria-pressed={columns === 'departments'} onClick={() => setColumns('departments')}>
            部署ごと
          </button>
          <button type="button" aria-pressed={columns === 'people'} onClick={() => setColumns('people')}>
            人ごと
          </button>
        </div>
        <p className="raci-legend">
          <strong>R</strong> 実行（{columns === 'departments' ? 'タスクの部局' : '主担当'}）{columns === 'people' && <>・<strong>R補</strong> 副担当</>}・<strong>A</strong> 承認・<strong>C</strong> 相談・<strong>I</strong> 報告。行を押すとタスクを開きます。
        </p>
      </div>
      {cols.length === 0 ? (
        <p className="empty">{columns === 'people' ? '表のタスクに、担当・承認・相談・報告の人がいません。' : '表示する部局がありません。'}</p>
      ) : (
        <div className="raci-scroll">
          <table className="raci-table">
            <thead>
              <tr>
                <th scope="col" className="raci-task-head">
                  タスク
                </th>
                {cols.map((c) => (
                  <th key={c.id} scope="col">
                    <span className="raci-col-label" title={c.label}>
                      {c.label}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const due = deadlineInfo(t, today);
                return (
                  <tr key={t.id} className={selectedId === t.id ? 'selected' : undefined}>
                    <th scope="row" className="raci-task">
                      <button type="button" className="raci-open" aria-current={selectedId === t.id ? 'true' : undefined} onClick={() => onOpen(t.id)}>
                        <StatusChip status={t.status} />
                        <span className="raci-title" title={t.title}>
                          {t.title}
                        </span>
                        <span className={`due due-${due.tone}`}>{due.label}</span>
                      </button>
                    </th>
                    {cols.map((c) => {
                      const letters = c.letters(t);
                      return (
                        <td key={c.id} className={letters.includes('A') ? 'raci-a' : letters.length === 0 ? 'raci-none' : undefined}>
                          {letters.join('・')}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
