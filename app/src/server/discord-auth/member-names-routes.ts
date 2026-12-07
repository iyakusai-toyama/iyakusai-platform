import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { cleanMemberName, MEMBER_NAME_LIMITS, memberNameProblem, type MemberNamesResponse } from '../../shared/member-names.js';
import { DomainError, type User } from '../domain/types.js';
import { MemberNameConflict, type NameRoster } from './names.js';
import type { DiscordAccountService } from './service.js';

// Routes of 委員の氏名 (2026-12-07, ../../../docs/member-names.md). マスター管理者 only, as ロールと部署: everyone
// else is answered 404, so the settings part leaves the list. A save sets one person's name and sends the version it
// read (409 when it moved). Names are personal data: no error message repeats one.

export interface MemberNameRouteDeps {
  requireUser: (request: FastifyRequest) => User;
  /** May use this screen: a master administrator (マスター管理者) who is not temporary staff. */
  isManager: (user: User, request: FastifyRequest) => boolean;
  /** Discord user ID of this request's sign-in. */
  discordUserIdOf: (request: FastifyRequest) => string | null;
  service: DiscordAccountService;
  names: NameRoster;
  /** The time of a save (ISO 8601). */
  clock: () => string;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const DISCORD_USER_ID = /^[1-9]\d{16,19}$/;
// The name is loose here on purpose: one the app cannot keep is refused with the reason (422), not as a malformed request.
const saveBody = z.strictObject({
  discordUserId: z.string().regex(DISCORD_USER_ID),
  name: z.string().max(MEMBER_NAME_LIMITS.name * 4).nullable(),
  expectedVersion: z.number().int().min(0),
  startEmpty: z.boolean().optional(),
});

type Member = MemberNamesResponse['members'][number];

/** People without a name first (by student ID), then by name, as the screen lists them. */
function byName(a: Member, b: Member): number {
  if ((a.name === null) !== (b.name === null)) return a.name === null ? -1 : 1;
  return (a.name ?? a.studentId ?? a.loginId).localeCompare(b.name ?? b.studentId ?? b.loginId, 'ja');
}

/** The routes. Without a place to save the roster (no Discord login), none of them exist (404). */
export function registerMemberNameRoutes(app: FastifyInstance, deps: MemberNameRouteDeps): void {
  if (!deps.names.savable) return;

  const manager = (request: FastifyRequest): string => {
    const user = deps.requireUser(request);
    const actor = deps.discordUserIdOf(request);
    if (!actor || !deps.isManager(user, request)) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    return actor;
  };

  const view = (): MemberNamesResponse => {
    const roster = deps.names.current();
    const accounts = deps.service.committeeAccounts();
    const byUid = new Map(accounts.map((a) => [a.discordUserId, a]));
    // The same name as the other screens of the access administrators: the roster's, else the student ID, else the login ID.
    const label = (uid: string) => roster.names.get(uid) ?? byUid.get(uid)?.studentId ?? byUid.get(uid)?.initialLoginId ?? '（登録のない委員）';
    const members = accounts
      .filter((a) => a.status !== 'retired')
      .map((a) => ({ discordUserId: a.discordUserId, name: roster.names.get(a.discordUserId) ?? null, studentId: a.studentId, loginId: a.initialLoginId, departments: a.departments, pending: a.status === 'pending' }))
      .sort(byName);
    const listed = new Set(members.map((m) => m.discordUserId));
    const others = [...roster.names]
      .filter(([uid]) => !listed.has(uid))
      .map(([uid, name]) => ({ discordUserId: uid, name, studentId: byUid.get(uid)?.studentId ?? null, account: byUid.has(uid) ? ('retired' as const) : ('none' as const) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    return {
      version: roster.version,
      source: roster.source,
      unreadable: roster.unreadable,
      initialUnreadable: roster.initialUnreadable,
      updatedAt: roster.updatedAt,
      updatedByName: roster.updatedBy ? label(roster.updatedBy) : null,
      members,
      others,
      history: [...roster.history].reverse().map((h) => ({ at: h.at, actorName: label(h.actor), discordUserId: h.discordUserId, studentId: byUid.get(h.discordUserId)?.studentId ?? null, before: h.before, after: h.after })),
    };
  };

  app.get('/api/member-names', async (request): Promise<MemberNamesResponse> => {
    manager(request);
    return view();
  });

  app.put('/api/member-names', async (request): Promise<MemberNamesResponse> => {
    const actor = manager(request);
    const body = deps.parse(saveBody, request.body);
    const name = body.name === null ? null : cleanMemberName(body.name);
    const problem = name === null ? null : memberNameProblem(name);
    if (problem) throw new DomainError('validation', problem);
    const stale = () => new DomainError('conflict', '別の操作で名簿が変わりました。読み込み直してから、もう一度保存してください。');
    const roster = deps.names.current();
    if (body.expectedVersion !== roster.version) throw stale();
    // A name is given to a member listed on the screen; one in the roster can always be taken out (someone who left, or
    // who has not registered).
    const listed = deps.service.committeeAccounts().some((a) => a.discordUserId === body.discordUserId && a.status !== 'retired');
    if (name !== null ? !listed : !roster.names.has(body.discordUserId)) throw new DomainError('not_found', 'その委員が見つかりません。読み込み直してください。');
    try {
      deps.names.setName(body.discordUserId, name, actor, deps.clock(), body.expectedVersion, body.startEmpty === true);
    } catch (err) {
      if (!(err instanceof MemberNameConflict)) throw err;
      if (err.reason === 'version') throw stale();
      throw new DomainError('conflict', 'サーバーの名簿ファイル（初めの値）を読めなくなりました。読み込み直して、画面の案内を確かめてください。');
    }
    return view();
  });
}
