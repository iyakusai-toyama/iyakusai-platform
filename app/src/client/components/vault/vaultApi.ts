import { api } from '../../api';
import { VAULT_OPENING_HEADER, type VaultOpenResponse } from '../../../shared/vault';

// This page's opening of the password book (2026-12-24, 開くたびに2段階認証): the mark the server gave for the second
// factor just passed. Kept in this module's memory only — never the address, storage or a cache — so a reload or
// another browser tab opens the book anew. Every request of the book goes through vaultApi, which carries it.
let opening: string | null = null;

export const hasOpening = () => opening !== null;

const carrying = (mark: string | null) => (mark === null ? undefined : { [VAULT_OPENING_HEADER]: mark });

export function vaultApi<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return api<T>(method, url, body, signal, carrying(opening));
}

/** Drops this page's opening and tells the server (which would let it run out by itself). */
export function closeVault(): void {
  if (opening === null) return;
  const mark = opening;
  opening = null;
  void api('POST', '/api/vault/close', {}, undefined, carrying(mark)).catch(() => undefined);
}

/** Asks for an opening: given when the second factor was passed just now, else the answer says what is needed first. */
export async function openVault(): Promise<VaultOpenResponse> {
  const answer = await api<VaultOpenResponse>('POST', '/api/vault/open', {});
  if (answer.opened) {
    closeVault();
    opening = answer.opening;
  }
  return answer;
}
