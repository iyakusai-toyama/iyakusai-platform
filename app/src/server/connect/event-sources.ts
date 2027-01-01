import type { Address } from '../../shared/api.js';
import type { GasEventDetail, GasEventKind, GasEventMessage } from '../../shared/gasEvents.js';
import type { User } from '../domain/types.js';
import { canReadLine } from '../line/access.js';
import { shownTitle } from '../line/names.js';
import type { LineStore } from '../line/store.js';
import type { LineState, OutboxIntent } from '../line/types.js';
import type { CommitteeAddresses } from '../mailbox/addresses.js';
import { GROUP_REWRITE } from '../mailbox/sent.js';
import type { MailboxStore } from '../mailbox/store.js';

// Where the events come from (2027-01-01, events.ts). Each side is looked through for what it stored since the last
// look, so nothing on the way of a mail or a message knows of this, and a stop of the app in between loses nothing.

export interface FoundEvent {
  kind: GasEventKind;
  ref: string;
  at: string;
  title: string;
}

/** What is looked for. */
export interface Look {
  /** What was stored since then. */
  at: string;
  /** Nothing first stored before this; what is much older than it is no news either, whenever it was stored. */
  from: string;
  user: User;
  mailboxId: string | null;
  /** Whether it is of what was chosen and was not found before. */
  wanted: (kind: GasEventKind, ref: string) => boolean;
}

/** A mail or a message may come to the app later than it was sent, but not by more than this (a restored file). */
const LATE_MS = 24 * 60 * 60_000;
const oldest = (from: string) => new Date(Date.parse(from) - LATE_MS).toISOString();

export interface EventSource {
  readonly kinds: readonly GasEventKind[];
  /** Whether this person may read what the events are about, now. */
  mayRead(user: User): boolean;
  /** What is new, the oldest first. */
  since(look: Look): FoundEvent[];
  /** What the program is told; null: it is not there any more, or not to be passed on. */
  message(event: Pick<FoundEvent, 'kind' | 'ref'>, user: User, detail: GasEventDetail): Omit<GasEventMessage, 'id' | 'kind'> | null;
  /** Whether it belongs to the mailbox chosen now (null: any). */
  within(ref: string, mailboxId: string | null): boolean;
}

/** The app's own address for a link; null: not known. */
type Link = (path: string) => string | null;

/**
 * Mail that came in or went out, whether from here or from the Gmail of the committee (the collector brings that in).
 * Never sign-in mail (mailbox/restricted.ts), nor mail that is not stored (個人情報送信モード) or a mail server's notice
 * about one; past mail brought in by a backfill is not news. What a Google Group passed on under its own address came in.
 */
export class MailEvents implements EventSource {
  readonly kinds = ['mail.received', 'mail.sent'] as const;

  constructor(
    private readonly store: MailboxStore,
    private readonly addresses: CommitteeAddresses,
    readonly mayRead: (user: User) => boolean,
    private readonly link: Link,
  ) {}

  since({ at, from, mailboxId, wanted }: Look): FoundEvent[] {
    return this.store
      .storedSince(at, from, oldest(from), mailboxId)
      .map((m): FoundEvent => ({ kind: m.from_here || (this.addresses.isCommitteeAddress(m.from_address) && !GROUP_REWRITE.test(m.from_name ?? '')) ? 'mail.sent' : 'mail.received', ref: m.id, at: m.received_at, title: m.subject || '（件名なし）' }))
      .filter((e) => wanted(e.kind, e.ref) && this.store.mayBeTold(e.ref));
  }

  within(ref: string, mailboxId: string | null): boolean {
    return mailboxId === null || (this.store.links([ref]).get(ref) ?? []).includes(mailboxId);
  }

  message({ kind, ref }: Pick<FoundEvent, 'kind' | 'ref'>, _user: User, detail: GasEventDetail): Omit<GasEventMessage, 'id' | 'kind'> | null {
    const row = this.store.message(ref);
    if (!row || this.store.isSignInMail(row)) return null;
    const linked = new Set(this.store.links([row.id]).get(row.id) ?? []);
    // The one who wrote to a Google Group, where the group's address stands as the sender.
    const original = kind === 'mail.received' && this.addresses.isCommitteeAddress(row.from_address) ? (this.store.replyTargets(row.id)?.originalFrom ?? null) : null;
    const author = original?.address ? original : { name: row.from_name, address: row.from_address };
    const people = (json: string) => (JSON.parse(json) as Address[]).filter((a) => a.address !== '').map(({ name, address }) => ({ name: name ?? null, address }));
    return {
      at: row.received_at,
      url: this.link(`/#/all?thread=${encodeURIComponent(row.thread_id)}`),
      mail: {
        mailboxes: this.addresses.mailboxes.filter((m) => linked.has(m.id)).map((m) => m.name),
        from: { name: author.name ?? null, address: author.address },
        to: people(row.to_json),
        cc: people(row.cc_json),
        subject: row.subject,
        threadId: row.thread_id,
        ...(detail === 'body' ? { body: row.text, attachments: this.store.attachments(row.id).map((a) => a.filename) } : {}),
      },
    };
  }
}

const acceptedAt = (intent: OutboxIntent) => (intent.status === 'accepted' ? (intent.attempts.at(-1)?.finishedAt ?? null) : null);

/** Messages to and from the official LINE, as the receiver brought them and as LINE took them from here. */
export class LineEvents implements EventSource {
  readonly kinds = ['line.received', 'line.sent'] as const;

  constructor(
    private readonly store: LineStore,
    private readonly mayOpen: (user: User) => boolean,
    private readonly link: Link,
  ) {}

  private get state(): LineState {
    return this.store.current;
  }

  private accounts(user: User) {
    return this.state.accounts.filter((a) => a.kind === 'official_account' && this.mayOpen(user) && canReadLine(this.state, user, a.id));
  }

  mayRead(user: User): boolean {
    return this.accounts(user).length > 0;
  }

  since({ at, from, user, wanted }: Look): FoundEvent[] {
    const sentFrom = oldest(from);
    const readable = new Set(this.accounts(user).map((a) => a.id));
    const titles = new Map(this.state.conversations.map((c) => [c.id, c]));
    const title = (id: string) => {
      const conv = titles.get(id);
      return conv ? shownTitle(this.state, conv) : '（見つからない会話）';
    };
    const received = this.state.messages
      .filter((m) => m.direction === 'inbound' && m.provenance.source === 'event_feed' && m.importedAt >= at && m.sentAt >= sentFrom && readable.has(m.accountId))
      .map((m): FoundEvent => ({ kind: 'line.received', ref: m.id, at: m.sentAt, title: title(m.conversationId) }));
    const sent = this.state.outbox.flatMap((o): FoundEvent[] => {
      const done = acceptedAt(o);
      return done && done >= at && readable.has(o.accountId) ? [{ kind: 'line.sent', ref: o.id, at: done, title: title(o.conversationId) }] : [];
    });
    return [...received, ...sent].filter((e) => wanted(e.kind, e.ref)).sort((a, b) => a.at.localeCompare(b.at));
  }

  /** Mailboxes are of the mail only. */
  within(): boolean {
    return true;
  }

  message({ kind, ref }: Pick<FoundEvent, 'kind' | 'ref'>, user: User, detail: GasEventDetail): Omit<GasEventMessage, 'id' | 'kind'> | null {
    const found = kind === 'line.received' ? this.received(ref) : this.sent(ref);
    const conv = found && this.state.conversations.find((c) => c.id === found.conversationId);
    const account = conv && this.accounts(user).find((a) => a.id === conv.accountId);
    if (!found || !conv || !account) return null;
    return {
      at: found.at,
      url: this.link(`/#/line/${encodeURIComponent(account.id)}?conv=${encodeURIComponent(conv.id)}`),
      line: { account: account.name, name: shownTitle(this.state, conv), conversationId: conv.id, type: found.type, ...(detail === 'body' ? { body: found.text } : {}) },
    };
  }

  private received(id: string) {
    const m = this.state.messages.find((x) => x.id === id);
    // Taken back by its sender in the meantime: not passed on either.
    if (!m || m.content.kind === 'unsent') return null;
    const type = m.content.kind === 'text' ? 'text' : m.content.kind === 'unsupported' ? m.content.mediaType : 'unknown';
    return { conversationId: m.conversationId, at: m.sentAt, type, text: m.content.kind === 'text' ? m.content.text : '' };
  }

  private sent(id: string) {
    const o = this.state.outbox.find((x) => x.id === id);
    return o ? { conversationId: o.conversationId, at: acceptedAt(o) ?? o.createdAt, type: o.body ? 'text' : 'image', text: o.body } : null;
  }
}
