import { api } from '../../api';
import type { PassUseInput, PassUseResponse, PassUsesResponse } from '../../../shared/pass-uses';

// 白パスの使用報告 (docs/pass-uses.md): the calls to the server. The addresses inside the app are in shared/pass-uses.ts.

const one = (id: string) => `/api/pass-uses/${encodeURIComponent(id)}`;

export const passApi = {
  /** `month` null: this month, as the server has it. */
  month: (month: string | null, signal?: AbortSignal) => api<PassUsesResponse>('GET', `/api/pass-uses${month ? `?month=${month}` : ''}`, undefined, signal),
  create: (body: PassUseInput & { clientToken: string }) => api<PassUseResponse>('POST', '/api/pass-uses', body),
  update: (id: string, body: PassUseInput & { expectedVersion: number }) => api<PassUseResponse>('PUT', one(id), body),
  remove: (id: string, expectedVersion: number) => api<PassUseResponse>('POST', `${one(id)}/delete`, { expectedVersion }),
  restore: (id: string, expectedVersion: number) => api<PassUseResponse>('POST', `${one(id)}/restore`, { expectedVersion }),
};
