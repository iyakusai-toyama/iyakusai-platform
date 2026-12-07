import { useId, useState, type ReactNode } from 'react';
import { RECIPIENT_LABELS_MAX, type LabelCount } from '../../shared/recipientLabels';

// 「ラベルで選ぶ」 under the 宛先 of the official LINE and the mail forms (2026-12-06): press a label (several narrow
// to the people with all of them), see who that is, untick anyone not wanted, and put the rest in with one button.
// Nothing is sent from here: the people join the ordinary field, where each can still be taken out, and 取り消す
// takes back exactly what the last button put in. Folded like 「一覧から選ぶ」, as a less frequent way to fill 宛先.

export interface LabelPickItem {
  key: string;
  title: string;
  detail?: string;
  /** Already in the fields: shown, never put in twice. */
  present: boolean;
}

/** Labels shown before the filter is needed. */
const FILTER_FROM = 12;
const fold = (s: string) => s.normalize('NFKC').toLowerCase();
const quoted = (labels: string[]) => labels.map((l) => `「${l}」`).join('かつ');

export function RecipientLabelPicker({
  testId,
  summary,
  onOpen,
  head,
  labels,
  unit,
  itemUnit = unit,
  noLabels,
  chosen,
  onChosen,
  items,
  notes,
  error,
  room,
  addLabel,
  onAdd,
  added,
  disabled,
}: {
  testId: string;
  summary: string;
  /** The first unfolding (the mail form loads its labels then). */
  onOpen?: () => void;
  /** Above the labels (the mail form: where the labels come from and which field they go to). */
  head?: ReactNode;
  /** null while loading. */
  labels: LabelCount[] | null;
  /** 人, 件 or 通: what the count beside a label counts. */
  unit: string;
  /** What the people below are counted in (the mail's labels count messages, its people addresses). */
  itemUnit?: string;
  noLabels: ReactNode;
  chosen: string[];
  onChosen: (labels: string[]) => void;
  /** The people with every chosen label; null while loading. */
  items: LabelPickItem[] | null;
  notes?: ReactNode;
  error?: string | null;
  /** How many more recipients the fields take (the mail's limit); undefined: no limit. */
  room?: number;
  addLabel: (count: number) => string;
  onAdd: (keys: string[]) => void;
  /** What the last button put in, with its undo. */
  added: { text: string; onUndo: () => void } | null;
  disabled: boolean;
}) {
  const [filter, setFilter] = useState('');
  // Unticked people of the current choice; a new choice starts with everyone ticked.
  const [unticked, setUnticked] = useState<{ choice: string; keys: Set<string> }>({ choice: '', keys: new Set() });
  const choice = chosen.join('\u0000');
  const off = unticked.choice === choice ? unticked.keys : new Set<string>();
  const filterId = useId();

  const all = labels ?? [];
  const f = fold(filter.trim());
  const shown = all.filter((l) => chosen.includes(l.label) || !f || fold(l.label).includes(f));
  const full = chosen.length >= RECIPIENT_LABELS_MAX;
  const selectable = (items ?? []).filter((i) => !i.present);
  const picked = selectable.filter((i) => !off.has(i.key));
  const present = (items ?? []).filter((i) => i.present).length;
  const over = room !== undefined && picked.length > room;

  function toggle(label: string) {
    onChosen(chosen.includes(label) ? chosen.filter((l) => l !== label) : [...chosen, label]);
  }

  /** Ticks exactly these (the rest of the choice unticked). */
  function tickOnly(keys: string[]) {
    const on = new Set(keys);
    setUnticked({ choice, keys: new Set(selectable.filter((i) => !on.has(i.key)).map((i) => i.key)) });
  }

  function tick(key: string, on: boolean) {
    const next = new Set(off);
    if (on) next.delete(key);
    else next.add(key);
    setUnticked({ choice, keys: next });
  }

  return (
    <details
      className="line-to-list label-pick"
      data-testid={testId}
      onToggle={(e) => {
        if ((e.currentTarget as HTMLDetailsElement).open) onOpen?.();
      }}
    >
      <summary>{summary}</summary>
      {head}
      {labels === null ? (
        error ? (
          <p className="field-error" role="alert">
            {error}
          </p>
        ) : (
          <p className="hint" role="status">
            ラベルを読み込み中…
          </p>
        )
      ) : all.length === 0 ? (
        <p className="hint">{noLabels}</p>
      ) : (
        <>
          {all.length > FILTER_FROM && (
            <>
              <label className="sr-only" htmlFor={filterId}>
                ラベルを名前で絞り込む
              </label>
              <input id={filterId} type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="ラベルを名前で絞り込む" disabled={disabled} />
            </>
          )}
          <div className="filter-chips label-pick-chips" role="group" aria-label="ラベル">
            {shown.map((l) => {
              const on = chosen.includes(l.label);
              return (
                <button key={l.label} type="button" className="filter-chip" aria-pressed={on} onClick={() => toggle(l.label)} disabled={disabled || (!on && full)} data-testid="label-pick-chip">
                  {l.label} <span className="option-count">{l.count.toLocaleString('ja-JP')}{unit}</span>
                </button>
              );
            })}
            {shown.length === 0 && <span className="hint">「{filter.trim()}」に当たるラベルはありません。</span>}
          </div>
          {chosen.length === 0 ? (
            <p className="hint">ラベルを押すと、その相手が下に出ます。2 つ以上押すと、全部が付いた相手だけに絞ります。</p>
          ) : items === null ? (
            error ? (
              <p className="field-error" role="alert">
                {error}
              </p>
            ) : (
              <p className="hint" role="status">
                読み込み中…
              </p>
            )
          ) : items.length === 0 ? (
            <p className="hint" role="status">
              {quoted(chosen)}の相手はいません。
            </p>
          ) : (
            <>
              <p className="label-pick-count" role="status" data-testid="label-pick-count">
                {quoted(chosen)}：{items.length.toLocaleString('ja-JP')} {itemUnit}
                {present > 0 && <span className="hint">（入力済み {present.toLocaleString('ja-JP')} {itemUnit}）</span>}
              </p>
              {selectable.length > 1 && (
                <div className="label-pick-bulk">
                  <button type="button" className="quiet" onClick={() => tickOnly(selectable.map((i) => i.key))} disabled={disabled || picked.length === selectable.length}>
                    すべて選ぶ
                  </button>
                  <button type="button" className="quiet" onClick={() => tickOnly([])} disabled={disabled || picked.length === 0}>
                    すべて解除
                  </button>
                  {room !== undefined && room > 0 && selectable.length > room && (
                    <button type="button" className="quiet" onClick={() => tickOnly(selectable.slice(0, room).map((i) => i.key))} disabled={disabled} data-testid="label-pick-fit">
                      上から {room.toLocaleString('ja-JP')} {itemUnit}だけ選ぶ
                    </button>
                  )}
                </div>
              )}
              <ul className="broadcast-list" aria-label={`${quoted(chosen)}の相手`}>
                {items.map((i) => (
                  <li key={i.key}>
                    <label>
                      <input type="checkbox" checked={i.present || !off.has(i.key)} onChange={(e) => tick(i.key, e.target.checked)} disabled={disabled || i.present} data-testid="label-pick-item" />
                      {i.title}
                      {(i.detail || i.present) && (
                        <span className="hint">
                          {' '}
                          {i.present ? '入力済み' : ''}
                          {i.present && i.detail ? '・' : ''}
                          {i.detail}
                        </span>
                      )}
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
          {notes}
          {items !== null && items.length > 0 && present === items.length && (
            <p className="hint" role="status">
              全員、もう入っています。
            </p>
          )}
          {items !== null && items.length > 0 && present < items.length && (
            <div className="label-pick-actions">
              <button type="button" className="secondary" onClick={() => onAdd(picked.map((i) => i.key))} disabled={disabled || picked.length === 0 || over} data-testid="label-pick-add">
                {addLabel(picked.length)}
              </button>
              {over && (
                <p className="field-error" role="alert">
                  あと {Math.max(0, room ?? 0).toLocaleString('ja-JP')} {itemUnit}しか入りません（いま {picked.length.toLocaleString('ja-JP')} {itemUnit}を選んでいます）。チェックを外して減らすか、何通かに分けて送信してください。
                </p>
              )}
            </div>
          )}
        </>
      )}
      {added && (
        <p className="status ok compose-bot-used label-pick-added" role="status" data-testid="label-pick-added">
          <span>{added.text}</span>
          <button type="button" className="quiet" onClick={added.onUndo} disabled={disabled} data-testid="label-pick-undo">
            取り消す
          </button>
        </p>
      )}
    </details>
  );
}
