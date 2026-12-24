import type { PasskeyAssertionJSON, PasskeyCreationOptions, PasskeyRegistrationJSON, PasskeyRequestOptions } from '../shared/mfa';

// The browser's passkeys (WebAuthn) for the second factor (2026-12-12): the server's options in base64url become the
// ArrayBuffers navigator.credentials wants, and the answer goes back in base64url.

export const passkeysSupported = (): boolean => typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function' && !!navigator.credentials;

const fromB64url = (value: string): ArrayBuffer => {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return bytes.buffer;
};

const toB64url = (buffer: ArrayBuffer | null): string => {
  if (!buffer) return '';
  let text = '';
  for (const b of new Uint8Array(buffer)) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** What a passkey ceremony ended with, said to the person (a cancel is not an error of theirs). */
export function passkeyFailureMessage(err: unknown, otherWay = '別の方法（認証アプリのコードか、ログイン用メールに届くコード）'): string {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError') return 'パスキーの操作が取り消されたか、時間切れになりました。もう一度押してください。';
  if (name === 'InvalidStateError') return 'このパスキーはもう登録されています。';
  if (name === 'SecurityError') return 'このページではパスキーを使えません（アドレスを確かめてください）。';
  return `パスキーを使えませんでした。${otherWay}を使ってください。`;
}

/** navigator.credentials.get() for a sign-in or for passing the second factor again. */
export async function getPasskey(options: PasskeyRequestOptions): Promise<PasskeyAssertionJSON> {
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: fromB64url(options.challenge),
      rpId: options.rpId,
      allowCredentials: options.allowCredentials.map((c) => ({ id: fromB64url(c.id), type: c.type, ...(c.transports ? { transports: c.transports as AuthenticatorTransport[] } : {}) })),
      userVerification: options.userVerification,
      timeout: options.timeout,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException('no credential', 'NotAllowedError');
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: toB64url(credential.rawId),
    type: 'public-key',
    response: {
      clientDataJSON: toB64url(response.clientDataJSON),
      authenticatorData: toB64url(response.authenticatorData),
      signature: toB64url(response.signature),
      userHandle: response.userHandle ? toB64url(response.userHandle) : null,
    },
  };
}

/** navigator.credentials.create() for adding a passkey. */
export async function createPasskey(options: PasskeyCreationOptions): Promise<PasskeyRegistrationJSON> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: fromB64url(options.challenge),
      rp: options.rp,
      user: { id: fromB64url(options.user.id), name: options.user.name, displayName: options.user.displayName },
      pubKeyCredParams: options.pubKeyCredParams,
      excludeCredentials: options.excludeCredentials.map((c) => ({ id: fromB64url(c.id), type: c.type, ...(c.transports ? { transports: c.transports as AuthenticatorTransport[] } : {}) })),
      authenticatorSelection: options.authenticatorSelection,
      attestation: options.attestation,
      timeout: options.timeout,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException('no credential', 'NotAllowedError');
  const response = credential.response as AuthenticatorAttestationResponse;
  const transports = typeof response.getTransports === 'function' ? response.getTransports() : [];
  return {
    id: credential.id,
    rawId: toB64url(credential.rawId),
    type: 'public-key',
    response: { clientDataJSON: toB64url(response.clientDataJSON), attestationObject: toB64url(response.attestationObject), transports },
  };
}
