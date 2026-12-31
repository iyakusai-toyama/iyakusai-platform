import { constants, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { launchUrlProblem, siteUrlProblem, OIDC_CLAIM_NAME, OIDC_CLIENT_ID, OIDC_LIMITS, OIDC_RESERVED_CLAIMS, OIDC_ROLE_VALUE, redirectUriProblem, SITE_ROLES, type SiteRole } from '../../shared/oidc.js';
import { writeFileDurable } from '../durable-file.js';

// What the provider keeps beside the account file (2026-12-12), each saved on a settings screen and copied by the app's
// backup: the registered clients (`oidc-clients.json`, masters) and the website's roles (`site-roles.json`, access
// administrators). Never inside accounts.json (an older version would refuse an unknown shape there). Read once at the
// start and replaced in memory by each save. A file that cannot be read is not used at all — no client, no role — and
// the screen says why; saving again replaces it, keeping the unreadable file under another name.

export const OIDC_CLIENTS_FILE = 'oidc-clients.json';
export const SITE_ROLES_FILE = 'site-roles.json';
/** Changes of the clients kept in the file (those of the roles are all kept). */
/** Changes kept in the record (2026-12-31; 100 before): years of them. */
const HISTORY = 1000;

export class StateConflict extends Error {
  constructor() {
    super('conflict');
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** One JSON document with a version: the last save wins only from the version it was read at. */
class VersionedFile<T extends { version: number }> {
  private state: T;
  readonly unreadable: string | null;

  constructor(
    private readonly file: string | null,
    empty: () => T,
    parse: (raw: unknown) => T | string,
  ) {
    let unreadable: string | null = null;
    let state = empty();
    if (file && existsSync(file)) {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        raw = undefined;
      }
      const parsed = raw === undefined ? 'JSON として読めません。' : parse(raw);
      if (typeof parsed === 'string') {
        unreadable = parsed;
        console.error(`${file.split(/[\\/]/).pop()} を読めないため、使いません（${parsed}）。`);
      } else state = parsed;
    }
    this.state = state;
    this.unreadable = unreadable;
  }

  current(): T {
    return structuredClone(this.state);
  }

  save(expectedVersion: number, change: (draft: T) => void): T {
    if (expectedVersion !== this.state.version) throw new StateConflict();
    const draft = structuredClone(this.state);
    change(draft);
    draft.version = this.state.version + 1;
    if (this.file) {
      // An unreadable file is kept beside, once, before it is replaced.
      if (this.unreadable && existsSync(this.file)) {
        try {
          copyFileSync(this.file, `${this.file}.unreadable-${Date.now()}`, constants.COPYFILE_EXCL);
        } catch {
          // kept already
        }
      }
      writeFileDurable(this.file, `${JSON.stringify(draft, null, 2)}\n`);
    }
    this.state = draft;
    return this.current();
  }
}

// ---- Clients

export interface StoredClient {
  id: string;
  name: string;
  redirectUris: string[];
  roles: 'site' | 'none';
  roleClaim: string;
  roleValues: Record<SiteRole, string>;
  enabled: boolean;
  /** No consent page when everything holds (2026-12-13; provider.ts). Only with roles 'site'; absent in older files: false. */
  skipConsent: boolean;
  /** The app's 開く button (2026-12-13): https, for the members with a role. Only with roles 'site'; absent: null. */
  launchUrl: string | null;
  /** The site's public address for the Webサイト tab's ［サイトを見る］ (2026-12-16). Only with roles 'site'; absent: null. */
  siteUrl: string | null;
  updatedAt: string;
  /** Discord user ID of the master who saved. */
  updatedBy: string;
}

export interface ClientsState {
  version: number;
  clients: StoredClient[];
  history: { at: string; actor: string; clientId: string; action: 'saved' | 'deleted' }[];
}

/** A client as it is saved: `siteUrl` may be left out (2026-12-16; callers from before it, and older files): none. */
export type ClientInput = Omit<StoredClient, 'updatedAt' | 'updatedBy' | 'siteUrl'> & { siteUrl?: string | null };

/** Why `c` cannot be a client, or null (said to the master as it is). */
export function clientProblem(c: ClientInput): string | null {
  if (!OIDC_CLIENT_ID.test(c.id)) return 'クライアントの ID は、英小文字・数字・- の 1〜40 文字にしてください（先頭と末尾は英数字）。';
  const name = c.name.trim();
  // eslint-disable-next-line no-control-regex
  if (!name || name.length > OIDC_LIMITS.name || name !== c.name || /[\u0000-\u001f\u007f]/.test(name)) return `表示名は 1〜${OIDC_LIMITS.name} 文字で入れてください。`;
  if (c.redirectUris.length < 1 || c.redirectUris.length > OIDC_LIMITS.redirectUris) return `戻り先の URL は 1〜${OIDC_LIMITS.redirectUris} 個にしてください。`;
  if (new Set(c.redirectUris).size !== c.redirectUris.length) return '同じ戻り先の URL が 2 回あります。';
  for (const uri of c.redirectUris) {
    const problem = redirectUriProblem(uri);
    if (problem) return problem;
  }
  if (c.roles !== 'site' && c.roles !== 'none') return '役割の出し方が正しくありません。';
  if (!OIDC_CLAIM_NAME.test(c.roleClaim) || OIDC_RESERVED_CLAIMS.includes(c.roleClaim)) return '役割の主張の名前は、英小文字で始まる英小文字・数字・_ の 32 文字までにしてください（sub・name などの決まった名前は使えません）。';
  const values = SITE_ROLES.map((r) => c.roleValues[r]);
  if (values.some((v) => typeof v !== 'string' || !OIDC_ROLE_VALUE.test(v))) return '役割の値は、英数字と _ . : - の 40 文字までにしてください。';
  if (new Set(values).size !== values.length) return '役割の値は 3 つとも別の値にしてください。';
  if (typeof c.skipConsent !== 'boolean') return '同意の画面の設定が正しくありません。';
  // Both rest on the website's role: a client without roles has no one to open it for, and "a role" is one of the
  // conditions for leaving the consent page out.
  if (c.skipConsent && c.roles !== 'site') return '同意の画面を出さない設定は、役割を使うクライアント（Web サイトの役割）だけにできます。';
  if (c.launchUrl !== null) {
    const problem = typeof c.launchUrl === 'string' ? launchUrlProblem(c.launchUrl) : '開く URL が正しくありません。';
    if (problem) return problem;
    if (c.roles !== 'site') return '開く URL は、役割を使うクライアント（Web サイトの役割）だけに入れられます（ボタンは役割を持つ委員に出すため）。';
  }
  if (c.siteUrl !== undefined && c.siteUrl !== null) {
    const problem = typeof c.siteUrl === 'string' ? siteUrlProblem(c.siteUrl) : 'サイトのアドレスが正しくありません。';
    if (problem) return problem;
    if (c.roles !== 'site') return 'サイトのアドレスは、役割を使うクライアント（Web サイトの役割）だけに入れられます（ボタンは役割を持つ委員に出すため）。';
  }
  return null;
}

function parseClients(raw: unknown): ClientsState | string {
  if (!isObject(raw) || !Number.isInteger(raw.version) || (raw.version as number) < 0 || !Array.isArray(raw.clients)) return '中身の形が正しくありません。';
  const clients: StoredClient[] = [];
  for (const c of raw.clients as unknown[]) {
    if (!isObject(c) || !isObject(c.roleValues) || !Array.isArray(c.redirectUris)) return 'クライアントの形が正しくありません。';
    const client = {
      id: String(c.id),
      name: String(c.name),
      redirectUris: (c.redirectUris as unknown[]).map(String),
      roles: c.roles as 'site' | 'none',
      roleClaim: String(c.roleClaim),
      roleValues: { admin: String(c.roleValues.admin), editor: String(c.roleValues.editor), writer: String(c.roleValues.writer) },
      enabled: c.enabled === true,
      // Absent in a file saved before 2026-12-13: the consent page as before, no button.
      skipConsent: c.skipConsent === true,
      launchUrl: typeof c.launchUrl === 'string' ? c.launchUrl : null,
      // Absent in a file saved before 2026-12-16: no ［サイトを見る］.
      siteUrl: typeof c.siteUrl === 'string' ? c.siteUrl : null,
      updatedAt: String(c.updatedAt ?? ''),
      updatedBy: String(c.updatedBy ?? ''),
    };
    const problem = clientProblem(client);
    if (problem) return `クライアント ${client.id.slice(0, 40)}：${problem}`;
    if (clients.some((x) => x.id === client.id)) return `クライアント ${client.id} が 2 つあります。`;
    clients.push(client);
  }
  if (clients.length > OIDC_LIMITS.clients) return 'クライアントが多すぎます。';
  const history = Array.isArray(raw.history)
    ? (raw.history as unknown[]).filter(isObject).map((h) => ({ at: String(h.at), actor: String(h.actor), clientId: String(h.clientId), action: h.action === 'deleted' ? ('deleted' as const) : ('saved' as const) }))
    : [];
  return { version: raw.version as number, clients, history: history.slice(-HISTORY) };
}

export class ClientRegistry {
  private readonly store: VersionedFile<ClientsState>;

  constructor(file: string | null) {
    this.store = new VersionedFile(file, () => ({ version: 0, clients: [], history: [] }), parseClients);
  }

  static besideAccounts(stateFile: string): ClientRegistry {
    return new ClientRegistry(join(dirname(stateFile), OIDC_CLIENTS_FILE));
  }

  get unreadable(): string | null {
    return this.store.unreadable;
  }

  current(): ClientsState {
    return this.store.current();
  }

  /** An enabled client by its ID, or null. Nothing while the file cannot be read. */
  enabled(id: string): StoredClient | null {
    return this.store.current().clients.find((c) => c.id === id && c.enabled) ?? null;
  }

  /** Adds or replaces a client; throws StateConflict on an old version, Error with the reason on a bad client. */
  save(input: ClientInput, actor: string, at: string, expectedVersion: number): ClientsState {
    const problem = clientProblem(input);
    if (problem) throw new ClientInputError(problem);
    const client = { ...input, siteUrl: input.siteUrl ?? null };
    return this.store.save(expectedVersion, (s) => {
      const rest = s.clients.filter((c) => c.id !== client.id);
      if (rest.length >= OIDC_LIMITS.clients) throw new ClientInputError(`クライアントは ${OIDC_LIMITS.clients} 個までです。`);
      s.clients = [...rest, { ...client, updatedAt: at, updatedBy: actor }].sort((x, y) => x.id.localeCompare(y.id));
      s.history = [...s.history, { at, actor, clientId: client.id, action: 'saved' as const }].slice(-HISTORY);
    });
  }

  remove(id: string, actor: string, at: string, expectedVersion: number): ClientsState {
    return this.store.save(expectedVersion, (s) => {
      if (!s.clients.some((c) => c.id === id)) throw new ClientInputError('そのクライアントはありません。');
      s.clients = s.clients.filter((c) => c.id !== id);
      s.history = [...s.history, { at, actor, clientId: id, action: 'deleted' as const }].slice(-HISTORY);
    });
  }
}

export class ClientInputError extends Error {}

// ---- The website's roles

export interface SiteRolesState {
  version: number;
  /** Discord user ID -> role. */
  roles: Record<string, SiteRole>;
  history: { at: string; actor: string; target: string; before: SiteRole | null; after: SiteRole | null }[];
}

const SNOWFLAKE = /^\d{17,20}$/;
const isRole = (v: unknown): v is SiteRole => (SITE_ROLES as readonly unknown[]).includes(v);

function parseRoles(raw: unknown): SiteRolesState | string {
  if (!isObject(raw) || !Number.isInteger(raw.version) || (raw.version as number) < 0 || !isObject(raw.roles)) return '中身の形が正しくありません。';
  const roles: Record<string, SiteRole> = {};
  for (const [uid, role] of Object.entries(raw.roles)) {
    if (!SNOWFLAKE.test(uid) || !isRole(role)) return '役割の形が正しくありません。';
    roles[uid] = role;
  }
  const role = (v: unknown) => (isRole(v) ? v : null);
  const history = Array.isArray(raw.history)
    ? (raw.history as unknown[]).filter(isObject).map((h) => ({ at: String(h.at), actor: String(h.actor), target: String(h.target), before: role(h.before), after: role(h.after) }))
    : [];
  return { version: raw.version as number, roles, history };
}

export class SiteRoleTable {
  private readonly store: VersionedFile<SiteRolesState>;

  constructor(file: string | null) {
    this.store = new VersionedFile(file, () => ({ version: 0, roles: {}, history: [] }), parseRoles);
  }

  static besideAccounts(stateFile: string): SiteRoleTable {
    return new SiteRoleTable(join(dirname(stateFile), SITE_ROLES_FILE));
  }

  get unreadable(): string | null {
    return this.store.unreadable;
  }

  current(): SiteRolesState {
    return this.store.current();
  }

  roleOf(discordUserId: string): SiteRole | null {
    return this.store.current().roles[discordUserId] ?? null;
  }

  set(target: string, role: SiteRole | null, actor: string, at: string, expectedVersion: number): SiteRolesState {
    return this.store.save(expectedVersion, (s) => {
      const before = s.roles[target] ?? null;
      if (before === role) return;
      if (role) s.roles[target] = role;
      else delete s.roles[target];
      s.history = [...s.history, { at, actor, target, before, after: role }];
    });
  }
}
