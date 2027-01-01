import { createHmac } from 'node:crypto';
import type { GasEventMessage } from '../../shared/gasEvents.js';

// One event to a web app of Google Apps Script (2027-01-01, events.ts). Only that address is asked, and the one the
// answer comes from: Apps Script answers a POST with a redirect to script.googleusercontent.com, where the text of
// the answer lies. The program sees no headers, so the signature is in the body. Before a program is told of anything,
// it shows that it holds the key itself (`proof`): nothing of a mail goes to one that does not.

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 60_000;
const ANSWER_MAX = 64 * 1024;
const ANSWER_HOST = 'script.googleusercontent.com';

/** Letters outside ASCII as \uXXXX: what is signed is the same text whatever character set a program takes it for. */
const ascii = (text: string) => text.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const hmac = (text: string, secret: string) => createHmac('sha256', secret).update(text).digest('hex');

export function signedEvent(message: GasEventMessage, secret: string, now: number): string {
  const event = ascii(JSON.stringify(message));
  const time = String(now);
  return JSON.stringify({ v: 1, time, event, signature: hmac(`${time}.${event}`, secret) });
}

/** What the program answers a test with, once it holds the key. */
export const proofOf = (secret: string, now: number) => hmac(`ok.${now}`, secret);

async function textOf(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > ANSWER_MAX) {
      await reader.cancel();
      break;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}

const NOT_PUBLIC = 'GAS がログインを求めました。デプロイの「アクセスできるユーザー」を「全員」にしてください。';
const CODES: Record<string, string> = {
  key: 'GAS のスクリプト プロパティに、キー（IYAKUSAI_EVENT_KEY）が保存されていません。',
  signature: 'GAS に保存したキーが、この知らせ先のキーと違います。キーを再発行して、保存し直してください。',
  time: 'GAS とアプリの時計が 10 分以上ずれています。',
  busy: 'GAS がほかの知らせを処理しているため、受け取れませんでした。',
};

function redirectOf(res: Response): URL | null {
  try {
    return new URL(res.headers.get('location') ?? '');
  } catch {
    return null;
  }
}

const NOT_THE_CODE = 'GAS から決まった形の返事がありません。「GAS に貼り付けるコード」を貼り付けて、新しいバージョンでデプロイしたかを確認してください。';

/** Null when the program said that it has it (`proof`: and showed that it holds the key); else why not, for the screen. */
export async function postEvent(fetchImpl: Fetch, url: string, body: string, closing: AbortSignal, proof: string | null = null): Promise<string | null> {
  const signal = AbortSignal.any([closing, AbortSignal.timeout(TIMEOUT_MS)]);
  try {
    let res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      const to = redirectOf(res);
      await res.body?.cancel();
      if (to?.protocol !== 'https:' || to.host !== ANSWER_HOST || to.username || to.password) return to?.host === 'accounts.google.com' ? NOT_PUBLIC : 'GAS の応答が、想定していない所に転送されました。URL を確認してください。';
      res = await fetchImpl(to.href, { method: 'GET', redirect: 'manual', signal });
    }
    const text = await textOf(res);
    if (res.status === 401 || res.status === 403) return NOT_PUBLIC;
    if (res.status === 404) return 'ウェブアプリが見つかりません。デプロイを削除したか、URL が違います。';
    if (res.status === 429) return 'GAS の実行回数の上限に達しています。';
    if (res.status !== 200) return `GAS がエラーを返しました（HTTP ${res.status}）。`;
    let answer: { ok?: unknown; proof?: unknown; code?: unknown; error?: unknown } | null;
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch {
      return NOT_THE_CODE;
    }
    if (answer?.ok === true) return proof === null || answer.proof === proof ? null : NOT_THE_CODE;
    if (typeof answer?.code === 'string' && Object.hasOwn(CODES, answer.code)) return CODES[answer.code]!;
    return typeof answer?.error === 'string' && answer.error ? `GAS のコードがエラーになりました：${answer.error.slice(0, 200)}` : 'GAS が受け取りませんでした。';
  } catch (err) {
    return err instanceof Error && err.name === 'TimeoutError' ? `GAS から ${TIMEOUT_MS / 1000} 秒以内に返事がありませんでした。` : 'GAS に接続できませんでした。';
  }
}
