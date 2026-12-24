// The second factor of the Discord login (2026-12-12): passkeys first, an authenticator app (6 digits) as well, and a
// code sent to the login e-mail when neither can be used (2026-12-17; it replaced the backup codes, of which those given
// out before still work until used). Shapes shared by the server and the page.

/**
 * 'email': a code sent to the login e-mail (2026-12-17), offered only to an account with a passkey or an authenticator
 * app, a login e-mail and login by e-mail on, and never on a session that began with an e-mail code. 'backup': a backup
 * code given out before 2026-12-17 (no new ones are made).
 */
export type MfaFactorKind = 'passkey' | 'totp' | 'email' | 'backup';

/** A browser where the second factor was passed is not asked again for this many days (委員長 2026-12-12). */
export const MFA_REMEMBER_DAYS = 30;

/** The page's argument to navigator.credentials.get() (binary fields base64url). */
export interface PasskeyRequestOptions {
  challenge: string;
  rpId: string;
  allowCredentials: { id: string; type: 'public-key'; transports?: string[] }[];
  /** 'required': the passkey stands in for the password (2026-12-25), so the device must check the person (face, PIN …). */
  userVerification: 'preferred' | 'required';
  timeout: number;
}

/** The page's argument to navigator.credentials.create() (binary fields base64url). */
export interface PasskeyCreationOptions {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: 'public-key'; alg: number }[];
  excludeCredentials: { id: string; type: 'public-key'; transports?: string[] }[];
  authenticatorSelection: { residentKey: 'preferred'; userVerification: 'preferred' };
  attestation: 'none';
  timeout: number;
}

/** What navigator.credentials.get() gave, as the page sends it (binary fields base64url). */
export interface PasskeyAssertionJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle: string | null };
}

/** What navigator.credentials.create() gave, as the page sends it (binary fields base64url). */
export interface PasskeyRegistrationJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; attestationObject: string; transports: string[] };
}

/** One second factor as the page sends it. */
export type SecondFactorInput = { method: 'totp'; code: string } | { method: 'email'; code: string } | { method: 'backup'; code: string } | { method: 'passkey'; credential: PasskeyAssertionJSON };

/** POST /api/auth/mfa/login/email, /verify/email and /setup/email: the code went to the login e-mail (2026-12-17). */
export interface MfaEmailCodeSent {
  ok: true;
  /** The address, partly hidden (as the first setup shows it). */
  emailHint: string;
  /** The code works this long (and only for the step it was sent for). */
  expiresInSeconds: number;
}

/** POST /api/auth/login (and /api/auth/register) when the account asks for its second factor: no session yet. */
export interface MfaLoginRequired {
  ok: true;
  mfa: { challengeId: string; expiresInSeconds: number; methods: MfaFactorKind[]; passkey: PasskeyRequestOptions | null };
}

/** GET /api/auth/mfa: the member's own second factor. */
export interface MfaStatusResponse {
  enrolled: boolean;
  totp: { createdAt: string } | null;
  passkeys: { id: string; label: string; createdAt: string; lastUsedAt: string | null; synced: boolean }[];
  /** Backup codes given out before 2026-12-17 and not used yet (no new ones are made). */
  backupCodesLeft: number;
  backupCodesAt: string | null;
  enrolledAt: string | null;
  rememberedDevices: number;
  thisDeviceRemembered: boolean;
  /** The first factor can be set: login by e-mail is on and the account has a login e-mail. */
  canEnroll: boolean;
  loginEmail: string | null;
  rememberDays: number;
  /**
   * A code to the login e-mail can pass the second factor on this session (2026-12-17): enrolled, a login e-mail, login
   * by e-mail on, and the session did not begin with an e-mail code. Absent from older servers.
   */
  emailFactor?: boolean;
}

/** The ways this session can pass the second factor again, the passkey first (SecondFactorForm's `methods`). */
export const factorKinds = (mfa: MfaStatusResponse): MfaFactorKind[] => [
  ...(mfa.passkeys.length ? ['passkey' as const] : []),
  ...(mfa.totp ? ['totp' as const] : []),
  ...(mfa.emailFactor ? ['email' as const] : []),
  ...(mfa.backupCodesLeft ? ['backup' as const] : []),
];

/** POST /api/auth/mfa/setup: the proof asked before the second factor can be changed. */
export interface MfaSetupResponse {
  setupId: string;
  /** 'email': a code went to the login e-mail (the first factor); 'mfa': pass the current factor. */
  proof: 'email' | 'mfa';
  emailHint: string | null;
  methods: MfaFactorKind[];
  passkey: PasskeyRequestOptions | null;
  expiresInSeconds: number;
}

/** POST /api/auth/mfa/totp/begin: the new secret, shown once as a QR code and as text. */
export interface MfaTotpBeginResponse {
  secret: string;
  uri: string;
}

/** A factor was added. `backupCodes` is always null since 2026-12-17 (kept for the shape; no new codes are made). */
export interface MfaAddedResponse {
  ok: true;
  backupCodes: string[] | null;
}

/** GET /api/auth/admin/mfa: committee members and their second factor (access administrators). */
export interface MfaAdminResponse {
  people: {
    account: string;
    name: string;
    studentId: string | null;
    departments: string[];
    enrolled: boolean;
    passkeys: number;
    totp: boolean;
    backupCodesLeft: number;
    enrolledAt: string | null;
    /** The viewer may remove it (a master for another administrator's; never one's own). */
    removable: boolean;
    /** The member has a login e-mail: the notice of a removal goes there (2026-12-12). */
    hasLoginEmail: boolean;
    self: boolean;
  }[];
  viewerIsMaster: boolean;
}

/**
 * POST /api/auth/admin/mfa/remove: the list again, and what became of the notice to the member — 'sending' (to their
 * login e-mail), 'no_email' (they have none), 'off' (this server sends no mail).
 */
export interface MfaAdminRemoveResponse extends MfaAdminResponse {
  notice: 'sending' | 'no_email' | 'off';
}

/** Sent back when a screen needs the second factor passed again on this session (step-up). */
export const MFA_REQUIRED = 'mfa_required';
