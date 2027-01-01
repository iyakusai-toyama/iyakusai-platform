import type { BatchKind } from './connect.js';

// Mail and official LINE messages that a program (Google Apps Script) asks the app to send (2027-01-01, app/docs/connect.md).

/** automatic: goes out at once. confirm: waits until a person has looked at it. */
export type GasMode = 'automatic' | 'confirm';
export const GAS_MODE_LABELS: Record<GasMode, string> = { automatic: '自動で送信', confirm: '人が確認して送信' };

export type GasMessage =
  | { to: string[]; subject: string; body: string }
  /** `conversationId`: whom a person chose for the name. */
  | { name: string; conversationId?: string | undefined; body: string };

/** What became of a request, as the program and the screens are told. */
export type GasStatus = 'waiting' | 'approval' | 'sending' | 'sent' | 'unknown' | 'discarded';
export const GAS_STATUS_LABELS: Record<GasStatus, string> = {
  waiting: '送信待ち',
  approval: '承認待ち',
  sending: '送信中',
  sent: '送信済み',
  unknown: '結果不明',
  discarded: '破棄',
};

/** A mailbox or an official LINE account a connection can send from. */
export interface GasAccount {
  kind: BatchKind;
  id: string;
  name: string;
  /** False: this person's mail from it needs an approval. */
  automatic: boolean;
}

export interface GasRecent {
  at: string;
  to: string;
  status: GasStatus;
  reason: string | null;
}

export interface GasConnection {
  id: string;
  name: string;
  kind: BatchKind;
  accountId: string;
  accountName: string;
  mode: GasMode;
  /** This person may have it send without a look. */
  mayAutomatic: boolean;
  ownerName: string;
  mine: boolean;
  /** False: the person in charge may no longer send from it, and every request is refused. */
  active: boolean;
  mayTakeOver: boolean;
  /** Its member, and those who give the rights: a key that got out is stopped though its member cannot be reached. */
  mayDelete: boolean;
  /** Why it is stopped, or sends nothing by itself. */
  reason: string | null;
  createdAt: string;
  waiting: number;
  /** Null for who neither has charge of it nor sends from it without an approval: to whom it writes is not theirs to read. */
  recent: GasRecent[] | null;
}

export interface GasSettings {
  accounts: GasAccount[];
  connections: GasConnection[];
}

export interface GasSaved {
  connection: GasConnection | null;
  /** Shown once: the server keeps only its hash. */
  key?: string;
}

/** GET /v1/connect/…: whether the key works, without sending anything. */
export interface GasCheck {
  name: string;
  from: string;
  mode: GasMode;
}

/** The answer to the program. */
export interface GasAnswer {
  id: string;
  status: GasStatus;
  reason: string | null;
}

export interface GasWaiting {
  id: string;
  version: number;
  connectionId: string;
  connectionName: string;
  accountId: string;
  accountName: string;
  receivedAt: string;
  message: GasMessage;
  /** Why it did not go out by itself, or did not go out before. */
  reason: string | null;
  /** This person's sending asks a reviewer first. */
  needsApproval: boolean;
}

/** GET /api/connect/waiting */
export interface GasQueueResponse {
  waiting: GasWaiting[];
  /** Being sent now, or tried again later (`reason`). */
  sending: { id: string; to: string; connectionName: string; accountId: string; reason: string | null }[];
  /** Nobody can tell whether it went out, and nobody has said yet that they looked into it. `title`: the subject. */
  unknown: { id: string; version: number; to: string; title: string; connectionName: string; accountId: string; at: string; reason: string | null }[];
}

/** POST /api/connect/waiting: how many of the chosen ones it was done for (the rest had changed). */
export interface GasManyResponse {
  done: number;
}
