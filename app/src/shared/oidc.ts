// The app as a sign-in provider for other sites (OpenID Connect, 2026-12-12): shapes and rules shared by the server and
// the settings screens. The provider answers registered clients only; the roles it can give are the website's (WebGenEngine).

/** The website's roles (WebGenEngine): 管理者・編集者（公開できる）・書き手（公開を依頼する）. */
export const SITE_ROLES = ['admin', 'editor', 'writer'] as const;
export type SiteRole = (typeof SITE_ROLES)[number];
export const SITE_ROLE_LABELS: Record<SiteRole, string> = { admin: '管理者', editor: '編集者', writer: '書き手' };

// How long ago the password and the second factor may have been typed for a sign-in elsewhere: within this sign-in's
// session (委員長 2026-12-17「基盤システムの期間にそろえて」; 2026-12-12 to 12-17 it was 60 minutes). A client's
// max_age, when shorter, still narrows it; prompt=login and max_age=0 still mean typed there and then. The length is the
// account configuration's sessionDays (the provider's sessionSeconds).

export const OIDC_CLIENT_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const OIDC_CLAIM_NAME = /^[a-z][a-z0-9_]{0,31}$/;
export const OIDC_ROLE_VALUE = /^[A-Za-z0-9_.:-]{1,40}$/;
/** Claims the provider writes itself: a client's role claim may not take one of these names. */
export const OIDC_RESERVED_CLAIMS = ['iss', 'sub', 'aud', 'exp', 'iat', 'nbf', 'jti', 'auth_time', 'nonce', 'amr', 'acr', 'azp', 'name', 'at_hash', 'c_hash', 'sid', 'scope'];
export const OIDC_LIMITS = { clients: 20, redirectUris: 5, redirectUriLength: 512, name: 40, launchUrlLength: 512 } as const;

/** A registered client (no secret: the secret is a file in the machine's secrets, never in the app's state). */
export interface OidcClientView {
  id: string;
  name: string;
  redirectUris: string[];
  /** 'site': the website's roles go in the ID token and a member without one is refused; 'none': no roles. */
  roles: 'site' | 'none';
  roleClaim: string;
  roleValues: Record<SiteRole, string>;
  enabled: boolean;
  /**
   * The committee's own site (2026-12-13): no consent page when everything holds — this browser signed in here, the
   * password and the second factor within the window, a role, the client asked for no prompt. Else the page, as before.
   * Only with roles 'site'.
   */
  skipConsent: boolean;
  /** The address the app's 開く button opens in a tab of its own (https), for the members with a role; or null. */
  launchUrl: string | null;
  /** The site's public address (https) for the Webサイト tab's ［サイトを見る］ (2026-12-16); or null. */
  siteUrl: string | null;
  updatedAt: string;
  updatedByName: string | null;
  /** The secret file of this client is in place (`clients/<id>.secret`). */
  secretReady: boolean;
}

/** GET /api/oidc/clients (masters). */
export interface OidcClientsResponse {
  version: number;
  /** The provider is on (its keys are configured): the issuer and its discovery document's address; else null. */
  issuer: string | null;
  discovery: string | null;
  clients: OidcClientView[];
}

/** PUT /api/oidc/clients/:id */
export interface OidcClientInput {
  name: string;
  redirectUris: string[];
  roles: 'site' | 'none';
  roleClaim: string;
  roleValues: Record<SiteRole, string>;
  enabled: boolean;
  skipConsent: boolean;
  launchUrl: string | null;
  siteUrl: string | null;
  expectedVersion: number;
}

/** A site this member may open from the app (the Webサイト tab): a client with a launch URL and a role for them. */
export interface OidcLauncher {
  id: string;
  name: string;
  url: string;
  /** The site's public address for the tab's ［サイトを見る］ (2026-12-16), or null when the client has none. */
  siteUrl: string | null;
}

/**
 * GET /api/oidc/launchers: the sites this member may open, and what the Webサイト tab (2026-12-16) says about this
 * member — so a member learns before pressing ［開く］ why a site would refuse the sign-in (provider.ts `refusalOf`).
 */
export interface OidcLaunchersResponse {
  launchers: OidcLauncher[];
  /** This member's website role; null without one, and for temporary staff (who never sign in elsewhere). */
  role: SiteRole | null;
  /** The account has a second factor. Without one, every site refuses the sign-in (mfa_not_enrolled). */
  mfaEnrolled: boolean;
  /** An access administrator: gives and takes the website's roles (設定 › 権限 › Webサイト). */
  manageRoles: boolean;
  /** A master administrator: registers the sites to sign in to (設定 › ほかのサイトのログイン). */
  registerSites: boolean;
}

/** GET /api/oidc/site-roles (access administrators). */
export interface SiteRolesResponse {
  version: number;
  canEdit: boolean;
  people: { account: string; name: string; studentId: string | null; departments: string[]; role: SiteRole | null; self: boolean }[];
  history: { at: string; actorName: string; targetName: string; before: SiteRole | null; after: SiteRole | null }[];
}

/** Why a sign-in elsewhere is refused here, said to the person before they go back. */
export type OidcRefusal = 'temporary_staff' | 'no_role' | 'mfa_not_enrolled';

/** GET /api/oidc/request/:id: what the consent page shows and asks. */
export interface OidcRequestView {
  clientName: string;
  /** The host the browser goes back to (the registered redirect URI's). */
  returnHost: string;
  role: SiteRole | null;
  refused: OidcRefusal | null;
  needsPassword: boolean;
  needsMfa: boolean;
  /** The window the password and the second factor must be within (minutes); 0 means typed here, now. */
  windowMinutes: number;
  /** The window is this sign-in's session (the client asked for no shorter max_age): the page says so, not minutes. */
  sessionWindow: boolean;
  expiresInSeconds: number;
}

/** Where the consent page sends the browser next. */
export interface OidcRedirect {
  redirect: string;
}

/**
 * The address a client's 開く button opens: an absolute https URL in its canonical form. A fragment is allowed (a site's
 * own page may read it to start its sign-in); a user name or password is not.
 */
export function launchUrlProblem(value: string): string | null {
  if (value.length > OIDC_LIMITS.launchUrlLength) return `開く URL は ${OIDC_LIMITS.launchUrlLength} 文字までです。`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return '開く URL は、https:// で始まる URL で書いてください。';
  }
  if (url.protocol !== 'https:') return '開く URL は https:// の URL にしてください。';
  if (url.username || url.password) return '開く URL に利用者名やパスワードは入れられません。';
  if (url.href !== value) return `開く URL は正しい形の URL で書いてください（例：${url.href}）。`;
  return null;
}

/**
 * A client's public site address (2026-12-16, the Webサイト tab's ［サイトを見る］): an absolute https URL in its canonical
 * form, without a user name, password or fragment.
 */
export function siteUrlProblem(value: string): string | null {
  if (value.length > OIDC_LIMITS.launchUrlLength) return `サイトのアドレスは ${OIDC_LIMITS.launchUrlLength} 文字までです。`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'サイトのアドレスは、https:// で始まる URL で書いてください。';
  }
  if (url.protocol !== 'https:') return 'サイトのアドレスは https:// の URL にしてください。';
  if (url.username || url.password) return 'サイトのアドレスに利用者名やパスワードは入れられません。';
  if (url.hash || value.includes('#')) return 'サイトのアドレスに # 以降は入れられません。';
  if (url.href !== value) return `サイトのアドレスは正しい形の URL で書いてください（例：${url.href}）。`;
  return null;
}

/** A redirect URI a client may register: an absolute https address in its canonical form (http for loopback only). */
export function redirectUriProblem(value: string): string | null {
  if (value.length > OIDC_LIMITS.redirectUriLength) return `戻り先の URL は ${OIDC_LIMITS.redirectUriLength} 文字までです。`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return '戻り先は、https:// で始まる URL で書いてください。';
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return '戻り先は https:// の URL にしてください（http はこの PC の中の試験だけ）。';
  if (url.username || url.password) return '戻り先の URL に利用者名やパスワードは入れられません。';
  if (url.hash || value.includes('#')) return '戻り先の URL に # 以降は入れられません。';
  if (url.href !== value) return `戻り先は正しい形の URL で書いてください（例：${url.href}）。`;
  return null;
}
