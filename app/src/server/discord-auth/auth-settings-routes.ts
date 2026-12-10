import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AUTH_SETTINGS_LIMITS, cleanSharedNote, DISCORD_USER_ID, sharedNoteProblem, staffRangeProblem, type AuthSettingsResponse } from '../../shared/auth-settings.js';
import { DomainError, type User } from '../domain/types.js';
import { AuthSettingsError, type DiscordAccountService } from './service.js';
import { formatStaffNumber, temporaryStaffDisabled } from './temporary-staff.js';

// Routes of 登録と臨時スタッフ (2026-12-11, ../../../docs/auth-settings.md). マスター管理者 only, as ロールと部署 and
// 委員の氏名: everyone else is answered 404, so the settings part leaves the list. Each of the three is saved by itself
// and sends the version it read (409 when it moved); a value the server cannot take is refused with the reason (422).

export interface AuthSettingsRouteDeps {
  requireUser: (request: FastifyRequest) => User;
  /** May use this screen: a master administrator (マスター管理者) who is not temporary staff. */
  isManager: (user: User, request: FastifyRequest) => boolean;
  /** Discord user ID of this request's sign-in. */
  discordUserIdOf: (request: FastifyRequest) => string | null;
  service: DiscordAccountService;
  /** The roster name of a Discord user, or null. */
  rosterName: (discordUserId: string) => string | null;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const version = z.number().int().min(0);
const bulkBody = z.strictObject({ until: z.string().max(40).nullable(), expectedVersion: version });
// The ID and the note are loose here on purpose: one the app cannot keep is refused with the reason (422).
const sharedBody = z.strictObject({
  accounts: z.array(z.strictObject({ discordUserId: z.string().max(32), note: z.string().max(AUTH_SETTINGS_LIMITS.note * 4) })).max(AUTH_SETTINGS_LIMITS.sharedAccounts * 2),
  expectedVersion: version,
});
const staffBody = z.strictObject({ range: z.strictObject({ first: z.string().max(16), last: z.string().max(16) }).nullable(), expectedVersion: version });

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** The routes. Without a place to save the settings (no Discord login), none of them exist (404). */
export function registerAuthSettingsRoutes(app: FastifyInstance, deps: AuthSettingsRouteDeps): void {
  if (!deps.service.authSettingsSavable) return;

  const manager = (request: FastifyRequest): string => {
    const user = deps.requireUser(request);
    const actor = deps.discordUserIdOf(request);
    if (!actor || !deps.isManager(user, request)) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    return actor;
  };

  const view = (): AuthSettingsResponse => {
    const s = deps.service.authSettingsState();
    const accounts = new Map(deps.service.committeeAccounts().map((a) => [a.discordUserId, a]));
    // The same name as the other screens of the access administrators: the roster's, else the student ID, else the login ID.
    const nameOf = (uid: string) => deps.rosterName(uid) ?? accounts.get(uid)?.studentId ?? accounts.get(uid)?.initialLoginId ?? null;
    const actorName = (uid: string | null) => (uid ? (nameOf(uid) ?? '（登録のない委員）') : null);
    return {
      version: s.version,
      unreadable: s.unreadable,
      bulkRegistration: {
        source: s.bulk.source,
        until: iso(s.bulk.until),
        open: deps.service.bulkRegistrationOpen(),
        updatedAt: s.bulk.updatedAt,
        updatedByName: actorName(s.bulk.updatedBy),
      },
      sharedAccounts: {
        source: s.shared.source,
        accounts: s.shared.accounts.map((a) => {
          const account = accounts.get(a.discordUserId);
          return { discordUserId: a.discordUserId, note: a.note, account: account ? { name: nameOf(a.discordUserId)!, status: account.status } : null };
        }),
        updatedAt: s.shared.updatedAt,
        updatedByName: actorName(s.shared.updatedBy),
      },
      temporaryStaff: {
        source: s.staff.source,
        range: s.staff.range ? { first: formatStaffNumber(s.staff.range[0]), last: formatStaffNumber(s.staff.range[1]) } : null,
        disabled: temporaryStaffDisabled(),
        accounts: deps.service.temporaryStaffSummary(),
        updatedAt: s.staff.updatedAt,
        updatedByName: actorName(s.staff.updatedBy),
      },
      history: [...s.history].reverse().map((h) => ({ at: h.at, actorName: actorName(h.actor)!, ...h.change })),
    };
  };

  /** Carries out one save, answering its refusals in words. */
  const saving = (run: () => void): AuthSettingsResponse => {
    try {
      run();
    } catch (err) {
      if (!(err instanceof AuthSettingsError)) throw err;
      if (err.code === 'conflict') throw new DomainError('conflict', '別の操作で設定が変わりました。再読み込みしてからやり直してください。');
      if (err.code === 'forbidden') throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
      throw new DomainError('validation', err.reason);
    }
    return view();
  };

  app.get('/api/auth-settings', async (request): Promise<AuthSettingsResponse> => {
    manager(request);
    return view();
  });

  app.put('/api/auth-settings/bulk-registration', async (request): Promise<AuthSettingsResponse> => {
    const actor = manager(request);
    const body = deps.parse(bulkBody, request.body);
    let until: number | null = null;
    if (body.until !== null) {
      // A time with its offset (or Z): what the browser sends from the time typed in its own time zone.
      until = /^\d{4}-\d{2}-\d{2}T.+(Z|[+-]\d{2}:\d{2})$/.test(body.until) ? Date.parse(body.until) : NaN;
      if (!Number.isFinite(until)) throw new DomainError('validation', '期限の日時が正しくありません。');
    }
    return saving(() => deps.service.setBulkRegistration(actor, until, body.expectedVersion));
  });

  app.put('/api/auth-settings/shared-accounts', async (request): Promise<AuthSettingsResponse> => {
    const actor = manager(request);
    const body = deps.parse(sharedBody, request.body);
    const accounts = body.accounts.map((a) => ({ discordUserId: a.discordUserId.normalize('NFKC').trim(), note: cleanSharedNote(a.note) }));
    for (const a of accounts) {
      if (!DISCORD_USER_ID.test(a.discordUserId)) throw new DomainError('validation', 'Discord の ID は 17〜20 桁の数字で入力してください（Discord の「ユーザー ID をコピー」で写せます）。');
      const problem = sharedNoteProblem(a.note);
      if (problem) throw new DomainError('validation', problem);
    }
    return saving(() => deps.service.setSharedAccounts(actor, accounts, body.expectedVersion));
  });

  app.put('/api/auth-settings/temporary-staff-range', async (request): Promise<AuthSettingsResponse> => {
    const actor = manager(request);
    const body = deps.parse(staffBody, request.body);
    let range: readonly [number, number] | null = null;
    if (body.range) {
      const first = body.range.first.normalize('NFKC').trim();
      const last = body.range.last.normalize('NFKC').trim();
      const problem = staffRangeProblem(first, last);
      if (problem) throw new DomainError('validation', problem);
      range = [Number(first), Number(last)];
    }
    return saving(() => deps.service.setTemporaryStaffRange(actor, range, body.expectedVersion));
  });
}
