import { useEffect, useId, useState } from 'react';
import { addressesIn, MAIL_LABEL_MESSAGES_MAX, type ContactTagRecipientsResponse, type LabelCount, type MailLabelRecipientsResponse, type PickedAddress } from '../../shared/recipientLabels';
import { api, fmtDate, toFailure } from '../api';
import { RecipientLabelPicker, type LabelPickItem } from './RecipientLabelPicker';

// 「ラベルで選ぶ」 of the mail form (2026-12-06). Two places to take people from: the contacts' tags (協賛, 確定, 飲食, …;
// the first address of each contact) and the labels of the mail received (the people a reply would go to). They go
// into BCC unless another field is chosen, so outside parties do not see each other's addresses. The mail's limit
// on recipients is kept here too: what does not fit is not put in.

export type MailRecipientField = 'to' | 'cc' | 'bcc';
type Source = 'contacts' | 'mail';

interface Loaded {
  source: Source;
  choice: string;
  labels: LabelCount[];
  people: (PickedAddress & { key: string; title: string; detail: string })[];
  notes: string[];
}

/** "…を BCC に入れる": a space around the Latin names, as elsewhere in the screens. */
const INTO: Record<MailRecipientField, string> = { to: '宛先に', cc: ' CC に', bcc: ' BCC に' };
const n = (v: number) => v.toLocaleString('ja-JP');

function query(source: Source, chosen: string[]): string {
  const key = source === 'contacts' ? 'tag' : 'label';
  const params = chosen.map((l) => `${key}=${encodeURIComponent(l)}`).join('&');
  return `${source === 'contacts' ? '/api/contacts/recipients' : '/api/mail/label-recipients'}${params ? `?${params}` : ''}`;
}

function fromContacts(r: ContactTagRecipientsResponse): Pick<Loaded, 'labels' | 'people' | 'notes'> {
  return {
    labels: r.tags,
    people: r.items.map((c) => ({ key: c.contactId, title: c.organization ? `${c.name}（${c.organization}）` : c.name, detail: c.address, name: c.name, address: c.address })),
    notes: r.withoutAddress > 0 ? [`アドレスの無い連絡先 ${n(r.withoutAddress)} 件は入りません。`] : [],
  };
}

function fromMail(r: MailLabelRecipientsResponse): Pick<Loaded, 'labels' | 'people' | 'notes'> {
  const notes = r.messages > 0 ? [`${n(r.messages)} 通のメールの相手です。`] : [];
  if (r.skipped > 0) notes.push(`${n(r.skipped)} 通は、差出人が分からない（グループ経由など）ため相手を取れませんでした。`);
  if (r.truncated) notes.push(`新しい ${n(MAIL_LABEL_MESSAGES_MAX)} 通だけを見ています。`);
  return {
    labels: r.labels,
    people: r.items.map((p) => ({ key: p.address.toLowerCase(), title: p.name ?? p.address, detail: `${p.name ? `${p.address}・` : ''}${n(p.messages)} 通・最終 ${fmtDate(p.latestAt)}`, name: p.name ?? '', address: p.address })),
    notes,
  };
}

export function MailLabelPicker({
  idPrefix,
  to,
  cc,
  bcc,
  fromAddress,
  maxRecipients,
  onAppend,
  onRemove,
  disabled,
  mailLabels = true,
}: {
  idPrefix: string;
  to: string;
  cc: string;
  bcc: string;
  fromAddress: string;
  maxRecipients: number;
  onAppend: (field: MailRecipientField, people: PickedAddress[]) => void;
  onRemove: (field: MailRecipientField, addresses: Set<string>) => void;
  disabled: boolean;
  /** The labels of received mail as a second place to pick from; false (the demo's sending): the contacts' tags only. */
  mailLabels?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<Source>('contacts');
  const [field, setField] = useState<MailRecipientField>('bcc');
  const [chosen, setChosen] = useState<string[]>([]);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<{ choice: string; text: string } | null>(null);
  const [added, setAdded] = useState<{ field: MailRecipientField; addresses: Set<string>; text: string } | null>(null);
  const fieldId = useId();
  const choice = `${source}\u0000${chosen.join('\u0000')}`;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const labels = [...chosen];
    api<ContactTagRecipientsResponse | MailLabelRecipientsResponse>('GET', query(source, labels), undefined, controller.signal).then(
      (r) => {
        const made = source === 'contacts' ? fromContacts(r as ContactTagRecipientsResponse) : fromMail(r as MailLabelRecipientsResponse);
        setLoaded({ source, choice, ...made });
        setError(null);
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        const failure = toFailure(err);
        setError({ choice, text: failure.status === 404 ? 'ラベルで選ぶ機能は使えません。' : failure.message });
      },
    );
    return () => controller.abort();
    // `choice` names the source and the labels.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, choice]);

  const typed = addressesIn(to, cc, bcc);
  // Labels stay on screen while the people of a new choice load.
  const labels = loaded && loaded.source === source ? loaded.labels : null;
  const current = loaded && loaded.choice === choice ? loaded : null;
  const items: LabelPickItem[] | null = chosen.length === 0 ? [] : current ? current.people.map((p) => ({ key: p.key, title: p.title, detail: p.detail, present: typed.has(p.address.toLowerCase()) })) : null;
  const shownError = error && error.choice === choice ? error.text : null;

  function add(keys: string[]) {
    if (!current) return;
    const wanted = new Set(keys);
    const seen = new Set(typed);
    const people: PickedAddress[] = [];
    for (const p of current.people) {
      const k = p.address.toLowerCase();
      if (!wanted.has(p.key) || seen.has(k)) continue;
      seen.add(k);
      people.push({ name: p.name, address: p.address });
    }
    if (people.length === 0) return;
    onAppend(field, people);
    setAdded({ field, addresses: new Set(people.map((p) => p.address.toLowerCase())), text: `${chosen.map((l) => `「${l}」`).join('かつ')}の ${n(people.length)} 件を${INTO[field]}入れました。` });
  }

  const head = (
    <div className="label-pick-head">
      {mailLabels ? (
        <fieldset className="label-pick-source" disabled={disabled}>
          <legend>どのラベルから選ぶか</legend>
          {(
            [
              ['contacts', '連絡先のタグ'],
              ['mail', '受信メールのラベル'],
            ] as const
          ).map(([value, name]) => (
            <label key={value} className="confirm-check plain">
              <input
                type="radio"
                name={`${idPrefix}-label-source`}
                value={value}
                checked={source === value}
                onChange={() => {
                  setSource(value);
                  setChosen([]);
                }}
                data-testid={`label-source-${value}`}
              />
              {name}
            </label>
          ))}
        </fieldset>
      ) : (
        <p className="field-hint">連絡先のタグから選びます。</p>
      )}
      <label htmlFor={fieldId}>入れる欄</label>
      <select id={fieldId} value={field} onChange={(e) => setField(e.target.value as MailRecipientField)} disabled={disabled} data-testid="label-pick-field">
        <option value="bcc">BCC（受け取った人どうしでアドレスが見えない）</option>
        <option value="to">宛先</option>
        <option value="cc">CC</option>
      </select>
      {field === 'bcc' ? (
        !to.trim() && <p className="field-hint">宛先が空のままなら、宛先には差出人（{fromAddress}）が自動で入ります。</p>
      ) : (
        <p className="field-hint caution">{INTO[field].trim()}入れると、受け取った人どうしでお互いのアドレスが見えます。外部の相手に一斉に送信するときは BCC にします。</p>
      )}
    </div>
  );

  return (
    <RecipientLabelPicker
      testId="compose-labels"
      summary="ラベルで選ぶ"
      onOpen={() => setOpen(true)}
      head={head}
      labels={labels}
      unit={source === 'contacts' ? '件' : '通'}
      itemUnit="件"
      noLabels={source === 'contacts' ? 'アドレスのある連絡先に、タグがまだありません。' : '受信メールに、ラベルがまだありません。'}
      chosen={chosen}
      onChosen={setChosen}
      items={items}
      notes={current && chosen.length > 0 && current.notes.length > 0 ? current.notes.map((t) => <p key={t} className="field-hint">{t}</p>) : null}
      error={shownError}
      // With To left empty the From address takes one of the places (toOrSender).
      room={maxRecipients - typed.size - (field === 'bcc' && !to.trim() ? 1 : 0)}
      addLabel={(count) => `${n(count)} 件を${INTO[field]}入れる`}
      onAdd={add}
      added={
        added && [...added.addresses].some((a) => typed.has(a))
          ? {
              text: added.text,
              onUndo: () => {
                onRemove(added.field, added.addresses);
                setAdded(null);
              },
            }
          : null
      }
      disabled={disabled}
    />
  );
}
