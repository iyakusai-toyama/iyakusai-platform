import { createHmac, createPrivateKey, createPublicKey, timingSafeEqual, type JsonWebKey, type KeyObject } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ConfigError } from '../auth.js';
import { parseKeyMaterial } from '../tasks/signing.js';
import { OIDC_CLIENT_ID } from '../../shared/oidc.js';
import { isMlDsaKey, mlDsaAvailable } from '../ml-dsa.js';

// The provider's secrets (2026-12-12), outside the app's configuration and state: a folder of the machine's secrets,
// given as SMM_OIDC_DIR (mounted read-only). Every file is readable by its owner only.
//
//   <SMM_OIDC_DIR>/signing/<kid>.pem      private keys (PKCS#8): ML-DSA-87, EC P-384 or EC P-256. Every one is published
//                                         in the JWKS.
//   <SMM_OIDC_DIR>/signing/active         one line: the kid of the key that signs now. The kind of that key is how the ID
//                                         tokens are signed (ML-DSA-87, ES384, ES256): there is no other setting.
//   <SMM_OIDC_DIR>/subject.key            the key of the per-client subject (sub). Never replaced: a new one makes every
//                                         member someone else at every client.
//   <SMM_OIDC_DIR>/clients/<id>.secret    a client's secret (base64url or hex, 32 bytes or more), the same text the
//                                         client sends. Read at each request: a client added later needs no restart.
//
// scripts/oidc-keys.mjs makes them. Keys are read once at the start: a new signing key needs a restart.

const KID = /^[A-Za-z0-9_-]{1,64}$/;
const SECRET_TEXT = /^[A-Za-z0-9_-]{43,256}$/;

/** The ways an ID token may be signed (2026-12-31: ES256 alone before), each for one kind of key. */
export type SigningAlg = 'ML-DSA-87' | 'ES384' | 'ES256';

export interface SigningKey {
  kid: string;
  alg: SigningAlg;
  privateKey: KeyObject;
  /** The public half as published: kty, crv, x, y (EC) or kty, pub (ML-DSA, RFC 9964) with kid, use and alg. */
  jwk: JsonWebKey & { kid: string; use: 'sig'; alg: SigningAlg };
}

/** How this key signs, by its kind; null for a kind the provider does not use. */
function signingAlgOf(key: KeyObject): SigningAlg | null {
  if (isMlDsaKey(key, 'ML-DSA-87')) return 'ML-DSA-87';
  if (key.asymmetricKeyType !== 'ec') return null;
  const curve = key.asymmetricKeyDetails?.namedCurve;
  return curve === 'secp384r1' ? 'ES384' : curve === 'prime256v1' ? 'ES256' : null;
}

/** The public half as the JWKS gives it: the public members by name, so no private one can come along. */
function publicJwk(kid: string, alg: SigningAlg, privateKey: KeyObject): SigningKey['jwk'] {
  const { kty, crv, x, y, pub } = createPublicKey(privateKey).export({ format: 'jwk' });
  return { kty, ...(alg === 'ML-DSA-87' ? { pub } : { crv, x, y }), kid, use: 'sig', alg };
}

export interface OidcSecrets {
  keys: SigningKey[];
  active: SigningKey;
  /** The member's subject at one client: 43 characters, the same every time, different at every client. */
  subjectOf(clientId: string, accountId: string): string;
  /** The client's secret matches its file (compared in constant time); false when the file is missing or unusable. */
  clientSecretMatches(clientId: string, presented: string): boolean;
  /** The client's secret file is in place and usable (for the settings screen). */
  clientSecretReady(clientId: string): boolean;
}

function ownerOnly(file: string, what: string): void {
  if (process.platform === 'win32') return;
  if ((statSync(file).mode & 0o077) !== 0) throw new ConfigError(`${what} は所有者だけが読める権限（600 など）にしてください。`);
}

function readSecretFile(file: string, what: string): string {
  try {
    ownerOnly(file, what);
    return readFileSync(file, 'utf8');
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(`${what} を読み込めません。`);
  }
}

/** Reads SMM_OIDC_DIR; any problem refuses the start (the message names the file's role, never its contents). */
export function loadOidcSecrets(dir: string): OidcSecrets {
  const signingDir = path.join(dir, 'signing');
  if (!existsSync(signingDir)) throw new ConfigError('SMM_OIDC_DIR に signing フォルダがありません（scripts/oidc-keys.mjs で作ります）。');
  const keys: SigningKey[] = [];
  for (const name of readdirSync(signingDir).sort()) {
    if (!name.endsWith('.pem')) continue;
    const kid = name.slice(0, -4);
    if (!KID.test(kid)) throw new ConfigError(`署名の鍵のファイル名（${name}）は英数字・_・- だけにしてください。`);
    let privateKey: KeyObject;
    try {
      privateKey = createPrivateKey(readSecretFile(path.join(signingDir, name), '署名の鍵'));
    } catch (err) {
      if (err instanceof ConfigError) throw err;
      throw new ConfigError(`署名の鍵（${kid}）を読めません。ML-DSA-87・EC P-384・EC P-256 のどれかの秘密鍵（PKCS#8 の PEM）にしてください。${mlDsaAvailable ? '' : 'この Node は ML-DSA の鍵を読めません（Node 26 で動かしてください）。'}`);
    }
    const alg = signingAlgOf(privateKey);
    if (!alg) throw new ConfigError(`署名の鍵（${kid}）は ML-DSA-87・EC P-384・EC P-256 のどれかにしてください。`);
    keys.push({ kid, alg, privateKey, jwk: publicJwk(kid, alg, privateKey) });
  }
  if (keys.length === 0) throw new ConfigError('SMM_OIDC_DIR の signing フォルダに署名の鍵（<kid>.pem）がありません。');
  const activeFile = path.join(signingDir, 'active');
  if (!existsSync(activeFile)) throw new ConfigError('SMM_OIDC_DIR の signing/active（署名に使う鍵の kid）がありません。');
  const activeKid = readSecretFile(activeFile, '署名に使う鍵の名前').trim();
  const active = keys.find((k) => k.kid === activeKid);
  if (!active) throw new ConfigError('signing/active に書いた kid の鍵がありません。');
  const subjectFile = path.join(dir, 'subject.key');
  if (!existsSync(subjectFile)) throw new ConfigError('SMM_OIDC_DIR に subject.key がありません（scripts/oidc-keys.mjs で作ります）。');
  const subjectKey = parseKeyMaterial(readSecretFile(subjectFile, 'subject.key'));
  if (!subjectKey) throw new ConfigError('subject.key の形式が正しくありません（32 バイト以上の乱数）。');

  const secretFile = (clientId: string) => (OIDC_CLIENT_ID.test(clientId) ? path.join(dir, 'clients', `${clientId}.secret`) : null);
  const secretOf = (clientId: string): string | null => {
    const file = secretFile(clientId);
    if (!file || !existsSync(file)) return null;
    try {
      ownerOnly(file, 'クライアントの秘密');
      const text = readFileSync(file, 'utf8').trim();
      return SECRET_TEXT.test(text) && parseKeyMaterial(text) ? text : null;
    } catch {
      return null;
    }
  };
  const digest = (value: string) => createHmac('sha256', subjectKey).update(`client-secret\u0000${value}`).digest();
  return {
    keys,
    active,
    subjectOf: (clientId, accountId) => createHmac('sha256', subjectKey).update(JSON.stringify(['oidc-sub', clientId, accountId])).digest('base64url'),
    clientSecretMatches: (clientId, presented) => {
      const secret = secretOf(clientId);
      // Digests of the same length, compared in constant time; a missing file still does the same work.
      const ok = timingSafeEqual(digest(secret ?? '\u0000missing'), digest(presented));
      return ok && secret !== null;
    },
    clientSecretReady: (clientId) => secretOf(clientId) !== null,
  };
}
