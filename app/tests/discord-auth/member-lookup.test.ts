import { describe, expect, it } from 'vitest';
import { AccountError } from '../../src/server/discord-auth/service.js';
import { CHAIR, MEMBER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from './helpers.js';

// Membership lookups of sessions (#313, 2026-12-18): requests that arrive together after the cached answer ran out ask
// the Bot host once, each still applies its own fallback, an answer asked earlier never undoes one asked later, and a
// cached answer past 8 tenths of memberCacheMinutes is checked again in the background. Synthetic IDs and addresses only.

const MEMBER_MAIL = 'member@example.invalid';
const CACHE_MS = 10 * 60_000;

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof AccountError) return err.code;
    throw err;
  }
  return 'OK';
};

const stored = (ctx: ReturnType<typeof setup>) => ctx.store.read((s) => s.accounts[MEMBER]!);

describe('requests that arrive together after the cached answer ran out', () => {
  it('ask the Bot host once and save the answer once', async () => {
    const ctx = setup();
    const { sessionToken } = await register(ctx, MEMBER, '21123456', [ROLE_PLANNING]);
    ctx.clock.now += CACHE_MS + 1;
    await ctx.service.authenticate(sessionToken);
    ctx.clock.now += CACHE_MS + 1;
    const calls = ctx.host.memberCalls;
    const revision = ctx.store.read((s) => s.revision);
    const results = await Promise.all(Array.from({ length: 5 }, () => ctx.service.authenticate(sessionToken)));
    expect(results.every((r) => r.departments.join() === '企画部')).toBe(true);
    expect(ctx.host.memberCalls - calls).toBe(1);
    // One save of the membership and one of the last access.
    expect(ctx.store.read((s) => s.revision) - revision).toBe(2);
  });

  it('each apply their own fallback: the e-mail session takes the stored account, the student ID session does not', async () => {
    for (const first of ['email', 'student'] as const) {
      const ctx = setup({ emailLogin: true });
      await register(ctx, CHAIR, '21110001');
      const { sessionToken: byStudentId } = await register(ctx, MEMBER, '21123456');
      ctx.service.setLoginEmails(CHAIR, [{ loginId: '21123456', email: MEMBER_MAIL }], true);
      const { sessionToken: byEmail } = await ctx.service.login({ loginId: MEMBER_MAIL, password: PASSWORD });
      ctx.host.down = true;
      ctx.clock.now += 49 * 3_600_000;
      const calls = ctx.host.memberCalls;
      const email = () => ctx.service.authenticate(byEmail);
      const student = () => code(ctx.service.authenticate(byStudentId));
      const [a, b] = first === 'email' ? await Promise.all([email(), student()]) : await Promise.all([student(), email()]).then(([s, e]) => [e, s] as const);
      expect(a).toMatchObject({ degraded: true, via: 'email_password' });
      expect(b).toBe('DEPENDENCY_UNAVAILABLE');
      expect(ctx.host.memberCalls - calls).toBe(1);
    }
  });

  it('do not take in a sign-in, which always asks the Bot host itself', async () => {
    const ctx = setup();
    const { sessionToken } = await register(ctx, MEMBER, '21123456');
    ctx.clock.now += CACHE_MS + 1;
    const calls = ctx.host.memberCalls;
    const release = ctx.host.holdNext();
    const waiting = ctx.service.authenticate(sessionToken);
    await ctx.service.login({ loginId: '21123456', password: PASSWORD });
    expect(ctx.host.memberCalls - calls).toBe(2);
    release();
    await waiting;
  });
});

describe('an answer asked earlier that comes back later', () => {
  it('does not undo the roles of a sign-in that asked after it', async () => {
    const ctx = setup();
    const { sessionToken } = await register(ctx, MEMBER, '21123456', [ROLE_PLANNING]);
    ctx.clock.now += CACHE_MS + 1;
    const release = ctx.host.holdNext();
    const waiting = ctx.service.authenticate(sessionToken);
    ctx.clock.now += 1_000;
    ctx.host.members.get(MEMBER)!.roleIds = [ROLE_GENERAL_AFFAIRS];
    const { sessionToken: later } = await ctx.service.login({ loginId: '21123456', password: PASSWORD });
    const verifiedAt = stored(ctx).memberVerifiedAt;
    release();
    expect((await waiting).departments).toEqual(['総務部']);
    expect(stored(ctx).existingRoleIds).toEqual([ROLE_GENERAL_AFFAIRS]);
    expect(stored(ctx).memberVerifiedAt).toBe(verifiedAt);
    const calls = ctx.host.memberCalls;
    expect((await ctx.service.authenticate(later)).departments).toEqual(['総務部']);
    expect(ctx.host.memberCalls).toBe(calls);
  });

  it('does not bring back a member a later answer found gone', async () => {
    const ctx = setup();
    const { sessionToken } = await register(ctx, MEMBER, '21123456');
    ctx.clock.now += CACHE_MS + 1;
    const release = ctx.host.holdNext();
    const waiting = code(ctx.service.authenticate(sessionToken));
    ctx.clock.now += 1_000;
    ctx.host.members.get(MEMBER)!.active = false;
    expect(await code(ctx.service.login({ loginId: '21123456', password: PASSWORD }))).toBe('REJECTED');
    const after = stored(ctx);
    expect(after.status).toBe('retired');
    release();
    expect(await waiting).toBe('REJECTED');
    expect(stored(ctx)).toMatchObject({ status: 'retired', memberVerifiedAt: after.memberVerifiedAt });
  });
});

describe('a cached answer past 8 tenths of memberCacheMinutes', () => {
  it('is returned while the Bot host is asked once in the background', async () => {
    const ctx = setup();
    const { sessionToken } = await register(ctx, MEMBER, '21123456', [ROLE_PLANNING]);
    const before = ctx.host.memberCalls;
    ctx.clock.now += CACHE_MS * 0.8;
    await ctx.service.authenticate(sessionToken);
    await ctx.service.settleMemberLookups();
    expect(ctx.host.memberCalls).toBe(before);
    ctx.clock.now += 1;
    ctx.host.members.get(MEMBER)!.roleIds = [ROLE_GENERAL_AFFAIRS];
    const results = await Promise.all([ctx.service.authenticate(sessionToken), ctx.service.authenticate(sessionToken)]);
    expect(results.map((r) => r.departments)).toEqual([['企画部'], ['企画部']]);
    await ctx.service.settleMemberLookups();
    expect(ctx.host.memberCalls - before).toBe(1);
    const refreshedAt = ctx.clock.now;
    expect(stored(ctx).memberVerifiedAt).toBe(refreshedAt);
    expect(stored(ctx).existingRoleIds).toEqual([ROLE_GENERAL_AFFAIRS]);
    // The new answer counts from when it was asked: still cached just before its own end.
    ctx.clock.now = refreshedAt + CACHE_MS * 0.8;
    expect((await ctx.service.authenticate(sessionToken)).departments).toEqual(['総務部']);
    expect(ctx.host.memberCalls - before).toBe(1);
  });

  it('does not undo a sign-in that ended while it was asking', async () => {
    const ctx = setup();
    const { sessionToken } = await register(ctx, MEMBER, '21123456', [ROLE_PLANNING]);
    const before = ctx.host.memberCalls;
    ctx.clock.now += CACHE_MS * 0.8 + 1;
    const release = ctx.host.holdNext();
    expect((await ctx.service.authenticate(sessionToken)).departments).toEqual(['企画部']);
    expect(ctx.host.memberCalls - before).toBe(1);
    ctx.clock.now += 1_000;
    ctx.host.members.get(MEMBER)!.roleIds = [ROLE_GENERAL_AFFAIRS];
    const { sessionToken: later } = await ctx.service.login({ loginId: '21123456', password: PASSWORD });
    const verifiedAt = stored(ctx).memberVerifiedAt;
    release();
    await ctx.service.settleMemberLookups();
    expect(stored(ctx)).toMatchObject({ existingRoleIds: [ROLE_GENERAL_AFFAIRS], memberVerifiedAt: verifiedAt });
    expect((await ctx.service.authenticate(later)).departments).toEqual(['総務部']);
  });

  it('stays as it is when the background lookup fails, which is not tried again for 30 seconds', async () => {
    const ctx = setup();
    const { sessionToken } = await register(ctx, MEMBER, '21123456');
    const verifiedAt = stored(ctx).memberVerifiedAt;
    const before = ctx.host.memberCalls;
    ctx.host.down = true;
    ctx.clock.now += CACHE_MS * 0.8 + 1;
    expect(await ctx.service.authenticate(sessionToken)).toMatchObject({ degraded: false });
    await ctx.service.settleMemberLookups();
    expect(ctx.host.memberCalls - before).toBe(1);
    const revision = ctx.store.read((s) => s.revision);
    ctx.clock.now += 29_999;
    expect(await ctx.service.authenticate(sessionToken)).toMatchObject({ degraded: false });
    await ctx.service.settleMemberLookups();
    expect(ctx.host.memberCalls - before).toBe(1);
    expect(ctx.store.read((s) => s.revision)).toBe(revision);
    expect(stored(ctx).memberVerifiedAt).toBe(verifiedAt);
    ctx.clock.now += 1;
    await ctx.service.authenticate(sessionToken);
    await ctx.service.settleMemberLookups();
    expect(ctx.host.memberCalls - before).toBe(2);
    // The cached answer still ends on time: past memberCacheMinutes the request itself asks, and falls back to the grace.
    ctx.clock.now = verifiedAt! + CACHE_MS;
    expect(await ctx.service.authenticate(sessionToken)).toMatchObject({ degraded: true });
    expect(ctx.host.memberCalls - before).toBe(3);
  });

  it('retires the account when the background lookup finds the member gone', async () => {
    const ctx = setup();
    const { sessionToken } = await register(ctx, MEMBER, '21123456');
    ctx.host.members.get(MEMBER)!.active = false;
    ctx.clock.now += CACHE_MS * 0.8 + 1;
    expect(await code(ctx.service.authenticate(sessionToken))).toBe('OK');
    await ctx.service.settleMemberLookups();
    expect(stored(ctx).status).toBe('retired');
    expect(await code(ctx.service.authenticate(sessionToken))).toBe('REJECTED');
  });
});
