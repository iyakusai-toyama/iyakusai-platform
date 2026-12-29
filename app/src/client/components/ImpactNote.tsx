import type { ReactNode } from 'react';

/** What a weighty operation touches, and how it is taken back. */
export interface Impact {
  affects: string;
  undo: string;
}

/**
 * The two lines every weighty operation shows (2026-12-30, docs/ui-guidelines.md §7): whom or what it touches, and how
 * it is taken back. In the panel that asks once more it stands on the red ground; `quiet` is for an operation that asks
 * nothing, where the lines stay beside its button and would otherwise colour the screen all the time.
 */
export function ImpactNote({ affects, undo, quiet = false, testid }: { affects: ReactNode; undo: ReactNode; quiet?: boolean; testid?: string }) {
  return (
    <dl className={quiet ? 'impact quiet' : 'impact'} data-testid={testid}>
      <div>
        <dt>影響する範囲</dt>
        <dd>{affects}</dd>
      </div>
      <div>
        <dt>元に戻すには</dt>
        <dd>{undo}</dd>
      </div>
    </dl>
  );
}

/** The same two lines for the browser's own dialog (window.confirm), which shows plain text only. */
export const impactText = (ask: string, { affects, undo }: Impact): string => `${ask}\n\n影響する範囲：${affects}\n元に戻すには：${undo}`;
