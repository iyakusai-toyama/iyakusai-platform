import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { base32Decode, hotp, totpStep } from '../../src/server/discord-auth/mfa/totp.js';
import { MfaRequiredError, type RelyingParty } from '../../src/server/discord-auth/service.js';
import { OidcProvider } from '../../src/server/oidc/provider.js';
import { loadOidcSecrets, type SigningAlg } from '../../src/server/oidc/secrets.js';
import { ClientRegistry, SiteRoleTable, type StoredClient } from '../../src/server/oidc/state.js';
import { CHAIR, MEMBER, PASSWORD, register, setup } from './helpers.js';

// The provider over the Discord login's test double (synthetic people, keys made per test, nothing real).

export const ISSUER = 'https://app.example.invalid';
export const RP: RelyingParty = { id: 'app.example.invalid', origin: ISSUER, name: 'テスト' };
export const REDIRECT = 'https://cms.example.invalid/login/callback';
const SCRIPT = path.resolve('scripts/oidc-keys.mjs');

/** Runs scripts/oidc-keys.mjs; returns what it said. */
export const oidcKeys = (...args: string[]): string => execFileSync(process.execPath, [SCRIPT, ...args], { stdio: 'pipe' }).toString();

/** A folder of keys as the script makes it; ES256 unless asked, as every folder made before 2026-12-31. */
export function keysDir(alg: SigningAlg = 'ES256'): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-oidc-'));
  oidcKeys('init', dir, '--alg', alg);
  oidcKeys('client', dir, 'cms');
  oidcKeys('client', dir, 'other');
  return dir;
}

export const secretOf = (dir: string, id: string) => readFileSync(path.join(dir, 'clients', `${id}.secret`), 'utf8').trim();
export const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`;

export function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export async function world(alg: SigningAlg = 'ES256') {
  const ctx = setup({ emailLogin: true });
  const dir = keysDir(alg);
  const stateDir = mkdtempSync(path.join(tmpdir(), 'iyakusai-oidc-state-'));
  mkdirSync(stateDir, { recursive: true });
  const clients = new ClientRegistry(path.join(stateDir, 'oidc-clients.json'));
  const siteRoles = new SiteRoleTable(path.join(stateDir, 'site-roles.json'));
  const secrets = loadOidcSecrets(dir);
  const provider = new OidcProvider({ issuer: ISSUER, secrets, clients, siteRoles, nameOf: (i) => (i.discordUserId === MEMBER ? '合成 太郎' : (i.studentId ?? i.initialLoginId)), now: () => ctx.clock.now });
  const roleValues = { admin: 'admin', editor: 'editor', writer: 'writer' };
  clients.save({ id: 'cms', name: 'サイトの編集', redirectUris: [REDIRECT], roles: 'site', roleClaim: 'roles', roleValues, enabled: true, skipConsent: false, launchUrl: null }, CHAIR, 'now', 0);
  clients.save({ id: 'other', name: 'ほかのサイト', redirectUris: ['https://other.example.invalid/cb'], roles: 'none', roleClaim: 'roles', roleValues, enabled: true, skipConsent: false, launchUrl: null }, CHAIR, 'now', 1);
  await register(ctx, CHAIR, '21110001');
  const member = await register(ctx, MEMBER, '21110002');
  ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: 'member@example.invalid' }], true);
  return { ctx, dir, stateDir, clients, siteRoles, secrets, provider, member };
}

type World = Awaited<ReturnType<typeof world>>;

/** The member sets an authenticator app and signs in with the password and it: a session fresh for both. */
export async function freshMember(w: World) {
  const { ctx, member } = w;
  const begun = await ctx.service.beginMfaSetup({ sessionToken: member.sessionToken, password: PASSWORD, rp: RP });
  await ctx.service.proveMfaSetup({ sessionToken: member.sessionToken, setupId: begun.setupId, code: ctx.mail.lastCode() });
  const { secret } = await ctx.service.beginTotpSetup({ sessionToken: member.sessionToken, setupId: begun.setupId, accountLabel: '21110002' });
  await ctx.service.finishTotpSetup({ sessionToken: member.sessionToken, setupId: begun.setupId, code: hotp(base32Decode(secret)!, totpStep(ctx.clock.now)) });
  ctx.clock.now += 30_000;
  let challenge;
  try {
    await ctx.service.login({ loginId: '21110002', password: PASSWORD, rp: RP });
    throw new Error('no second factor asked');
  } catch (err) {
    if (!(err instanceof MfaRequiredError)) throw err;
    challenge = err.challenge;
  }
  const done = await ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'totp', code: hotp(base32Decode(secret)!, totpStep(ctx.clock.now)) }, deviceToken: null });
  return { sessionToken: done.sessionToken, deviceToken: done.deviceToken, secret };
}

/** A JWT's parts, with its signature checked against the JWKS by the algorithm the key there names. */
export function readJwt(token: string, jwks: { keys: Record<string, unknown>[] }) {
  const [h, p, s] = token.split('.');
  const header = JSON.parse(Buffer.from(h!, 'base64url').toString()) as { alg: string; kid: string; typ: string };
  const jwk = jwks.keys.find((k) => k.kid === header.kid)!;
  const key = createPublicKey({ key: jwk as never, format: 'jwk' });
  const hash = { ES256: 'sha256', ES384: 'sha384', 'ML-DSA-87': null }[jwk.alg as SigningAlg];
  const ok = header.alg === jwk.alg && verify(hash, Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'));
  return { header, payload: JSON.parse(Buffer.from(p!, 'base64url').toString()) as Record<string, unknown>, ok, signatureBytes: Buffer.from(s!, 'base64url').length };
}

export { CHAIR, MEMBER, PASSWORD };

/** A stored client as the registry takes it back (without who saved it, and when). */
export function asInput(c: StoredClient): Omit<StoredClient, 'updatedAt' | 'updatedBy'> {
  return { id: c.id, name: c.name, redirectUris: c.redirectUris, roles: c.roles, roleClaim: c.roleClaim, roleValues: c.roleValues, enabled: c.enabled, skipConsent: c.skipConsent, launchUrl: c.launchUrl, siteUrl: c.siteUrl };
}

export const LAUNCH = 'https://cms.example.invalid/editor/login.html#external=start';

/** Marks the test client `cms` as the committee's own site (2026-12-13): no consent page when everything holds, a 開く URL. */
export function ownSite(w: { clients: ClientRegistry }, o: { skipConsent?: boolean; launchUrl?: string | null } = {}) {
  const cms = w.clients.current().clients.find((c) => c.id === 'cms')!;
  w.clients.save({ ...asInput(cms), skipConsent: o.skipConsent ?? true, launchUrl: o.launchUrl === undefined ? LAUNCH : o.launchUrl }, CHAIR, 'now', w.clients.current().version);
}
