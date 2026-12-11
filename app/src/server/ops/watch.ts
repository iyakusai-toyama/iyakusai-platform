import { existsSync, readdirSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import tls, { type DetailedPeerCertificate } from 'node:tls';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { EXTERNAL_DEADLINE_LIMITS, type ExternalDeadline, type WatchItem, type WatchResponse } from '../../shared/watch.js';
import { DomainError, type User } from '../domain/types.js';
import {
  aiCondition,
  aiNotices,
  backupItem,
  bankItem,
  deadlineNotices,
  externalItem,
  lineItem,
  mailItem,
  markDelivered,
  NOTICE_LIMITS,
  stepAi,
  tlsItem,
  type AiHealthReport,
  type BankReading,
  type LineReading,
  type TlsReading,
  type WatchNotice,
} from './watch-checks.js';
import { DeadlinesConflict, deadlinesProblem, DeadlinesStore, newDeadlineId, WatchStateStore, type WatchState } from './watch-store.js';
import { appUpdateNotices } from './app-update.js';
import { claudeTokenNotices } from './claude-token.js';
import type { FeatureStatusBoard } from './feature-status.js';
import type { FeatureSettings } from './feature-settings.js';
import type { FeatureConfigView } from '../../shared/feature-config.js';
import type { AppUpdateFile, AppUpdateStatus } from '../../shared/app-update.js';
import type { ClaudeTokenStatus } from '../../shared/claude-token.js';

// 設定 › 期限と見張り (2026-12-11, ../../../docs/watch.md): reads what each check looks at, when the screen asks and when
// the Bot reports (every 5 minutes). Nothing runs in the background here: the Bot's report is the clock of the notices.
// The TLS handshakes are kept for a while, so neither the screen nor the Bot opens a connection each time.

/** A route of the Bot host the app reaches over https (its certificate is watched). */
export interface TlsTarget {
  label: string;
  url: string;
}

export type TlsProbe = (url: URL, timeoutMs: number) => Promise<Omit<TlsReading, 'checkedAt'>>;

/** Read when asked: null for a part this server does not have (its check is left out). */
export interface WatchSources {
  /** The newest mail the collector (GAS) brought in. */
  mail: (() => string | null) | null;
  bank: (() => BankReading) | null;
  line: (() => LineReading) | null;
  /** 設定 › システムの更新's status.json (ops/app-update.ts): a finished run is posted once. Absent: no such notice. */
  update?: (() => AppUpdateFile<AppUpdateStatus>) | null;
  /** 設定 › Bot の AI（Claude）'s status.json (ops/claude-token.ts): a finished replacement is posted once. Absent: none. */
  claudeToken?: (() => AppUpdateFile<ClaudeTokenStatus>) | null;
}

export interface WatchServiceOptions {
  /** The folder of watch-deadlines.json and watch-state.json; null: nothing is saved (no outside deadlines). */
  dir: string | null;
  /** The optional features as the start saw them (ops/feature-status.ts); null or absent without the mail configuration. */
  features?: FeatureStatusBoard | null;
  /** The values saved on 設定 › 機能の設定 (ops/feature-settings.ts): whether they are in force, and why not. */
  featureSettings?: FeatureSettings | null;
  tlsTargets: readonly TlsTarget[];
  /** BACKUP_OUT_DIR (ops/backup.ts). */
  backupDir: string | null;
  /** The settings part's address for the notices (https://…/#/settings/watch), or null. */
  link: string | null;
  /** システムの更新's address for its notices (https://…/#/settings/update), or null. */
  updateLink?: string | null;
  /** Bot の AI（Claude）'s address for its notices (https://…/#/settings/claude), or null. */
  claudeTokenLink?: string | null;
  probe?: TlsProbe;
  now?: () => number;
}

/** A handshake is kept this long. */
export const TLS_KEEP_MS = 30 * 60_000;
const TLS_TIMEOUT_MS = 5_000;

export class WatchService {
  readonly deadlines: DeadlinesStore | null;
  readonly state: WatchStateStore;
  sources: WatchSources = { mail: null, bank: null, line: null };
  private readonly now: () => number;
  private readonly probe: TlsProbe;
  private readonly targets: { key: string; label: string; url: URL }[];
  private readonly tls = new Map<string, { at: number; reading: TlsReading | null; pending?: Promise<void> }>();

  constructor(private readonly options: WatchServiceOptions) {
    this.now = options.now ?? Date.now;
    this.probe = options.probe ?? probeTls;
    this.deadlines = options.dir ? new DeadlinesStore(options.dir) : null;
    this.state = new WatchStateStore(options.dir);
    // One check per host and port, its labels joined (the login and the tasks may share the Bot host's address).
    const byOrigin = new Map<string, { url: URL; labels: string[] }>();
    for (const t of options.tlsTargets) {
      let url: URL;
      try {
        url = new URL(t.url);
      } catch {
        continue;
      }
      if (url.protocol !== 'https:') continue;
      const known = byOrigin.get(url.origin);
      if (known) {
        if (!known.labels.includes(t.label)) known.labels.push(t.label);
      } else byOrigin.set(url.origin, { url, labels: [t.label] });
    }
    this.targets = [...byOrigin.values()].map((t, i) => ({ key: `tls:${i + 1}`, label: `内部の証明書（${t.labels.join('・')}）`, url: t.url }));
  }

  /** The handshakes, at most every TLS_KEEP_MS each; concurrent askers share one. */
  private async readTls(): Promise<WatchItem[]> {
    await Promise.all(
      this.targets.map(async (t) => {
        const kept = this.tls.get(t.key);
        if (kept?.pending) return kept.pending;
        if (kept && this.now() - kept.at < TLS_KEEP_MS) return;
        const pending = this.probe(t.url, TLS_TIMEOUT_MS)
          .catch((): Omit<TlsReading, 'checkedAt'> => ({ validTo: null, validToIsCa: false, authorized: false, authorizationError: null, error: '確認できない' }))
          .then((r) => {
            this.tls.set(t.key, { at: this.now(), reading: { ...r, checkedAt: new Date(this.now()).toISOString() } });
          });
        this.tls.set(t.key, { at: kept?.at ?? 0, reading: kept?.reading ?? null, pending });
        return pending;
      }),
    );
    const now = this.now();
    return this.targets.map((t) => tlsItem(t.key, t.label, this.tls.get(t.key)?.reading ?? null, now));
  }

  /** Every check of this server, the AI first, then the outside deadlines in date order. */
  private async checks(state: WatchState) {
    const now = this.now();
    const ai = aiCondition(state.bot?.ai ?? null, state.bot?.seenAt ?? null, now);
    const items: WatchItem[] = [ai.item, ...(await this.readTls())];
    if (this.sources.mail) items.push(mailItem(this.sources.mail(), now));
    items.push(readBackup(this.options.backupDir, now));
    if (this.sources.bank) items.push(bankItem(this.sources.bank(), now));
    if (this.sources.line) items.push(lineItem(this.sources.line(), now));
    const external = [...(this.deadlines?.current().items ?? [])].sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, 'ja')).map((d) => externalItem(d, now));
    return { ai, items, external, now };
  }

  private due(state: WatchState, c: Awaited<ReturnType<WatchService['checks']>>): WatchNotice[] {
    // The result of an update first: at most one, and never pushed out by a long list of deadlines.
    return [...this.updateNotices(state, c.now), ...this.claudeTokenNotices(state, c.now), ...aiNotices(state, c.ai, c.now, this.options.link), ...deadlineNotices([...c.items, ...c.external], state.delivered, this.options.link)].slice(0, NOTICE_LIMITS.pending);
  }

  /** The notice of a finished update; a file that cannot be read gives none (the Bot's report goes on). */
  private updateNotices(state: WatchState, now: number): WatchNotice[] {
    const read = this.sources.update;
    if (!read) return [];
    try {
      return appUpdateNotices(read(), state.delivered, now, this.options.updateLink ?? null);
    } catch {
      return [];
    }
  }

  /** The notice of a finished replacement of the Bot's Claude token, as updateNotices. */
  private claudeTokenNotices(state: WatchState, now: number): WatchNotice[] {
    const read = this.sources.claudeToken;
    if (!read) return [];
    try {
      return claudeTokenNotices(read(), state.delivered, now, this.options.claudeTokenLink ?? null);
    } catch {
      return [];
    }
  }

  /** The optional features as the start saw them, and whether the values saved on 機能の設定 are in force. */
  private featuresView(): FeatureConfigView | null {
    const view = this.options.features?.view() ?? null;
    const settings = this.options.featureSettings;
    return view && settings ? { ...view, screen: settings.status() } : view;
  }

  /** The screen. `canEdit`: a master administrator; `nameOf`: a user's display name. */
  async view(canEdit: boolean, nameOf: (userId: string) => string): Promise<WatchResponse> {
    const state = this.state.current();
    const c = await this.checks(state);
    const d = this.deadlines?.current() ?? null;
    const byId = new Map(c.external.map((i) => [i.key, i]));
    return {
      checkedAt: new Date(c.now).toISOString(),
      items: c.items,
      deadlines: {
        available: this.deadlines !== null,
        version: d?.version ?? 0,
        items: (d?.items ?? []).map((x) => {
          const item = byId.get(`ext:${x.id}`)!;
          return { ...x, daysLeft: item.daysLeft!, level: item.level };
        }).sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, 'ja')),
        updatedAt: d?.updatedAt ?? null,
        updatedByName: d?.updatedBy ? nameOf(d.updatedBy) : null,
        unreadable: d?.unreadable ?? null,
        canEdit: canEdit && this.deadlines !== null,
      },
      features: this.featuresView(),
      notices: {
        botSeenAt: state.bot?.seenAt ?? null,
        posting: state.bot ? state.bot.posting : null,
        pending: this.due(state, c).map((n) => ({ id: n.id, text: n.text })),
        lastSent: state.lastSent,
      },
    };
  }

  /**
   * The Bot's report (POST /v1/bot/watch): its AI's health, whether it has a channel to post to, and the notices it
   * posted since. Answers the notices due now (none posted yet). Times from the Bot later than now count as now.
   */
  async botReport(report: { ai: AiHealthReport | null; posting: boolean; delivered: readonly string[] }): Promise<WatchNotice[]> {
    const nowIso = new Date(this.now()).toISOString();
    const clamp = (iso: string | null) => (iso !== null && Date.parse(iso) > this.now() ? nowIso : iso);
    const ai = report.ai && {
      ...report.ai,
      lastOkAt: clamp(report.ai.lastOkAt),
      failingSince: clamp(report.ai.failingSince),
      lastFailure: report.ai.lastFailure && { ...report.ai.lastFailure, at: clamp(report.ai.lastFailure.at)! },
    };
    let state: WatchState = { ...this.state.current(), bot: { seenAt: nowIso, posting: report.posting, ai } };
    let c = await this.checks(state);
    state = { ...state, ...stepAi(state, c.ai) };
    if (report.delivered.length > 0) {
      state = { ...state, ...markDelivered(state, report.delivered, this.due(state, c), nowIso) };
      c = await this.checks(state);
      state = { ...state, ...stepAi(state, c.ai) };
    }
    this.state.set(state);
    return this.due(state, c);
  }
}

/** The newest backup of this app in `dir` (iyakusai-app-<UTC time> with its manifest.json). */
function readBackup(dir: string | null, now: number): WatchItem {
  if (!dir || !existsSync(dir)) return backupItem(false, null, now);
  let latest: string | null = null;
  try {
    // Newest first (the names sort by time), stopping at the first finished one: the backups are never deleted.
    const names = readdirSync(dir).filter((name) => /^iyakusai-app-\d{8}T\d{6}Z$/.test(name)).sort().reverse();
    for (const name of names) {
      const m = /^iyakusai-app-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(name)!;
      const at = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
      if (!Number.isFinite(Date.parse(at)) || !existsSync(path.join(dir, name, 'manifest.json'))) continue;
      latest = at;
      break;
    }
  } catch {
    return backupItem(false, null, now);
  }
  return backupItem(true, latest, now);
}

/**
 * One TLS handshake with `url`'s host, reading the dates of the certificates it presents. Nothing is sent, so the
 * chain is read even when it is not trusted (an expired certificate shows its date, not 分からない); whether this
 * process trusts it (NODE_EXTRA_CA_CERTS) is reported beside.
 */
export const probeTls: TlsProbe = (url, timeoutMs) =>
  new Promise((resolve) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const socket = tls.connect({ host, port: Number(url.port || 443), servername: isIP(host) ? undefined : host, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    let done = false;
    const finish = (r: Omit<TlsReading, 'checkedAt'>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ validTo: null, validToIsCa: false, authorized: false, authorizationError: null, error: '時間切れ' }), timeoutMs);
    socket.once('secureConnect', () => {
      let earliest: { at: number; ca: boolean } | null = null;
      const seen = new Set<string>();
      let cert: DetailedPeerCertificate | undefined = socket.getPeerCertificate(true);
      for (let depth = 0; cert && cert.valid_to && !seen.has(cert.fingerprint256) && depth < 8; depth += 1) {
        seen.add(cert.fingerprint256);
        const at = Date.parse(cert.valid_to);
        if (Number.isFinite(at) && (earliest === null || at < earliest.at)) earliest = { at, ca: depth > 0 };
        cert = cert.issuerCertificate;
      }
      const reason = socket.authorizationError;
      finish({
        validTo: earliest ? new Date(earliest.at).toISOString() : null,
        validToIsCa: earliest?.ca ?? false,
        authorized: socket.authorized,
        authorizationError: socket.authorized ? null : reason ? String((reason as NodeJS.ErrnoException).code ?? reason) : null,
        error: null,
      });
    });
    socket.once('error', (err: NodeJS.ErrnoException) => finish({ validTo: null, validToIsCa: false, authorized: false, authorizationError: null, error: err.code ? `接続できない：${err.code}` : '接続できない' }));
  });

// ---- routes

export interface WatchRouteDeps {
  /** An access administrator who may see the page (not temporary staff), or null. */
  viewer: (request: FastifyRequest) => User | null;
  /** A master administrator: may change the outside deadlines. */
  canEdit: (user: User, request: FastifyRequest) => boolean;
  nameOf: (userId: string) => string;
  clock: () => string;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const saveBody = z.strictObject({
  items: z
    .array(
      z.strictObject({
        id: z.string().max(20).nullable(),
        name: z.string().max(EXTERNAL_DEADLINE_LIMITS.name * 2),
        date: z.string().max(10),
        note: z.string().max(EXTERNAL_DEADLINE_LIMITS.note * 2),
      }),
    )
    .max(EXTERNAL_DEADLINE_LIMITS.items),
  expectedVersion: z.number().int().min(0),
});

/** GET /api/system/watch (access administrators, others 404) and PUT /api/system/deadlines (master administrators). */
export function registerWatchRoutes(app: FastifyInstance, watch: WatchService | null, deps: WatchRouteDeps): void {
  if (!watch) return;
  const viewer = (request: FastifyRequest): User => {
    const user = deps.viewer(request);
    if (!user) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    return user;
  };

  app.get('/api/system/watch', async (request): Promise<WatchResponse> => {
    const user = viewer(request);
    return watch.view(deps.canEdit(user, request), deps.nameOf);
  });

  app.put('/api/system/deadlines', async (request): Promise<WatchResponse> => {
    const user = viewer(request);
    if (!deps.canEdit(user, request)) throw new DomainError('forbidden', '外の期限を変更できるのはマスター管理者だけです。');
    const store = watch.deadlines;
    if (!store) throw new DomainError('not_found', 'このサーバーには外の期限の保存先がありません。');
    const body = deps.parse(saveBody, request.body);
    const conflict = () => new DomainError('conflict', '別の操作で一覧が変わりました。再読み込みしてからやり直してください。');
    if (body.expectedVersion !== store.current().version) throw conflict();
    const known = new Set(store.current().items.map((d) => d.id));
    const next: ExternalDeadline[] = body.items.map((d) => {
      if (d.id !== null && !known.has(d.id)) throw conflict();
      return { id: d.id ?? newDeadlineId(), name: d.name.normalize('NFC').trim(), date: d.date.trim(), note: d.note.normalize('NFC').trim() };
    });
    const problem = deadlinesProblem(next);
    if (problem) throw new DomainError('validation', problem);
    try {
      store.replace(next, user.id, deps.clock(), body.expectedVersion);
    } catch (err) {
      if (err instanceof DeadlinesConflict) throw conflict();
      throw err;
    }
    return watch.view(true, deps.nameOf);
  });
}
