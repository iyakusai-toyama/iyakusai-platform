// Picking recipients by label (2026-12-06). The official LINE send form takes the people whose conversations carry
// the chosen labels (飲食, a group's name, …); the mail form takes either the contacts with the chosen tags or the
// people who wrote the mail with the chosen labels. Either way the labels only fill the ordinary fields: the people
// show as chips or as addresses and can be taken out one by one, and what is sent is checked as before.
// Several labels chosen together mean every one of them (飲食 and 確定), as the list filters do.
import { recipientText } from './contacts.js';
import { LINE_LABEL_KINDS } from './lineLabels.js';
import { parseRecipient, splitRecipients } from './mailbox.js';

export interface LabelCount {
  label: string;
  count: number;
}

/** Labels one request names: the size of a request (they are in its address), not a rule of the screen. */
export const RECIPIENT_LABELS_MAX = 200;

const KIND_ORDER = new Map<string, number>(LINE_LABEL_KINDS.map((k, i) => [k, i]));

/** The exhibit categories first in their own order, then the most used, then by name. */
export function sortLabelCounts(counts: LabelCount[]): LabelCount[] {
  return [...counts].sort((a, b) => {
    const ka = KIND_ORDER.get(a.label) ?? Infinity;
    const kb = KIND_ORDER.get(b.label) ?? Infinity;
    if (ka !== kb) return ka - kb;
    return b.count - a.count || a.label.localeCompare(b.label, 'ja');
  });
}

/** Labels in use among these people, each with how many carry it. */
export function labelCounts(people: readonly { labels?: readonly string[] | undefined }[]): LabelCount[] {
  const counts = new Map<string, number>();
  for (const p of people) for (const l of new Set(p.labels ?? [])) counts.set(l, (counts.get(l) ?? 0) + 1);
  return sortLabelCounts([...counts.entries()].map(([label, count]) => ({ label, count })));
}

/** People that carry every chosen label (nobody when none is chosen), in the order given. */
export function withAllLabels<T extends { labels?: readonly string[] | undefined }>(people: readonly T[], chosen: readonly string[]): T[] {
  if (chosen.length === 0) return [];
  return people.filter((p) => chosen.every((l) => p.labels?.includes(l)));
}

// ---- the mail form's fields

export interface PickedAddress {
  name: string;
  address: string;
}

/** Addresses already typed in these fields, in lower case. */
export function addressesIn(...fields: string[]): Set<string> {
  const out = new Set<string>();
  for (const text of fields) {
    for (const v of splitRecipients(text)) {
      const r = parseRecipient(v);
      if (r) out.add(r.address.toLowerCase());
    }
  }
  return out;
}

/** The field with these recipients written at the end, "名前 <address>" each. */
export function appendRecipients(text: string, add: readonly PickedAddress[]): string {
  if (add.length === 0) return text;
  const before = text.replace(/[\s,;、，；]+$/, '');
  const written = add.map((a) => recipientText(a.name, a.address)).join(', ');
  return before ? `${before}, ${written}` : written;
}

/** The field without these addresses (taking back what was put in); the rest stays as typed. */
export function removeRecipients(text: string, addresses: ReadonlySet<string>): string {
  const kept = splitRecipients(text).filter((v) => {
    const r = parseRecipient(v);
    return !r || !addresses.has(r.address.toLowerCase());
  });
  return kept.join(', ');
}

// ---- answers of the server

/** GET /api/contacts/recipients: the tags of contacts that have an address, and the contacts with every chosen tag. */
export interface ContactTagRecipientsResponse {
  /** Each tag with the contacts carrying it that have a mail address. */
  tags: LabelCount[];
  /** Contacts with every chosen tag and an address: the first address of each. */
  items: { contactId: string; name: string; organization: string; address: string }[];
  /** Contacts with every chosen tag but no address (left out). */
  withoutAddress: number;
}

/**
 * GET /api/mail/label-recipients: the labels of the mail this person reads, and for the chosen ones, the people a
 * reply would go to (Reply-To, else the author a group passed on, else From); for the committee's own mail, the
 * people it was sent to. Committee addresses are never offered.
 */
export interface MailLabelRecipientsResponse {
  /** Each label with how many messages carry it. */
  labels: LabelCount[];
  items: { name: string | null; address: string; messages: number; latestAt: string }[];
  /** Messages with every chosen label that were looked at. */
  messages: number;
  /** Messages that gave nobody: the author is not known (a group rewrote From), or only committee addresses. */
  skipped: number;
  /** Only the newest messages were looked at. */
  truncated: boolean;
}

/** Messages looked at for one choice of mail labels (the newest first). */
export const MAIL_LABEL_MESSAGES_MAX = 2000;
