import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { DECISION_LIMITS } from '../../../shared/decisions';
import { TASK_STATUS_LABELS, taskNumber, type TaskView } from '../../../shared/tasks';
import { matchTasks, taskOfNumber } from './taskChoices';

// 関係するタスク of a decision (2026-12-26): it was a line to type the tasks' internal IDs in, which no screen shows. A task
// is found by its number (#12), its name or who has it, and picked; the ones picked show as chips. The same field as
// 公式LINE's 宛先 (LineRecipientField): nothing is chosen until an arrow key moves to it, Escape closes. Without a list
// (no permission for the tasks, or it could not be read) a number is taken as typed.

export function TaskLinksField({
  id,
  tasks,
  loading,
  value,
  onChange,
  query,
  onQuery,
  disabled,
}: {
  id: string;
  /** Null: there is no list. */
  tasks: TaskView[] | null;
  loading: boolean;
  value: string[];
  onChange: (ids: string[]) => void;
  /** What is typed and not picked yet (the form does not send it away unsaid). */
  query: string;
  onQuery: (text: string) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listId = useId();
  const field = useRef<HTMLInputElement>(null);
  const items = tasks ? matchTasks(tasks, query, value) : [];
  const showList = open && items.length > 0;
  const full = value.length >= DECISION_LIMITS.taskIds;
  const typedNumber = taskOfNumber(tasks, query);
  const nameOf = (taskId: string) => {
    const t = tasks?.find((x) => x.id === taskId);
    return t ? `${taskNumber(taskId)} ${t.title}` : taskNumber(taskId);
  };

  function pick(taskId: string) {
    if (!value.includes(taskId)) onChange([...value, taskId]);
    onQuery('');
    setActive(-1);
    setOpen(false);
    field.current?.focus();
  }

  function keys(e: KeyboardEvent<HTMLInputElement>) {
    // keyCode 229: the Enter that ends a Japanese conversion in Safari (isComposing is already false there).
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && items.length > 0) {
      e.preventDefault();
      setOpen(true);
      setActive((i) => (e.key === 'ArrowDown' ? (showList ? (i + 1) % items.length : 0) : i <= 0 ? items.length - 1 : i - 1));
    } else if (e.key === 'Enter') {
      // Enter in this field never sends the form.
      e.preventDefault();
      if (showList && active >= 0) pick(items[active]!.id);
      else if (typedNumber) pick(typedNumber);
    } else if (e.key === 'Escape' && showList) {
      e.preventDefault();
      setOpen(false);
      setActive(-1);
    } else if (e.key === 'Backspace' && query === '' && value.length > 0) onChange(value.slice(0, -1));
  }

  return (
    <div className="field" data-testid="decision-tasks">
      <label htmlFor={id}>関係するタスク（任意・{DECISION_LIMITS.taskIds} 件まで）</label>
      {value.length > 0 && (
        <ul className="line-chips" aria-label={`選んだタスク（${value.length} 件）`}>
          {value.map((t) => (
            <li key={t} className="line-chip" data-testid="decision-task-chip">
              <span className="line-chip-name">{nameOf(t)}</span>
              <button type="button" className="line-chip-remove" disabled={disabled} aria-label={`${nameOf(t)} を削除`} onClick={() => onChange(value.filter((v) => v !== t))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {!full && (
        <div className="recipient-field decision-task-find">
          <input
            ref={field}
            id={id}
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showList}
            aria-controls={listId}
            aria-activedescendant={showList && active >= 0 ? `${listId}-${active}` : undefined}
            aria-describedby={`${id}-hint`}
            autoComplete="off"
            disabled={disabled}
            value={query}
            onChange={(e) => {
              onQuery(e.target.value);
              setOpen(true);
              setActive(-1);
            }}
            onFocus={() => setOpen(true)}
            onClick={() => setOpen(true)}
            onBlur={() => {
              setOpen(false);
              setActive(-1);
            }}
            onKeyDown={keys}
            data-testid="decision-task-input"
          />
          {tasks === null && !loading && (
            <button type="button" className="secondary" disabled={disabled || !typedNumber} onClick={() => typedNumber && pick(typedNumber)} data-testid="decision-task-add">
              追加
            </button>
          )}
          <ul id={listId} role="listbox" className="recipient-suggestions" hidden={!showList} aria-label="タスクの候補">
            {items.map((t, i) => (
              <li
                key={t.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={i === active ? 'active' : undefined}
                // Picking with the mouse must not blur the field first (the list would close before the click).
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(t.id);
                }}
                onMouseEnter={() => setActive(i)}
                data-testid="decision-task-option"
              >
                <span className="suggestion-name">{`${taskNumber(t.id)} ${t.title}`}</span>
                <span className="suggestion-address">{[TASK_STATUS_LABELS[t.status], `担当 ${t.assignee?.displayName ?? '未割当'}`, ...(t.tagLabels ?? [])].join('・')}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <p id={`${id}-hint`} className="hint" role="status">
        {loading
          ? 'タスクの一覧を読み込んでいます。'
          : tasks === null
            ? 'タスクの一覧を出せません。番号（例：#12）を入れて「追加」を押してください。'
            : query.trim() !== '' && items.length === 0
              ? `「${query.trim()}」に当たるタスクはありません。`
              : '番号（#12）・タスク名・担当者で探して選びます。'}
      </p>
    </div>
  );
}
