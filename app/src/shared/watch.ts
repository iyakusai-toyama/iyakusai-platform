// 設定 › 期限と見張り (2026-12-11, ../../docs/watch.md): things that break silently on a date or without a sign —
// the Bot's AI (Claude), the TLS certificates of the Bot host's internal routes, the committee mail's intake, the app's
// backups, the bank connection, the official LINE's intake, and deadlines outside the app (domains, contracts) that a
// master administrator enters. Each check says one of four levels. Nothing is ever shown as 正常 that was not seen:
// a check that cannot tell says 分からない. No host name, address, certificate subject, token or path is sent.

import type { FeatureConfigView } from './feature-config.js';

/** ok: seen and fine. warn: worth a look. alert: act now. unknown: could not be seen (never counted as fine). */
export type WatchLevel = 'ok' | 'warn' | 'alert' | 'unknown';

export const WATCH_LEVEL_LABELS: Record<WatchLevel, string> = { ok: '正常', warn: '注意', alert: '警告', unknown: '分からない' };

/** Worst first: what the line at the top names first. 分からない after 注意: it is not fine, but nothing was seen wrong. */
export const WATCH_LEVEL_ORDER: readonly WatchLevel[] = ['alert', 'warn', 'unknown', 'ok'];

/** A deadline turns 注意 this many days before (and the first notice goes out), and 警告 this many days before. */
export const DEADLINE_WARN_DAYS = 30;
export const DEADLINE_ALERT_DAYS = 7;

/** The notices of a deadline: 30 days before, 7 days before, and from the day itself (then once a day while it lasts). */
export type DeadlineStage = '30' | '7' | '0';

export const EXTERNAL_DEADLINE_LIMITS = { items: 50, name: 60, note: 200, history: 50 } as const;

/** A deadline outside the app, entered on the screen (a domain, the VPS contract). */
export interface ExternalDeadline {
  id: string;
  name: string;
  /** The last day it is valid, YYYY-MM-DD (Japan's calendar). */
  date: string;
  note: string;
}

export interface WatchItem {
  /** 'ai' | 'tls:<n>' | 'mail' | 'backup' | 'bank' | 'line' | 'ext:<id>'. */
  key: string;
  label: string;
  level: WatchLevel;
  /** What was seen, in one line. */
  summary: string;
  /** When this was last seen (ISO), null when never. */
  checkedAt: string | null;
  /** A deadline's day (YYYY-MM-DD, Japan), null for a check without one. */
  expires: string | null;
  /** Days from today (Japan) to `expires`; 0 on the day, negative after it. */
  daysLeft: number | null;
  /** What to look at, in one line. */
  hint: string;
}

export interface ExternalDeadlineView extends ExternalDeadline {
  daysLeft: number;
  level: WatchLevel;
}

/** GET /api/system/watch (access administrators). */
export interface WatchResponse {
  checkedAt: string;
  /** The checks of this server (those it does not have are left out). */
  items: WatchItem[];
  deadlines: {
    /** There is a place to save them (the mail folder, or the demo's). */
    available: boolean;
    /** 0 before the first save. */
    version: number;
    items: ExternalDeadlineView[];
    updatedAt: string | null;
    updatedByName: string | null;
    /** The saved file could not be read: why (the list is empty until saved again). */
    unreadable: string | null;
    /** A master administrator: may add, edit and delete. */
    canEdit: boolean;
  };
  /**
   * The optional features (2026-12-11, ./feature-config.ts): on, not set up, or stopped and why, as the server's start
   * saw them. null without the mail configuration; absent from a server older than this.
   */
  features?: FeatureConfigView | null;
  notices: {
    /** The Bot's last report (POST /v1/bot/watch); null when it never reported. */
    botSeenAt: string | null;
    /** The Bot said it has a channel for these notices; null when it never said. */
    posting: boolean | null;
    /** The notices due now that the Bot has not posted yet. */
    pending: { id: string; text: string }[];
    lastSent: { at: string; text: string } | null;
  };
}

/** PUT /api/system/deadlines: the whole list (a new item has no id), with the version the screen read. */
export interface ExternalDeadlinesSave {
  items: { id: string | null; name: string; date: string; note: string }[];
  expectedVersion: number;
}

// ---- dates (Japan's calendar)

const DAY_MS = 86_400_000;
const JST_OFFSET_MS = 9 * 3_600_000;

/** The day in Japan of a moment, YYYY-MM-DD. */
export function jstDay(at: number): string {
  return new Date(at + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** A real day YYYY-MM-DD between 2000 and 2100. */
export function isDeadlineDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y <= 2100 && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** Whole days from today in Japan (at `now`) to `day`: 0 on the day itself, negative after it. */
export function daysUntil(day: string, now: number): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${jstDay(now)}T00:00:00Z`)) / DAY_MS);
}

/** The notice stage a deadline is in, or null while more than 30 days are left. */
export function deadlineStage(daysLeft: number): DeadlineStage | null {
  if (daysLeft <= 0) return '0';
  if (daysLeft <= DEADLINE_ALERT_DAYS) return '7';
  if (daysLeft <= DEADLINE_WARN_DAYS) return '30';
  return null;
}

/** 正常 beyond 30 days, 注意 within 30, 警告 within 7 and after the day. Without a day: 分からない. */
export function deadlineLevel(daysLeft: number | null): WatchLevel {
  if (daysLeft === null || !Number.isFinite(daysLeft)) return 'unknown';
  if (daysLeft <= DEADLINE_ALERT_DAYS) return 'alert';
  return daysLeft <= DEADLINE_WARN_DAYS ? 'warn' : 'ok';
}

/** 「あと 12 日」「今日が期限」「3 日過ぎた」. */
export function daysLeftLabel(daysLeft: number): string {
  if (daysLeft > 0) return `あと ${daysLeft} 日`;
  return daysLeft === 0 ? '今日が期限' : `${-daysLeft} 日過ぎた`;
}

/** The worst of some levels; 分からない only when nothing worse is seen; 正常 only when every one is 正常. */
export function worstWatchLevel(levels: readonly WatchLevel[]): WatchLevel {
  for (const level of WATCH_LEVEL_ORDER) if (levels.includes(level)) return level;
  return 'unknown';
}

/** 「警告 1 件・分からない 2 件」, or 「すべて正常です。」 when every check is 正常. */
export function watchSummary(levels: readonly WatchLevel[]): string {
  if (levels.length === 0) return '見張る項目がありません。';
  const counts = WATCH_LEVEL_ORDER.filter((l) => l !== 'ok')
    .map((l) => [l, levels.filter((x) => x === l).length] as const)
    .filter(([, n]) => n > 0);
  if (counts.length === 0) return 'すべて正常です。';
  return `${counts.map(([l, n]) => `${WATCH_LEVEL_LABELS[l]} ${n} 件`).join('・')}`;
}
