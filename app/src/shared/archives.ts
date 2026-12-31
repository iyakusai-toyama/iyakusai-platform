// The ログ tab's past chat logs (2026-12-08): the committee's chat from before Discord, written out once (Google Takeout)
// and imported into the server's data. Read-only. Who may read it is chosen on the tab (access administrators), at
// first the 役員会 and the administrators. The design: ../../docs/logs.md.

/** One space (a chat room) as listed: its name, how many messages, and the first and last message's times (JST ISO). */
export interface ArchiveSpace {
  id: string;
  name: string;
  messages: number;
  first: string | null;
  last: string | null;
}

export interface ArchiveAttachment {
  /** The attachment's index in its message, for its address (`/api/archives/gchat/files/<message>/<index>`). */
  index: number;
  name: string;
  /** What the screen may show in the page: a picture, a PDF, or neither (offered as a download). Null when the file is missing. */
  kind: 'image' | 'pdf' | 'other' | null;
}

export interface ArchiveMessage {
  /** The message's own ID (stable across imports). */
  id: string;
  spaceId: string;
  /** Its place in its space, from 1, oldest first. */
  seq: number;
  /** JST ISO. */
  at: string;
  author: string;
  kind: 'message' | 'file' | 'drive' | 'link' | 'poll' | 'system' | 'empty';
  text: string;
  quote: { author: string; text: string } | null;
  attachments: ArchiveAttachment[];
  links: { title: string; url: string }[];
  driveFiles: string[];
  reactions: { emoji: string; count: number }[];
}

export interface ArchivesMeta {
  /** Whether the server has the chat logs imported. */
  imported: boolean;
  /** Whether this person may read them. */
  canRead: boolean;
  /** Whether this person may choose who reads them (access administrators). */
  canManage: boolean;
  /** The period the logs cover, when imported and readable. */
  period: { first: string; last: string } | null;
}

export interface ArchiveSpacesPage {
  spaces: ArchiveSpace[];
}

/** A page of one space's messages, oldest first. `before`/`after` are the seq to ask for the page before/after, or null. */
export interface ArchiveMessagesPage {
  space: ArchiveSpace;
  messages: ArchiveMessage[];
  before: number | null;
  after: number | null;
}

export interface ArchiveSearchPage {
  query: string;
  /** Newest first, ARCHIVE_LIMITS.search at a time; `more`: the next ones are read with `skip`. */
  hits: ArchiveMessage[];
  more: boolean;
}

/** Who may read the logs besides the administrators: departments and people. `version` 0 = the default (役員会). */
export interface ArchivesAccess {
  departments: string[];
  userIds: string[];
  version: number;
  updatedAt: string | null;
  updatedByName: string | null;
}

/** What the administrators read and save: the choice, why a saved file was not used, and the members to choose from. */
export interface ArchivesAccessAnswer extends ArchivesAccess {
  unreadable: string | null;
  members: { id: string; name: string }[];
  /** False when the server keeps no choice (no data folder): the default applies and cannot be changed. */
  saveable: boolean;
}

export const ARCHIVE_DEFAULT_DEPARTMENTS: readonly string[] = ['役員会'];

export const ARCHIVE_LIMITS = {
  page: 100,
  search: 200,
  query: 100,
  departments: 40,
  userIds: 200,
} as const;
