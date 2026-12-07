import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DEPARTMENT_ROLE_LIMITS, DISCORD_ROLE_ID, departmentNameProblem, type DepartmentRolesPreview, type DepartmentRolesResponse } from '../../shared/department-roles.js';
import { compareDepartments } from '../../shared/departments.js';
import { DomainError, type User } from '../domain/types.js';
import { departmentRoleTableProblem } from './department-roles.js';
import { DepartmentRoleError, type DepartmentRoleHolder, type DiscordAccountService } from './service.js';

// Routes of ロールと部署 (2026-12-07, ../../../docs/department-roles.md). マスター管理者 only, as 部署の割り振り:
// everyone else is answered 404, so the settings part leaves the list. A save replaces the whole table and sends the
// version it read (409 when it moved); a preview says beforehand whose departments it would change.

export interface DepartmentRoleRouteDeps {
  requireUser: (request: FastifyRequest) => User;
  /** May use this screen: a master administrator (マスター管理者) who is not temporary staff. */
  isManager: (user: User, request: FastifyRequest) => boolean;
  /** Discord user ID of this request's sign-in. */
  discordUserIdOf: (request: FastifyRequest) => string | null;
  service: DiscordAccountService;
  /** The roster name of a Discord user, or null. */
  rosterName: (discordUserId: string) => string | null;
  /** The department names 部署の割り振り uses now (none without it). */
  assignedDepartments: () => string[];
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const table = z
  .record(z.string().regex(DISCORD_ROLE_ID), z.string().max(DEPARTMENT_ROLE_LIMITS.label * 2))
  .refine((m) => Object.keys(m).length <= DEPARTMENT_ROLE_LIMITS.roles, { message: `ロールは ${DEPARTMENT_ROLE_LIMITS.roles} 個までです。` });
const previewBody = z.strictObject({ departmentRoleIds: table });
const saveBody = z.strictObject({ departmentRoleIds: table, expectedVersion: z.number().int().min(0) });

/** The table as sent, its names trimmed; a name that cannot be a department is refused with the reason (422). */
function cleaned(map: Record<string, string>): Record<string, string> {
  const out = Object.fromEntries(Object.entries(map).map(([roleId, label]) => [roleId, label.normalize('NFC').trim()]));
  const problem = departmentRoleTableProblem(out);
  if (problem) throw new DomainError('validation', problem);
  return out;
}

/** The routes. Without a place to save the table (no Discord login), none of them exist (404). */
export function registerDepartmentRoleRoutes(app: FastifyInstance, deps: DepartmentRoleRouteDeps): void {
  if (!deps.service.departmentRolesSavable) return;

  const manager = (request: FastifyRequest): string => {
    const user = deps.requireUser(request);
    const actor = deps.discordUserIdOf(request);
    if (!actor || !deps.isManager(user, request)) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    return actor;
  };

  // The same name as the other screens of the access administrators: the roster's, else the student ID, else the login ID.
  const nameOf = (h: Pick<DepartmentRoleHolder, 'discordUserId' | 'studentId' | 'initialLoginId'>) => deps.rosterName(h.discordUserId) ?? h.studentId ?? h.initialLoginId;

  const holders = () =>
    deps.service
      .departmentRoleHolders()
      .map((h) => ({ ...h, name: nameOf(h) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'));

  const view = (): DepartmentRolesResponse => {
    const t = deps.service.departmentRoleTable();
    const people = holders();
    const byRole = new Map<string, string[]>(Object.keys(t.map).map((roleId) => [roleId, []]));
    for (const p of people) for (const roleId of new Set(p.roleIds)) byRole.set(roleId, [...(byRole.get(roleId) ?? []), p.name]);
    // Roles with a department first, in the departments' order; then the others, most held first.
    const roles = [...byRole]
      .map(([roleId, names]) => ({ roleId, holders: names.length, examples: names.slice(0, DEPARTMENT_ROLE_LIMITS.examples) }))
      .sort((a, b) => {
        const da = t.map[a.roleId];
        const db = t.map[b.roleId];
        if (da !== undefined && db !== undefined) return compareDepartments(da, db) || a.roleId.localeCompare(b.roleId);
        if (da !== undefined || db !== undefined) return da !== undefined ? -1 : 1;
        return b.holders - a.holders || a.roleId.localeCompare(b.roleId);
      });
    const assigned = deps.assignedDepartments();
    const without = people.filter((p) => p.departments.length === 0);
    const nameOfUid = (uid: string) => deps.rosterName(uid) ?? people.find((p) => p.discordUserId === uid)?.name ?? '（登録のない委員）';
    return {
      version: t.version,
      source: t.source,
      unreadable: t.unreadable,
      updatedAt: t.updatedAt,
      updatedByName: t.updatedBy ? nameOfUid(t.updatedBy) : null,
      departmentRoleIds: { ...t.map },
      roles,
      candidates: [...new Set([...assigned, ...Object.values(t.map)])].filter((n) => departmentNameProblem(n) === null).sort(compareDepartments),
      unusableCandidates: [...new Set(assigned.filter((n) => departmentNameProblem(n) !== null))],
      withoutDepartment: { count: without.length, examples: without.slice(0, DEPARTMENT_ROLE_LIMITS.examples).map((p) => p.name) },
      history: [...t.history].reverse().map((h) => ({ at: h.at, actorName: nameOfUid(h.actor), changes: h.changes })),
    };
  };

  app.get('/api/department-roles', async (request): Promise<DepartmentRolesResponse> => {
    manager(request);
    return view();
  });

  app.post('/api/department-roles/preview', async (request): Promise<DepartmentRolesPreview> => {
    manager(request);
    const next = cleaned(deps.parse(previewBody, request.body).departmentRoleIds);
    return {
      changes: deps.service
        .previewDepartmentRoles(next)
        .map((h) => ({ name: nameOf(h), before: h.departments, after: h.after }))
        .sort((a, b) => a.name.localeCompare(b.name, 'ja')),
    };
  });

  app.put('/api/department-roles', async (request): Promise<DepartmentRolesResponse> => {
    const actor = manager(request);
    const body = deps.parse(saveBody, request.body);
    const next = cleaned(body.departmentRoleIds);
    try {
      deps.service.setDepartmentRoles(actor, next, body.expectedVersion);
    } catch (err) {
      if (!(err instanceof DepartmentRoleError)) throw err;
      if (err.code === 'conflict') throw new DomainError('conflict', '別の操作で対応表が変わりました。読み込み直してからやり直してください。');
      if (err.code === 'locks_out') throw new DomainError('validation', 'この対応では、あなた自身が「臨時スタッフ」の部署になり、この画面を開けなくなります。臨時スタッフに結ぶロールを見直してください。');
      throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    }
    return view();
  });
}
