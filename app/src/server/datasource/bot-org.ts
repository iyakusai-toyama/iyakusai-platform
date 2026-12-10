import type { FastifyInstance } from 'fastify';
import { orderedUnits, type AssignmentUnit } from '../../shared/assignments.js';
import type { AssignmentsStore } from '../assignments/store.js';
import { YAKUIN_KEY, YAKUIN_NAME } from '../assignments/unit-keys.js';
import type { BotRequestVerifier } from './bot-datasource.js';

// The departments the Bot tags tasks with (2026-12-10, ../../../../docs/contracts/bot-datasource.md §6), read from
// 部署の割り振り so that a new year's organisation needs no change to the Bot's code. Signed like the data source
// (same key and client) but a route of its own, outside `sources`: an app without it answers 404, and the Bot's other
// copies go on. Only the departments: no person, no Discord ID, no permission, no department ID of the app.
//
//   GET /v1/bot/org    (no body)

export const BOT_ORG_PATH = '/v1/bot/org';
const REJECTED = { error: 'rejected' };

export interface BotOrgDepartment {
  /** The Bot's key ([a-z]{2,16}), never changed once given. */
  key: string;
  name: string;
  /** The key of the 部・局 above it, or null. */
  parent: string | null;
  /** Its place in this list, 0 first. */
  order: number;
  /** No longer used (or under a 部・局 no longer used): kept so the tags stored on tasks still read. */
  retired: boolean;
}

export interface BotOrgResponse {
  version: 1;
  generatedAt: string;
  departments: BotOrgDepartment[];
}

/**
 * The list for the Bot: 役員会 (key yakuin) first, always, even when no department has the key; then the top units
 * in their order, each followed by its 課 in their order; the retired ones after all those in use, in the same shape
 * (orderedUnits, as on the screen). Units without a key are left out (the caller gives the keys first).
 */
export function botOrgDepartments(units: readonly AssignmentUnit[], keys: ReadonlyMap<string, string>): BotOrgDepartment[] {
  const keyed = units.filter((u) => keys.has(u.id));
  const byId = new Map(keyed.map((u) => [u.id, u]));
  const yakuin = keyed.find((u) => keys.get(u.id) === YAKUIN_KEY);
  const isTop = (u: AssignmentUnit) => u.parentId === null || !byId.has(u.parentId);
  // 役員会 placed before every other top unit keeps its 課 (if it ever has any) right after it.
  const ordered = orderedUnits(keyed.map((u) => (u === yakuin && isTop(u) ? { ...u, order: -1 } : u)));
  // A unit the two levels leave out (none in practice: the store keeps two levels) still goes to the Bot, at the end.
  const listed = new Set(ordered.map((u) => u.id));
  ordered.push(...keyed.filter((u) => !listed.has(u.id)));
  // Retired or under another unit, 役員会 still leads.
  const at = ordered.findIndex((u) => u.id === yakuin?.id);
  if (at > 0) ordered.unshift(...ordered.splice(at, 1));
  const out: Omit<BotOrgDepartment, 'order'>[] = ordered.map((u) => {
    // The Bot files a task with no department under yakuin and refuses a list where it is retired or placed under a
    // unit, so 役員会 always goes as in use and on top, even after a year's organisation switched it off (the 2026 and
    // 2027 buttons do).
    if (keys.get(u.id) === YAKUIN_KEY) return { key: YAKUIN_KEY, name: u.name, parent: null, retired: false };
    const parent = u.parentId !== null ? byId.get(u.parentId) : undefined;
    return { key: keys.get(u.id)!, name: u.name, parent: parent ? keys.get(parent.id)! : null, retired: u.retired || parent?.retired === true };
  });
  if (!yakuin) out.unshift({ key: YAKUIN_KEY, name: YAKUIN_NAME, parent: null, retired: false });
  return out.map((d, order) => ({ key: d.key, name: d.name, parent: d.parent, order, retired: d.retired }));
}

/** Registers `GET /v1/bot/org` in the data source's scope (its error handler answers every refusal 401). */
export function attachBotOrg(scope: FastifyInstance, deps: { verify: BotRequestVerifier; assignments: AssignmentsStore; now: () => number }): void {
  const noBody = (text: string) => {
    if (text !== '') throw new Error('REJECTED');
  };
  scope.get(BOT_ORG_PATH, { exposeHeadRoute: false }, async (request, reply) => {
    try {
      deps.verify(request, 'GET', BOT_ORG_PATH, noBody);
    } catch {
      return reply.code(401).send(REJECTED);
    }
    deps.assignments.ensureUnitKeys();
    const response: BotOrgResponse = {
      version: 1,
      generatedAt: new Date(deps.now()).toISOString(),
      departments: botOrgDepartments(deps.assignments.units(), deps.assignments.unitKeys()),
    };
    // The path is not under /api/, so the app's no-store rule does not cover it.
    return reply.header('Cache-Control', 'no-store').send(response);
  });
}
