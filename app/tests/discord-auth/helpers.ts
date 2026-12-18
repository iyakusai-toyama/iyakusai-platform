import { randomBytes } from 'node:crypto';
import { LoginAudit } from '../../src/server/discord-auth/audit.js';
import type { DiscordAuthConfig } from '../../src/server/discord-auth/config.js';
import { AuthSettings } from '../../src/server/discord-auth/auth-settings.js';
import { DepartmentRoleTable } from '../../src/server/discord-auth/department-roles.js';
import type { SharedLoginEmailCheck } from '../../src/server/discord-auth/shared-email.js';
import { DiscordAccountService, type EmailCodeSender, type EmailNoticeSender, type MemberObservation, type RegistrationEnvelope } from '../../src/server/discord-auth/service.js';
import { AccountStore } from '../../src/server/discord-auth/store.js';
import { LOW_COST_TEST_ONLY, PasswordHasher } from '../../src/server/login/password.js';

// Synthetic Discord IDs only (no real guild, person or role).
export const GUILD = '1000000000000000001';
export const CHAIR = '1000000000000001001';
export const MEMBER = '1000000000000001002';
export const OTHER = '1000000000000001003';
export const SHARED_PC = '1000000000000001999';
export const ROLE_GENERAL_AFFAIRS = '1000000000000002001';
export const ROLE_PLANNING = '1000000000000002002';
export const PASSWORD = '合成テスト用のパスワード-0001';

export function testConfig(changes: Partial<DiscordAuthConfig> = {}): DiscordAuthConfig {
  return {
    guildId: GUILD,
    bootstrapDiscordUserId: CHAIR,
    excludedSharedDiscordUserIds: [SHARED_PC],
    departmentRoleIds: { [ROLE_GENERAL_AFFAIRS]: '総務部', [ROLE_PLANNING]: '企画部' },
    registrationAudience: 'https://task.example.invalid',
    memberUrl: 'https://bot-host.example.invalid/v1/discord/member',
    registrationDmUrl: 'https://bot-host.example.invalid/v1/dm/registration-code',
    stateFile: '',
    pepper: randomBytes(32),
    bridgeKey: randomBytes(32),
    namesFile: null,
    studentIdsFile: null,
    sessionDays: 14,
    memberGraceHours: 48,
    memberCacheMinutes: 10,
    bulkRegistrationUntil: null,
    ...changes,
  };
}

/** Test double of the Bot host's member lookup and DM delivery. */
export class FakeBotHost {
  members = new Map<string, { active: boolean; human: boolean; roleIds: string[]; joinEpochMs: number }>();
  down = false;
  memberCalls = 0;
  delivered: RegistrationEnvelope[] = [];

  constructor(private readonly clock: () => number) {}

  join(uid: string, roleIds: string[] = [], joinEpochMs = 1_700_000_000_000): void {
    this.members.set(uid, { active: true, human: true, roleIds, joinEpochMs });
  }

  /** The next member lookup waits for this before it answers (its answer is fixed when it is asked). */
  private nextGate: Promise<void> | null = null;

  /** Holds the next member lookup until the returned function is called. */
  holdNext(): () => void {
    let release!: () => void;
    this.nextGate = new Promise((resolve) => (release = resolve));
    return release;
  }

  member = async (uid: string): Promise<MemberObservation> => {
    this.memberCalls += 1;
    const gate = this.nextGate;
    this.nextGate = null;
    const down = this.down;
    const m = this.members.get(uid);
    const now = this.clock();
    const answer: MemberObservation =
      m && m.active
        ? { kind: 'discord_member/v1', guildId: GUILD, discordUserId: uid, linkId: `dcg:${GUILD}:${uid}`, joinEpochMs: m.joinEpochMs, current: true, bot: !m.human, roleIds: [...m.roleIds], observedAtMs: now, taskUserId: null }
        : { kind: 'discord_member/v1', guildId: GUILD, discordUserId: uid, linkId: null, joinEpochMs: null, current: false, bot: false, roleIds: [], observedAtMs: now, taskUserId: null };
    if (gate) await gate;
    if (down) throw new Error('unreachable');
    return answer;
  };

  deliver = async (envelope: RegistrationEnvelope) => {
    if (this.down) throw new Error('unreachable');
    this.delivered.push(envelope);
    return { deliveryId: envelope.deliveryId, status: 'delivered' as const };
  };

  lastCode(): string {
    return this.delivered.at(-1)!.code;
  }
}

/** Test double of the code mail: keeps what would have gone out (synthetic addresses only). */
export class FakeMailOut {
  sent: Parameters<EmailCodeSender>[0][] = [];
  /** Notices that the second factor changed (2026-12-12), the same way out. */
  notices: Parameters<EmailNoticeSender>[0][] = [];
  down = false;

  notice: EmailNoticeSender = async (message) => {
    if (this.down) throw new Error('smtp unreachable');
    this.notices.push(message);
  };

  send: EmailCodeSender = async (message) => {
    if (this.down) throw new Error('smtp unreachable');
    this.sent.push(message);
  };

  lastCode(to?: string): string {
    const found = [...this.sent].reverse().find((m) => to === undefined || m.to === to);
    if (!found) throw new Error('no code mail');
    return found.code;
  }
}

export function setup(
  options: {
    config?: Partial<DiscordAuthConfig>;
    store?: AccountStore;
    hasher?: PasswordHasher;
    roster?: Record<string, string>;
    emailLogin?: boolean;
    /** The notices of the second factor (default: with emailLogin); false: this server sends none. */
    emailNotice?: boolean;
    /** Addresses refused as login e-mail (shared-email.ts); none: no address refused. */
    sharedLoginEmail?: SharedLoginEmailCheck;
    /** Where the table of roles and departments is saved (department-roles.json); none: the configuration's only. */
    departmentRolesFile?: string;
    /**
     * Where 登録と臨時スタッフ is saved (auth-settings.json); none: the first values only. With a file the settings put
     * their staff range in force for the whole test file: put it back with setSavedStaffRange(undefined) after each test.
     */
    authSettingsFile?: string;
  } = {},
) {
  const clock = { now: 1_760_000_000_000 };
  const host = new FakeBotHost(() => clock.now);
  const mail = new FakeMailOut();
  const config = testConfig(options.config);
  const store = options.store ?? AccountStore.memory();
  const audit = new LoginAudit(null);
  const service = new DiscordAccountService({
    config,
    store,
    member: host.member,
    deliver: host.deliver,
    hasher: options.hasher ?? new PasswordHasher({ lowCostTestProfile: LOW_COST_TEST_ONLY }),
    now: () => clock.now,
    rosterStudentId: (uid) => options.roster?.[uid] ?? null,
    audit,
    emailCode: options.emailLogin ? mail.send : null,
    emailNotice: (options.emailNotice ?? options.emailLogin) ? mail.notice : null,
    ...(options.sharedLoginEmail ? { sharedLoginEmail: options.sharedLoginEmail } : {}),
    ...(options.departmentRolesFile ? { departmentRoles: new DepartmentRoleTable(options.departmentRolesFile, config.departmentRoleIds) } : {}),
    ...(options.authSettingsFile ? { authSettings: new AuthSettings(options.authSettingsFile, config) } : {}),
  });
  return { clock, host, config, store, service, audit, mail };
}

/**
 * Makes `uids` access administrators (setters) as a master would on the settings screen, written straight into the
 * account state; the chair stays the master. (Until 2026-12-11 the configuration's role 総務部 made a setter.)
 */
export function makeSetters(ctx: { store: AccountStore }, ...uids: string[]): void {
  ctx.store.transact((s) => {
    const m = s.accessManagers ?? { version: 0, masters: [CHAIR], setters: [], history: [] };
    s.accessManagers = { ...m, version: m.version + 1, setters: [...new Set([...m.setters, ...uids])] };
  });
}

/** Registers `uid` end to end and returns the session token of the first sign-in. */
export async function register(ctx: ReturnType<typeof setup>, uid: string, studentId: string, roles: string[] = []) {
  ctx.host.join(uid, roles);
  const { initialLoginId } = await ctx.service.issueRegistration(uid);
  await ctx.service.completeRegistration({ initialLoginId, code: ctx.host.lastCode(), password: PASSWORD, studentId });
  const { sessionToken } = await ctx.service.login({ loginId: studentId, password: PASSWORD });
  return { initialLoginId, sessionToken };
}
