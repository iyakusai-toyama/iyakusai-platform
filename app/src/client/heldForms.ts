import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

// 書きかけを残す (2026-12-26, 会計とUIの見直し §5): a form left for another screen used to lose what was typed, without a
// word (取引の記帳・立替の申請・新しいタスク・公式LINE の返信). What is being written is kept here while the page is open, by the
// form's key, and put back when the form is opened again; the screens say there is one (components/HeldForms.tsx).
// In the page's memory only: nothing is written to the browser's storage (a shared computer), and a file chosen stays as
// it is. It is the person's who writes it: another sign-in, or none, forgets it all (as the mail's window does,
// ComposeDock.tsx). While there is one, leaving the page asks first (the browser's own question).

export interface HeldEntry {
  key: string;
  /** What is being written (取引・立替の申請・タスク・返信). */
  what: string;
  /** Which one, in a few words (支出・文具店・3,300円). */
  label: string;
  /** The form's values. `token` is the number the server knows a second sending by: it is kept with them. */
  values: object;
  /** What the screen needs to open the form again (the transaction being changed, say). */
  context: unknown;
  /** The values the form opened with (as print() writes them): the same again is nothing written. */
  base: string;
}

/** How long 破棄 can be taken back from the screen (as the mail's window: 12 seconds). */
export const UNDO_MS = 12_000;

let owner: string | null = null;
let entries: readonly HeldEntry[] = [];
let thrown: HeldEntry | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
const watchers = new Set<() => void>();
/** The open forms, by their key: how each opens anew. */
const reopen = new Map<string, () => void>();

function onLeave(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = '';
}

function setEntries(next: readonly HeldEntry[]): void {
  if (typeof window !== 'undefined') {
    if (next.length > 0 && entries.length === 0) window.addEventListener('beforeunload', onLeave);
    if (next.length === 0 && entries.length > 0) window.removeEventListener('beforeunload', onLeave);
  }
  entries = next;
}

function setThrown(entry: HeldEntry | null): void {
  if (timer !== null) clearTimeout(timer);
  thrown = entry;
  timer = entry
    ? setTimeout(() => {
        timer = null;
        thrown = null;
        tell();
      }, UNDO_MS)
    : null;
}

function tell(): void {
  for (const watcher of [...watchers]) watcher();
}

/** From every /api/session answer (api.ts), before the screens are drawn for that person. */
export function takeHeldOwner(id: string | null): void {
  if (id === owner) return;
  owner = id;
  if (entries.length === 0 && thrown === null) return;
  setEntries([]);
  setThrown(null);
  tell();
}

export const heldOwner = (): string | null => owner;
export const heldEntry = (key: string): HeldEntry | null => entries.find((e) => e.key === key) ?? null;
export const heldEntries = (): readonly HeldEntry[] => entries;
export const thrownEntry = (): HeldEntry | null => thrown;

export function keepHeld(entry: HeldEntry): void {
  const at = entries.findIndex((e) => e.key === entry.key);
  setEntries(at < 0 ? [...entries, entry] : entries.map((e, i) => (i === at ? entry : e)));
  tell();
}

/** Sent, saved, or emptied again: there is nothing to go on with. */
export function dropHeld(key: string): void {
  if (!heldEntry(key)) return;
  setEntries(entries.filter((e) => e.key !== key));
  tell();
}

/** 破棄・キャンセル: gone, and for a while it can be taken back. */
export function throwHeld(key: string): void {
  const entry = heldEntry(key);
  if (!entry) return;
  setEntries(entries.filter((e) => e.key !== key));
  setThrown(entry);
  tell();
}

/**
 * 元に戻す: what was thrown away is kept again, and its form, when it is the one open, opens anew with it (what was written
 * in its place since can be taken back in turn).
 */
export function putBackHeld(entry: HeldEntry): void {
  const since = heldEntry(entry.key);
  setEntries([...entries.filter((e) => e.key !== entry.key), entry]);
  setThrown(since);
  tell();
  reopen.get(entry.key)?.();
}

export function closeThrown(): void {
  if (thrown === null) return;
  setThrown(null);
  tell();
}

/** An open form says how it opens anew, for as long as it is open. */
export function onPutBack(key: string, again: () => void): () => void {
  reopen.set(key, again);
  return () => {
    if (reopen.get(key) === again) reopen.delete(key);
  };
}

/** The values of a form as one text: files by their name, size and time, and without the sending's number. */
export function print(values: object): string {
  return JSON.stringify(values, (key, value: unknown) => {
    if (key === 'token') return undefined;
    if (typeof File !== 'undefined' && value instanceof File) return `${value.name}/${value.size}/${value.lastModified}`;
    if (value instanceof Set) return [...value];
    return value;
  });
}

/** The values the form with this key was left with (null: nothing, it opens as usual). Read as the form opens. */
export function heldValues<T extends object>(key: string | null | undefined): T | null {
  return key ? ((heldEntry(key)?.values as T | undefined) ?? null) : null;
}

export interface HeldForm {
  key: string | null;
  /** The form opened with what was left. */
  restored: boolean;
  /** Sent or saved: what is on the form is no longer kept (also when the screen was left while it was sent). */
  finish: () => void;
  /** Emptied for the next one (記帳して続ける): what is written from here on is kept again. */
  again: () => void;
  /** キャンセル・破棄. */
  discard: () => void;
}

/**
 * Keeps the values of an open form. `key` null: this form is not kept. `written`: whether there is something to keep, for
 * a form that knows better than "not as it opened" (公式LINE: a signature alone, or what the server has already).
 */
export function useHeldForm(key: string | null | undefined, values: object, more: { what: string; label: string; context?: unknown; written?: boolean }): HeldForm {
  const id = key ?? null;
  const [mine] = useState(heldOwner);
  const [restored, setRestored] = useState(() => id !== null && heldEntry(id) !== null);
  const base = useRef<string | null>(null);
  const last = useRef<string | null>(null);
  const stopped = useRef(false);

  useEffect(() => {
    // Another person since (the screen is about to go): nothing of this form is theirs.
    if (id === null || stopped.current || mine !== owner) return;
    const now = print(values);
    base.current ??= heldEntry(id)?.base ?? now;
    if (!(more.written ?? now !== base.current)) {
      last.current = null;
      dropHeld(id);
      return;
    }
    if (last.current === now) return;
    last.current = now;
    keepHeld({ key: id, what: more.what, label: more.label, values, context: more.context ?? null, base: base.current });
  });

  const finish = useCallback(() => {
    stopped.current = true;
    if (id !== null && mine === owner) dropHeld(id);
  }, [id, mine]);
  const again = useCallback(() => {
    stopped.current = false;
    base.current = null;
    last.current = null;
    setRestored(false);
  }, []);
  const discard = useCallback(() => {
    stopped.current = true;
    if (id !== null && mine === owner) throwHeld(id);
  }, [id, mine]);
  return { key: id, restored, finish, again, discard };
}

function subscribe(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}
export const useHeldEntries = (): readonly HeldEntry[] => useSyncExternalStore(subscribe, heldEntries);
export const useThrownEntry = (): HeldEntry | null => useSyncExternalStore(subscribe, thrownEntry);
