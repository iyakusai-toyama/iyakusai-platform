import { useSyncExternalStore } from 'react';
import type { SessionConfirm } from '../shared/confirm.js';

// How long this sign-in still opens 会計 and 連絡先 (2026-12-25, ../shared/confirm.ts), kept from what the server said:
// taken from every /api/session answer (api.ts), renewed by a confirmation on any screen, and ended by a 401
// confirm_required. The server decides; this is for asking in time (components/ConfirmGate.tsx).

export interface ConfirmState {
  hours: number;
  /** The account has a passkey, to use in place of the password. */
  passkey: boolean;
  /** When the confirmation runs out by this device's clock (Date.now()); 0: it has. */
  until: number;
}

/** Null: signed out, another kind of sign-in, the demo, or a server without this. */
let state: ConfirmState | null = null;
const watchers = new Set<() => void>();
const waiting = new Set<() => void>();

function set(next: ConfirmState | null): void {
  const reopened = state?.until === 0 && next !== null && next.until !== 0;
  state = next;
  for (const watcher of watchers) watcher();
  if (reopened) for (const again of [...waiting]) again();
}

/** From an /api/session answer. A signed-out answer ends the confirmation rather than forgetting it: what it hid stays hidden. */
export function takeConfirm(session: unknown): void {
  const s = session as { user?: unknown; startup?: { confirm?: SessionConfirm } } | null;
  const c = s?.startup?.confirm;
  if (c) set({ hours: c.hours, passkey: c.passkey, until: c.remainingSeconds > 0 ? Date.now() + c.remainingSeconds * 1000 : 0 });
  else if (s?.user) set(null);
  else confirmEnded();
}

/** The password was typed, or a passkey used in its place, just now. */
export function confirmedNow(): void {
  if (state) set({ ...state, until: Date.now() + state.hours * 3_600_000 });
}

export function confirmEnded(): void {
  if (state && state.until !== 0) set({ ...state, until: 0 });
}

/** Calls `again` each time the person is confirmed after the confirmation had run out. */
export function onReconfirmed(again: () => void): () => void {
  waiting.add(again);
  return () => waiting.delete(again);
}

function subscribe(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}
export const confirmState = (): ConfirmState | null => state;
export const useConfirm = (): ConfirmState | null => useSyncExternalStore(subscribe, confirmState);
