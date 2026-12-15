import { createSeedState } from '../domain/seed.js';
import type { AppState } from '../domain/types.js';
import { SYNTHETIC_TASK_BRIDGE_JSON } from '../tasks/bridge.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';
import { addFullPersona } from './persona.js';

// デモの追加層の入口（2026-12-16、context.ts）。composeServer・リセット・reset.ts は SMM_DEMO_DATA=full のときだけここを呼ぶ。

/**
 * The task user of the persona with every permission: 管理役 A (the planning committee's administrator), who is in every
 * task file the synthetic seed ever wrote, so an older demo-tasks.json is never refused at start (runtime.ts checks
 * that every bound task user exists). The extra layer also makes this user an administrator of the publicity committee.
 */
export const FULL_TASK_USER_ID = 'user-chair-a';

/** The synthetic task bridge with the persona with every permission added (one task user per person). */
export const FULL_DEMO_TASK_BRIDGE_JSON = (() => {
  const base = JSON.parse(SYNTHETIC_TASK_BRIDGE_JSON) as { version: number; bindings: Array<{ principalId: string; taskUserId: string }> };
  return JSON.stringify({ ...base, bindings: [...base.bindings, { principalId: FULL_USER_ID, taskUserId: FULL_TASK_USER_ID }] });
})();

/** The extra layer of the mail state: the persona with every permission, then the extra mail. Idempotent. */
export async function addDemoStateExtras(state: AppState, now: string): Promise<boolean> {
  const changed = addFullPersona(state);
  return changed;
}

/** A fresh synthetic mail state with the extra layer (the demo's 「サンプルをリセット」 and `npm run reset-data`). */
export async function createFullDemoSeedState(now: string): Promise<AppState> {
  const state = await createSeedState(now);
  await addDemoStateExtras(state, now);
  return state;
}

/** What the extra layer's functions of the other features are given. */
export function demoExtrasContext(state: AppState, now: string): DemoExtrasContext {
  return { now, users: state.users };
}
