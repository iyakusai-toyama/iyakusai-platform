import type { AppState } from '../domain/types.js';
import { FULL_USER, FULL_USER_ID } from './context.js';

/**
 * Puts the persona with every permission into the synthetic mail state (2026-12-16): the user (last, so the existing
 * seeds that take the first access administrator keep u-admin), one of the synthetic current members (reads every
 * shared mailbox), and an edit grant on every mailbox. Idempotent: what is already there is left as it is. The grants
 * are given here only: the access screen never grants mail to an access administrator (domain/admin.ts), so the screen
 * neither lists nor changes them. Returns whether anything was added.
 */
export function addFullPersona(state: AppState): boolean {
  let changed = false;
  if (!state.users.some((u) => u.id === FULL_USER_ID)) {
    state.users.push(structuredClone(FULL_USER));
    changed = true;
  }
  const policy = state.committeeSharedMailReadPolicy;
  if (policy?.mode === 'synthetic-fixture') {
    const members = policy.syntheticCurrentMemberIds ?? [];
    if (!members.includes(FULL_USER_ID)) {
      policy.syntheticCurrentMemberIds = [...members, FULL_USER_ID];
      changed = true;
    }
  }
  for (const mailbox of state.mailboxes) {
    if (state.grants.some((g) => g.userId === FULL_USER_ID && g.mailboxId === mailbox.id)) continue;
    state.grants.push({ userId: FULL_USER_ID, mailboxId: mailbox.id, level: 'edit' });
    changed = true;
  }
  if (changed) state.accessVersion += 1;
  return changed;
}
