/**
 * 設定 › 機能の設定 (2026-12-11, ../../docs/feature-settings.md): values of the optional features that used to be written
 * in the server's files and applied by a restart — the official LINE's monthly sending limit and group sending
 * (line.json `send`), the days the meeting recordings are kept (minutes.json `audioRetentionDays`), and the senders
 * whose mail only the access administrators see (mailbox.json `restrictedSenderDomains`) — plus a button that checks
 * the calendar connection of スケジュールの共有. They are changed on a screen of the access administrators and apply at
 * once. The files give the first values; the screen may only make them stricter (a lower limit, groups stopped, fewer
 * days, more senders hidden), never looser, because the limit bills, groups reach people outside, the recordings were
 * consented to for so many days, and a hidden sender keeps sign-in mail from the other members.
 */

/**
 * How high the screen may set the official LINE's monthly limit, in messages: the larger of line.json's
 * `send.monthlyLimit` and this. 0 (now): never above the file. The limit is what LINE bills by, so raising this is the
 * chair's decision (for a paid plan, the plan's messages); it is the one place to change.
 */
export const LINE_MONTHLY_LIMIT_SCREEN_MAX = 0;

/**
 * How many days the screen may keep the meeting recordings: the larger of minutes.json's `audioRetentionDays` and this.
 * 0 (now): never longer than the file. The people recorded were told the number of days (the consent text says the
 * days in force when it is shown), so keeping them longer is the chair's decision; it is the one place to change.
 */
export const MINUTES_RETENTION_SCREEN_MAX = 0;

export const FEATURE_SETTINGS_LIMITS = {
  /** Fewest days the recordings are kept, set on the screen (a correction after the confirmation may still need them). */
  minutesRetentionMin: 1,
  /** Senders added on the screen at most. */
  restrictedSenders: 50,
  /** Characters of a sender's domain (as mailbox.json). */
  domain: 190,
  /** Changes kept in the record. */
  history: 50,
} as const;

/** The largest value the screen may set, from the file's value and the constant above. */
export const screenMax = (fileValue: number, constant: number): number => Math.max(fileValue, constant);

/** A domain as mailbox.json's `restrictedSenderDomains` takes it (lower case, a dot and a top-level domain of letters). */
export const SENDER_DOMAIN = /^[a-z0-9.-]{1,190}\.[a-z]{2,}$/;

/**
 * Second-level parts under which anyone registers (co.jp, ac.jp, com.au…): a two-part domain made of one of these
 * and a country would hide the mail of a whole country's companies or universities.
 */
const SHARED_SECOND_LEVEL = new Set(['co', 'ac', 'ne', 'or', 'go', 'gr', 'ed', 'lg', 'ad', 'com', 'net', 'org', 'gov', 'edu']);

/** Domains of personal mail (members' own, and many outside contacts'): hiding them would hide far more than sign-in mail. */
const PERSONAL_MAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.co.jp',
  'ymail.ne.jp',
  'icloud.com',
  'me.com',
  'outlook.com',
  'outlook.jp',
  'hotmail.com',
  'hotmail.co.jp',
  'live.jp',
  'docomo.ne.jp',
  'ezweb.ne.jp',
  'au.com',
  'softbank.ne.jp',
  'i.softbank.jp',
]);

/** A domain as typed (@bank.example.jp, Bank.Example.JP, ＠…), as it is kept: NFKC, lower case, without "@" and spaces. */
export function cleanSenderDomain(typed: string): string {
  return typed.normalize('NFKC').trim().toLowerCase().replace(/^@+/, '').replace(/\.$/, '');
}

/**
 * Why `domain` (already cleaned) cannot be added on the screen, or null. `own`: the committee's own domains (its
 * mailboxes and their other domains); `listed`: the domains already hidden (the file's and the screen's).
 */
export function senderDomainProblem(domain: string, own: readonly string[], listed: readonly string[]): string | null {
  if (!domain) return 'ドメインを入力してください。';
  if (domain.length > FEATURE_SETTINGS_LIMITS.domain || !SENDER_DOMAIN.test(domain)) return 'ドメインは「bank.example.jp」の形で入力してください（メールアドレスの @ より後ろ）。';
  const labels = domain.split('.');
  if (labels.some((l) => l === '' || l.startsWith('-') || l.endsWith('-'))) return 'ドメインの形が正しくありません。';
  if (labels.length === 2 && SHARED_SECOND_LEVEL.has(labels[0]!)) return `「${domain}」は多くの組織が使う部分なので追加できません。組織のドメイン（例：bank.${domain}）を入力してください。`;
  if (PERSONAL_MAIL_DOMAINS.has(domain)) return `「${domain}」は個人のメールにも使われるドメインなので追加できません。`;
  if (own.some((d) => domain === d || domain.endsWith(`.${d}`) || d.endsWith(`.${domain}`))) return '委員会のドメインは追加できません（委員会のメールがすべて非表示になります）。';
  if (listed.some((d) => domain === d || domain.endsWith(`.${d}`))) return 'このドメインは、すでに一覧のドメインで非表示になっています。';
  return null;
}

/** Why `days` cannot be the recordings' days on the screen (`max`: the largest allowed), or null. */
export function retentionDaysProblem(days: number, max: number): string | null {
  if (!Number.isInteger(days)) return '日数は整数で入力してください。';
  if (max < FEATURE_SETTINGS_LIMITS.minutesRetentionMin) return '設定ファイルの日数が 0 日のため、画面からは変更できません。';
  if (days < FEATURE_SETTINGS_LIMITS.minutesRetentionMin || days > max) return `日数は ${FEATURE_SETTINGS_LIMITS.minutesRetentionMin}〜${max} 日の整数で入力してください。`;
  return null;
}

/** Why `limit` cannot be the monthly limit on the screen (`max`: the largest allowed), or null. */
export function monthlyLimitProblem(limit: number, max: number): string | null {
  if (!Number.isInteger(limit) || limit < 1 || limit > max) return `上限は 1〜${max} 通の整数で入力してください。`;
  return null;
}

/** The items of the record, by the name kept in the file. */
export type FeatureSettingsItem = 'lineMonthlyLimit' | 'lineGroupSending' | 'minutesAudioRetentionDays' | 'restrictedSenderDomains';

export const FEATURE_SETTINGS_ITEM_LABELS: Record<FeatureSettingsItem, string> = {
  lineMonthlyLimit: '公式LINE の月の送信の上限',
  lineGroupSending: '公式LINE のグループ・トークルームへの送信',
  minutesAudioRetentionDays: '議事録の録音を残す日数',
  restrictedSenderDomains: '権限管理者だけに表示する送信元',
};

/**
 * One change in the record. `before` and `after` are the values in force (a number of messages or days, "allowed" or
 * "stopped", a domain added); `after` null with `reset`: back to the file's value.
 */
export interface FeatureSettingsChange {
  item: FeatureSettingsItem;
  before: string | null;
  after: string | null;
  reset: boolean;
}

/** Saved on this screen, or the server's file (the first value). */
export type FeatureSettingsSource = 'saved' | 'file';

interface Stamp {
  updatedAt: string | null;
  updatedByName: string | null;
}

/** GET /api/feature-settings (access administrators; 404 for everyone else and without the mail configuration). */
export interface FeatureSettingsResponse {
  /** 0 while nothing was saved here; every save moves it, and a save sends the one it read. */
  version: number;
  /** May change the values (the screen shows them read-only otherwise). */
  canEdit: boolean;
  /** Why the values saved here cannot be read (the files' values apply meanwhile); null when there are none or they read. */
  unreadable: string | null;
  /** The official LINE's sending; null without line.json's `send` (no sending from the app). */
  line: {
    monthlyLimit: Stamp & {
      source: FeatureSettingsSource;
      /** In force now. */
      value: number;
      /** line.json's. */
      file: number;
      /** Saved here (may be above what applies now, when the file was lowered later), or null. */
      saved: number | null;
      /** The largest the screen may set. */
      max: number;
      /** Why the value saved here is not used (the file's applies), or null. */
      problem: string | null;
    };
    groups: Stamp & {
      source: FeatureSettingsSource;
      /** In force now: groups and rooms may be sent to. */
      allowed: boolean;
      /** line.json's `send.allowGroups`. */
      file: boolean;
      problem: string | null;
    };
  } | null;
  /** The meeting minutes; null without minutes.json. */
  minutes: {
    retention: Stamp & {
      source: FeatureSettingsSource;
      value: number;
      file: number;
      saved: number | null;
      min: number;
      max: number;
      problem: string | null;
    };
  } | null;
  /** Senders whose every message only the access administrators read (subject, text and attachments). */
  restrictedSenders: Stamp & {
    /** mailbox.json's: never removed from the screen. */
    file: string[];
    /** Added on this screen, in the order added. */
    added: string[];
    /** The committee's own domains (never added). */
    own: string[];
    max: number;
    problem: string | null;
  };
  /** スケジュールの共有; null without availability.json. */
  availability: {
    /** The service account members share their calendars with. */
    serviceAccount: string;
  } | null;
  /** Newest first. */
  history: ({ at: string; actorName: string } & FeatureSettingsChange)[];
}

/** PUT /api/feature-settings/line-monthly-limit: a number of messages, or null (back to line.json's). */
export interface LineMonthlyLimitSave {
  value: number | null;
  expectedVersion: number;
}

/** PUT /api/feature-settings/line-groups: stop sending to groups and rooms, or go back to line.json's (false). */
export interface LineGroupsSave {
  stopped: boolean;
  expectedVersion: number;
}

/** PUT /api/feature-settings/minutes-retention: a number of days, or null (back to minutes.json's). */
export interface MinutesRetentionSave {
  value: number | null;
  expectedVersion: number;
}

/** GET /api/feature-settings/minutes-retention/preview?days=N: the recordings the next deletion would remove. */
export interface MinutesRetentionPreview {
  days: number;
  /** Recordings whose audio is still kept and was confirmed `days` days ago or earlier. */
  deleted: number;
}

/** POST /api/feature-settings/restricted-senders: one domain added (never removed from the screen). */
export interface RestrictedSenderAdd {
  domain: string;
  expectedVersion: number;
}

/** GET /api/feature-settings/restricted-senders/preview?domain=…: the mail already kept that it would hide. */
export interface RestrictedSenderPreview {
  domain: string;
  /** Why it cannot be added, or null. */
  problem: string | null;
  /** Messages from the domain (or its subdomains) kept now. */
  messages: number;
}

/** POST /api/feature-settings/availability-check. */
export interface AvailabilityCheckRequest {
  calendarId: string;
}

export type AvailabilityCheckOutcome = 'ok' | 'not_shared' | 'calendar_error' | 'credential' | 'token' | 'forbidden' | 'rate_limited' | 'server' | 'network' | 'timeout' | 'invalid' | 'error';

/** One free/busy query of the next 7 days: the outcome and how many busy periods came back (never their times). */
export interface AvailabilityCheckResult {
  outcome: AvailabilityCheckOutcome;
  /** With "ok". */
  busyCount: number | null;
  /** In words, for the screen and the command. */
  message: string;
  serviceAccount: string;
}

/** For 期限と見張り › 任意の機能の設定: whether the values saved on this screen are in force, and why not. */
export interface FeatureSettingsStatus {
  file: string;
  /** The whole file cannot be read: every value is the files' (a sender added on the screen is not hidden). */
  unreadable: string | null;
  /** One value saved here is not used (the file's applies), each with why. */
  problems: { label: string; reason: string }[];
}
