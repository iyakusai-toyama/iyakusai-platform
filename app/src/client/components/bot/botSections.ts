import type { ApiFailure } from '../../api';

// The Bot tab's address parts, apart from its screens (2026-12-18, #315): the app's routes and the home read them
// without loading the Bot tab's code.

/**
 * The Bot sub-views (../docs/contracts/bot-front.md §5), in this order. メール was added 2026-10-25, 議事録 (α,
 * 2026-11-02) is the app's own and works without the Bot host; it shows only where the server has the minutes on.
 */
export const BOT_SECTIONS = ['ask', 'doc', 'mail', 'image', 'remind', 'candidates', 'minutes'] as const;
export type BotSection = (typeof BOT_SECTIONS)[number];

export function parseBotSection(value: string | undefined): BotSection {
  return BOT_SECTIONS.find((section) => section === value) ?? 'ask';
}

/** The Bot host answered with a feature that is switched off on this server. */
export function isBotDisabled(err: ApiFailure): boolean {
  return err.status === 404 && err.body?.error === 'ASSISTANT_DISABLED';
}
