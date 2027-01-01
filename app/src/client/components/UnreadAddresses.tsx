import { parseRecipient, splitRecipients } from '../../shared/mailbox';
import type { ComposeDraft, UnreadEntry } from './mailDrafts';

// A reply to mail with an address that could not be read (2027-01-01, shared/mailAddress.ts): the entry as the mail wrote
// it, and a button for each address standing in it. Nothing is put in a field until a person chooses it, for two mail
// programs may take two different addresses out of the same entry.

/** In 「…を◯◯に入力」, with the spaces a Latin word takes. */
const FIELD_LABEL = { to: '宛先', cc: ' CC ' } as const;

export function UnreadAddresses({ entries, draft, onPick, disabled }: { entries: UnreadEntry[]; draft: Pick<ComposeDraft, 'to' | 'cc'>; onPick: (field: UnreadEntry['field'], address: string) => void; disabled: boolean }) {
  const inField = (field: UnreadEntry['field'], address: string) => splitRecipients(draft[field]).some((v) => parseRecipient(v)?.address.toLowerCase() === address);
  return (
    <ul className="unread-addresses" aria-label="アドレスを読み取れなかった表記" data-testid="compose-unread">
      {entries.map((e) => (
        <li key={`${e.field}:${e.label}:${e.written}`}>
          <span className="unread-label">元のメールの{e.label === 'CC' ? ' CC ' : e.label}の表記</span>
          <bdi className="unread-written">{e.written}</bdi>
          {e.addresses.length > 0 && (
            <span className="unread-choices">
              {e.addresses.map((address) => {
                const done = inField(e.field, address);
                return (
                  // Stays in place once pressed, so that the keyboard keeps its place.
                  <button key={address} type="button" className="secondary" aria-disabled={done || disabled} onClick={() => !done && !disabled && onPick(e.field, address)}>
                    {done ? `✓ ${address} は${FIELD_LABEL[e.field]}に入力済み` : `${address} を${FIELD_LABEL[e.field]}に入力`}
                  </button>
                );
              })}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
