import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AvailabilityValidationError, normalizeCalendarId } from '../../shared/availability.js';
import {
  cleanSenderDomain,
  FEATURE_SETTINGS_LIMITS,
  retentionDaysProblem,
  SENDER_DOMAIN,
  senderDomainProblem,
  type AvailabilityCheckResult,
  type FeatureSettingsResponse,
  type MinutesRetentionPreview,
  type RestrictedSenderPreview,
} from '../../shared/feature-settings.js';
import { checkAvailability } from '../availability/check.js';
import type { FreeBusySource } from '../availability/google.js';
import { DomainError, type User } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import { FeatureSettingsError, type FeatureSettings, type FeatureSettingsPatch } from './feature-settings.js';

// Routes of 設定 › 機能の設定 (2026-12-11, ../../../docs/feature-settings.md). The access administrators (not temporary
// staff) see the values and change them, as the official LINE's grants; everyone else is answered 404, so the settings
// part leaves the list. Each value is saved by itself and sends the version it read (409 when it moved); a value the
// server cannot take is refused with the reason (422). The previews say what a change would remove or hide before it is
// made. The calendar check asks Google once, one at a time; the calendar ID typed is neither kept nor logged.

export interface FeatureSettingsRouteDeps {
  /** An access administrator who may see the screen (not temporary staff), or null. */
  viewer: (request: FastifyRequest) => User | null;
  /** May change the values and use the calendar check. */
  canEdit: (user: User, request: FastifyRequest) => boolean;
  nameOf: (userId: string) => string;
  clock: () => string;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
  /** Messages kept now from a domain or its subdomains, or null without the mailbox. */
  mailFromDomain: ((domain: string) => number) | null;
  /** スケジュールの共有's source of free/busy, or null without it. */
  availability: { source: FreeBusySource; serviceAccount: string } | null;
  now?: () => number;
}

const version = z.number().int().min(0);
// The numbers are loose here on purpose: one the screen cannot set is refused with the reason (422).
const limitBody = z.strictObject({ value: z.number().nullable(), expectedVersion: version });
const groupsBody = z.strictObject({ stopped: z.boolean(), expectedVersion: version });
const retentionBody = z.strictObject({ value: z.number().nullable(), expectedVersion: version });
const senderBody = z.strictObject({ domain: z.string().max(FEATURE_SETTINGS_LIMITS.domain * 2), expectedVersion: version });
const daysQuery = z.strictObject({ days: z.coerce.number().int().min(0).max(100_000) });
const domainQuery = z.strictObject({ domain: z.string().max(FEATURE_SETTINGS_LIMITS.domain * 2) });
const checkBody = z.strictObject({ calendarId: z.string().max(400) });

/** Calendar checks at most, in CHECK_WINDOW_MS: each asks Google once, on the quota スケジュールの共有 itself uses. */
const CHECKS_PER_WINDOW = 100;
const CHECK_WINDOW_MS = 10 * 60_000;

/** The routes. Without the settings (no mail configuration) none of them exist (404). */
export function registerFeatureSettingsRoutes(app: FastifyInstance, settings: FeatureSettings | null, deps: FeatureSettingsRouteDeps): void {
  if (!settings) return;
  const now = deps.now ?? Date.now;

  const viewer = (request: FastifyRequest): User => {
    const user = deps.viewer(request);
    if (!user) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    return user;
  };
  const editor = (request: FastifyRequest): User => {
    const user = viewer(request);
    if (!deps.canEdit(user, request)) throw new DomainError('forbidden', '機能の設定を変更できる権限がありません。');
    return user;
  };

  const view = (canEdit: boolean): FeatureSettingsResponse => {
    const s = settings.state();
    const saved = s.saved;
    const effective = settings.effective();
    const base = settings.base;
    const by = (id: string | undefined) => (id ? deps.nameOf(id) : null);
    const stamp = (part: { updatedAt: string; updatedBy: string } | undefined) => ({ updatedAt: part?.updatedAt ?? null, updatedByName: by(part?.updatedBy) });
    return {
      version: s.version,
      canEdit,
      unreadable: s.unreadable,
      line:
        base.line && effective.line
          ? {
              monthlyLimit: {
                source: saved?.lineMonthlyLimit ? 'saved' : 'file',
                value: effective.line.monthlyLimit,
                file: base.line.monthlyLimit,
                saved: saved?.lineMonthlyLimit?.value ?? null,
                problem: settings.problem('lineMonthlyLimit'),
                ...stamp(saved?.lineMonthlyLimit),
              },
              groups: {
                source: saved?.lineGroupSending ? 'saved' : 'file',
                allowed: effective.line.allowGroups,
                file: base.line.allowGroups,
                problem: settings.problem('lineGroupSending'),
                ...stamp(saved?.lineGroupSending),
              },
            }
          : null,
      minutes:
        base.minutes && effective.minutes
          ? {
              retention: {
                source: saved?.minutesAudioRetentionDays ? 'saved' : 'file',
                value: effective.minutes.audioRetentionDays,
                file: base.minutes.audioRetentionDays,
                saved: saved?.minutesAudioRetentionDays?.value ?? null,
                min: FEATURE_SETTINGS_LIMITS.minutesRetentionMin,
                max: settings.minutesRetentionMax()!,
                problem: settings.problem('minutesAudioRetentionDays'),
                ...stamp(saved?.minutesAudioRetentionDays),
              },
            }
          : null,
      restrictedSenders: {
        file: [...base.restrictedSenderDomains],
        added: (saved?.restrictedSenderDomains?.added ?? []).filter((d) => !base.restrictedSenderDomains.includes(d)),
        own: [...base.ownDomains],
        problem: settings.problem('restrictedSenderDomains'),
        ...stamp(saved?.restrictedSenderDomains),
      },
      availability: deps.availability ? { serviceAccount: deps.availability.serviceAccount } : null,
      history: [...s.history].reverse().map((h) => ({ at: h.at, actorName: deps.nameOf(h.actor), item: h.item, before: h.before, after: h.after, reset: h.reset })),
    };
  };

  /** Carries out one save, answering its refusals in words. */
  const saving = (request: FastifyRequest, patch: FeatureSettingsPatch, expectedVersion: number): FeatureSettingsResponse => {
    const user = editor(request);
    try {
      settings.save(patch, user.id, deps.clock(), expectedVersion);
    } catch (err) {
      if (!(err instanceof FeatureSettingsError)) throw err;
      if (err.code === 'conflict') throw new DomainError('conflict', err.reason);
      if (err.code === 'unavailable') throw new DomainError('not_found', err.reason);
      throw new DomainError('validation', err.reason);
    }
    return view(true);
  };

  app.get('/api/feature-settings', async (request): Promise<FeatureSettingsResponse> => {
    const user = viewer(request);
    return view(deps.canEdit(user, request));
  });

  app.put('/api/feature-settings/line-monthly-limit', async (request): Promise<FeatureSettingsResponse> => {
    const body = deps.parse(limitBody, request.body);
    return saving(request, { kind: 'lineMonthlyLimit', value: body.value }, body.expectedVersion);
  });

  app.put('/api/feature-settings/line-groups', async (request): Promise<FeatureSettingsResponse> => {
    const body = deps.parse(groupsBody, request.body);
    return saving(request, { kind: 'lineGroupSending', stopped: body.stopped }, body.expectedVersion);
  });

  app.put('/api/feature-settings/minutes-retention', async (request): Promise<FeatureSettingsResponse> => {
    const body = deps.parse(retentionBody, request.body);
    return saving(request, { kind: 'minutesAudioRetentionDays', value: body.value }, body.expectedVersion);
  });

  app.post('/api/feature-settings/restricted-senders', async (request): Promise<FeatureSettingsResponse> => {
    const body = deps.parse(senderBody, request.body);
    return saving(request, { kind: 'restrictedSenderDomains', add: body.domain }, body.expectedVersion);
  });

  app.post('/api/feature-settings/restricted-senders/remove', async (request): Promise<FeatureSettingsResponse> => {
    const body = deps.parse(senderBody, request.body);
    return saving(request, { kind: 'restrictedSenderDomains', remove: body.domain }, body.expectedVersion);
  });

  app.get('/api/feature-settings/minutes-retention/preview', async (request): Promise<MinutesRetentionPreview> => {
    editor(request);
    const max = settings.minutesRetentionMax();
    if (max === null || !settings.minutesAudioDue) throw new DomainError('not_found', 'このサーバーでは議事録が設定されていません。');
    const { days } = deps.parse(daysQuery, request.query);
    const problem = retentionDaysProblem(days, max);
    if (problem) throw new DomainError('validation', problem);
    return { days, deleted: settings.minutesAudioDue(days) };
  });

  app.get('/api/feature-settings/restricted-senders/preview', async (request): Promise<RestrictedSenderPreview> => {
    editor(request);
    const domain = cleanSenderDomain(deps.parse(domainQuery, request.query).domain);
    const problem = senderDomainProblem(domain, settings.base.ownDomains, settings.effective().restrictedSenderDomains);
    return { domain, problem, messages: deps.mailFromDomain && SENDER_DOMAIN.test(domain) ? deps.mailFromDomain(domain) : 0 };
  });

  let checking = false;
  const checks: number[] = [];
  app.post('/api/feature-settings/availability-check', async (request): Promise<AvailabilityCheckResult> => {
    editor(request);
    const availability = deps.availability;
    if (!availability) throw new DomainError('not_found', 'このサーバーではスケジュールの共有が設定されていません。');
    let calendarId: string;
    try {
      calendarId = normalizeCalendarId(deps.parse(checkBody, request.body).calendarId);
    } catch (err) {
      if (err instanceof AvailabilityValidationError) throw new DomainError('validation', err.message);
      throw err;
    }
    const at = now();
    while (checks.length > 0 && at - checks[0]! > CHECK_WINDOW_MS) checks.shift();
    if (checking) throw new HttpError(429, { error: 'rate_limited', message: '別の確認が終わるまで待ってください。' });
    if (checks.length >= CHECKS_PER_WINDOW) throw new HttpError(429, { error: 'rate_limited', message: `確認は ${CHECK_WINDOW_MS / 60_000} 分に ${CHECKS_PER_WINDOW} 回までです。約 ${Math.max(1, Math.ceil((checks[0]! + CHECK_WINDOW_MS - at) / 60_000))} 分待ってからやり直してください。` });
    checking = true;
    checks.push(at);
    try {
      return await checkAvailability(availability.source, availability.serviceAccount, calendarId, new Date(at));
    } finally {
      checking = false;
    }
  });
}
