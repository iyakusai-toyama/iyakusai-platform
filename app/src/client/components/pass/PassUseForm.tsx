import { useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { PASS_USE_LIMITS, passUseProblem, type PassUse, type PassUseInput } from '../../../shared/pass-uses';
import type { PrintFormMember } from '../../../shared/print-forms';
import { ApiFailure, toFailure } from '../../api';
import { heldValues, useHeldForm } from '../../heldForms';
import { HeldLine } from '../HeldForms';
import { memberChoices } from '../print/fillRows';
import { newOperationId } from '../tasks/common';
import { passApi } from './passApi';
import { choose, chosenOf, dayText, inputOf, newUse, peopleOf, placeOf, timesText, typedOf, type TypedUse } from './passForm';

/** The start of the keys of 書きかけ (heldForms.ts): the report's id follows, or `new`. */
export const HELD_USE_PREFIX = 'pass-use:';

interface PassUseFormProps {
  /** The report being changed. Absent: a new one. */
  use?: PassUse;
  me: PrintFormMember | null;
  members: PrintFormMember[];
  /** The reasons written lately. */
  purposes: string[];
  today: string;
  onSaved: (use: PassUse) => void;
  onCancel?: () => void;
  /** Someone changed it since: the list is read again. */
  onReload: () => void;
  /** The form opens anew: empty, or with what is put back (HeldLine). */
  onReset: () => void;
}

export function PassUseForm({ use, me, members, purposes, today, onSaved, onCancel, onReload, onReset }: PassUseFormProps) {
  const id = useId();
  const key = `${HELD_USE_PREFIX}${use?.id ?? 'new'}`;
  const [typed, setTyped] = useState<TypedUse>(() => heldValues<TypedUse>(key) ?? (use ? typedOf(use) : newUse(today, me, newOperationId())));
  const held = useHeldForm(key, typed, { what: '使用報告', label: use ? `${dayText(use.date)}・${use.name}` : '', context: use ?? null });
  const [pressed, setPressed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ message: string; conflict: boolean } | null>(null);
  const [saved, setSaved] = useState<PassUse | null>(null);
  const form = useRef<HTMLFormElement | null>(null);

  const people = useMemo(() => peopleOf(members, me), [members, me]);
  const groups = useMemo(() => memberChoices(people, []), [people]);
  const mine = placeOf(people, me);
  const chosen = chosenOf(people, typed);
  const other = chosen === 'other';
  const unregistered = typeof chosen === 'number' && people[chosen]!.studentId === null;

  const change = (more: Partial<TypedUse>) => {
    setTyped((now) => ({ ...now, ...more }));
    setFailed(null);
    setSaved(null);
  };

  /** Where a problem is said: with nobody chosen, the entries of the name are not on the screen. */
  const problemOf = (now: TypedUse) => {
    const problem = passUseProblem(inputOf(now), today);
    if (!problem) return null;
    const hidden = (problem.field === 'name' && !other) || (problem.field === 'number' && !other && !unregistered);
    return hidden ? { field: 'who' as const, message: '使用者を選択してください。' } : problem;
  };
  const problem = pressed ? problemOf(typed) : null;
  const entry = (field: keyof PassUseInput | 'who') => ({ id: `${id}-${field}`, ...(problem?.field === field ? { 'aria-invalid': true, 'aria-describedby': `${id}-problem` } : {}) });
  const says = (...fields: string[]): ReactNode =>
    problem && fields.includes(problem.field) ? (
      <p className="field-error" role="alert" id={`${id}-problem`} data-testid="pass-use-problem">
        {problem.message}
      </p>
    ) : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const wrong = problemOf(typed);
    setPressed(true);
    setFailed(null);
    setSaved(null);
    if (wrong) {
      form.current?.querySelector<HTMLElement>(`[id="${id}-${wrong.field}"]`)?.focus();
      return;
    }
    setBusy(true);
    try {
      const input = inputOf(typed);
      const answer = use ? await passApi.update(use.id, { ...input, expectedVersion: typed.version }) : await passApi.create({ ...input, clientToken: typed.token });
      held.finish();
      if (!use) {
        held.again();
        setTyped(newUse(today, me, newOperationId()));
        setPressed(false);
        setSaved(answer.use);
      }
      onSaved(answer.use);
    } catch (err) {
      const conflict = err instanceof ApiFailure && err.status === 409;
      setFailed({ message: toFailure(err).message, conflict: conflict && !!use });
      // It was saved before with other words, and the answer was lost: the list shows it, and one more press makes another.
      if (conflict && !use) {
        setTyped((now) => ({ ...now, token: newOperationId() }));
        onReload();
      }
    }
    setBusy(false);
  };

  return (
    <form ref={form} className="pass-form" onSubmit={(e) => void submit(e)} noValidate autoComplete="off" aria-label={use ? '使用報告を編集' : '使用を報告'} data-testid={use ? 'pass-use-edit' : 'pass-use-new'}>
      <HeldLine form={held} disabled={busy} onReset={onReset} />
      <div className="pass-form-row">
        <label className="is-date">
          使用日
          <input type="date" max={today} value={typed.date} onChange={(e) => change({ date: e.target.value })} {...entry('date')} />
        </label>
        <label className="is-clock">
          開始時刻
          <input type="time" value={typed.start} onChange={(e) => change({ start: e.target.value })} {...entry('start')} />
        </label>
        <label className="is-clock">
          終了時刻
          <input type="time" value={typed.end} onChange={(e) => change({ end: e.target.value })} {...entry('end')} />
        </label>
        {says('date', 'start', 'end')}
      </div>
      <div className="pass-form-row">
        <label className="is-purpose">
          使用理由
          <input type="text" list={`${id}-purposes`} maxLength={PASS_USE_LIMITS.purpose} value={typed.purpose} onChange={(e) => change({ purpose: e.target.value })} {...entry('purpose')} />
          <datalist id={`${id}-purposes`}>
            {purposes.map((text) => (
              <option key={text} value={text} />
            ))}
          </datalist>
        </label>
        <label className="is-count">
          枚数
          <input type="number" inputMode="numeric" min={1} max={PASS_USE_LIMITS.count} value={typed.count} onChange={(e) => change({ count: e.target.value })} {...entry('count')} />
        </label>
        {says('purpose', 'count')}
      </div>
      <div className="pass-form-row">
        <label className="is-who">
          使用者
          <select value={chosen === null ? '' : String(chosen)} onChange={(e) => change(choose(people, typed, e.target.value === '' ? null : e.target.value === 'other' ? 'other' : Number(e.target.value)))} {...entry('who')}>
            {chosen === null && <option value="">選択してください</option>}
            {mine >= 0 && <option value={mine}>{people[mine]!.name}（自分）</option>}
            <option value="other">委員以外（直接入力）</option>
            {groups.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.at.map((i) => (
                  <option key={i} value={i}>
                    {people[i]!.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        {other && (
          <>
            <label className="is-name">
              氏名
              <input type="text" maxLength={PASS_USE_LIMITS.name} value={typed.name} onChange={(e) => change({ other: true, name: e.target.value })} {...entry('name')} />
            </label>
            <label className="is-group">
              所属
              <input type="text" maxLength={PASS_USE_LIMITS.group} value={typed.group} onChange={(e) => change({ other: true, group: e.target.value })} {...entry('group')} />
            </label>
          </>
        )}
        {(other || unregistered) && (
          <label className="is-number">
            学籍番号{other && '（学生のとき）'}
            <input type="text" maxLength={PASS_USE_LIMITS.number} value={typed.number} onChange={(e) => change(other ? { other: true, number: e.target.value } : { number: e.target.value })} {...entry('number')} />
          </label>
        )}
        {unregistered && <p className="hint">学籍番号が名簿に未登録です。使用報告書に書くので、入力してください。</p>}
        {me === null && chosen === null && <p className="hint">あなたの氏名は名簿に未登録です。「委員以外（直接入力）」を選択して、氏名と学籍番号を入力してください。</p>}
        {says('who', 'name', 'group', 'number')}
      </div>
      <div className="actions">
        <button type="submit" aria-disabled={busy} data-testid="pass-use-submit">
          {busy ? '保存中…' : use ? '変更を保存' : '報告する'}
        </button>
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
      {failed && (
        <div className="status error" role="alert" data-testid="pass-use-failed">
          <span>{failed.message}</span>
          {failed.conflict && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                held.finish();
                onReload();
              }}
            >
              再読み込み（入力は消えます）
            </button>
          )}
        </div>
      )}
      {saved && (
        <p className="status ok" role="status" data-testid="pass-use-saved">
          報告しました（{dayText(saved.date)} {timesText(saved)}・{saved.name}）。
        </p>
      )}
    </form>
  );
}
