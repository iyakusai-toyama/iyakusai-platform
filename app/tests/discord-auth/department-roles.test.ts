import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEPARTMENT_ROLES_FILE, DepartmentRoleConflict, DepartmentRoleTable } from '../../src/server/discord-auth/department-roles.js';
import { DepartmentRoleError } from '../../src/server/discord-auth/service.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from './helpers.js';

// The table of Discord roles and departments (2026-12-07): which one applies (saved on the screen, else the
// configuration's), what an unreadable file does, and that a save applies at once to a member's departments.
// Synthetic Discord IDs only.

const ROLE_NEW = '1000000000000002003';
const ROLE_STAFF = '1000000000000002099';
const INITIAL = { [ROLE_GENERAL_AFFAIRS]: '総務部', [ROLE_PLANNING]: '企画部' };
const AT = '2026-12-07T01:00:00.000Z';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-department-roles-'));
  file = path.join(dir, DEPARTMENT_ROLES_FILE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the table that applies', () => {
  it('is the configuration’s until the first save, then the saved one, read again at the next start', () => {
    const table = new DepartmentRoleTable(file, INITIAL);
    expect(table.current()).toMatchObject({ source: 'config', version: 0, map: INITIAL, unreadable: null });

    const next = { [ROLE_GENERAL_AFFAIRS]: '総務部', [ROLE_NEW]: '会計課' };
    expect(table.replace(next, CHAIR, AT, 0)).toMatchObject({ source: 'saved', version: 1, map: next, updatedBy: CHAIR, updatedAt: AT });
    // Only the roles that changed are recorded.
    expect(table.current().history).toEqual([
      {
        at: AT,
        actor: CHAIR,
        changes: [
          { roleId: ROLE_PLANNING, before: '企画部', after: null },
          { roleId: ROLE_NEW, before: null, after: '会計課' },
        ],
      },
    ]);

    // The configuration's values change (a new start with another discord-auth.json): the saved table still applies.
    const again = new DepartmentRoleTable(file, { [ROLE_PLANNING]: '広報課' });
    expect(again.current()).toMatchObject({ source: 'saved', version: 1, map: next });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ version: 1, departmentRoleIds: next, updatedBy: CHAIR });
  });

  it('keeps an empty saved table (no role has a department) rather than going back to the configuration’s', () => {
    new DepartmentRoleTable(file, INITIAL).replace({}, CHAIR, AT, 0);
    expect(new DepartmentRoleTable(file, INITIAL).current()).toMatchObject({ source: 'saved', version: 1, map: {} });
  });

  it('refuses a save from a version read before, and writes nothing when the table is the same', () => {
    const table = new DepartmentRoleTable(file, INITIAL);
    table.replace({ [ROLE_NEW]: '会計課' }, CHAIR, AT, 0);
    expect(() => table.replace({}, CHAIR, AT, 0)).toThrow(DepartmentRoleConflict);
    const same = table.replace({ [ROLE_NEW]: '会計課' }, MEMBER, '2026-12-07T02:00:00.000Z', 1);
    expect(same).toMatchObject({ version: 1, updatedBy: CHAIR });
    expect(table.current().history).toHaveLength(1);
  });

  it('does not save a department name the app would split or read as none', () => {
    const table = new DepartmentRoleTable(file, INITIAL);
    expect(() => table.replace({ [ROLE_NEW]: '会場・設備課' }, CHAIR, AT, 0)).toThrow(/「・」/);
    expect(() => table.replace({ [ROLE_NEW]: '委員' }, CHAIR, AT, 0)).toThrow(/「委員」/);
    expect(existsSync(file)).toBe(false);
  });

  it('does not use any of an unreadable file: the configuration’s apply, the reason is kept, and a save puts it right', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // One bad name makes the whole file unreadable (a part of it is never used).
      writeFileSync(file, JSON.stringify({ version: 3, departmentRoleIds: { [ROLE_GENERAL_AFFAIRS]: '会計課', [ROLE_NEW]: '会場・設備課' } }));
      const table = new DepartmentRoleTable(file, INITIAL);
      expect(table.current()).toMatchObject({ source: 'config', version: 0, map: INITIAL });
      expect(table.current().unreadable).toContain('「・」');

      writeFileSync(file, '{ "version": 2, "departmentRoleIds": ');
      const broken = new DepartmentRoleTable(file, INITIAL);
      expect(broken.current()).toMatchObject({ source: 'config', version: 0, unreadable: 'JSON として読めません。' });
      expect(error).toHaveBeenCalled();

      // Saved again with the same table: written, and the unreadable file is kept beside it under another name.
      expect(broken.replace(INITIAL, CHAIR, AT, 0)).toMatchObject({ source: 'saved', version: 1, unreadable: null });
      const aside = readdirSync(dir).filter((n) => n.startsWith('department-roles.unreadable-'));
      expect(aside).toHaveLength(1);
      expect(readFileSync(path.join(dir, aside[0]!), 'utf8')).toBe('{ "version": 2, "departmentRoleIds": ');
      expect(new DepartmentRoleTable(file, {}).current()).toMatchObject({ source: 'saved', map: INITIAL });
    } finally {
      error.mockRestore();
    }
  });

  it('cannot save without a file (the configuration’s only)', () => {
    const table = new DepartmentRoleTable(null, INITIAL);
    expect(table.savable).toBe(false);
    expect(() => table.replace({}, CHAIR, AT, 0)).toThrow();
  });
});

describe('the departments of the members', () => {
  it('follow a save at once, and the preview names only those whose departments change', async () => {
    const ctx = setup({ departmentRolesFile: file });
    const chair = await register(ctx, CHAIR, '21000001', [ROLE_GENERAL_AFFAIRS]);
    await register(ctx, MEMBER, '21000002', [ROLE_PLANNING, ROLE_NEW]);
    await register(ctx, OTHER, '21000003', [ROLE_NEW]);
    const departments = () => Object.fromEntries(ctx.service.listActiveIdentities().map((p) => [p.discordUserId, p.departments]));
    expect(departments()).toEqual({ [CHAIR]: ['総務部'], [MEMBER]: ['企画部'], [OTHER]: [] });

    const next = { [ROLE_GENERAL_AFFAIRS]: '総務部', [ROLE_PLANNING]: '企画部', [ROLE_NEW]: '会計課' };
    const preview = ctx.service.previewDepartmentRoles(next);
    // The chair's department stays: only the two others are named (in the departments' order: 会計課 is listed, 企画部 is not).
    expect(preview.map((p) => [p.discordUserId, p.departments, p.after]).sort()).toEqual(
      [
        [MEMBER, ['企画部'], ['会計課', '企画部']],
        [OTHER, [], ['会計課']],
      ].sort(),
    );

    ctx.service.setDepartmentRoles(CHAIR, next, 0);
    expect(departments()).toEqual({ [CHAIR]: ['総務部'], [MEMBER]: ['会計課', '企画部'], [OTHER]: ['会計課'] });
    // A signed-in session too, without signing in again.
    expect((await ctx.service.authenticate(chair.sessionToken)).departments).toEqual(['総務部']);
    const signedIn = await ctx.service.login({ loginId: '21000003', password: PASSWORD });
    expect((await ctx.service.authenticate(signedIn.sessionToken)).departments).toEqual(['会計課']);
  });

  it('is changed by a master only, and never so that the master saving becomes 臨時スタッフ', async () => {
    const ctx = setup({ departmentRolesFile: file });
    await register(ctx, CHAIR, '21000001', [ROLE_STAFF]);
    await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    expect(() => ctx.service.setDepartmentRoles(MEMBER, { [ROLE_NEW]: '会計課' }, 0)).toThrow(DepartmentRoleError);
    try {
      ctx.service.setDepartmentRoles(CHAIR, { ...INITIAL, [ROLE_STAFF]: '臨時スタッフ' }, 0);
      expect.unreachable();
    } catch (err) {
      expect((err as DepartmentRoleError).code).toBe('locks_out');
    }
    expect(ctx.service.departmentRoleTable()).toMatchObject({ source: 'config', version: 0 });
  });

  it('is the configuration’s without a place to save (the screen is not offered)', async () => {
    const ctx = setup();
    expect(ctx.service.departmentRolesSavable).toBe(false);
    await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    expect(ctx.service.listActiveIdentities()[0]!.departments).toEqual(['総務部']);
  });
});
