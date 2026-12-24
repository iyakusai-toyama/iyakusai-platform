import type { PasskeyRequestOptions } from '../shared/mfa';
import { api, toFailure } from './api';
import { getPasskey, passkeyFailureMessage } from './passkey';

// Confirming the person again on a signed-in device, for the screens' own locks (会計・連絡先, mail, パスワード帳): the login
// password, or a passkey that checks the person in its place (2026-12-25). The session cookie is replaced by either.

export async function reauthWithPassword(password: string): Promise<void> {
  await api('POST', '/api/auth/reauth', { password });
}

export async function reauthWithPasskey(): Promise<void> {
  const { passkey } = await api<{ passkey: PasskeyRequestOptions | null }>('POST', '/api/auth/reauth/passkey/options', {});
  if (!passkey) throw new DOMException('no passkey', 'NotSupportedError');
  await api('POST', '/api/auth/reauth/passkey', { credential: await getPasskey(passkey) });
}

export const reauthFailureMessage = (err: unknown): string => (err instanceof DOMException ? passkeyFailureMessage(err, 'パスワード') : toFailure(err).message);
