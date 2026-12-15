import { createSeedState } from '../domain/seed.js';
import type { AppState, User } from '../domain/types.js';
import type { LineState } from '../line/types.js';
import { SYNTHETIC_TASK_BRIDGE_JSON } from '../tasks/bridge.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';
import { addLineDemoExtras } from './line.js';
import { addMailDemoExtras } from './mail.js';
import { addFullPersona } from './persona.js';
import { TASK_FULL_USER } from './tasks.js';

// デモの追加層の入口（2026-12-16、context.ts）。composeServer・リセット・reset.ts は SMM_DEMO_DATA=full のときだけここを呼ぶ。

/**
 * The task user of the persona with every permission: 管理役 A (the planning committee's administrator), who is in every
 * task file the synthetic seed ever wrote, so an older demo-tasks.json is never refused at start (runtime.ts checks
 * that every bound task user exists). The extra layer also makes this user an administrator of the publicity committee.
 */
export const FULL_TASK_USER_ID = TASK_FULL_USER;

/** The synthetic task bridge with the persona with every permission added (one task user per person). */
export const FULL_DEMO_TASK_BRIDGE_JSON = (() => {
  const base = JSON.parse(SYNTHETIC_TASK_BRIDGE_JSON) as { version: number; bindings: Array<{ principalId: string; taskUserId: string }> };
  return JSON.stringify({ ...base, bindings: [...base.bindings, { principalId: FULL_USER_ID, taskUserId: FULL_TASK_USER_ID }] });
})();

/** The extra layer of the mail state: the persona with every permission, then the extra mail. Idempotent. */
export async function addDemoStateExtras(state: AppState, now: string): Promise<boolean> {
  const before = JSON.stringify(state);
  addFullPersona(state);
  await addMailDemoExtras(state, demoExtrasContext(state, now));
  return JSON.stringify(state) !== before;
}

/** The extra layer of the official LINE (mock): u-full's grants and more conversations. Idempotent. */
export function addDemoLineExtras(line: LineState, users: readonly User[], now: string): LineState {
  addLineDemoExtras(line, { now, users });
  return line;
}

/** A fresh synthetic mail state with the extra layer (the demo's 「サンプルをリセット」 and `npm run reset-data`). */
export async function createFullDemoSeedState(now: string): Promise<AppState> {
  const state = await createSeedState(now);
  await addDemoStateExtras(state, now);
  return state;
}

/**
 * Runs one feature's extra data. A failure (say, a demo folder from an earlier version that the feature cannot add to)
 * leaves that feature with the data it has, and the demo starts: said once, without paths or contents.
 */
export async function tryDemoExtra(label: string, add: () => unknown): Promise<void> {
  try {
    await add();
  } catch (err) {
    console.error(`デモの追加データ（${label}）を入れられませんでした。ほかの機能は動きます（${err instanceof Error ? err.name : 'Error'}）。`);
  }
}

/** What the extra layer's functions of the other features are given. */
export function demoExtrasContext(state: AppState, now: string): DemoExtrasContext {
  return { now, users: state.users };
}
