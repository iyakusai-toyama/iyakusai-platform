import { randomInt } from 'node:crypto';
import { LEAD_DEPARTMENT_NAME, type AssignmentUnit } from '../../shared/assignments.js';

// The Bot's key of each department (2026-12-10). The Bot tags tasks with a short key of lower-case letters
// (bot/src/iyakusai_bot/task_domain.py DEPARTMENTS, checked as [a-z]{2,16} by the task API), while the app names its
// departments in Japanese. Each department of 部署の割り振り is given one key, kept in its own table (unit_keys) and
// never changed: renaming or retiring a department keeps its key, so the tags stored on tasks stay valid. Rules and
// reasons: ../../../docs/assignments.md, ../../../../docs/contracts/bot-datasource.md §6.

/** The form of a key: the same as the task API's check of a department tag. */
export const UNIT_KEY = /^[a-z]{2,16}$/;

/** The key the Bot has always used for 役員会. It leads the Bot's list, and is given even when no department has it. */
export const YAKUIN_KEY = 'yakuin';
export const YAKUIN_NAME = LEAD_DEPARTMENT_NAME;

/** The unit that leads the lists of departments (departmentList): the one holding yakuin, or null when none does. */
export function leadUnitId(units: readonly AssignmentUnit[], keys: ReadonlyMap<string, string>): string | null {
  return units.find((u) => keys.get(u.id) === YAKUIN_KEY)?.id ?? null;
}

/**
 * The keys of the Bot's departments as of 2026-12 (task_domain.DEPARTMENTS), by name. A department with one of these
 * names takes the key once, when it gets its first key, if no other department holds it yet.
 */
export const BOT_DEPARTMENT_KEYS: ReadonlyMap<string, string> = new Map([
  [YAKUIN_NAME, YAKUIN_KEY],
  ['総務部', 'soumu'],
  ['会計課', 'kaikei'],
  ['システム課', 'system'],
  ['内務部', 'naimu'],
  ['企画課', 'kikaku'],
  ['会場課', 'kaijo'],
  ['外務部', 'gaimu'],
  ['広報課', 'koho'],
  ['渉外課', 'shogai'],
]);

/** A new key no person types: "u" and 9 random lower-case letters (it cannot be one of the Bot's names above). */
export function randomUnitKey(): string {
  let key = 'u';
  for (let i = 0; i < 9; i++) key += String.fromCharCode(97 + randomInt(26));
  return key;
}

/**
 * The keys to give the units that have none yet (unit id → key). `taken` holds every key already given. A unit whose
 * name is one of BOT_DEPARTMENT_KEYS takes that key while it is free; when several share a name, the one in use comes
 * first, then the one placed first, so only one takes it. Every other unit gets a fresh random key.
 */
export function chooseUnitKeys(keyless: readonly AssignmentUnit[], taken: ReadonlySet<string>, newKey: () => string = randomUnitKey): Map<string, string> {
  const used = new Set(taken);
  const out = new Map<string, string>();
  const turn = [...keyless].sort((a, b) => Number(a.retired) - Number(b.retired) || a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const unit of turn) {
    const known = BOT_DEPARTMENT_KEYS.get(unit.name.normalize('NFKC').trim());
    let key = known !== undefined && !used.has(known) ? known : null;
    for (let tries = 0; key === null; tries++) {
      if (tries >= 100) throw new Error('unit key');
      const candidate = newKey();
      if (UNIT_KEY.test(candidate) && !used.has(candidate)) key = candidate;
    }
    out.set(unit.id, key);
    used.add(key);
  }
  return out;
}
