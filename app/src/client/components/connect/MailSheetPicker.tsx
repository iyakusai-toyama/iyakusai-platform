import { useState } from 'react';
import type { ConnectView, TablePerson } from '../../../shared/connect';
import { addressesIn, type PickedAddress } from '../../../shared/recipientLabels';
import type { MailRecipientField } from '../MailLabelPicker';
import { n } from './count';
import { MergingHint, SheetPicker, type PickedTable, type RowState, type SheetPick, type SheetTable } from './SheetPicker';

// 「シートから選ぶ」 of the mail form (2026-12-31). The rows become either one mail each, with the row's cells in the
// text (差し込み送信), or recipients of the one mail being written. The first is offered first: nobody sees another
// recipient, and the text can differ.

const INTO: Record<MailRecipientField, string> = { to: '宛先に', cc: ' CC に', bcc: ' BCC に' };

/** Whom a row of a sheet is mailed to (useSheetTable). */
export const mailRowState = (p: TablePerson): RowState =>
  p.addresses.length > 0 ? { ok: true, detail: p.addresses.map((a) => a.address).join('、'), who: p.addresses.map((a) => a.address.toLowerCase()) } : { ok: false, detail: 'メールアドレスを読み取れません', who: [] };

export function MailSheetPicker({
  view,
  pick,
  sheet,
  to,
  cc,
  bcc,
  fromAddress,
  maxRecipients,
  onAppend,
  onRemove,
  onMerge,
  privately,
  merging,
  disabled,
}: {
  view: ConnectView;
  pick: SheetPick;
  sheet: SheetTable;
  to: string;
  cc: string;
  bcc: string;
  fromAddress: string;
  maxRecipients: number;
  onAppend: (field: MailRecipientField, people: PickedAddress[]) => void;
  onRemove: (field: MailRecipientField, addresses: Set<string>) => void;
  /** One mail for each of these rows; null: not offered (a reply answers one message). */
  onMerge: ((table: PickedTable) => void) | null;
  /** 個人情報送信モード is on, which is why it is not offered. */
  privately: boolean;
  /** The mail already goes to the rows of a table: the form takes every change of the ticks at once. */
  merging: boolean;
  disabled: boolean;
}) {
  const [each, setEach] = useState(true);
  const [field, setField] = useState<MailRecipientField>('bcc');
  const [added, setAdded] = useState<{ field: MailRecipientField; addresses: Set<string>; text: string } | null>(null);

  const use = (table: PickedTable) => {
    const rows = table.people.length;
    if (merging) return <MergingHint rows={rows} />;
    const typed = addressesIn(to, cc, bcc);
    const seen = new Set(typed);
    const people = table.people.flatMap((p) => p.addresses).filter((a) => !seen.has(a.address.toLowerCase()) && !!seen.add(a.address.toLowerCase()));
    const room = maxRecipients - typed.size;
    const over = people.length > room;
    const shownAdded = added && [...added.addresses].some((a) => typed.has(a)) ? added : null;
    return (
      <>
        {onMerge && (
          <fieldset className="label-pick-source sheet-pick-use" disabled={disabled}>
            <legend>送信のしかた</legend>
            <label className="confirm-check plain">
              <input type="radio" name="sheet-use" checked={each} onChange={() => setEach(true)} data-testid="sheet-use-each" />
              <span>
                1 行に 1 通ずつ送信する（差し込み送信）<span className="hint">件名と本文に、団体名などの列の内容を入れられます。</span>
              </span>
            </label>
            <label className="confirm-check plain">
              <input type="radio" name="sheet-use" checked={!each} onChange={() => setEach(false)} data-testid="sheet-use-one" />
              <span>
                1 通を全員に送信する<span className="hint">選んだ行のアドレスを、宛先・CC・BCC のどれかに入れます。</span>
              </span>
            </label>
          </fieldset>
        )}
        {privately && (
          <p className="field-hint" data-testid="sheet-private">
            個人情報送信モードでは、1 行に 1 通ずつの差し込み送信は使えません。選んだ行のアドレスを、1 通の宛先・CC・BCC に入れられます。
          </p>
        )}
        {onMerge && each ? (
          <div className="label-pick-actions">
            <button type="button" className="secondary" onClick={() => onMerge(table)} disabled={disabled || rows === 0} data-testid="sheet-merge">
              選んだ {n(rows)} 行への差し込み送信にする
            </button>
          </div>
        ) : (
          <>
            <div className="label-pick-head">
              <label htmlFor="sheet-pick-field">入れる欄</label>
              <select id="sheet-pick-field" value={field} onChange={(e) => setField(e.target.value as MailRecipientField)} disabled={disabled} data-testid="sheet-field">
                <option value="bcc">BCC（受け取った人どうしでアドレスが見えない）</option>
                <option value="to">宛先</option>
                <option value="cc">CC</option>
              </select>
              {field === 'bcc' ? (
                !to.trim() && <p className="field-hint">宛先が空のままでは送信できません。BCC で一斉に送信するときは、宛先に差出人（{fromAddress}）を入力してください。</p>
              ) : (
                <p className="field-hint caution">{INTO[field].trim()}入れると、受け取った人どうしでお互いのアドレスが見えます。外部の相手に一斉に送信するときは BCC にします。</p>
              )}
            </div>
            <div className="label-pick-actions">
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  onAppend(field, people);
                  setAdded({ field, addresses: new Set(people.map((p) => p.address.toLowerCase())), text: `シートの ${n(people.length)} 件を${INTO[field]}入れました。` });
                }}
                disabled={disabled || people.length === 0 || over}
                data-testid="sheet-add"
              >
                {n(people.length)} 件を{INTO[field]}入れる
              </button>
              {over && (
                <p className="field-error" role="alert">
                  1 通に入れられるのは、あと {n(Math.max(0, room))} 件です（いま {n(people.length)} 件を選んでいます）。{onMerge ? '「1 行に 1 通ずつ送信する」にするか、' : ''}チェックを外して減らしてください。
                </p>
              )}
              {rows > 0 && people.length === 0 && !shownAdded && <p className="hint">選んだ行のアドレスは、もう入っています。</p>}
            </div>
          </>
        )}
        {shownAdded && (
          <p className="status ok compose-bot-used label-pick-added" role="status" data-testid="sheet-added">
            <span>{shownAdded.text}</span>
            <button
              type="button"
              className="quiet"
              onClick={() => {
                onRemove(shownAdded.field, shownAdded.addresses);
                setAdded(null);
              }}
              disabled={disabled}
            >
              取り消す
            </button>
          </p>
        )}
      </>
    );
  };

  return <SheetPicker testId="compose-sheet" view={view} pick={pick} sheet={sheet} mail nameLabel="名前の列（宛先に付ける名前）" renderUse={use} disabled={disabled} />;
}
