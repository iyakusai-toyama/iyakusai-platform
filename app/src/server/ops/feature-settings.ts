import { constants, copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanSenderDomain,
  FEATURE_SETTINGS_ITEM_LABELS,
  FEATURE_SETTINGS_LIMITS,
  LINE_MONTHLY_LIMIT_SCREEN_MAX,
  MINUTES_RETENTION_SCREEN_MAX,
  monthlyLimitProblem,
  retentionDaysProblem,
  screenMax,
  senderDomainProblem,
  type FeatureSettingsChange,
  type FeatureSettingsItem,
  type FeatureSettingsStatus,
} from '../../shared/feature-settings.js';
import { writeFileDurable } from '../durable-file.js';
import type { LineOaConfig } from '../line/oa-config.js';
import { safeConfigReason } from './feature-status.js';

// 設定 › 機能の設定 (2026-12-11, ../../../docs/feature-settings.md): values of the optional features saved on the settings
// screen, kept in `feature-settings.json` in the mail folder (the app's backup copies it), never in line-state.json,
// minutes.sqlite3 or mail.sqlite3: a version from before does not know the file and simply uses the files' values again.
// Until a value is saved here, the file's applies (line.json, minutes.json, mailbox.json). The screen may only make a
// value stricter than the file's; what is in force is worked out on every read, so a file changed later (a lower
// limit) still wins over a looser value saved before.
// The file is read once at start and replaced in memory by each save, so a save applies at once (the listeners carry it
// to the official LINE's account and the mailbox). A file that cannot be read is not used at all: the files' values
// apply and 期限と見張り says why. One value that cannot be used is left out by itself (the others apply). The next save
// writes what could be read (a value saved again, or the same value when the whole file was unreadable), keeping the
// file before under another name.

export const FEATURE_SETTINGS_FILE = 'feature-settings.json';

/** The values of the servers' files (the first values), as the start read them. */
export interface FeatureSettingsBase {
  /** line.json's `send`; null without line.json or without sending. */
  line: { monthlyLimit: number; allowGroups: boolean } | null;
  /** minutes.json's; null without minutes.json. */
  minutes: { audioRetentionDays: number } | null;
  /** mailbox.json's `restrictedSenderDomains`. */
  restrictedSenderDomains: readonly string[];
  /** The committee's own domains (its mailboxes' and domainAliases'): never added. */
  ownDomains: readonly string[];
}

/** What is in force now. */
export interface FeatureSettingsEffective {
  line: { monthlyLimit: number; allowGroups: boolean } | null;
  minutes: { audioRetentionDays: number } | null;
  restrictedSenderDomains: readonly string[];
}

export interface FeatureSettingsHistoryEntry extends FeatureSettingsChange {
  at: string;
  /** The app's user ID of who saved (the name is looked up when shown). */
  actor: string;
}

interface Stamp {
  updatedAt: string;
  updatedBy: string;
}

interface Saved {
  version: number;
  lineMonthlyLimit?: Stamp & { value: number };
  lineGroupSending?: Stamp & { stopped: true };
  minutesAudioRetentionDays?: Stamp & { value: number };
  restrictedSenderDomains?: Stamp & { added: string[] };
  history: FeatureSettingsHistoryEntry[];
}

/** One part of the file that could not be used (left out; the file's value applies), keyed by its item. */
type PartProblems = Partial<Record<FeatureSettingsItem, string>>;

export type FeatureSettingsPatch =
  | { kind: 'lineMonthlyLimit'; value: number | null }
  | { kind: 'lineGroupSending'; stopped: boolean }
  | { kind: 'minutesAudioRetentionDays'; value: number | null }
  | { kind: 'restrictedSenderDomains'; add: string };

/** A save the screen cannot make: `conflict` (the version moved), or `invalid` with the reason in words. */
export class FeatureSettingsError extends Error {
  constructor(
    readonly code: 'conflict' | 'invalid' | 'unavailable',
    readonly reason: string,
  ) {
    super(reason);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const ITEMS = Object.keys(FEATURE_SETTINGS_ITEM_LABELS) as FeatureSettingsItem[];

function stampOf(raw: Record<string, unknown>): Stamp | null {
  return typeof raw.updatedAt === 'string' && typeof raw.updatedBy === 'string' ? { updatedAt: raw.updatedAt, updatedBy: raw.updatedBy } : null;
}

function historyOf(value: unknown): FeatureSettingsHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  // The record never decides anything: an entry not in its shape is left out rather than making the file unreadable.
  const out: FeatureSettingsHistoryEntry[] = [];
  for (const h of value) {
    if (!isObject(h) || typeof h.at !== 'string' || typeof h.actor !== 'string' || !ITEMS.includes(h.item as FeatureSettingsItem)) continue;
    out.push({ at: h.at, actor: h.actor, item: h.item as FeatureSettingsItem, before: text(h.before), after: text(h.after), reset: h.reset === true });
  }
  return out.slice(-FEATURE_SETTINGS_LIMITS.history);
}

/**
 * The saved values in `text` and the parts that could not be used, or why the file cannot be read at all. A part is
 * checked for its form here; whether it is stricter than the file's value is decided when it is read (effective()).
 */
function parseSaved(text: string): { saved: Saved; problems: PartProblems } | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'JSON として読めません。';
  }
  if (!isObject(raw)) return '中身の形が正しくありません。';
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return '版番号（version）がありません。';
  const saved: Saved = { version: raw.version, history: historyOf(raw.history) };
  const problems: PartProblems = {};
  const part = (item: FeatureSettingsItem, read: (o: Record<string, unknown>, stamp: Stamp) => void) => {
    const value = raw[item];
    if (value === undefined) return;
    const stamp = isObject(value) ? stampOf(value) : null;
    if (!isObject(value) || !stamp) {
      problems[item] = '保存した値の形が正しくありません。';
      return;
    }
    read(value, stamp);
  };
  part('lineMonthlyLimit', (o, stamp) => {
    if (typeof o.value === 'number' && Number.isInteger(o.value) && o.value >= 1) saved.lineMonthlyLimit = { ...stamp, value: o.value };
    else problems.lineMonthlyLimit = '保存した上限が 1 以上の整数ではありません。';
  });
  part('lineGroupSending', (o, stamp) => {
    if (o.stopped === true) saved.lineGroupSending = { ...stamp, stopped: true };
    else problems.lineGroupSending = '保存した値（stopped）が true ではありません。';
  });
  part('minutesAudioRetentionDays', (o, stamp) => {
    if (typeof o.value === 'number' && Number.isInteger(o.value) && o.value >= FEATURE_SETTINGS_LIMITS.minutesRetentionMin) saved.minutesAudioRetentionDays = { ...stamp, value: o.value };
    else problems.minutesAudioRetentionDays = `保存した日数が ${FEATURE_SETTINGS_LIMITS.minutesRetentionMin} 以上の整数ではありません。`;
  });
  part('restrictedSenderDomains', (o, stamp) => {
    if (!Array.isArray(o.added)) {
      problems.restrictedSenderDomains = '保存した一覧（added）がありません。';
      return;
    }
    // Each domain by itself: one that cannot be read is left out, the others stay hidden (hiding is the safe side).
    const added: string[] = [];
    let skipped = 0;
    for (const d of o.added) {
      if (typeof d === 'string' && d === cleanSenderDomain(d) && /^[a-z0-9.-]{1,190}\.[a-z]{2,}$/.test(d) && !added.includes(d)) added.push(d);
      else skipped += 1;
    }
    saved.restrictedSenderDomains = { ...stamp, added: added.slice(0, FEATURE_SETTINGS_LIMITS.restrictedSenders) };
    if (skipped > 0) problems.restrictedSenderDomains = `保存した送信元のうち ${skipped} 件は形が正しくないため使っていません。`;
  });
  return { saved, problems };
}

function serialize(s: Saved): string {
  const { version, history, ...parts } = s;
  return `${JSON.stringify({ version, ...parts, history }, null, 2)}\n`;
}

const allowedText = (allowed: boolean) => (allowed ? 'allowed' : 'stopped');

export class FeatureSettings {
  private readonly file: string;
  private saved: Saved | null = null;
  private problems: PartProblems = {};
  private unreadable: string | null = null;
  private readonly listeners: ((effective: FeatureSettingsEffective) => void)[] = [];
  /** The recordings the deletion would remove with `days` (set once the minutes are open; null otherwise). */
  minutesAudioDue: ((days: number) => number) | null = null;

  /** `dir`: the mail folder (the file is created by the first save). */
  constructor(
    dir: string,
    readonly base: FeatureSettingsBase,
  ) {
    this.file = join(dir, FEATURE_SETTINGS_FILE);
    this.load();
  }

  /** The largest monthly limit the screen may set, or null without sending. */
  lineMonthlyLimitMax(): number | null {
    return this.base.line ? screenMax(this.base.line.monthlyLimit, LINE_MONTHLY_LIMIT_SCREEN_MAX) : null;
  }

  /** The most days the screen may keep the recordings, or null without the minutes. */
  minutesRetentionMax(): number | null {
    return this.base.minutes ? screenMax(this.base.minutes.audioRetentionDays, MINUTES_RETENTION_SCREEN_MAX) : null;
  }

  /** What is in force now: the files' values, made stricter by what was saved here (never looser). */
  effective(): FeatureSettingsEffective {
    const s = this.saved;
    const lineMax = this.lineMonthlyLimitMax();
    const minutesMax = this.minutesRetentionMax();
    return {
      line: this.base.line
        ? {
            monthlyLimit: s?.lineMonthlyLimit ? Math.min(s.lineMonthlyLimit.value, lineMax!) : this.base.line.monthlyLimit,
            allowGroups: this.base.line.allowGroups && !s?.lineGroupSending,
          }
        : null,
      minutes: this.base.minutes ? { audioRetentionDays: s?.minutesAudioRetentionDays ? Math.min(s.minutesAudioRetentionDays.value, minutesMax!) : this.base.minutes.audioRetentionDays } : null,
      restrictedSenderDomains: [...new Set([...this.base.restrictedSenderDomains, ...(s?.restrictedSenderDomains?.added ?? [])])],
    };
  }

  /** line.json's configuration with the monthly limit and group sending in force (the account the official LINE starts with). */
  lineConfig(config: LineOaConfig): LineOaConfig {
    const line = this.effective().line;
    if (!config.send || !line) return config;
    return { ...config, send: { ...config.send, monthlyLimit: line.monthlyLimit, allowGroups: line.allowGroups } };
  }

  /** Told the values in force after each save. */
  onChange(listener: (effective: FeatureSettingsEffective) => void): void {
    this.listeners.push(listener);
  }

  /** The saved state, for the screen. */
  state(): { version: number; unreadable: string | null; saved: Readonly<Saved> | null; history: readonly FeatureSettingsHistoryEntry[] } {
    return { version: this.saved?.version ?? 0, unreadable: this.unreadable, saved: this.saved, history: this.saved?.history ?? [] };
  }

  /** Why a value saved here is not in force (the file's applies), or null. */
  problem(item: FeatureSettingsItem): string | null {
    if (this.problems[item]) return this.problems[item]!;
    const s = this.saved;
    // A value of a feature this server no longer has is kept, unused (it applies again when the feature is back).
    if (item === 'lineMonthlyLimit' && s?.lineMonthlyLimit && this.base.line) {
      const max = this.lineMonthlyLimitMax()!;
      if (s.lineMonthlyLimit.value > max) return `保存した上限（${s.lineMonthlyLimit.value} 通）が設定ファイルの上限より大きいため、${max} 通で動いています。`;
    }
    if (item === 'minutesAudioRetentionDays' && s?.minutesAudioRetentionDays && this.base.minutes) {
      const max = this.minutesRetentionMax()!;
      if (s.minutesAudioRetentionDays.value > max) return `保存した日数（${s.minutesAudioRetentionDays.value} 日）が設定ファイルの日数より長いため、${max} 日で動いています。`;
    }
    return null;
  }

  /** For 期限と見張り › 任意の機能の設定. Never a value or a path. */
  status(): FeatureSettingsStatus {
    const shown: FeatureSettingsItem[] = [
      ...(this.base.line ? (['lineMonthlyLimit', 'lineGroupSending'] as const) : []),
      ...(this.base.minutes ? (['minutesAudioRetentionDays'] as const) : []),
      'restrictedSenderDomains',
    ];
    return {
      file: FEATURE_SETTINGS_FILE,
      unreadable: this.unreadable,
      problems: shown.flatMap((item) => {
        const reason = this.problem(item);
        return reason ? [{ label: FEATURE_SETTINGS_ITEM_LABELS[item], reason: safeConfigReason(reason) }] : [];
      }),
    };
  }

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.markUnreadable('ファイルを開けません。');
      return;
    }
    const parsed = parseSaved(text);
    if (typeof parsed === 'string') {
      this.markUnreadable(parsed);
      return;
    }
    this.saved = parsed.saved;
    this.problems = parsed.problems;
    for (const [item, reason] of Object.entries(parsed.problems)) console.error(`${FEATURE_SETTINGS_FILE} の「${FEATURE_SETTINGS_ITEM_LABELS[item as FeatureSettingsItem]}」を使えないため、設定ファイルの値で動きます（${reason}）。`);
  }

  private markUnreadable(reason: string): void {
    this.unreadable = reason;
    console.error(`${FEATURE_SETTINGS_FILE} を読めないため、公式LINE の送信・録音の日数・権限管理者だけに表示する送信元は設定ファイルの値で動きます（${reason}）。設定 › 機能の設定 から保存し直せます。`);
  }

  /**
   * Sets one value, saved by `actor` (the app's user ID) at `at`. `expectedVersion` is the version the screen read. Only
   * a value stricter than the file's is taken; going back to the file's value is always allowed (null, or stopped false),
   * except for the senders, which are only added. Nothing is written when nothing changes, unless the file is unreadable
   * (the save is how it is put right).
   */
  save(patch: FeatureSettingsPatch, actor: string, at: string, expectedVersion: number): FeatureSettingsEffective {
    const version = this.saved?.version ?? 0;
    if (expectedVersion !== version) throw new FeatureSettingsError('conflict', '別の操作で設定が変わりました。再読み込みしてからやり直してください。');
    const before = this.effective();
    const base: Saved = this.saved ?? { version: 0, history: [] };
    const next: Saved = { ...base, history: [...base.history] };
    const stamp: Stamp = { updatedAt: at, updatedBy: actor };
    let change: FeatureSettingsChange | null = null;

    if (patch.kind === 'lineMonthlyLimit') {
      if (!this.base.line || !before.line) throw new FeatureSettingsError('unavailable', 'このサーバーでは公式LINE の送信が設定されていません。');
      if (patch.value === null) delete next.lineMonthlyLimit;
      else {
        const problem = monthlyLimitProblem(patch.value, this.lineMonthlyLimitMax()!);
        if (problem) throw new FeatureSettingsError('invalid', problem);
        next.lineMonthlyLimit = { ...stamp, value: patch.value };
      }
      const after = next.lineMonthlyLimit ? Math.min(next.lineMonthlyLimit.value, this.lineMonthlyLimitMax()!) : this.base.line.monthlyLimit;
      if (after !== before.line.monthlyLimit || !!next.lineMonthlyLimit !== !!base.lineMonthlyLimit) change = { item: 'lineMonthlyLimit', before: String(before.line.monthlyLimit), after: String(after), reset: patch.value === null };
    } else if (patch.kind === 'lineGroupSending') {
      if (!this.base.line || !before.line) throw new FeatureSettingsError('unavailable', 'このサーバーでは公式LINE の送信が設定されていません。');
      if (!this.base.line.allowGroups) throw new FeatureSettingsError('invalid', '設定ファイルでグループ・トークルームへの送信が無効のため、画面からは変更できません。');
      if (patch.stopped) next.lineGroupSending = { ...stamp, stopped: true };
      else delete next.lineGroupSending;
      const after = !patch.stopped;
      if (after !== before.line.allowGroups || !!next.lineGroupSending !== !!base.lineGroupSending) change = { item: 'lineGroupSending', before: allowedText(before.line.allowGroups), after: allowedText(after), reset: !patch.stopped };
    } else if (patch.kind === 'minutesAudioRetentionDays') {
      if (!this.base.minutes || !before.minutes) throw new FeatureSettingsError('unavailable', 'このサーバーでは議事録が設定されていません。');
      if (patch.value === null) delete next.minutesAudioRetentionDays;
      else {
        const problem = retentionDaysProblem(patch.value, this.minutesRetentionMax()!);
        if (problem) throw new FeatureSettingsError('invalid', problem);
        next.minutesAudioRetentionDays = { ...stamp, value: patch.value };
      }
      const after = next.minutesAudioRetentionDays ? Math.min(next.minutesAudioRetentionDays.value, this.minutesRetentionMax()!) : this.base.minutes.audioRetentionDays;
      if (after !== before.minutes.audioRetentionDays || !!next.minutesAudioRetentionDays !== !!base.minutesAudioRetentionDays) change = { item: 'minutesAudioRetentionDays', before: String(before.minutes.audioRetentionDays), after: String(after), reset: patch.value === null };
    } else {
      const domain = cleanSenderDomain(patch.add);
      const problem = senderDomainProblem(domain, this.base.ownDomains, before.restrictedSenderDomains);
      if (problem) throw new FeatureSettingsError('invalid', problem);
      const added = base.restrictedSenderDomains?.added ?? [];
      if (added.length >= FEATURE_SETTINGS_LIMITS.restrictedSenders) throw new FeatureSettingsError('invalid', `画面から追加できる送信元は ${FEATURE_SETTINGS_LIMITS.restrictedSenders} 件までです。`);
      next.restrictedSenderDomains = { ...stamp, added: [...added, domain] };
      change = { item: 'restrictedSenderDomains', before: null, after: domain, reset: false };
    }

    const broken = Object.keys(this.problems).length > 0;
    if (change === null && !this.unreadable && !broken) return before;
    if (this.unreadable || broken) {
      // The file is replaced by what could be read (a part that could not is dropped): what was there is kept for whoever
      // wants to see it. A file of the same name is never overwritten.
      const aside = this.file.replace(/\.json$/, `.unreadable-${at.replace(/[-:.]/g, '')}.json`);
      try {
        copyFileSync(this.file, aside, constants.COPYFILE_EXCL);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    next.version = version + 1;
    if (change) next.history = [...next.history, { at, actor, ...change }].slice(-FEATURE_SETTINGS_LIMITS.history);
    writeFileDurable(this.file, serialize(next));
    this.saved = next;
    this.unreadable = null;
    // The file now holds only what could be read: nothing in it is broken any more.
    this.problems = {};
    const effective = this.effective();
    for (const listener of this.listeners) {
      try {
        listener(effective);
      } catch (err) {
        // The saved value applies at the next start (the start builds from it); the screen shows what is saved.
        console.error(`機能の設定を保存しましたが、動いている機能への反映に失敗しました（${err instanceof Error ? err.message : String(err)}）。アプリを再起動すると反映されます。`);
      }
    }
    return effective;
  }
}
