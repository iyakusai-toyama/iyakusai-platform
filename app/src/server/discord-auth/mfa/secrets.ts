import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomInt } from 'node:crypto';

// Secrets of the second factor kept in the account file. The file is copied to the backups, the pepper is not (it is a
// key file of its own), so:
// - an authenticator app's secret is sealed with a key derived from the pepper (AES-256-GCM, bound to the account);
//   a copy of the account file alone gives no codes;
// - backup codes are kept as pepper digests only, shown once when made.
// A new pepper therefore ends both (those members set their authenticator app and backup codes again); passkeys are
// public keys and keep working.

const SEAL_PREFIX = 'v1';

function sealKey(pepper: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', pepper, Buffer.alloc(0), 'iyakusai/mfa-totp-seal/v1', 32));
}

export function sealSecret(pepper: Buffer, accountId: string, secret: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealKey(pepper), iv);
  cipher.setAAD(Buffer.from(accountId, 'utf8'));
  const body = Buffer.concat([cipher.update(secret), cipher.final()]);
  return [SEAL_PREFIX, iv.toString('base64url'), body.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
}

/** The secret, or null when it cannot be opened (another pepper, another account, a changed file). */
export function openSecret(pepper: Buffer, accountId: string, sealed: string): Buffer | null {
  const parts = sealed.split('.');
  if (parts.length !== 4 || parts[0] !== SEAL_PREFIX) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', sealKey(pepper), Buffer.from(parts[1]!, 'base64url'));
    decipher.setAAD(Buffer.from(accountId, 'utf8'));
    decipher.setAuthTag(Buffer.from(parts[3]!, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(parts[2]!, 'base64url')), decipher.final()]);
  } catch {
    return null;
  }
}

export const SEALED_PATTERN = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{8,200}\.[A-Za-z0-9_-]{22}$/;

// Backup codes: 10 codes of 10 characters from an alphabet without look-alikes (no 0/o, 1/l/i, u), shown as xxxxx-xxxxx.
// About 49 bits each; tries are limited per account like passwords.
const ALPHABET = '23456789abcdefghjkmnpqrstvwxyz';
export const BACKUP_CODE_COUNT = 10;
const BACKUP_CODE_LENGTH = 10;

export function newBackupCodes(): string[] {
  return Array.from({ length: BACKUP_CODE_COUNT }, () => {
    let code = '';
    for (let i = 0; i < BACKUP_CODE_LENGTH; i++) code += ALPHABET[randomInt(0, ALPHABET.length)];
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  });
}

/** A typed backup code in the form it is digested in, or null when it cannot be one. */
export function normalizeBackupCode(input: string): string | null {
  const value = input.normalize('NFKC').toLowerCase().replace(/[\s-]/g, '');
  return value.length === BACKUP_CODE_LENGTH && [...value].every((c) => ALPHABET.includes(c)) ? value : null;
}

export function backupCodeDigest(pepper: Buffer, accountId: string, normalized: string): string {
  return createHmac('sha256', pepper).update(JSON.stringify(['mfa-backup-code', accountId, normalized])).digest('hex');
}
