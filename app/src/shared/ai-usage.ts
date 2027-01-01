// 事務 › AI の使用量 (2027-01-01; ../../docs/ai-usage.md): what the committee's AI was used for lately, and how much. The Bot
// host counts its own calls and those of the jobs beside it (contract §13); this turns its rows into the screen's figures.
// No member's name is in them.
import { addDays, jstDate } from './calendar.js';

/** The periods the screen offers, in days; each ends today. */
export const AI_USAGE_DAYS = [7, 28, 90] as const;
export type AiUsageDays = (typeof AI_USAGE_DAYS)[number];
export const AI_USAGE_DEFAULT_DAYS: AiUsageDays = 28;

/** The Bot copies its records every 5 minutes: an older copy is said on the screen. */
const STALE_MS = 20 * 60_000;

export interface AiUsageAmount {
  /** Times the AI was called. */
  calls: number;
  /** Tokens read, those read again from the cache included. */
  tokensIn: number;
  tokensOut: number;
  /** What the same use of the API would cost, in US dollars. Nothing is charged by it: the AI runs on a flat plan. */
  usd: number;
}

export interface AiUsageRow extends AiUsageAmount {
  /** YYYY-MM-DD, in Japan. */
  date: string;
  use: string;
  model: string;
}

/** The plan's weekly allowance, as Claude told it with its last answer (contract §13-3). */
export interface AiUsageWeek {
  at: string;
  /** The share used, 0 to 1. */
  used: number;
  resetsAt: string;
}

/** The Bot host's copy (GET /usage, contract §13). */
export interface AiUsageCopy {
  updatedAt: string;
  usdJpy: number;
  /** The first day each job's calls were written down, or null where none is yet. */
  sources: Record<string, string | null>;
  /** Absent from a Bot before it, and null until the AI is used once. */
  week?: AiUsageWeek | null;
  rows: AiUsageRow[];
}

export interface AiUsageShare extends AiUsageAmount {
  key: string;
}

export interface AiUsageDay extends AiUsageAmount {
  date: string;
  /** By cost, the largest first. */
  uses: AiUsageShare[];
}

export interface AiUsageFigures {
  updatedAt: string;
  stale: boolean;
  usdJpy: number;
  /** What is left of the week in percent; null once the week has started anew and the AI has not been used since. */
  week: { at: string; resetsAt: string; left: number | null } | null;
  totals: AiUsageAmount;
  today: AiUsageAmount;
  /** By cost, the largest first. */
  uses: AiUsageShare[];
  models: AiUsageShare[];
  /** Every day of the period, a day without a call as 0. */
  daily: AiUsageDay[];
  /** The jobs whose calls were not written down from the period's first day: since when, or null for not yet. */
  partial: { key: string; from: string | null }[];
}

/** GET /api/assistant/usage?days= */
export interface AiUsageResponse {
  days: AiUsageDays;
  range: { from: string; to: string };
  /** Null while the Bot host has no copy (a Bot before this screen, or one just started). */
  usage: AiUsageFigures | null;
}

const NOTHING: AiUsageAmount = { calls: 0, tokensIn: 0, tokensOut: 0, usd: 0 };

const total = (rows: AiUsageAmount[]): AiUsageAmount =>
  rows.reduce((sum, r) => ({ calls: sum.calls + r.calls, tokensIn: sum.tokensIn + r.tokensIn, tokensOut: sum.tokensOut + r.tokensOut, usd: sum.usd + r.usd }), NOTHING);

function shares(rows: AiUsageRow[], keyOf: (row: AiUsageRow) => string): AiUsageShare[] {
  const groups = new Map<string, AiUsageRow[]>();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row]);
  return [...groups].map(([key, list]) => ({ key, ...total(list) })).sort((a, b) => b.usd - a.usd || b.calls - a.calls);
}

/** A question is one use to the members, whether the Bot searched first (/ask) or let the AI search (/ask-agent). */
const useKey = (row: AiUsageRow) => (row.use === '/ask-agent' ? '/ask' : row.use);

export function aiUsage(copy: AiUsageCopy | null, days: AiUsageDays, now: Date): AiUsageResponse {
  const to = jstDate(now);
  const from = addDays(to, 1 - days);
  if (!copy) return { days, range: { from, to }, usage: null };
  const rows = copy.rows.filter((r) => r.date >= from && r.date <= to);
  const daily = Array.from({ length: days }, (_, i) => {
    const date = addDays(from, i);
    const own = rows.filter((r) => r.date === date);
    return { date, ...total(own), uses: shares(own, useKey) };
  });
  return {
    days,
    range: { from, to },
    usage: {
      updatedAt: copy.updatedAt,
      stale: now.getTime() - Date.parse(copy.updatedAt) > STALE_MS,
      usdJpy: copy.usdJpy,
      week: copy.week
        ? { at: copy.week.at, resetsAt: copy.week.resetsAt, left: now.getTime() < Date.parse(copy.week.resetsAt) ? Math.max(0, Math.round((1 - copy.week.used) * 100)) : null }
        : null,
      totals: total(rows),
      today: total(rows.filter((r) => r.date === to)),
      uses: shares(rows, useKey),
      models: shares(rows, (r) => aiModelName(r.model)),
      daily,
      partial: Object.entries(copy.sources).flatMap(([key, since]) => (since === null || since > from ? [{ key, from: since }] : [])),
    },
  };
}

const USES: Record<string, { label: string; note: string }> = {
  '/ask': { label: '質問への回答', note: 'Bot タブの「質問」と、Discord の /ask' },
  '/doc': { label: '文書の下書き', note: 'Bot タブの「文書」と、Discord の /doc' },
  '/mail': { label: 'メールの下書き', note: 'Bot タブの「メール」と、Discord の /mail' },
  '/image': { label: '画像', note: 'Bot タブの「画像」と、Discord の /image' },
  'assistant.taskdraft': { label: 'タスクの下書き', note: 'タスクを登録するときの、AI の下書き' },
  board: { label: 'お知らせの候補', note: 'Discord とメールから、お知らせにするとよいことを探す' },
  news: { label: 'News の記事', note: '基盤システムの変更を、委員向けの記事にする' },
  screening: { label: 'タスクの候補', note: 'Discord やメールなどから、タスクにするとよいことを探す' },
  minutes: { label: '議事録の下書き', note: '会議の文字起こしを、決まったことと宿題にまとめる' },
  'minutes.suggest': { label: '議事録の聞き直しの案', note: '聞き取りにくい発言の、正しい言葉の案を出す' },
  'catalog.summary': { label: '資料の要約', note: '共有ドライブの文書を、Bot が探せるように毎晩要約する' },
  'catalog.digest': { label: '週ごとのまとめ', note: 'Discord・LINE・メールのまとめを、毎週書き足す' },
  'catalog.area': { label: 'フォルダごとの目録', note: '共有ドライブに増えた資料の説明を、毎週書き足す' },
  '?': { label: '記録なし', note: '何に使ったかの記録がないもの' },
};

/** A use without a name here (a newer Bot) is shown by the Bot's own. */
export const aiUseLabel = (key: string): string => USES[key]?.label ?? key;
export const aiUseNote = (key: string): string | null => USES[key]?.note ?? null;

const SOURCES: Record<string, string> = { bot: 'Bot', screening: 'タスクの候補', minutes: '議事録', catalog: '資料の要約・まとめ・目録' };
export const aiSourceLabel = (key: string): string => SOURCES[key] ?? key;

/** "claude-haiku-4-5-20251001" → "Haiku 4.5". Older records have the family only, and other makers' names stay as they are. */
export function aiModelName(model: string): string {
  const [, family, major, minor] = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[\w+\])?)?$/.exec(model) ?? [];
  if (!family) return model === '?' ? '記録なし' : model;
  const name = family[0]!.toUpperCase() + family.slice(1);
  return major ? `${name} ${major}${minor ? `.${minor}` : ''}` : `${name}（版の記録なし）`;
}
