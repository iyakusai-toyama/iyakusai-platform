import type { ApiFailure } from '../../api';

// The Bot tab's address parts, apart from its screens (2026-12-18, #315): the app's routes and the home read them
// without loading the Bot tab's code. The public demo's recording visits each one (scripts/pages-demo/record.mjs, which
// Node runs without a build: only `import type` in this file).

/**
 * The Bot sub-views (../docs/contracts/bot-front.md §5), in this order. メール was added 2026-10-25, 議事録 (α,
 * 2026-11-02) is the app's own and works without the Bot host; it shows only where the server has the minutes on.
 * タスク候補 moved to the tasks tab on 2026-12-19 (タスク › 候補); its address `#/bot/candidates` opens it there.
 */
export const BOT_SECTIONS = ['ask', 'doc', 'mail', 'image', 'remind', 'minutes'] as const;
export type BotSection = (typeof BOT_SECTIONS)[number];

export function parseBotSection(value: string | undefined): BotSection {
  return BOT_SECTIONS.find((section) => section === value) ?? 'ask';
}

/** The Bot host answered with a feature that is switched off on this server. */
export function isBotDisabled(err: ApiFailure): boolean {
  return err.status === 404 && err.body?.error === 'ASSISTANT_DISABLED';
}
