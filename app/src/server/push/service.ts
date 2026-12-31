import { NOTICE_WITHHELD, PUSH_KINDS, PUSH_LABEL_MAX, type PushDevice, type PushKind, type PushMessage } from '../../shared/push.js';
import type { PushStore, StoredSubscription } from './store.js';
import { endpointProblem, keysProblem, PAYLOAD_MAX, sendPush, type Fetch, type PushKeys, type PushTarget } from './webpush.js';

// Push notifications (2026-12-04): hands a notice to the devices of the people it is for. The callers decide who may
// know (by the permissions at the time of the notice); this file adds each person's choice of kinds, sends, and
// forgets devices that are gone. A notice that cannot be delivered changes nothing else: the screens are the record.
//
// A device gets notices only while the sign-in on it stands (2026-12-26). Signing out takes the device off the list,
// but a sign-in that runs out by itself does not reach the browser: a shared PC went on showing the subjects of the
// person who had used it. Such a device is told once, without anything of the notice, and is then left alone until
// someone signs in on it.
//
// The subject does not go through the browser's push service (2027-01-01). Web Push encrypts with P-256 only (RFC 8291),
// which a quantum computer would open later from what was kept today; the standard has nothing else yet. So the push
// carries the kind and an id, and the service worker asks the app for the subject over TLS, on the device's sign-in.

/** What the push service keeps a notice for while the device is off (a day). */
const TTL_SECONDS = 24 * 3600;
const CONCURRENCY = 4;

const WHY: Record<number, string> = {
  0: '通知サービスにつながりませんでした',
  400: '通知サービスが受け付けませんでした',
  401: '通知サービスがサーバーの鍵を受け付けませんでした',
  403: '通知サービスがサーバーの鍵を受け付けませんでした',
  413: '通知が大きすぎました',
  429: '通知サービスが混み合っていました',
};
const why = (status: number) => WHY[status] ?? `通知サービスが HTTP ${status} を返しました`;

/**
 * What a device gets once when its sign-in has ended (2026-12-26), in place of the notice there was: nothing of the
 * notice, no name. A shared PC may be in anyone's hands by then; on the person's own phone it says why nothing comes.
 */
export const SIGNED_OUT_PUSH: PushMessage = {
  title: 'この端末の通知を停止しました',
  body: 'ログインが切れています。ログインし直すと、通知が再開します。',
  url: '/',
  tag: 'signed-out',
};

export interface PushRuntime {
  store: PushStore;
  keys: PushKeys;
  /** The app's public origin (https): VAPID's contact. */
  subject: string;
  fetch?: Fetch;
  now?: () => number;
}

/** Whether this person's sign-in on a device still stands (the Discord login's stored sessions). */
export type SignInStands = (userId: string, signIn: string | null) => boolean;

export class PushService {
  /** Set by the app with the Discord login; without one (the demo's personas) every device is signed in. */
  signInStands: SignInStands = () => true;
  private readonly fetch: Fetch;
  private readonly now: () => number;

  constructor(private readonly rt: PushRuntime) {
    this.fetch = rt.fetch ?? ((input, init) => fetch(input, init));
    this.now = rt.now ?? Date.now;
  }

  get store(): PushStore {
    return this.rt.store;
  }

  get publicKey(): string {
    return this.rt.keys.publicKey.toString('base64url');
  }

  /** Why the device cannot be added, or null. */
  static problem(target: PushTarget): string | null {
    return endpointProblem(target.endpoint) ?? keysProblem(target.p256dh, target.auth);
  }

  devices(userId: string): PushDevice[] {
    return this.rt.store.devices(userId, (signIn) => this.signInStands(userId, signIn));
  }

  subscribe(userId: string, target: PushTarget, label: string, signIn: string | null = null): void {
    // eslint-disable-next-line no-control-regex
    const clean = label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, PUSH_LABEL_MAX) || 'この端末';
    this.rt.store.subscribe(userId, target, clean, new Date(this.now()).toISOString(), signIn);
  }

  /**
   * Sends one notice of a kind to these people, to each device of each person who has the kind on. Waits for every
   * push service's answer; never throws.
   */
  async notify(userIds: Iterable<string>, kind: PushKind, message: PushMessage): Promise<{ sent: number; failed: number }> {
    // The callers hand a notice over without waiting (void): nothing here may reject, or the process would end on an
    // unhandled rejection. The store is SQLite: busy, a full disk or closed at shutdown throw.
    try {
      const wanted = [...new Set(userIds)].filter((id) => this.rt.store.prefs(id)[kind]);
      const { on, ended } = this.bySignIn(this.rt.store.targetsOf(wanted));
      const [result] = await Promise.all([this.deliver(on, this.withheld(on, message), kind === 'mail_approval' ? 'high' : 'normal', kind), this.tellSignedOut(ended)]);
      return result;
    } catch {
      console.warn(`通知を届けられませんでした（${kind}・通知の保存ファイルを使えませんでした）`);
      return { sent: 0, failed: 0 };
    }
  }

  /** The notice as it goes through the push service: what it says stays here, for these people's devices to ask for. */
  private withheld(targets: StoredSubscription[], message: PushMessage): PushMessage {
    const userIds = [...new Set(targets.map((t) => t.userId))];
    if (userIds.length === 0) return message;
    try {
      return { ...message, body: NOTICE_WITHHELD, notice: this.rt.store.keepNotice(userIds, message.body, this.now()) };
    } catch {
      // Not kept (a full disk): the kind alone still says that there is something to open.
      return { ...message, body: NOTICE_WITHHELD };
    }
  }

  /** The 「テスト通知」 button: every device this person is signed in on, whatever kinds they chose. */
  async test(userId: string, message: PushMessage): Promise<{ sent: number; failed: number }> {
    return this.deliver(this.bySignIn(this.rt.store.targetsOf([userId])).on, message, 'normal', 'test');
  }

  private bySignIn(targets: StoredSubscription[]): { on: StoredSubscription[]; ended: StoredSubscription[] } {
    const on: StoredSubscription[] = [];
    const ended: StoredSubscription[] = [];
    for (const t of targets) (this.signInStands(t.userId, t.signIn) ? on : ended).push(t);
    return { on, ended };
  }

  /** Once a device, whatever the notice was. One that could not be told is tried again with the next notice. */
  private async tellSignedOut(ended: StoredSubscription[]): Promise<void> {
    const at = new Date(this.now()).toISOString();
    await Promise.all(
      ended
        .filter((t) => this.rt.store.takeSignedOut(t.id, at))
        .map(async (t) => {
          const { sent } = await this.deliver([t], SIGNED_OUT_PUSH, 'normal', 'signed_out');
          if (sent === 0) this.rt.store.releaseSignedOut(t.id);
        }),
    );
  }

  private async deliver(targets: StoredSubscription[], message: PushMessage, urgency: 'normal' | 'high', what: string): Promise<{ sent: number; failed: number }> {
    const payload = Buffer.from(JSON.stringify(message));
    // The callers shorten the subject (pushSubject); a notice still too large is not sent rather than cut mid-JSON.
    if (payload.length > PAYLOAD_MAX) return { sent: 0, failed: targets.length };
    let sent = 0;
    let failed = 0;
    const queue = [...targets];
    const worker = async () => {
      for (let target = queue.shift(); target; target = queue.shift()) {
        const result = await sendPush(target, payload, this.rt.keys, this.rt.subject, { fetch: this.fetch, nowMs: this.now(), ttlSeconds: TTL_SECONDS, urgency });
        const at = new Date(this.now()).toISOString();
        if (result.ok) {
          sent += 1;
          this.rt.store.recordSuccess(target.id, at);
        } else if (result.gone) {
          // Unsubscribed in the browser, expired, or no longer acceptable: nothing will reach it again.
          failed += 1;
          this.rt.store.removeById(target.id);
        } else {
          failed += 1;
          this.rt.store.recordFailure(target.id, at, why(result.status));
          // One line for "no notification came": the kind and the status. Never the endpoint (a capability) or a name.
          console.warn(`通知を届けられませんでした（${what}・HTTP ${result.status || '接続できず'}）`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
    return { sent, failed };
  }
}

/** The kinds in the list's order, for the ones a person can receive. */
export function availableKinds(can: (kind: PushKind) => boolean): PushKind[] {
  return PUSH_KINDS.filter(can);
}

/** Shortens a subject for the lock screen (the kind is in the title). The service worker shows up to 200 characters. */
export function pushSubject(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat || '（件名なし）';
}
