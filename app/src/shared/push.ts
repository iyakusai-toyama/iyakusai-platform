// Push notifications (2026-12-04): what the app tells a member's devices about, and the settings screen's data.
// The kinds are a list so that more can be added (the committee mail's new messages, the Bot's tasks and reminders);
// each member turns each kind on or off for all their devices.

export const PUSH_KINDS = ['mail_approval', 'line', 'bulletin', 'claim'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

export const PUSH_KIND_TEXT: Record<PushKind, { label: string; hint: string }> = {
  mail_approval: { label: 'メールの承認依頼・結果', hint: '自分に届いた承認依頼と、自分が出した依頼の承認・差し戻し。' },
  line: { label: '公式LINE の新着', hint: '閲覧できる会話に届いた新しいメッセージ（会話ごとに 1 件にまとめます）。' },
  bulletin: { label: '掲示板の新しいお知らせ', hint: '自分あての新しいお知らせと、知らせ直された訂正。' },
  claim: { label: '立替の差し戻し・返金', hint: '自分の立替が、会計課から差し戻されたときと、返金済みになったとき。' },
};

/** One device that receives the notifications (a browser on a PC or phone). */
export interface PushDevice {
  id: string;
  /** What the device said it is when it was added (例：iPhone・Safari), for the list only. */
  label: string;
  createdAt: string;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  /** Why the last notification did not reach it, in words, or null. */
  lastFailure: string | null;
  /** The sign-in on it has ended: nothing is sent there until someone signs in on it again. */
  signedOut: boolean;
}

export interface PushMetaResponse {
  /** Off: the server has no push.json, or the person is not a committee member. Nothing else is filled in. */
  enabled: boolean;
  /** The server's public key (base64url), the browser's applicationServerKey. */
  publicKey: string | null;
  /** The kinds this person can receive at all (by their permissions), in the list's order. */
  kinds: PushKind[];
  /** On or off per kind, for all of this person's devices. */
  prefs: Record<PushKind, boolean>;
  devices: PushDevice[];
}

export interface PushCheckResponse {
  /** This device's subscription belongs to the signed-in person. False: it was someone else's and is now removed. */
  mine: boolean;
}

export interface PushTestResponse {
  sent: number;
  failed: number;
}

/**
 * What the service worker shows. The server builds it: the text is the kind and the subject, never the content. What
 * goes through the browser's push service is the kind only (2027-01-01): `body` is then NOTICE_WITHHELD and `notice`
 * is what the worker asks the app for the subject with (GET /api/push/notices/<id>, on the device's sign-in).
 */
export interface PushMessage {
  title: string;
  body: string;
  /** A path of this app (starts with "/"), opened when the notification is pressed. */
  url: string;
  /** Notifications with the same tag replace each other (one per LINE conversation). */
  tag: string;
  notice?: string;
}

/** Shown in place of the subject when the app cannot be asked for it (offline, signed out, a day or two later). */
export const NOTICE_WITHHELD = '開くと、アプリで内容を確認できます。';

export interface PushNoticeResponse {
  body: string;
}

export const PUSH_LABEL_MAX = 60;
export const PUSH_DEVICES_MAX = 10;
