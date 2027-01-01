import { useState, type ReactNode } from 'react';
import { ImpactNote } from '../ImpactNote';
import { CopyButton } from './CopyButton';
import { intoView } from './intoView';

// What both halves of 設定 › 外部との連携 are made of (2027-01-01): GAS から送信を依頼 (GasSettingsPanel.tsx) and GAS に
// 知らせる (GasListeners.tsx).

/** The key just made, and where it goes. Gone once this is closed or the page is loaded again. */
export function NewKey({ name, property, value, warning, onClose, testid }: { name: string; property: string; value: string; warning: string; onClose: () => void; testid: string }) {
  return (
    <section className="status info gas-key" aria-label={`「${name}」のキー`} ref={intoView} tabIndex={-1} data-testid={testid} data-live-private="連携のキー">
      <p>
        <strong>「{name}」のキー</strong>：この画面に 1 回だけ表示します。
      </p>
      <div className="gas-copy">
        <code data-testid={`${testid}-value`}>{value}</code>
        <CopyButton text={value} failed="コピーできませんでした。キーを選んでコピーしてください。" testid={`${testid}-copy`} />
      </div>
      <p>
        Apps Script の「プロジェクトの設定 › スクリプト プロパティ」に、<code>{property}</code> という名前で保存します。{warning}コードやシートには書かないでください。
      </p>
      <p>
        <strong>保存したキーは、その Apps Script を編集できる人も見られます。</strong>シートから開いた Apps Script なら、シートを編集できる人全員です。編集できる人を、キーを知ってよい人だけにしてください。
      </p>
      <p className="hint">なくしたときは、「キーを再発行」で新しいキーを発行します。</p>
      <button type="button" className="secondary" onClick={onClose}>
        閉じる
      </button>
    </section>
  );
}

/** A script to paste into Apps Script, with how to put it there. */
export function PasteScript({ title, code, children, testid }: { title: string; code: string; children: ReactNode; testid: string }) {
  return (
    <details className="gas-script" data-testid={testid}>
      <summary>{title}</summary>
      <ol>{children}</ol>
      <div className="gas-copy">
        <CopyButton text={code} label="コードをコピー" failed="コピーできませんでした。下のコードを選んでコピーしてください。" testid={`${testid}-copy`} />
      </div>
      <pre tabIndex={0} aria-label={title}>
        {code}
      </pre>
    </details>
  );
}

export function Facts({ rows }: { rows: readonly [string, ReactNode][] }) {
  return (
    <dl className="facts">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Something asked about once more before it is done. */
export interface WeightyStep<T> {
  open: string;
  yes: string;
  busy: string;
  danger?: boolean;
  ask: (item: T) => string;
  affects: (item: T) => string;
  undo: string;
  done: (item: T) => string;
}

/** The buttons of what is asked about once more, and the question in their place. `children`: the ones that ask nothing. */
export function WeightySteps<T, S extends string>({ item, steps, open, busy, onStep, prefix, children }: { item: T; steps: Record<S, WeightyStep<T>>; open: readonly S[]; busy: boolean; onStep: (step: S) => Promise<string | null>; prefix: string; children?: ReactNode }) {
  const [asking, setAsking] = useState<S | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  if (asking === null || !open.includes(asking)) {
    return (
      <div className="actions">
        {children}
        {open.map((s) => (
          <button
            key={s}
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              setFailure(null);
              setAsking(s);
            }}
            data-testid={`${prefix}-${s}`}
          >
            {steps[s].open}
          </button>
        ))}
      </div>
    );
  }
  const step = steps[asking];
  return (
    <div className="gas-ask" role="group" aria-label={step.ask(item)}>
      <p>{step.ask(item)}</p>
      <ImpactNote affects={step.affects(item)} undo={step.undo} />
      {failure && (
        <p className="status error" role="alert">
          {failure}
        </p>
      )}
      <div className="actions">
        <button
          type="button"
          className={step.danger ? 'danger' : undefined}
          disabled={busy}
          onClick={() =>
            void onStep(asking).then((error) => {
              setFailure(error);
              if (!error) setAsking(null);
            })
          }
          data-testid={`${prefix}-step-yes`}
        >
          {busy ? step.busy : step.yes}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={() => setAsking(null)}>
          キャンセル
        </button>
      </div>
    </div>
  );
}
