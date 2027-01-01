import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AccountRuntime } from './account/http.js';
import { IdentityBridgeClient } from './account/bridge-client.js';
import { directIdentityProviders, unavailableDmDelivery } from './account/direct-providers.js';
import { fileAccessTokenSource, GoogleDirectoryReader } from './account/google-directory.js';
import { FileIdentityRegistry } from './account/identity-registry.js';
import { NODE_LOCAL_FILE_OPS, type LocalFileOps } from './account/local-file.js';
import { MOCK_GROUP_ID, MOCK_ORGANIZATION_ID, MockAccountProviders } from './account/mock-providers.js';
import { assertMappedUsers, ConfigError } from './auth.js';
import type { ServerConfig } from './config.js';
import { createSeedState } from './domain/seed.js';
import { StateStore } from './domain/store.js';
import type { AppState, User } from './domain/types.js';
import { buildApp } from './http/app.js';
import type { LineRuntime } from './http/line-routes.js';
import { MockLinePushConnector } from './line/connector.js';
import { MockInboundImages } from './line/inbound-media.js';
import { createLineSeedState } from './line/seed.js';
import { openLineReads } from './line/reads.js';
import { LineStore } from './line/store.js';
import type { LineState } from './line/types.js';
import { FileLoginPersistence, fileAuditSink, LoginService, memoryAuditSink, REFERENCE_STORE_ACK, type LoginServiceOptions } from './login/index.js';
import { parseTaskBridge, SYNTHETIC_TASK_BRIDGE_JSON, type TaskIdentityBridge } from './tasks/bridge.js';
import { addDemoLineExtras, addDemoStateExtras, createFullDemoSeedState, demoExtrasContext, FULL_DEMO_TASK_BRIDGE_JSON, tryDemoExtra } from './demo-extras/index.js';
import { seedBulletinDemoExtras } from './demo-extras/board.js';
import { seedCalendarDemoExtras } from './demo-extras/calendar.js';
import { seedDayOfDemoExtras } from './demo-extras/dayof.js';
import { seedDecisionsDemoExtras } from './demo-extras/decisions.js';
import { seedTaskDemoExtras } from './demo-extras/tasks.js';
import { addAssignmentsDemoExtras } from './demo-extras/assignments.js';
import { openDemoBank } from './demo-extras/bank.js';
import { demoBankLines } from './demo-extras/books-ledger.js';
import { addBooksDemoExtras } from './demo-extras/books.js';
import { demoFeatureSettings } from './demo-extras/feature-settings.js';
import { DEMO_MAIL_DIR, openDemoMailSend, type DemoMailSend } from './demo-extras/mail-send.js';
import { DEMO_MINUTES_DIR, openDemoMinutes, type DemoMinutes } from './demo-extras/minutes.js';
import { addAvailabilityDemoExtras } from './demo-extras/availability.js';
import { addRentalDemoExtras } from './demo-extras/rental.js';
import { addVaultDemoExtras } from './demo-extras/vault.js';
import { demoAssistantRuntime } from './demo-extras/bot.js';
import { addWatchDemoExtras } from './demo-extras/watch.js';
import { TaskServiceClient, type TaskBackend } from './tasks/client.js';
import { InProcessTaskBackend } from './tasks/in-process.js';
import { AssistantServiceClient } from './assistant/client.js';
import type { AssistantRuntime } from './assistant/routes.js';
import { AppError as TaskAppError } from '../task-service/server/domain/errors.js';
import { TaskService } from '../task-service/server/domain/taskService.js';
import { FileStore as TaskFileStore } from '../task-service/server/storage/fileStore.js';
import { emptyLinkState, TaskLinkStore } from './tasks/links.js';
import type { TaskRuntime } from './tasks/routes.js';
import type { RentalRuntime } from './rental/routes.js';
import { RentalStore } from './rental/store.js';
import { LoginAudit } from './discord-auth/audit.js';
import { createBotHostClients } from './discord-auth/bot-host.js';
import { emailCodeSender, emailNoticeSender } from './discord-auth/email-code.js';
import { sharedLoginEmailCheck } from './discord-auth/shared-email.js';
import type { DiscordAuthRuntime } from './discord-auth/http.js';
import { DepartmentRoleTable } from './discord-auth/department-roles.js';
import { AuthSettings } from './discord-auth/auth-settings.js';
import { applyRestoreMasterRequest } from './discord-auth/restore-master.js';
import { NameRoster, StudentIdRoster } from './discord-auth/names.js';
import { DiscordAccountService, normalizeStudentId } from './discord-auth/service.js';
import { createOidcRuntime } from './oidc/runtime.js';
import { createMcpRuntime, type McpRuntime } from './mcp/runtime.js';
import { AccountStore } from './discord-auth/store.js';
import { seedRentalDemo } from './rental/seed.js';
import { CommitteeAddresses } from './mailbox/addresses.js';
import type { MailboxRuntime } from './mailbox/routes.js';
import { MailboxStore } from './mailbox/store.js';
import { smtpTransport } from './mailbox/smtp.js';
import { BoardCandidates } from './bulletin/candidates.js';
import { BulletinStore } from './bulletin/store.js';
import { seedNewsDemo } from './news/seed.js';
import { NewsService } from './news/service.js';
import { NewsStore } from './news/store.js';
import { GCHAT_ARCHIVE_DIR, GchatArchive } from './archives/gchat.js';
import { ARCHIVES_ACCESS_FILE, ArchivesAccessStore } from './archives/access.js';
import { demoArchiveSeed } from './archives/seed.js';
import { AssignmentsStore } from './assignments/store.js';
import { PushStore } from './push/store.js';
import { PushService } from './push/service.js';
import { seedBulletinDemo, seedCandidatesDemo } from './bulletin/seed.js';
import { seedPassUsesDemo } from './pass-uses/seed.js';
import { PassUseStore } from './pass-uses/store.js';
import { VaultCipher } from './vault/cipher.js';
import type { VaultRuntime } from './vault/routes.js';
import { demoVaultCipher, seedVaultDemo } from './vault/seed.js';
import { VaultStore } from './vault/store.js';
import { SITE_EDITOR_ACCESS_FILE, SiteEditorAccessStore } from './site-editor/access.js';
import { DecisionsStore } from './decisions/store.js';
import { seedDecisionsDemo } from './decisions/seed.js';
import { openDemoBooks } from './payments/demo.js';
import { DemoFreeBusy, seedAvailabilityDemo } from './availability/demo.js';
import { GoogleFreeBusy } from './availability/google.js';
import type { AvailabilityOptions } from './availability/routes.js';
import { AvailabilityStore } from './availability/store.js';
import { CalendarStore } from './calendar/store.js';
import { seedCalendarDemo } from './calendar/seed.js';
import type { CalendarRuntime } from './calendar/routes.js';
import { DayOfStore } from './dayof/store.js';
import { seedDayOfDemo } from './dayof/seed.js';
import { RolloverStore } from './rollover/store.js';
import { seedRolloverDemo } from './rollover/seed.js';
import { OrganizationsStore } from './organizations/store.js';
import { defaultSourceYear } from '../shared/rollover.js';
import { jstDate } from '../shared/calendar.js';
import { SystemStatus } from './ops/system-status.js';
import { WatchService, type TlsTarget } from './ops/watch.js';
import { FeatureStatusBoard } from './ops/feature-status.js';
import { FeatureSettings } from './ops/feature-settings.js';
import { AppUpdateService, DEFAULT_APP_UPDATE_DIR } from './ops/app-update.js';
import { UpdateLogService } from './ops/update-log.js';
import { demoUpdateLogSeed } from './ops/update-log-seed.js';
import { DEMO_SITE, DemoSiteStats } from './site-stats/demo.js';
import { GoogleSiteStats } from './site-stats/google.js';
import { SiteStatsService } from './site-stats/service.js';
import { ClaudeTokenService, DEFAULT_CLAUDE_TOKEN_DIR } from './ops/claude-token.js';

// Server composition from a validated configuration (used by main.ts and by tests that exercise
// the real production composition). Nothing here listens or installs signal handlers.

/** Startup refused; the message is safe to print (no secrets, paths, identities or file contents). */
export class StartupRefusal extends Error {}

/** An inbox with nothing in it (no users, mailboxes, messages or grants), for the unified app's first start. */
function emptyMailState(seed: AppState): AppState {
  const state: AppState = { ...seed, users: [], mailboxes: [], grants: [], messages: [], receipts: [], audit: [], seq: 0, mockConnector: { releasedBatch: 0, cursors: {} } };
  // The sample's approved shared-mail list names sample mailboxes; an absent policy denies mail reads.
  delete state.committeeSharedMailReadPolicy;
  return state;
}

export interface ServerRuntime {
  app: FastifyInstance;
  /** Present in account mode: the login service whose dispatch queue and state are drained on shutdown. */
  account: AccountRuntime | null;
  hosted: boolean;
}

function refuse(message: string): never {
  throw new StartupRefusal(message);
}

/** Injection points for tests of the real composition (never set by main.ts). */
export interface ComposeOverrides {
  /** Transport for the Directory read adapter (direct provider); defaults to the global fetch. */
  directoryFetch?: typeof fetch;
  /**
   * File access for the token and registry files (direct provider); defaults to the real file system,
   * which refuses on Windows. Only tests inject a synthetic view to exercise the composition there.
   */
  localFileOps?: LocalFileOps;
}

export async function composeServer(config: ServerConfig, overrides: ComposeOverrides = {}): Promise<ServerRuntime> {
  const hosted = config.auth.mode === 'trusted-proxy' || config.auth.mode === 'discord' || (config.auth.mode === 'account' && config.auth.composition === 'production');
  const now = new Date().toISOString();
  let existing: AppState | null;
  if (hosted) {
    // Hosted data holds user-entered notes and access changes: only a missing file
    // may be seeded. An existing file that cannot be read or validated is never reseeded or overwritten.
    const stored = StateStore.inspect(config.dataFile);
    if (stored.kind === 'invalid') {
      refuse('既存のデータファイルを読み込めないか、内容が正しくありません。データファイルは変更していません。バックアップからの復元または内容の確認が必要です。');
    }
    if (stored.kind === 'missing' && !config.allowSampleSeed && config.auth.mode !== 'discord') {
      refuse('データファイルがありません。account モードは既定でサンプルデータを作りません（試用だけは SMM_ALLOW_SAMPLE_SEED=synthetic-trial）。');
    }
    existing = stored.kind === 'ok' ? stored.state : null;
    // The unified app starts its inbox empty: no synthetic users, mailboxes or messages in production.
    if (!existing && config.auth.mode === 'discord') existing = emptyMailState(await createSeedState(now));
  } else {
    // Demo and mock compositions keep the demo behaviour: a missing or unusable local demo file is replaced by fresh synthetic data.
    existing = StateStore.load(config.dataFile);
  }
  const initial = existing ?? (await createSeedState(now));
  // The demo's extra layer (2026-12-16, SMM_DEMO_DATA=full, src/server/demo-extras/): the persona with every permission
  // and more synthetic data in every feature. Also put into a demo file kept from before (each part adds only what is
  // not there yet). Off (basic, or any other mode): the demo as before.
  const fullDemo = config.auth.mode === 'demo' && config.demoData === 'full';
  const extrasAdded = fullDemo ? await addDemoStateExtras(initial, now) : false;
  const extrasContext = demoExtrasContext(initial, now);
  /** Existing internal users (the live store once it exists); the identity registry is checked against them. */
  let currentUsers = (): readonly User[] => initial.users;
  if (config.auth.mode === 'trusted-proxy') {
    try {
      assertMappedUsers(config.auth.identities, initial.users);
    } catch (err) {
      // Refuse before the seed is persisted, so an invalid map never initializes or overwrites data.
      refuse(err instanceof ConfigError ? err.message : '利用者対応表を検証できませんでした。');
    }
  }
  // LINE (mock connector only) has its own file, kind and version; the mail file is never touched by it.
  // Same rule as mail: hosted mode seeds only a missing file and refuses an unreadable or invalid one.
  let lineExisting: LineState | null = null;
  const lineSeedOptions = { replyGrants: config.auth.mode === 'demo' };
  if (config.line.mode === 'mock') {
    const stored = LineStore.inspect(config.line.dataFile);
    if (stored.kind === 'invalid' && hosted) {
      refuse('既存の LINE データファイルを読み込めないか、内容が正しくありません。データファイルは変更していません。バックアップからの復元または内容の確認が必要です。');
    }
    lineExisting = stored.kind === 'ok' ? stored.state : null;
  }

  // Discord account login: the account file must exist (created by the migration or init command).
  let discord: DiscordAuthRuntime | null = null;
  if (config.auth.mode === 'discord' && config.discord) {
    const d = config.discord;
    // 登録と臨時スタッフ (2026-12-11): auth-settings.json next to the account file once a master saved one of its values on the
    // settings screen, else the first values (discord-auth.json and SMM_TEMPORARY_STAFF_RANGE; also while that file cannot
    // be read: the screen says why). Made first: it puts the staff range in force, which the account file is checked against.
    const authSettings = AuthSettings.besideAccounts(d.stateFile, d);
    let accountStore: AccountStore;
    try {
      accountStore = AccountStore.open(d.stateFile);
    } catch {
      // A staff range saved on the screen applies only while auth-settings.json can be read: without it, staff accounts
      // outside SMM_TEMPORARY_STAFF_RANGE make the account file invalid. Said, so the cause is found.
      if (authSettings.current().unreadable) {
        refuse(
          'アカウントの保存ファイル（stateFile）がないか、形式が正しくありません。auth-settings.json（登録と臨時スタッフ）も読めないため、臨時スタッフの番号帯が SMM_TEMPORARY_STAFF_RANGE に戻っています。臨時スタッフのアカウントがその範囲から外れていないか確かめ、SMM_TEMPORARY_STAFF_RANGE を合わせるか、バックアップの auth-settings.json を戻してください。ファイルは変更していません。',
        );
      }
      refuse('アカウントの保存ファイル（stateFile）がないか、形式が正しくありません。ファイルは変更していません。移行または初期化の手順を確認してください。');
    }
    const clients = createBotHostClients(d);
    const studentIds = new StudentIdRoster(d.studentIdsFile, normalizeStudentId);
    // Sign-in log next to the account file (appended; read by access administrators).
    const audit = new LoginAudit(path.join(path.dirname(d.stateFile), 'login-events.jsonl'));
    // Login by e-mail (2026-11-30): codes go out from a committee mailbox through the same Gmail account as the mail
    // the app sends (config.ts checked that the mailbox is one the server sends from).
    const send = config.mailbox?.send;
    const fromMailbox = config.emailLogin ? config.mailbox?.mailboxes.find((m) => m.id === config.emailLogin!.mailboxId) : undefined;
    const codeTransport = send && fromMailbox ? smtpTransport({ ...send.smtp, ehloHost: config.auth.publicHost }) : null;
    const emailCode = codeTransport && send && fromMailbox ? emailCodeSender({ transport: codeTransport, from: { name: send.fromName, address: fromMailbox.address } }) : null;
    // Notices that a member's second factor changed (2026-12-12): the same way and the same mark as the codes.
    const emailNotice = codeTransport && send && fromMailbox ? emailNoticeSender({ transport: codeTransport, from: { name: send.fromName, address: fromMailbox.address } }) : null;
    // The committee's own mailboxes and groups are refused as new login e-mail addresses (2026-12-11, shared-email.ts).
    const sharedLoginEmail = sharedLoginEmailCheck(config.mailbox);
    // Discord role -> department (2026-12-07): department-roles.json next to the account file once a master saved it on
    // the settings screen, else the configuration's departmentRoleIds (also while that file cannot be read; the screen says why).
    const departmentRoles = DepartmentRoleTable.besideAccounts(d.stateFile, d.departmentRoleIds);
    const service = new DiscordAccountService({ config: d, store: accountStore, member: clients.member, deliver: clients.deliver, rosterStudentId: (uid) => studentIds.studentIdOf(uid), audit, emailCode, emailNotice, departmentRoles, authSettings, sharedLoginEmail });
    // A request of `cli.js restore-master` (nobody could open the settings any more) is carried out before anyone is served.
    applyRestoreMasterRequest({ stateFile: d.stateFile, service });
    // Real names (2026-12-07): member-names.json next to the account file once a master saved one on the settings screen,
    // else the roster file namesFile (also while member-names.json cannot be read; the screen says why).
    const names = NameRoster.besideAccounts(d.stateFile, d.namesFile);
    // The sign-in provider for other sites (2026-12-12): its clients and the website's roles beside the account file, and
    // the provider itself when SMM_OIDC_DIR gives its keys (keys that cannot be used refuse the start).
    let oidc;
    try {
      oidc = createOidcRuntime({ stateFile: d.stateFile, oidcDir: config.oidcDir, issuer: config.auth.publicOrigin, names, sessionDays: d.sessionDays });
    } catch (err) {
      if (err instanceof ConfigError) refuse(err.message);
      throw err;
    }
    discord = { service, store: accountStore, config: d, names, audit, publicOrigin: config.auth.publicOrigin, publicHost: config.auth.publicHost, trustedProxies: config.auth.trustedProxies, oidc };
  }

  // Task gateway: links and pending case->task operations live in their own file.
  let tasks: TaskRuntime | null = null;
  if (config.tasks.mode !== 'off') {
    let bridge: TaskIdentityBridge;
    if (discord) {
      // The IyakusaiBot task API names people discord-<Discord user ID>; derived from the verified account.
      const service = discord.service;
      bridge = {
        taskUserFor: (principalId) => {
          const identity = service.identityByLoginId(principalId);
          // Temporary staff have no Discord identity and no tasks.
          return identity && !identity.temporaryStaff ? `discord-${identity.discordUserId}` : null;
        },
        taskUsers: () => [],
      };
    } else {
      try {
        bridge = parseTaskBridge(config.tasks.bridgeText ?? (fullDemo ? FULL_DEMO_TASK_BRIDGE_JSON : SYNTHETIC_TASK_BRIDGE_JSON));
      } catch (err) {
        refuse(err instanceof ConfigError ? err.message : 'タスク本人対応表を検証できませんでした。');
      }
    }
    const stored = TaskLinkStore.inspect(config.tasks.linkFile);
    if (stored.kind === 'invalid' && hosted) refuse('既存のタスク関連付けファイルを読み込めないか、内容が正しくありません。ファイルは変更していません。');
    const links = new TaskLinkStore(stored.kind === 'ok' ? stored.state : emptyLinkState(), config.tasks.linkFile);
    if (stored.kind !== 'ok') links.replace(links.current);
    let client: TaskBackend;
    if (config.tasks.mode === 'in-process') {
      // The unified app: the Task service shares this process. Hosted compositions use existing data only
      // (a missing or unreadable file is never seeded or overwritten); demo and mock compositions seed it.
      const taskStore = new TaskFileStore(config.tasks.dataFile, 'タスクの保存ファイル');
      let service: TaskService;
      try {
        // The demo's extra layer: the extra tasks, and 管理役 A (u-full's task user) in both committees.
        if (fullDemo) await tryDemoExtra('タスク', () => seedTaskDemoExtras(taskStore, new Date(now)));
        service = await TaskService.open({ store: taskStore, seedIfMissing: !hosted });
      } catch (err) {
        if (err instanceof TaskAppError && err.code === 'LOAD_FAILED' && hosted) {
          refuse('タスクの保存ファイル（SMM_TASK_DATA_FILE）がありません。運用者が用意した初期データを配置してから起動してください。');
        }
        refuse('タスクの保存ファイルを読み込めないか、形式が正しくありません。ファイルは変更していません。');
      }
      const taskUsers = new Set(service.snapshotForValidation().users.map((u) => u.id));
      const unknown = discord ? [] : bridge.taskUsers().filter((u) => !taskUsers.has(u));
      if (unknown.length > 0) refuse(`タスク本人対応表に、タスクの保存ファイルにない利用者が ${unknown.length} 件あります。`);
      client = new InProcessTaskBackend(service);
    } else {
      client = new TaskServiceClient({ baseUrl: config.tasks.serviceUrl, key: config.tasks.key });
    }
    tasks = { client, bridge, links };
  }

  // Account login: the mock composition uses synthetic providers in memory; production uses the
  // operator's identity bridge and the durable, integrity-checked login store. Both use the
  // production password KDF profile (LoginService default); nothing here can select a cheaper one.
  let account: AccountRuntime | null = null;
  if (config.auth.mode === 'account' && config.account) {
    try {
      if (config.account.composition === 'mock') {
        const providers = new MockAccountProviders();
        const service = new LoginService({
          groupId: MOCK_GROUP_ID,
          organizationId: MOCK_ORGANIZATION_ID,
          acceptedLinkEvidence: ['verified_roster'],
          pepper: randomBytes(32),
          serviceLabel: '共有受信とタスク 模擬',
          audience: `http://127.0.0.1:${config.port}`,
          membership: providers.membership,
          links: providers.links,
          principals: providers.principals,
          deliver: providers.deliver,
          audit: memoryAuditSink().sink,
          stateStore: REFERENCE_STORE_ACK,
        });
        account = { service, composition: 'mock', publicOrigin: null, publicHost: null, trustedProxies: new Set(), mock: providers };
      } else {
        const a = config.account;
        let providers: Pick<LoginServiceOptions, 'membership' | 'links' | 'principals' | 'deliver'>;
        if (a.provider === 'bridge') {
          const bridge = new IdentityBridgeClient({ baseUrl: a.bridgeUrl, key: a.bridgeKey });
          providers = { membership: bridge.membership, links: bridge.links, principals: bridge.principals, deliver: bridge.deliver };
        } else {
          // Direct providers (explicit opt-in): Directory read + authoritative registry, in process.
          // The registry must agree with the existing users and the Task identity map; nothing is created.
          const taskBridge = tasks?.bridge;
          if (!taskBridge) refuse('direct 構成にはタスク本人対応表（SMM_TASK_BRIDGE_FILE）が必要です。');
          const fileOps = overrides.localFileOps ?? NODE_LOCAL_FILE_OPS;
          if (fileOps.platform === 'win32') refuse('direct 構成は Windows では起動しません（トークンとレジストリの所有者限定の権限を確認できないため）。POSIX 環境で利用してください。');
          const registry = new FileIdentityRegistry(
            a.registryFile,
            {
              principalExists: (principalId) => currentUsers().some((u) => u.id === principalId),
              taskUserFor: (principalId) => taskBridge.taskUserFor(principalId),
            },
            fileOps,
          );
          try {
            registry.current();
          } catch (err) {
            refuse(err instanceof ConfigError ? err.message : '本人紐付けレジストリを検証できませんでした。');
          }
          const token = fileAccessTokenSource(a.tokenFile, fileOps);
          try {
            // Presence, ownership, permission and format only; no Directory request at startup.
            await token();
          } catch {
            refuse('既存の Directory アクセストークンのファイル（SMM_DIRECTORY_TOKEN_FILE）を安全に読み込めないか、形式が正しくありません。');
          }
          const directory = new GoogleDirectoryReader({
            groupId: a.groupId,
            customerId: a.organizationId!,
            token,
            ...(overrides.directoryFetch ? { fetchImpl: overrides.directoryFetch } : {}),
          });
          const direct = directIdentityProviders(registry, directory);
          const deliver = a.dm.transport === 'identity-bridge' ? new IdentityBridgeClient({ baseUrl: a.dm.bridgeUrl, key: a.dm.bridgeKey }).deliver : unavailableDmDelivery;
          providers = { membership: direct.membership, links: direct.links, principals: direct.principals, deliver };
        }
        const service = new LoginService({
          groupId: a.groupId,
          ...(a.organizationId ? { organizationId: a.organizationId } : {}),
          acceptedLinkEvidence: a.linkEvidence,
          pepper: a.pepper,
          serviceLabel: a.serviceLabel,
          audience: config.auth.publicOrigin ?? undefined,
          membership: providers.membership,
          links: providers.links,
          principals: providers.principals,
          deliver: providers.deliver,
          audit: fileAuditSink(a.auditFile),
          stateStore: new FileLoginPersistence(a.storeFile, a.pepper),
        });
        account = { service, composition: 'production', publicOrigin: config.auth.publicOrigin, publicHost: config.auth.publicHost, trustedProxies: config.auth.trustedProxies, mock: null };
      }
    } catch (err) {
      if (err instanceof StartupRefusal) throw err;
      refuse(err instanceof ConfigError ? err.message : 'ログイン状態を読み込めないか、整合性を確認できません。ファイルは変更していません。');
    }
  }

  const store = new StateStore(initial, config.dataFile);
  if (!existing || extrasAdded) store.replace(store.current);
  currentUsers = () => store.current.users;

  let line: LineRuntime | undefined;
  if (config.line.mode === 'mock') {
    // The demo's extra layer: u-full's grants and more conversations, in a fresh LINE state, one kept from before and
    // the one the sample reset makes (each adds only what is not there yet).
    const lineSeed = fullDemo
      ? (at: string) => addDemoLineExtras(createLineSeedState(at, lineSeedOptions), store.current.users, at)
      : (at: string) => createLineSeedState(at, lineSeedOptions);
    const lineInitial = lineExisting ? (fullDemo ? addDemoLineExtras(lineExisting, store.current.users, now) : lineExisting) : lineSeed(now);
    const lineStore = new LineStore(lineInitial, config.line.dataFile);
    if (!lineExisting || fullDemo) lineStore.replace(lineStore.current);
    line = { store: lineStore, connector: new MockLinePushConnector(), seed: lineSeed, inboundImages: new MockInboundImages(), reads: openLineReads(path.dirname(config.line.dataFile), now) };
  }

  let rental: RentalRuntime | null = null;
  if (config.rental.mode === 'on') {
    let rentalStore: RentalStore;
    try {
      rentalStore = new RentalStore(config.rental.dataDir, { demo: config.rental.demo, driveSync: config.rental.driveSyncKey !== null });
    } catch {
      refuse('物品の保存先（SMM_RENTAL_DATA_DIR）を開けないか、試用データと本番データが同じ保存先にあります。');
    }
    if (config.rental.demo) seedRentalDemo(rentalStore);
    if (config.rental.demo && fullDemo) await tryDemoExtra('物品貸出', () => addRentalDemoExtras(rentalStore, extrasContext));
    rental = { store: rentalStore, itemOrigin: config.rental.itemOrigin, webDir: config.rental.webDir, driveSyncKey: config.rental.driveSyncKey, allMembersAdmin: config.rental.allMembersAdmin };
  }

  // 設定 › 期限と見張り › 任意の機能の設定 (2026-12-11, ops/feature-status.ts): how each optional feature's file was read,
  // then, as each is built below and in mailbox/routes.ts, whether it started. Only with the mail configuration.
  const features = config.mailbox?.features ? new FeatureStatusBoard(config.mailbox.features, now) : null;

  // 設定 › 機能の設定 (2026-12-11, ops/feature-settings.ts): the official LINE's limit and group sending, the recordings'
  // days and the senders shown to the access administrators only, as saved on the screen (feature-settings.json in the
  // mail folder), never looser than the files' values. A file that cannot be read leaves the files' values in force.
  let featureSettings: FeatureSettings | null = null;
  if (config.mailbox) {
    const m = config.mailbox;
    const ownDomains = [...new Set([...m.mailboxes.map((b) => b.address.split('@')[1]!), ...Object.keys(m.domainAliases), ...Object.values(m.domainAliases)])];
    try {
      featureSettings = new FeatureSettings(m.dataDir, {
        line: m.line?.send ? { monthlyLimit: m.line.send.monthlyLimit, allowGroups: m.line.send.allowGroups } : null,
        minutes: m.minutes ? { audioRetentionDays: m.minutes.audioRetentionDays } : null,
        restrictedSenderDomains: m.restrictedSenderDomains,
        ownDomains,
      });
    } catch {
      console.error('機能の設定（feature-settings.json）を読み込めないため、設定ファイルの値で動きます。ほかの機能は動きます。');
      featureSettings = null;
    }
  }
  // The demo's minutes (2026-12-16, its full data only, demo-extras/minutes.ts): demo-minutes/ beside the demo data file,
  // with a mock worker in this process (fixed synthetic text, nothing goes out). Not opened: the demo without minutes.
  let demoMinutes = null as DemoMinutes | null;
  if (fullDemo) {
    await tryDemoExtra('議事録', () => {
      demoMinutes = openDemoMinutes(path.join(path.dirname(config.dataFile), DEMO_MINUTES_DIR), now);
    });
  }
  // The demo's extra layer: 機能の設定 with the demo's own first values, beside the demo data. Of what is saved there, only
  // the days the recordings are kept apply (to the demo's minutes); the rest changes nothing (the official LINE is the mock).
  if (fullDemo && !featureSettings) {
    await tryDemoExtra('機能の設定', () => {
      featureSettings = demoFeatureSettings(path.dirname(config.dataFile), demoMinutes?.store ?? null);
    });
  }

  // Committee mailbox (Discord login): its own SQLite file and attachment folder, created on first start.
  let mailbox: MailboxRuntime | null = null;
  if (config.mailbox) {
    if (config.line.mode !== 'off') refuse('委員会の受信箱（SMM_MAIL_DIR）と LINE の模擬受信は同時に使えません。');
    try {
      const senders = featureSettings?.effective().restrictedSenderDomains ?? config.mailbox.restrictedSenderDomains;
      mailbox = { store: new MailboxStore(config.mailbox.dataDir, senders), config: config.mailbox, addresses: new CommitteeAddresses(config.mailbox.mailboxes, config.mailbox.domainAliases), features, settings: featureSettings };
    } catch {
      refuse('受信箱の保存先（SMM_MAIL_DIR）を開けないか、保存ファイルの形式が正しくありません。ファイルは変更していません。');
    }
    const opened = mailbox.store;
    // A sender added on the screen hides that sender's mail at once, the mail already kept included (decided when read).
    featureSettings?.onChange((effective) => opened.setSignInSenders(effective.restrictedSenderDomains));
  }

  // Decision register (2026-11-03): decisions.sqlite3 next to mail.sqlite3 in production (so the mail folder's backup
  // carries it); in the demo, next to the demo data file, starting with synthetic decisions. Off in other modes.
  // A file that cannot be opened turns the register off only (meta enabled: false), like the calendar below.
  let decisions: DecisionsStore | null = null;
  const decisionsDir = config.mailbox ? config.mailbox.dataDir : config.auth.mode === 'demo' ? path.dirname(config.dataFile) : null;
  if (decisionsDir) {
    try {
      decisions = new DecisionsStore(decisionsDir);
    } catch {
      console.error('決定事項の保存ファイル（decisions.sqlite3）を開けないか、形式が正しくないため、決定事項だけを止めました。ファイルは変更していません。ほかの機能は動きます。');
    }
    if (decisions && config.auth.mode === 'demo') seedDecisionsDemo(decisions, initial.users.find((u) => u.canManageAccess)?.id ?? initial.users[0]?.id ?? 'system', now);
    if (decisions && fullDemo) await tryDemoExtra('決定事項', () => seedDecisionsDemoExtras(decisions!, extrasContext));
  }

  // Committee calendar (2026-11-03): its own SQLite file in the mail folder (Discord login, the production backup covers it),
  // or beside the state file in the other modes (the demos and the integrated demo, with synthetic data). A file that cannot
  // be opened turns the calendar off only (503), never the rest of the app. The Discord login without the mail folder has
  // no calendar either (like the decisions): a file beside the state file would not be backed up, and would hide the
  // events once the mail folder is back.
  let calendar: CalendarRuntime | null = null;
  const calendarDir = config.mailbox ? config.mailbox.dataDir : config.auth.mode === 'discord' ? null : path.dirname(config.dataFile);
  if (calendarDir) {
    try {
      const store = new CalendarStore(calendarDir);
      if (config.auth.mode === 'demo') seedCalendarDemo(store, now);
      if (fullDemo) await tryDemoExtra('カレンダー', () => seedCalendarDemoExtras(store, extrasContext));
      calendar = { store, icalEnabled: config.calendar.ical };
    } catch {
      calendar = null;
    }
  }

  // Festival-day board (2026-11-03): dayof.sqlite3 beside the decision register (the mail folder in production, so its
  // backup carries it; the demo's data folder, with a synthetic board whose period includes today). Off in other modes.
  let dayof: DayOfStore | null = null;
  if (decisionsDir) {
    try {
      dayof = new DayOfStore(decisionsDir);
    } catch {
      if (config.mailbox) refuse('当日の連絡板の保存先（受信箱の保存先）を開けないか、保存ファイルの形式が正しくありません。ファイルは変更していません。');
    }
    if (dayof && config.auth.mode === 'demo') seedDayOfDemo(dayof, decisions, initial.users.find((u) => u.canManageAccess)?.id ?? initial.users[0]?.id ?? 'system', now);
    if (dayof && fullDemo) await tryDemoExtra('当日の連絡板', () => seedDayOfDemoExtras(dayof!, extrasContext));
  }

  // Notice board (2026-11-11): bulletin.sqlite3 beside the decision register (the mail folder in production, so its backup
  // carries it; the demo's data folder, with synthetic notices). Off in other modes. A file that cannot be opened turns
  // the board off only (meta enabled: false), like the decision register.
  let bulletin: BulletinStore | null = null;
  if (decisionsDir) {
    try {
      bulletin = new BulletinStore(decisionsDir);
    } catch {
      console.error('掲示板の保存ファイル（bulletin.sqlite3）を開けないか、形式が正しくないため、掲示板だけを止めました。ファイルは変更していません。ほかの機能は動きます。');
    }
    if (bulletin && config.auth.mode === 'demo') seedBulletinDemo(bulletin, initial.users.find((u) => u.canManageAccess)?.id ?? initial.users[0]?.id ?? 'system', now);
    if (bulletin && fullDemo) await tryDemoExtra('掲示板', () => seedBulletinDemoExtras(bulletin!, extrasContext));
  }

  // 白パスの使用報告 (2026-12-28): pass-uses.sqlite3 beside the notice board, and off by itself in the same way.
  let passUses: PassUseStore | null = null;
  if (decisionsDir) {
    try {
      passUses = new PassUseStore(decisionsDir);
    } catch {
      console.error('白パスの使用報告の保存ファイル（pass-uses.sqlite3）を開けないか、形式が正しくないため、白パスの使用報告だけを止めました。ファイルは変更していません。ほかの機能は動きます。');
    }
    if (passUses && config.auth.mode === 'demo') seedPassUsesDemo(passUses, initial.users.filter((u) => !u.disabled).map((u) => u.id), now);
  }

  // ログ tab's past chat logs (2026-12-08): imported once into archives/gchat beside the notice board (the mail folder in
  // production; not in the app's backup: the drive keeps the original, _目録/gchat). Read once here. Not there = not
  // imported yet. Logs that cannot be read turn the chat logs off only. The demo has synthetic logs in memory.
  let archives: { gchat: GchatArchive | null; access: ArchivesAccessStore } | null = null;
  if (decisionsDir) {
    let gchat: GchatArchive | null = null;
    if (config.auth.mode === 'demo') gchat = GchatArchive.fromSeed(demoArchiveSeed());
    else {
      try {
        gchat = GchatArchive.open(path.join(decisionsDir, GCHAT_ARCHIVE_DIR));
      } catch (err) {
        console.error(`過去のチャットのログ（${GCHAT_ARCHIVE_DIR}）を読めないため、ログの Google Chat だけを止めました（${err instanceof Error ? err.message : String(err)}）。ほかの機能は動きます。`);
      }
    }
    archives = { gchat, access: new ArchivesAccessStore(path.join(decisionsDir, ARCHIVES_ACCESS_FILE)) };
  }

  // 部署の割り振り (2026-12-04): assignments.sqlite3 beside the notice board (the mail folder in production, so its backup
  // carries it; the demo's data folder, empty until 「Discord のロールから取り込む」). A file that cannot be opened turns
  // this part off only.
  let assignments: AssignmentsStore | null = null;
  if (decisionsDir) {
    try {
      assignments = new AssignmentsStore(decisionsDir);
      // The demo's extra layer: a synthetic organisation of this year (before it, the demo starts empty).
      if (fullDemo) await tryDemoExtra('部署の割り振り', () => addAssignmentsDemoExtras(assignments!, extrasContext));
    } catch {
      console.error('部署の割り振りの保存ファイル（assignments.sqlite3）を開けないか、形式が正しくないため、部署の割り振りだけを止めました。ファイルは変更していません。ほかの機能は動きます。');
    }
  }

  // パスワード帳 (2026-11-23): vault.sqlite3 beside the decision register (the mail folder in production, so the app's
  // backup carries the sealed entries; the key stays in the configuration folder). On with vault.json next to the mail
  // configuration (its key file), or in the demo (synthetic entries, a fixed public demo key). Off otherwise. A file that
  // cannot be opened turns the password book off only (meta enabled: false).
  let vault: VaultRuntime | null = null;
  const vaultConfig = config.mailbox?.vault ?? null;
  if (decisionsDir && (vaultConfig || config.auth.mode === 'demo')) {
    try {
      const vaultStore = new VaultStore(decisionsDir);
      const cipher = vaultConfig ? new VaultCipher(vaultConfig.key) : demoVaultCipher();
      vault = { store: vaultStore, cipher, revealMinutes: vaultConfig?.revealMinutes ?? 10 };
      features?.started('vault');
      if (!vaultConfig) {
        const admin = initial.users.find((u) => u.canManageAccess && !u.disabled)?.id ?? initial.users[0]?.id ?? 'system';
        const others = initial.users.filter((u) => !u.canManageAccess && !u.disabled && !u.roleLabel.includes('臨時')).map((u) => u.id);
        const department = initial.users.find((u) => !u.canManageAccess && !u.disabled && !u.roleLabel.includes('・') && !u.roleLabel.includes('臨時'))?.roleLabel ?? null;
        seedVaultDemo(vaultStore, cipher, { admin, others, department }, now);
        if (fullDemo) await tryDemoExtra('パスワード帳', () => addVaultDemoExtras(vaultStore, cipher, extrasContext));
      }
    } catch {
      console.error('パスワード帳の保存ファイル（vault.sqlite3）を開けないか、形式が正しくないため、パスワード帳だけを止めました。ファイルは変更していません。ほかの機能は動きます。');
      features?.stopped('vault', 'パスワード帳の保存ファイル（vault.sqlite3）を開けないか、形式が正しくありません。ファイルは変更していません。');
      vault = null;
    }
  }

  // Push notifications (2026-12-04): push.sqlite3 beside the decision register (the mail folder in production). On with
  // push.json next to the mail configuration (the server's key) and an https public origin (the push services' contact).
  // Not in the demo: a browser's push service is out on the internet. A file that cannot be opened turns it off only.
  let push: PushService | null = null;
  const pushConfig = config.mailbox?.push ?? null;
  const pushOrigin = config.auth.mode === 'discord' && config.auth.publicOrigin.startsWith('https://') ? config.auth.publicOrigin : null;
  if (decisionsDir && pushConfig && pushOrigin) {
    try {
      push = new PushService({ store: new PushStore(decisionsDir), keys: pushConfig.keys, subject: pushOrigin });
      features?.started('push');
    } catch {
      console.error('通知の保存ファイル（push.sqlite3）を開けないか、形式が正しくないため、通知だけを止めました。ファイルは変更していません。ほかの機能は動きます。');
      features?.stopped('push', '通知の保存ファイル（push.sqlite3）を開けないか、形式が正しくありません。ファイルは変更していません。');
    }
  } else if (pushConfig && !pushOrigin) {
    features?.stopped('push', '公開アドレス（SMM_PUBLIC_ORIGIN）が https:// で始まらないため、通知を送れません。');
  }

  // Free/busy from members' Google calendars (2026-11-20): availability.sqlite3 beside the decision register (the mail
  // folder in production, so its backup carries the members' choices; the busy periods stay in memory and are never
  // written). On with availability.json next to the mail configuration (Google, as the service account), or in the
  // demo (a synthetic stand-in for Google). A file that cannot be opened turns the feature off only.
  let availability: AvailabilityOptions | null = null;
  const google = config.mailbox?.availability ?? null;
  if (decisionsDir && (google || config.auth.mode === 'demo')) {
    try {
      const availabilityStore = new AvailabilityStore(decisionsDir);
      availability = google
        ? { store: availabilityStore, source: new GoogleFreeBusy(google.key), serviceAccount: google.key.clientEmail, refreshMinutes: google.refreshMinutes, horizonDays: google.horizonDays }
        : { store: availabilityStore, source: new DemoFreeBusy(), serviceAccount: 'iyakusai-demo@demo-project.iam.gserviceaccount.com', refreshMinutes: 15, horizonDays: 42 };
      if (!google) seedAvailabilityDemo(availabilityStore, initial.users.filter((u) => !u.disabled && !u.roleLabel.includes('臨時')), now);
      if (!google && fullDemo) await tryDemoExtra('スケジュールの共有', () => addAvailabilityDemoExtras(availabilityStore, extrasContext));
      features?.started('availability');
    } catch {
      console.error('空き具合の保存ファイル（availability.sqlite3）を開けないか、形式が正しくないため、空き具合だけを止めました。ファイルは変更していません。ほかの機能は動きます。');
      features?.stopped('availability', 'スケジュールの共有の保存ファイル（availability.sqlite3）を開けないか、形式が正しくありません。ファイルは変更していません。');
      availability = null;
    }
  }

  // Contacts, organizations and payments on synthetic data next to the demo data file (2026-11-03); null if they cannot be opened.
  // SMM_DEMO_BOOKS_VERSION=2: the demo's books after the switch to the single-entry book (the screens of 版 '2').
  const demoBooks = config.auth.mode === 'demo' ? openDemoBooks(path.dirname(config.dataFile), initial.users, now, { bookVersion: process.env.SMM_DEMO_BOOKS_VERSION === '2' ? '2' : '1' }) : null;
  // The demo's extra layer: u-full's accounting permissions, contacts, organisations, invoices, the books and claims.
  if (demoBooks && fullDemo) await tryDemoExtra('会計', () => addBooksDemoExtras(demoBooks, extrasContext));
  // The demo's extra layer: 銀行の連携 with a mock bank in this process (demo-extras/bank.ts), its files in demo-bank/.
  if (demoBooks && fullDemo) await tryDemoExtra('銀行の連携', () => (demoBooks.bank = openDemoBank(path.dirname(config.dataFile), now, undefined, (anchor) => demoBankLines(demoBooks.ledger, anchor, now))));
  // The demo's sending (2026-12-16, its full data only, demo-extras/mail-send.ts): demo-mail/ beside the demo data file.
  // Nothing goes out (模擬送信): a sent mail is only recorded in the demo's 送信箱. Not opened: the demo without it.
  let demoMail = null as DemoMailSend | null;
  if (fullDemo) {
    const people = { lookup: (userId: string) => store.current.users.find((u) => u.id === userId), list: () => store.current.users.filter((u) => !u.disabled) };
    await tryDemoExtra('メールの送信', async () => {
      demoMail = await openDemoMailSend(path.join(path.dirname(config.dataFile), DEMO_MAIL_DIR), people, now);
    });
  }

  // Year rollover (2026-11-04): rollover.sqlite3 in the mail folder (Discord login; the backup covers it), or beside the
  // demo data file (the demo has no committee mailbox). The demo's rollover uses the demo books' organizations ledger
  // (the same organizations.sqlite3; buildApp passes it), and opens one of its own only when those could not be opened.
  // Off in the other modes. A file that cannot be opened turns the rollover off only.
  let rollover: { store: RolloverStore; organizations: OrganizationsStore | null } | null = null;
  const rolloverDir = config.mailbox ? config.mailbox.dataDir : config.auth.mode === 'demo' ? path.dirname(config.dataFile) : null;
  if (rolloverDir) {
    let organizations: OrganizationsStore | null = null;
    try {
      const rolloverStore = new RolloverStore(rolloverDir);
      if (!config.mailbox && !demoBooks) {
        try {
          organizations = new OrganizationsStore(rolloverDir);
          seedRolloverDemo(organizations, defaultSourceYear(jstDate(new Date(now))), now);
        } catch {
          organizations?.close();
          organizations = null;
        }
      }
      rollover = { store: rolloverStore, organizations };
    } catch {
      rollover = null;
    }
  }

  // Bot tab: the Bot host's signed assistant API, on the task API's host and key, with the same identity bridge.
  // The demo with its full data (2026-12-16) answers from a mock Bot host in this process instead (demo-extras/bot.ts:
  // synthetic answers, no AI, nothing sent anywhere). Every other mode and the basic demo are unchanged.
  const assistant: AssistantRuntime | null =
    config.assistant.mode === 'on' && tasks
      ? { client: new AssistantServiceClient({ baseUrl: config.assistant.serviceUrl, key: config.assistant.key }), bridge: tasks.bridge }
      : fullDemo && tasks
        ? demoAssistantRuntime({ now, bridge: tasks.bridge, people: () => store.current.users })
        : null;

  // The server's state (2026-11-21, 設定 › サーバーの状態): the disks of the data folders and of the backups
  // (ops/backup.ts writes to BACKUP_OUT_DIR or /backups); a path that does not exist here is left out.
  const dataDirs = [path.dirname(config.dataFile), config.mailbox?.dataDir, config.rental.mode === 'on' ? config.rental.dataDir : undefined].filter((p): p is string => !!p);
  const systemStatus = new SystemStatus({
    disks: [
      { label: 'データ', paths: dataDirs },
      { label: 'バックアップ', paths: [process.env.BACKUP_OUT_DIR ?? '/backups'] },
    ],
  });

  // 設定 › 期限と見張り (2026-12-11): its files beside the notice board (the mail folder in production, so the app's
  // backup carries them). The certificates watched are those of the Bot host's routes the app reaches over https.
  const tlsTargets: TlsTarget[] = [];
  if (discord) tlsTargets.push({ label: 'ログインの確認', url: discord.config.memberUrl }, { label: 'ログインの確認', url: discord.config.registrationDmUrl });
  if (config.tasks.mode === 'on') tlsTargets.push({ label: 'タスクと Bot タブ', url: config.tasks.serviceUrl });
  if (config.mailbox?.line) tlsTargets.push({ label: '公式LINE の受け口', url: config.mailbox.line.receiver.url });
  const publicOrigin = config.auth.mode === 'discord' && config.auth.publicOrigin.startsWith('https://') ? config.auth.publicOrigin : null;
  // The website editor is built below from site-editor.json (nothing there can fail to open).
  if (config.mailbox?.siteEditor) features?.started('siteEditor');
  // Google Tag Manager is the file /tag-manager.js and the policy, both made from tag-manager.json (nothing can fail to open).
  if (config.mailbox?.tagManager) features?.started('tagManager');
  // ログ › Webサイトの閲覧数 (2026-12-25): on with site-stats.json next to the mail configuration (Google Analytics, as the
  // service account), or in the demo (synthetic figures). Google is first asked when someone opens the screen.
  const siteStatsConfig = config.mailbox?.siteStats ?? null;
  let siteStats: SiteStatsService | null = null;
  if (siteStatsConfig) {
    siteStats = new SiteStatsService({ site: siteStatsConfig.siteHost, source: new GoogleSiteStats(siteStatsConfig) });
    features?.started('siteStats');
  } else if (config.auth.mode === 'demo') siteStats = new SiteStatsService({ site: DEMO_SITE, source: new DemoSiteStats() });
  // AI assistants (MCP, 2026-12-18): on with mcp.json next to the mail configuration (mcp/config.ts). The issuer and the
  // endpoint are made from the public origin; the connections are kept beside the account file.
  let mcp: McpRuntime | null = null;
  if (config.mailbox?.mcp && config.auth.mode === 'discord' && config.discord) {
    mcp = createMcpRuntime({ accountsFile: config.discord.stateFile, origin: config.auth.publicOrigin, config: config.mailbox.mcp });
    // A record of connections that cannot be read is said in the log and set aside at the first new connection; the
    // feature itself runs (members connect their assistants again).
    features?.started('mcp');
  }
  const watch = new WatchService({
    dir: decisionsDir,
    features,
    featureSettings,
    tlsTargets,
    backupDir: process.env.BACKUP_OUT_DIR ?? '/backups',
    link: publicOrigin ? `${publicOrigin}/#/settings/watch` : null,
    updateLink: publicOrigin ? `${publicOrigin}/#/settings/update` : null,
    claudeTokenLink: publicOrigin ? `${publicOrigin}/#/settings/claude` : null,
  });
  // The demo's extra layer: a few synthetic outside deadlines (domain, certificates, contracts) in the watch's own store.
  if (fullDemo) await tryDemoExtra('期限と見張り', () => addWatchDemoExtras(watch.deadlines, extrasContext));
  // 設定 › システムの更新 (2026-12-11): the folder the host's updater prepares (~/app/state/updates/ on the host, under
  // the /data mount, so the compose file does not change). Never created here: without it the screen says so.
  // ログ › システムの更新 (2026-12-12): the record of changes the host's tool places (update-log.json) and the button's runs
  // the app records (update-runs.json), beside the notice board (the mail folder in production, so the backup keeps
  // them). The demo shows a synthetic record. A request written keeps the changes it brings for its run.
  let updateLog: UpdateLogService | null = null;
  const appUpdate = discord
    ? new AppUpdateService({
        dir: process.env.SMM_APP_UPDATE_DIR || DEFAULT_APP_UPDATE_DIR,
        onRequested: (request) => updateLog?.rememberRequest(request),
        onStatus: (status) => updateLog?.observe(status),
      })
    : null;
  if (decisionsDir) {
    updateLog = new UpdateLogService({
      dir: decisionsDir,
      seed: config.auth.mode === 'demo' ? demoUpdateLogSeed() : null,
      status: appUpdate ? () => appUpdate.status() : null,
    });
  }
  // 事務 › News (2026-12-28): in the notice board's file, about the changes of ログ › システムの更新. The Bot writes it; the
  // demo, without a Bot, starts with a few items and gives none of its synthetic changes out to write about.
  let news: NewsService | null = null;
  if (bulletin && updateLog) {
    const log = updateLog;
    try {
      const store = new NewsStore(bulletin.db, config.auth.mode === 'demo' ? { now: new Date(Date.parse(now) - 30 * 86_400_000).toISOString(), since: now } : { now });
      if (config.auth.mode === 'demo') seedNewsDemo(store, now);
      news = new NewsService(store, { items: () => log.view().items, aliasOf: (id) => log.aliasOf(id) }, () => new Date().toISOString());
    } catch {
      console.error('掲示板の News の保存先を用意できないため、News だけを止めました。掲示板のお知らせは使えます。');
    }
  }
  // お知らせの候補 (2026-12-28): in the notice board's file. The Bot finds them when a member asks; the demo, without a Bot,
  // starts with a few.
  let boardCandidates: BoardCandidates | null = null;
  if (bulletin) {
    try {
      boardCandidates = new BoardCandidates(bulletin, () => new Date().toISOString());
      if (config.auth.mode === 'demo') seedCandidatesDemo(boardCandidates, initial.users.find((u) => u.canManageAccess)?.id ?? initial.users[0]?.id ?? 'system', now);
    } catch {
      console.error('お知らせの候補の保存先を用意できないため、候補だけを止めました。掲示板のお知らせは使えます。');
    }
  }
  // 設定 › Bot の AI（Claude）(2026-12-11): the folder the host's claude-token tool prepares (~/app/state/claude-token/,
  // under the /data mount). Never created here: without its host.json the part is not shown and nothing is written.
  const claudeToken = discord ? new ClaudeTokenService({ dir: process.env.SMM_CLAUDE_TOKEN_DIR || DEFAULT_CLAUDE_TOKEN_DIR }) : null;

  const app = await buildApp({
    store,
    // The demo's full data: the reset keeps its extra layer, and the Webサイト tab answers with synthetic roles.
    ...(fullDemo ? { reseed: createFullDemoSeedState, demoSite: true } : {}),
    staticDir: config.staticDir,
    gatchanDir: config.gatchanDir,
    envelopeDir: config.envelopeDir,
    printFormsDir: config.printFormsDir,
    listenPort: config.port,
    auth: config.auth,
    tasks,
    assistant,
    rental,
    mailbox,
    calendar,
    availability,
    systemStatus,
    watch,
    featureSettings,
    appUpdate,
    updateLog,
    siteStats,
    claudeToken,
    botDatasourceKey: config.botDatasourceKey,
    decisions,
    demoBooks,
    demoMail,
    demoMinutes,
    dayof,
    bulletin,
    passUses,
    news,
    boardCandidates,
    archives,
    assignments,
    vault,
    push,
    // The website editor (2026-11-23): on with site-editor.json next to the mail configuration (site-editor/config.ts).
    // Who may write and publish, as the access administrators chose: site-editor-access.json in the mail folder.
    siteEditor: config.mailbox?.siteEditor ? { config: config.mailbox.siteEditor, access: new SiteEditorAccessStore(path.join(config.mailbox.dataDir, SITE_EDITOR_ACCESS_FILE)) } : null,
    rollover,
    // Google Tag Manager (2026-12-11): on with tag-manager.json next to the mail configuration (tag-manager/config.ts).
    tagManager: config.mailbox?.tagManager ?? null,
    mcp,
    // SMM_DEMO_LIVE_VIEW=on: 設定 › みんなの画面 in the demo too (its browser tests; docs/live-view.md).
    demoLiveView: process.env.SMM_DEMO_LIVE_VIEW === 'on',
    ...(discord ? { discord } : {}),
    ...(account ? { account } : {}),
    ...(line ? { line } : {}),
  });
  if (decisions) {
    const opened = decisions;
    app.addHook('onClose', async () => opened.close());
  }
  if (bulletin) {
    const opened = bulletin;
    app.addHook('onClose', async () => opened.close());
  }
  if (passUses) {
    const opened = passUses;
    app.addHook('onClose', async () => opened.close());
  }
  if (assignments) {
    const opened = assignments;
    app.addHook('onClose', async () => opened.close());
  }
  if (demoMail) {
    const opened = demoMail;
    app.addHook('onClose', async () => opened.close());
  }
  if (demoMinutes) {
    const opened = demoMinutes;
    app.addHook('onClose', async () => opened.close());
  }
  if (push) {
    const opened = push.store;
    app.addHook('onClose', async () => opened.close());
  }
  if (vault) {
    const opened = vault.store;
    app.addHook('onClose', async () => opened.close());
  }
  if (availability) {
    const opened = availability.store;
    app.addHook('onClose', async () => opened.close());
  }
  if (line?.reads) {
    const opened = line.reads;
    app.addHook('onClose', async () => opened.close());
  }
  if (dayof) {
    const board = dayof;
    app.addHook('onClose', async () => board.close());
  }
  if (rollover) {
    const opened = rollover;
    app.addHook('onClose', async () => {
      opened.store.close();
      opened.organizations?.close();
    });
  }
  // The rental's SQLite file too (2026-12-16): the demo's full data opens the rental by default, and a file left open
  // keeps Windows from removing the demo's folder after app.close().
  if (rental) {
    const opened = rental.store;
    app.addHook('onClose', async () => opened.close());
  }
  // mail.sqlite3 too (2026-12-18, #316): closing the last connection copies its -wal back and removes it; left open,
  // every stop left the -wal behind. The routes' own onClose stops run after this one and do not use this file; the
  // scheduled sends, which do, stop before it (preClose, mailbox/routes.ts).
  if (mailbox) {
    const opened = mailbox.store;
    app.addHook('onClose', async () => opened.close());
  }
  return { app, account, hosted };
}
