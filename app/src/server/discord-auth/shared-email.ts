import { CommitteeAddresses } from '../mailbox/addresses.js';
import type { MailboxConfig } from '../mailbox/config.js';

// Login e-mail addresses that are not one person's (2026-12-11). A login code sent to the committee's own mailbox (or a
// group) lands where other people read it: whoever reads that mailbox could sign in as the member. So a new login
// e-mail may not be such an address; one registered before this stays (it is shown as shared, and an access
// administrator removes it).
//
// The app knows the committee's addresses from mailbox.json: every mailbox (a Google Group of the committee, or the
// collector account's own), the same local part on another committee domain (domainAliases: .jp = .com) or with a
// "+tag", the account the app sends with (send.smtpUser) and the copy kept of sent mail (draftBccAddress). Any address
// on Google Groups' own domain is a group too. A group the app is not told about cannot be told apart from a person.

/** Google Groups' own domain (a group made outside a Workspace domain). */
const GROUP_DOMAIN = 'googlegroups.com';

/** True for an address that is not one person's (`email` as stored: trimmed, lower case). */
export type SharedLoginEmailCheck = (email: string) => boolean;

export function sharedLoginEmailCheck(mailbox: Pick<MailboxConfig, 'mailboxes' | 'domainAliases' | 'draftBccAddress' | 'send'> | null | undefined): SharedLoginEmailCheck {
  const addresses = mailbox ? new CommitteeAddresses(mailbox.mailboxes, mailbox.domainAliases) : null;
  const accounts = new Set([mailbox?.send?.smtp.user, mailbox?.draftBccAddress].filter((a): a is string => !!a).map((a) => addresses!.normalize(a)));
  return (email) => {
    const value = email.trim().toLowerCase();
    const domain = value.slice(value.lastIndexOf('@') + 1);
    if (domain === GROUP_DOMAIN || domain.endsWith(`.${GROUP_DOMAIN}`)) return true;
    if (!addresses) return false;
    return !!addresses.ofAddress(value) || accounts.has(addresses.normalize(value));
  };
}
