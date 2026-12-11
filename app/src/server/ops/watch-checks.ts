import type { BankConnectionState } from '../../shared/bank.js';
import { daysLeftLabel, daysUntil, deadlineLevel, deadlineStage, jstDay, type WatchItem, type WatchLevel } from '../../shared/watch.js';

// The checks of 設定 › 期限と見張り (2026-12-11, ../../../docs/watch.md) and the notices they give, as plain functions
// of what was read and the time: ops/watch.ts reads, these decide. A check that cannot see its subject says
// 分からない (never 正常), and the notices go to Discord through the Bot (datasource/bot-watch.ts), each once.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** 「12/11 09:05」 in Japan time; 「—」 for a time that cannot be read. */
export function jstClock(iso: string | null): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const d = new Date(t + 9 * HOUR_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

const later = (a: string | null, b: string | null) => (a !== null && (b === null || Date.parse(a) > Date.parse(b)));

// ---- the Bot's AI (Claude)

export type AiFailureKind = 'auth' | 'limit' | 'timeout' | 'other';

/** What the Bot reports of its calls to Claude (bot/src/iyakusai_bot/ai_health.py). */
export interface AiHealthReport {
  lastOkAt: string | null;
  lastFailure: { at: string; kind: AiFailureKind } | null;
  /** The first failure (認証切れ or 種類の分からない失敗) since the last answer. */
  failingSince: string | null;
  /** How many such failures since the last answer. */
  failures: number;
}

/** The Bot reports every 5 minutes; a report older than this says nothing about now. */
export const AI_REPORT_STALE_MS = 30 * 60_000;
/** An answer older than this does not show the AI still answers (nobody asked since). */
export const AI_ANSWER_FRESH_MS = 72 * HOUR_MS;
/** Failures of a kind not known, one after another without an answer between, that count as 答えられない. */
export const AI_DOWN_AFTER_FAILURES = 3;

/** The AI cannot answer: since when, and why (認証切れ, or failures of a kind not known). */
export interface AiDown {
  since: string;
  kind: 'auth' | 'other';
  failures: number;
}

export interface AiCondition {
  item: WatchItem;
  /** Fresh report and the AI cannot answer. */
  down: AiDown | null;
  /** A fresh report: the notices may move (a stale one leaves them as they are). */
  fresh: boolean;
  lastOkAt: string | null;
}

const AI_LABEL = 'Bot の AI（Claude）';
const AI_HINT = 'Bot タブで質問して答えるか試す。認証切れなら Claude の長期トークンを入れ替える（運用の手引き）';
const FAILURE_WORDS: Record<AiFailureKind, string> = { auth: '認証切れ', limit: '利用枠の上限', timeout: '時間切れ', other: '種類の分からない失敗' };

export function aiCondition(report: AiHealthReport | null, reportedAt: string | null, now: number): AiCondition {
  const item = (level: WatchLevel, summary: string, checkedAt: string | null = reportedAt): WatchItem => ({ key: 'ai', label: AI_LABEL, level, summary, checkedAt, expires: null, daysLeft: null, hint: AI_HINT });
  if (!reportedAt) {
    return { item: item('unknown', 'Bot から報告がありません（Bot が古い版か、アプリとの連携が無い）。', null), down: null, fresh: false, lastOkAt: null };
  }
  if (!report) {
    // The Bot reports, but has not called the AI since it began recording (ai-health.json does not exist yet).
    const stale = now - Date.parse(reportedAt) > AI_REPORT_STALE_MS;
    return { item: item('unknown', stale ? `Bot から ${jstClock(reportedAt)} のあと報告がありません（Bot が止まっている可能性）。` : 'Bot に AI の記録がまだありません（Bot が AI を使うと記録が始まります）。'), down: null, fresh: !stale, lastOkAt: null };
  }
  const lastOk = report.lastOkAt;
  const failure = report.lastFailure;
  if (now - Date.parse(reportedAt) > AI_REPORT_STALE_MS) {
    return {
      item: item('unknown', `Bot から ${jstClock(reportedAt)} のあと報告がありません（Bot が止まっている可能性）。最後に答えたのは ${jstClock(lastOk)}。`),
      down: null,
      fresh: false,
      lastOkAt: lastOk,
    };
  }
  const base = { fresh: true, lastOkAt: lastOk };
  if (failure && later(failure.at, lastOk)) {
    const since = report.failingSince && !later(report.failingSince, failure.at) ? report.failingSince : failure.at;
    const okText = lastOk ? `最後に答えたのは ${jstClock(lastOk)}。` : '';
    if (failure.kind === 'auth') {
      return { ...base, item: item('alert', `認証切れで答えられません（${jstClock(since)} から）。${okText}`), down: { since, kind: 'auth', failures: Math.max(1, report.failures) } };
    }
    if (failure.kind === 'other' && report.failures >= AI_DOWN_AFTER_FAILURES) {
      return { ...base, item: item('alert', `${report.failures} 回続けて失敗しています（${jstClock(since)} から・種類が分からない。認証切れの疑いもある）。${okText}`), down: { since, kind: 'other', failures: report.failures } };
    }
    return { ...base, item: item('warn', `${jstClock(failure.at)} に${FAILURE_WORDS[failure.kind]}で答えられませんでした。${okText}`), down: null };
  }
  if (lastOk && now - Date.parse(lastOk) <= AI_ANSWER_FRESH_MS) {
    const before = failure ? `（前の失敗は ${jstClock(failure.at)}・${FAILURE_WORDS[failure.kind]}）` : '';
    return { ...base, item: item('ok', `${jstClock(lastOk)} に答えました${before}。`), down: null };
  }
  if (lastOk) return { ...base, item: item('unknown', `最後に答えたのは ${jstClock(lastOk)}（3 日より前。今答えられるかは分からない）。`), down: null };
  return { ...base, item: item('unknown', 'まだ記録がありません（Bot が AI を使うと記録が始まります）。'), down: null };
}

// ---- TLS of the Bot host's internal routes

/** One handshake with a route of the Bot host (ops/watch.ts probeTls). Nothing is sent. */
export interface TlsReading {
  checkedAt: string;
  /** The earliest end of the certificates the host presented (its own, and its CA's when sent). */
  validTo: string | null;
  /** That earliest one is a CA's, not the host's own. */
  validToIsCa: boolean;
  /** The chain is trusted by this process (NODE_EXTRA_CA_CERTS). */
  authorized: boolean;
  /** Why not (a code such as CERT_HAS_EXPIRED). */
  authorizationError: string | null;
  /** The handshake did not happen (refused, timed out). */
  error: string | null;
}

export const TLS_HINT = '期限が近ければ Bot ホストの内部の証明書を作り直し、アプリの NODE_EXTRA_CA_CERTS もそろえる';

export function tlsItem(key: string, label: string, reading: TlsReading | null, now: number): WatchItem {
  const base = { key, label, hint: TLS_HINT };
  if (!reading) return { ...base, level: 'unknown', summary: 'まだ確認していません。', checkedAt: null, expires: null, daysLeft: null };
  if (reading.error || !reading.validTo || !Number.isFinite(Date.parse(reading.validTo))) {
    return { ...base, level: 'unknown', summary: `証明書を読めません（${reading.error ?? '期限が書かれていない'}）。`, checkedAt: reading.checkedAt, expires: null, daysLeft: null };
  }
  const expires = jstDay(Date.parse(reading.validTo));
  const daysLeft = daysUntil(expires, now);
  const whose = reading.validToIsCa ? 'CA の証明書' : '証明書';
  const trusted = reading.authorized ? '' : `。信頼できない証明書です（${reading.authorizationError ?? '理由は不明'}）`;
  const level: WatchLevel = reading.authorized ? deadlineLevel(daysLeft) : 'alert';
  return { ...base, level, summary: `${whose}の期限 ${expires}（${daysLeftLabel(daysLeft)}）${trusted}。`, checkedAt: reading.checkedAt, expires, daysLeft };
}

// ---- the committee mail's intake (GAS → app)

/** Mail arrives most days; the intake is worth a look after this long without any. */
export const MAIL_WARN_MS = 36 * HOUR_MS;
export const MAIL_ALERT_MS = 7 * DAY_MS;

export function mailItem(lastCollectedAt: string | null, now: number): WatchItem {
  const base = { key: 'mail', label: '委員会メールの取り込み', hint: '止まっていれば、共用アカウントの Apps Script（collect_mail.gs）のトリガーと認可を確認する', expires: null, daysLeft: null };
  if (!lastCollectedAt) return { ...base, level: 'unknown', summary: 'まだ取り込んだメールがありません。', checkedAt: null };
  const age = now - Date.parse(lastCollectedAt);
  const level: WatchLevel = age > MAIL_ALERT_MS ? 'alert' : age > MAIL_WARN_MS ? 'warn' : 'ok';
  const note = level === 'ok' ? '' : '（届いていないだけのこともある）';
  return { ...base, level, summary: `最後に取り込んだのは ${jstClock(lastCollectedAt)}${note}。`, checkedAt: lastCollectedAt };
}

// ---- the app's backup (ops/backup.ts)

export const BACKUP_WARN_MS = 26 * HOUR_MS;
export const BACKUP_ALERT_MS = 3 * DAY_MS;

/** `dirFound` false: the backup folder is not here; `latest` null: no backup of this app in it. */
export function backupItem(dirFound: boolean, latest: string | null, now: number): WatchItem {
  const base = { key: 'backup', label: 'アプリのバックアップ', hint: 'アプリのバックアップ（backup.js）が毎日動いているかを確認する。ホストの書き出しは別の見張りが知らせる', expires: null, daysLeft: null };
  if (!dirFound) return { ...base, level: 'unknown', summary: 'バックアップの置き場がこのサーバーから見えません。', checkedAt: null };
  if (!latest) return { ...base, level: 'unknown', summary: 'このアプリのバックアップが見つかりません。', checkedAt: null };
  const age = now - Date.parse(latest);
  const level: WatchLevel = age > BACKUP_ALERT_MS ? 'alert' : age > BACKUP_WARN_MS ? 'warn' : 'ok';
  return { ...base, level, summary: `最後のバックアップは ${jstClock(latest)}。`, checkedAt: latest };
}

// ---- the bank connection (bank.json)

export interface BankReading {
  state: BankConnectionState;
  accessTokenExpiresAt: string | null;
  refreshable: boolean;
  lastRefreshedAt: string | null;
  lastError: { at: string; message: string } | null;
}

/**
 * The access token is short-lived and, with a refresh token, renewed by the app at half its life: its end is not a
 * deadline then, and the level follows the connection's state. Without a refresh token its end is the deadline.
 */
export function bankItem(b: BankReading, now: number): WatchItem {
  const base = { key: 'bank', label: '銀行の連携', hint: '要再接続なら 設定 › 銀行の連携 で「銀行と再接続」（権限管理者）' };
  const none = { expires: null, daysLeft: null, checkedAt: b.lastRefreshedAt };
  if (b.state === 'disconnected') return { ...base, ...none, level: 'unknown', summary: 'つながっていません（使っていなければ問題ありません）。' };
  if (b.state === 'expired' || b.state === 'reconnect_required') return { ...base, ...none, level: 'alert', summary: b.state === 'expired' ? 'トークンの期限が切れました。' : 'つなぎ直しが要ります。' };
  const error = b.lastError ? `${jstClock(b.lastError.at)} に失敗：${b.lastError.message}` : '';
  if (b.refreshable || !b.accessTokenExpiresAt) {
    return { ...base, ...none, level: b.lastError ? 'warn' : 'ok', summary: error || (b.refreshable ? 'つながっています（トークンはアプリが自動で更新）。' : 'つながっています（トークンに期限なし）。') };
  }
  const expires = jstDay(Date.parse(b.accessTokenExpiresAt));
  const daysLeft = daysUntil(expires, now);
  return { ...base, level: deadlineLevel(daysLeft), summary: `トークンの期限 ${expires}（${daysLeftLabel(daysLeft)}・自動では更新されない）${error ? `。${error}` : ''}。`, checkedAt: b.lastRefreshedAt, expires, daysLeft };
}

// ---- the official LINE's intake (the receiver's feed)

/** The longest quiet before 注意: a committee's official account may get nothing for days (so never 警告). */
export const LINE_QUIET_MS = 14 * DAY_MS;

export interface LineReading {
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  /** The newest message received through the receiver. */
  lastInboundAt: string | null;
}

export function lineItem(l: LineReading, now: number): WatchItem {
  const base = { key: 'line', label: '公式LINE の受信', hint: '受け口に届いていなければ、LINE の Webhook と core の受け口（line-receiver）を確認する', expires: null, daysLeft: null, checkedAt: l.lastPollAt };
  const received = l.lastInboundAt ? `最後の受信は ${jstClock(l.lastInboundAt)}` : 'まだ受信がありません';
  if (l.lastError) return { ...base, level: 'warn', summary: `受け口から取り込めません（${l.lastError}）。${received}。` };
  if (!l.lastSuccessAt) return { ...base, level: 'unknown', summary: `起動してから、まだ受け口を確認していません。${received}。` };
  const quiet = !l.lastInboundAt || now - Date.parse(l.lastInboundAt) > LINE_QUIET_MS;
  return { ...base, level: quiet ? 'warn' : 'ok', summary: `${received}${quiet ? '（14 日以上ない。届いていないだけのこともある）' : ''}。受け口の確認 ${jstClock(l.lastSuccessAt)}。`, checkedAt: l.lastSuccessAt };
}

// ---- deadlines outside the app

export function externalItem(d: { id: string; name: string; date: string; note: string }, now: number): WatchItem {
  const daysLeft = daysUntil(d.date, now);
  return { key: `ext:${d.id}`, label: d.name, level: deadlineLevel(daysLeft), summary: `期限 ${d.date}（${daysLeftLabel(daysLeft)}）。`, checkedAt: null, expires: d.date, daysLeft, hint: d.note || '期限の前に、更新するか手放すかを決める' };
}

// ---- notices (to #システム課only, through the Bot)

export interface WatchNotice {
  /** Stable: the same notice keeps its id, so it is posted once (the Bot reports the ids it posted). */
  id: string;
  level: 'ok' | 'warn' | 'alert';
  text: string;
  /**
   * Posted without a sound or a push (Discord's silent message): seen in the channel, rung on no one's device. Absent:
   * an ordinary message. Set on 設定 › システムの更新's results (2026-12-11, 委員長: the one who pressed knows).
   */
  silent?: true;
}

/** What the notices remember (in watch-state.json). */
export interface NoticeState {
  /** The AI's current outage, once seen (its notices: down, every 24 hours, back). */
  aiDown: AiDown | null;
  /** Notice id → when the Bot said it posted it. */
  delivered: Record<string, string>;
  lastSent: { at: string; text: string } | null;
}

export const NOTICE_LIMITS = { pending: 10, delivered: 500, keepDays: 120, id: 160, text: 600 } as const;

const tail = (link: string | null) => (link ? ` 画面：${link}` : '');

/**
 * The deadline notices due now: one per stage (30 days, 7 days), and from the day once a day. Only the stage a
 * deadline is in: one first seen with 5 days left gives the 7-day notice only. The id carries the day, so a renewed
 * deadline (a new day) starts over.
 */
export function deadlineNotices(items: readonly WatchItem[], delivered: Readonly<Record<string, string>>, link: string | null): WatchNotice[] {
  const out: WatchNotice[] = [];
  for (const item of items) {
    if (item.expires === null || item.daysLeft === null || item.level === 'unknown') continue;
    const stage = deadlineStage(item.daysLeft);
    if (!stage) continue;
    const id = `dl:${item.key}:${item.expires}:${stage}${stage === '0' ? `:${-item.daysLeft}` : ''}`;
    if (delivered[id]) continue;
    const head = stage === '0' ? (item.daysLeft === 0 ? '【今日が期限】' : '【期限切れ】') : `【期限まで ${stage} 日以内】`;
    // An outside deadline's memo stays on the screen (it may say more than the channel should read).
    const hint = item.key.startsWith('ext:') ? '更新するか手放すかを決め、済んだら画面の期限を編集する' : item.hint;
    out.push({ id, level: stage === '30' ? 'warn' : 'alert', text: `${head}${item.label}：${item.expires}（${daysLeftLabel(item.daysLeft)}）。${hint}。${tail(link)}` });
  }
  return out;
}

/** Remembers an outage the first time it is seen; forgets one that ended and whose start was never posted. */
export function stepAi(state: NoticeState, cond: AiCondition): NoticeState {
  if (!cond.fresh) return state;
  if (cond.down) {
    if (state.aiDown && state.aiDown.since === cond.down.since && state.aiDown.kind === cond.down.kind && state.aiDown.failures === cond.down.failures) return state;
    // A new outage after an answer replaces the old one (its 戻った notice is not sent: the AI is down again).
    return { ...state, aiDown: cond.down };
  }
  if (state.aiDown && later(cond.lastOkAt, state.aiDown.since) && !state.delivered[aiId(state.aiDown, 'down')]) return { ...state, aiDown: null };
  return state;
}

const aiId = (down: AiDown, what: string) => `ai:${down.since}:${what}`;

/** The AI notices due now: down (once), still down every 24 hours after that was posted, back (once, then forgotten). */
export function aiNotices(state: NoticeState, cond: AiCondition, now: number, link: string | null): WatchNotice[] {
  const down = state.aiDown;
  if (!down || !cond.fresh) return [];
  const why = down.kind === 'auth' ? '認証切れです。Claude の長期トークンの入れ替えが要ります' : `${down.failures} 回続けて失敗しています（種類が分からない。認証切れの疑いもある）`;
  const postedDown = state.delivered[aiId(down, 'down')];
  if (cond.down) {
    if (!postedDown) return [{ id: aiId(down, 'down'), level: 'alert', text: `【Bot の AI が答えられません】${jstClock(down.since)} から。${why}。${tail(link)}` }];
    const n = Math.floor((now - Date.parse(postedDown)) / DAY_MS);
    if (n >= 1 && !state.delivered[aiId(down, `r${n}`)]) {
      return [{ id: aiId(down, `r${n}`), level: 'alert', text: `【Bot の AI が答えられないまま】${jstClock(down.since)} から続いています。${why}。${tail(link)}` }];
    }
    return [];
  }
  if (postedDown && later(cond.lastOkAt, down.since) && !state.delivered[aiId(down, 'up')]) {
    return [{ id: aiId(down, 'up'), level: 'ok', text: `【Bot の AI が戻りました】${jstClock(cond.lastOkAt)} に答えました（${jstClock(down.since)} から答えられませんでした）。${tail(link)}` }];
  }
  return [];
}

/**
 * Records the notices the Bot posted. Only ids that are due now count (an id the app never gave is ignored). A 戻った
 * notice posted ends the outage. Old records are dropped.
 */
export function markDelivered(state: NoticeState, ids: readonly string[], due: readonly WatchNotice[], at: string): NoticeState {
  const known = new Map(due.map((n) => [n.id, n]));
  const posted = ids.map((id) => known.get(id)).filter((n): n is WatchNotice => !!n);
  if (posted.length === 0) return state;
  const delivered: Record<string, string> = { ...state.delivered };
  for (const n of posted) delivered[n.id] = at;
  const cutoff = Date.parse(at) - NOTICE_LIMITS.keepDays * DAY_MS;
  const kept = Object.entries(delivered)
    .filter(([, t]) => Date.parse(t) >= cutoff)
    .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))
    .slice(0, NOTICE_LIMITS.delivered);
  const ended = state.aiDown && posted.some((n) => n.id === aiId(state.aiDown!, 'up'));
  return { aiDown: ended ? null : state.aiDown, delivered: Object.fromEntries(kept), lastSent: { at, text: posted[posted.length - 1]!.text } };
}
