// What the app tells a program (Google Apps Script) of: mail and official LINE messages that came in or went out
// (2027-01-01, app/docs/connect.md).

export const GAS_EVENT_KINDS = ['mail.received', 'mail.sent', 'line.received', 'line.sent'] as const;
export type GasEventKind = (typeof GAS_EVENT_KINDS)[number];
export const GAS_EVENT_LABELS: Record<GasEventKind, string> = {
  'mail.received': 'メールを受信したとき',
  'mail.sent': 'メールを送信したとき',
  'line.received': '公式LINE を受信したとき',
  'line.sent': '公式LINE を送信したとき',
};
export const isMailEvent = (kind: GasEventKind) => kind.startsWith('mail.');

/** headers: the subject and who it is from and to. body: the text and the names of the attachments too. */
export type GasEventDetail = 'headers' | 'body';
export const GAS_DETAIL_LABELS: Record<GasEventDetail, string> = { headers: '件名と相手だけ', body: '本文も' };

export const GAS_LISTENER_NAME_MAX = 120;

/** The address of a published web app of Google Apps Script (…/exec), also of an organisation's own. */
const WEB_APP = /^https:\/\/script\.google\.com\/(?:a\/macros\/[a-z0-9.-]+|a\/[a-z0-9.-]+\/macros|macros)\/s\/[A-Za-z0-9_-]{10,200}\/(exec|dev)$/;

/** Why an address cannot be told anything; null: it can. */
export function webAppProblem(url: string): string | null {
  const m = WEB_APP.exec(url);
  if (m?.[1] === 'dev') return '末尾が /dev の URL は、作った人しか開けません。「デプロイ › デプロイを管理」にある、末尾が /exec の URL を貼り付けてください。';
  return m ? null : 'GAS のウェブアプリの URL（https://script.google.com/macros/s/ で始まり、/exec で終わるもの）を貼り付けてください。';
}

export interface GasListenerInput {
  name: string;
  url: string;
  events: GasEventKind[];
  /** For the mail: one mailbox, or null for all of them. */
  mailboxId: string | null;
  detail: GasEventDetail;
}

export type GasEventState = 'waiting' | 'sent' | 'failed' | 'dropped';
export const GAS_EVENT_STATE_LABELS: Record<GasEventState, string> = { waiting: 'これから知らせる', sent: '知らせた', failed: '届かなかった', dropped: '知らせない' };

export interface GasListenerEvent {
  id: string;
  kind: GasEventKind;
  /** When it came in or went out. */
  at: string;
  /** Its subject, or the conversation's name. */
  title: string;
  state: GasEventState;
  reason: string | null;
}

export interface GasListener extends GasListenerInput {
  id: string;
  /** Chosen, but not to be had from this server now (the official LINE is off): they wait, the others go on. */
  unavailable: GasEventKind[];
  /** The mailbox's name, or null for all of them. */
  mailboxName: string | null;
  ownerName: string;
  mine: boolean;
  /** False: the person in charge may no longer read what it tells of, and nothing is told. */
  active: boolean;
  mayTakeOver: boolean;
  /** The person in charge, and whoever gives the rights. */
  mayDelete: boolean;
  createdAt: string;
  /** The last try did not get through. */
  trouble: { reason: string; at: string; nextAt: string } | null;
  waiting: number;
  /** Given up after the last try, the newest first. */
  failed: GasListenerEvent[];
  failedCount: number;
  recent: GasListenerEvent[];
}

/** GET /api/connect/listeners */
export interface GasListenersResponse {
  listeners: GasListener[];
  /** What this person can have told. */
  events: GasEventKind[];
  mailboxes: { id: string; name: string }[];
}

export interface GasListenerSaved {
  listener: GasListener | null;
  /** The key with which the program checks that the app is speaking; shown once. */
  key?: string;
  /** Of 「試しに知らせる」: null when it got through. */
  problem?: string | null;
}

/** The event as the program gets it. */
export interface GasEventMessage {
  id: string;
  kind: GasEventKind | 'test';
  /** When it came in or went out (ISO 8601). */
  at: string;
  /** Where it opens in the app; null: the app does not know its own address. */
  url: string | null;
  mail?: {
    mailboxes: string[];
    from: { name: string | null; address: string };
    to: { name: string | null; address: string }[];
    cc: { name: string | null; address: string }[];
    subject: string;
    threadId: string;
    /** With 「本文も」 only. */
    body?: string;
    attachments?: string[];
  };
  line?: {
    account: string;
    /** The conversation's name. */
    name: string;
    conversationId: string;
    /** text, or what else came (image, sticker …). */
    type: string;
    /** With 「本文も」 only. */
    body?: string;
  };
}
