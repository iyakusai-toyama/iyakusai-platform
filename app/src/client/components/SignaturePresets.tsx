import { useId, useRef, useState, type FormEvent, type RefObject } from 'react';
import { sensitiveInfo } from '../../shared/mailScreen';
import {
  cleanSignatureText,
  mailSignature,
  SIGNATURE_PRESET_LIMITS,
  STANDARD_SIGNATURE_ID,
  STANDARD_SIGNATURE_NAME,
  type SignaturePreset,
  type SignatureView,
} from '../../shared/signature';
import { api, fmtDate, toFailure } from '../api';

const PRESETS_URL = '/api/signature/presets';
const COMMITTEE_NAME = /医学薬学祭|医薬祭/;

interface Editing {
  id: string;
  isNew: boolean;
  name: string;
  text: string;
  /** A new one starts from the committee's standard signature (said under the field until it is emptied). */
  copied: boolean;
}

interface Message {
  text: string;
  error: boolean;
  /** 元に戻す after 削除. */
  undo?: { presets: SignaturePreset[]; defaultId: string | null };
}

const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);
const lineCount = (text: string) => (text ? text.split('\n').length : 0);

/**
 * The person's own mail signatures (2026-12-07: the chair asked for signatures one writes freely, several to choose
 * from): add, edit and delete them, and choose the one new mail and replies start with. The mail form switches
 * between them above 本文. The committee's standard one (made from the title and the committee's lines below) stays
 * among the choices. Saving sends the whole list (PUT /api/signature/presets).
 */
export function SignaturePresets({ view, onSaved }: { view: SignatureView; onSaved: (view: SignatureView) => void }) {
  const id = useId();
  const presets = view.presets ?? [];
  const defaultId = view.defaultPresetId ?? null;
  const standardText = mailSignature(view);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [errors, setErrors] = useState<{ name?: string; text?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const textInput = useRef<HTMLTextAreaElement>(null);
  const full = presets.length >= SIGNATURE_PRESET_LIMITS.count;
  const nameOf = (presetId: string | null) => (presetId === null ? STANDARD_SIGNATURE_NAME : (presets.find((p) => p.id === presetId)?.name ?? ''));

  async function put(nextPresets: SignaturePreset[], nextDefault: string | null): Promise<SignatureView> {
    const next = await api<SignatureView>('PUT', PRESETS_URL, { presets: nextPresets, defaultId: nextDefault });
    onSaved(next);
    return next;
  }

  /** The keyboard back to the button that opened the form (or to 追加 when that one is gone). */
  function focusLater(target: string) {
    requestAnimationFrame(() => (document.getElementById(target) ?? document.getElementById(`${id}-add`))?.focus());
  }

  async function changeDefault(value: string) {
    const nextDefault = value === STANDARD_SIGNATURE_ID ? null : value;
    setBusy(true);
    setMessage(null);
    try {
      await put(presets, nextDefault);
      setMessage({ text: `最初に入る署名を「${nameOf(nextDefault)}」に変更しました。次に開く送信の画面から使われます。`, error: false });
    } catch (error) {
      setMessage({ text: toFailure(error).message, error: true });
    } finally {
      setBusy(false);
    }
  }

  function startAdd() {
    setMessage(null);
    setErrors({});
    setEditing({ id: newId(), isNew: true, name: '', text: standardText, copied: true });
    requestAnimationFrame(() => nameInput.current?.focus());
  }

  function startEdit(p: SignaturePreset) {
    setMessage(null);
    setErrors({});
    setEditing({ id: p.id, isNew: false, name: p.name, text: p.text, copied: false });
    requestAnimationFrame(() => textInput.current?.focus());
  }

  function cancel() {
    const was = editing;
    setEditing(null);
    setErrors({});
    if (was) focusLater(was.isNew ? `${id}-add` : `${id}-edit-${was.id}`);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const name = editing.name.normalize('NFC').trim();
    const text = cleanSignatureText(editing.text);
    const found: typeof errors = {};
    if (!name) found.name = '名前を入力してください。';
    else if (Array.from(name).length > SIGNATURE_PRESET_LIMITS.name) found.name = `名前は ${SIGNATURE_PRESET_LIMITS.name} 文字までです。`;
    if (!text) found.text = '署名を入力してください。';
    else if (lineCount(text) > SIGNATURE_PRESET_LIMITS.lines) found.text = `署名は ${SIGNATURE_PRESET_LIMITS.lines} 行までです（いま ${lineCount(text)} 行）。`;
    else if (Array.from(text).length > SIGNATURE_PRESET_LIMITS.text) found.text = `署名は ${SIGNATURE_PRESET_LIMITS.text} 文字までです（いま ${Array.from(text).length} 文字）。`;
    setErrors(found);
    if (found.name || found.text) {
      requestAnimationFrame(() => (found.name ? nameInput.current : textInput.current)?.focus());
      return;
    }
    const item = { id: editing.id, name, text };
    const nextPresets = editing.isNew ? [...presets, item] : presets.map((p) => (p.id === item.id ? item : p));
    setBusy(true);
    setMessage(null);
    try {
      await put(nextPresets, defaultId);
      setEditing(null);
      setMessage({ text: editing.isNew ? `「${name}」を追加しました。送信の画面の「署名」で選べます。` : `「${name}」を保存しました。`, error: false });
      focusLater(`${id}-edit-${item.id}`);
    } catch (error) {
      setErrors({ form: toFailure(error).message });
    } finally {
      setBusy(false);
    }
  }

  async function remove(p: SignaturePreset) {
    const before = { presets, defaultId };
    setBusy(true);
    setMessage(null);
    try {
      await put(
        presets.filter((x) => x.id !== p.id),
        defaultId === p.id ? null : defaultId,
      );
      setMessage({
        text: defaultId === p.id ? `「${p.name}」を削除しました。最初に入る署名は「${STANDARD_SIGNATURE_NAME}」に戻りました。` : `「${p.name}」を削除しました。`,
        error: false,
        undo: before,
      });
      focusLater(`${id}-undo`);
    } catch (error) {
      setMessage({ text: toFailure(error).message, error: true });
    } finally {
      setBusy(false);
    }
  }

  async function undo(state: NonNullable<Message['undo']>) {
    setBusy(true);
    try {
      await put(state.presets, state.defaultId);
      setMessage({ text: '削除を取り消しました。', error: false });
    } catch (error) {
      setMessage({ text: toFailure(error).message, error: true });
    } finally {
      setBusy(false);
    }
  }

  const form = editing && (
    <PresetForm
      id={id}
      editing={editing}
      errors={errors}
      busy={busy}
      organization={view.organization}
      copiedFrom={standardText}
      nameInput={nameInput}
      textInput={textInput}
      onChange={(next) => setEditing({ ...editing, ...next })}
      onSubmit={(e) => void save(e)}
      onCancel={cancel}
    />
  );

  return (
    <section className="signature-presets" aria-labelledby={`${id}-title`} data-testid="signature-presets">
      <h4 id={`${id}-title`}>メールの署名</h4>
      <p className="hint">
        自分で書いた署名を {SIGNATURE_PRESET_LIMITS.count} 件まで追加できます。新しいメールと返信には「最初に入る署名」が入り、送信の画面の本文の上にある「署名」で切り替えられます。
      </p>
      <div className="signature-default">
        <label htmlFor={`${id}-default`}>最初に入る署名</label>
        <select id={`${id}-default`} value={defaultId ?? STANDARD_SIGNATURE_ID} onChange={(e) => void changeDefault(e.target.value)} disabled={busy || !!editing} data-testid="signature-default">
          <option value={STANDARD_SIGNATURE_ID}>{STANDARD_SIGNATURE_NAME}</option>
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      {message && (
        <p className={`status ${message.error ? 'error' : 'ok'}`} role={message.error ? 'alert' : 'status'} data-testid="signature-presets-message">
          <span>{message.text}</span>
          {message.undo && (
            <button type="button" className="quiet" id={`${id}-undo`} disabled={busy} onClick={() => void undo(message.undo!)} data-testid="signature-preset-undo">
              元に戻す
            </button>
          )}
        </p>
      )}
      <ul className="signature-preset-list">
        <li data-testid="signature-preset-standard">
          <div className="signature-preset-head">
            <strong>{STANDARD_SIGNATURE_NAME}</strong>
            {defaultId === null && <span className="signature-preset-default">最初に入る</span>}
          </div>
          <p className="hint">肩書き・自分のメールアドレス・委員会の行から作ります（下の「自分の行」と「見え方」）。</p>
        </li>
        {presets.map((p) =>
          editing?.id === p.id ? (
            <li key={p.id}>{form}</li>
          ) : (
            <li key={p.id} data-testid="signature-preset">
              <div className="signature-preset-head">
                <strong>{p.name}</strong>
                {defaultId === p.id && <span className="signature-preset-default">最初に入る</span>}
                <span className="signature-preset-actions">
                  <button type="button" className="secondary" id={`${id}-edit-${p.id}`} disabled={busy || !!editing} onClick={() => startEdit(p)} aria-label={`「${p.name}」を編集`} data-testid="signature-preset-edit">
                    編集
                  </button>
                  <button type="button" className="quiet signature-preset-delete" disabled={busy || !!editing} onClick={() => void remove(p)} aria-label={`「${p.name}」を削除`} data-testid="signature-preset-delete">
                    削除
                  </button>
                </span>
              </div>
              <pre className="mail-text signature-preview">{p.text}</pre>
            </li>
          ),
        )}
      </ul>
      {editing?.isNew
        ? form
        : !editing && (
            <div className="signature-preset-add">
              <button type="button" className="secondary" id={`${id}-add`} disabled={busy || full} onClick={startAdd} data-testid="signature-preset-add">
                ＋ 署名を追加
              </button>
              {full && <span className="hint">署名は {SIGNATURE_PRESET_LIMITS.count} 件までです。追加するときは、使わないものを削除してください。</span>}
              {view.presetsUpdatedAt && <span className="hint">最後に保存：{fmtDate(view.presetsUpdatedAt)}</span>}
            </div>
          )}
    </section>
  );
}

function PresetForm({
  id,
  editing,
  errors,
  busy,
  organization,
  copiedFrom,
  nameInput,
  textInput,
  onChange,
  onSubmit,
  onCancel,
}: {
  id: string;
  editing: Editing;
  errors: { name?: string; text?: string; form?: string };
  busy: boolean;
  organization: string;
  /** The committee's standard signature a new one starts from. */
  copiedFrom: string;
  nameInput: RefObject<HTMLInputElement | null>;
  textInput: RefObject<HTMLTextAreaElement | null>;
  onChange: (next: Partial<Editing>) => void;
  onSubmit: (e: FormEvent) => void;
  onCancel: () => void;
}) {
  const text = cleanSignatureText(editing.text);
  const lines = lineCount(text);
  const chars = Array.from(text).length;
  // Shown while writing, not blocking: the checks before sending say the same (mailScreen.ts).
  const noCommittee = !!text && !text.includes(organization) && !COMMITTEE_NAME.test(text);
  const sensitive = sensitiveInfo(text);
  // Said while the copy of the standard one is still there (its first line), not after it was written over.
  const showCopied = editing.copied && !!copiedFrom && editing.text.includes(copiedFrom.split('\n')[0] ?? '');
  const describedBy = [`${id}-text-hint`, errors.text ? `${id}-text-error` : ''].filter(Boolean).join(' ');
  return (
    <form
      className="signature-form signature-preset-form"
      noValidate
      onSubmit={onSubmit}
      aria-label={editing.isNew ? '署名を追加' : `「${editing.name}」を編集`}
      data-testid="signature-preset-form"
    >
      <h4>{editing.isNew ? '署名を追加' : '署名を編集'}</h4>
      {errors.form && (
        <p className="status error" role="alert">
          {errors.form}
        </p>
      )}
      <label htmlFor={`${id}-name`}>名前</label>
      <input
        id={`${id}-name`}
        ref={nameInput}
        type="text"
        value={editing.name}
        maxLength={SIGNATURE_PRESET_LIMITS.name}
        aria-describedby={`${id}-name-hint${errors.name ? ` ${id}-name-error` : ''}`}
        aria-invalid={errors.name ? true : undefined}
        onChange={(e) => onChange({ name: e.target.value })}
        data-testid="signature-preset-name"
      />
      <p className="hint" id={`${id}-name-hint`}>
        送信の画面の「署名」に出る名前です（例：協賛の連絡用、学内向け）。相手には見えません。
      </p>
      {errors.name && (
        <p className="field-error" id={`${id}-name-error`}>
          {errors.name}
        </p>
      )}
      <label htmlFor={`${id}-text`}>署名</label>
      <textarea
        id={`${id}-text`}
        ref={textInput}
        className="mail-text signature-preset-text"
        rows={Math.min(16, Math.max(8, lines + 1))}
        value={editing.text}
        aria-describedby={describedBy}
        aria-invalid={errors.text ? true : undefined}
        onChange={(e) => onChange({ text: e.target.value })}
        data-testid="signature-preset-text"
      />
      <p className="hint" id={`${id}-text-hint`}>
        本文の最後にこのまま入ります。{lines} 行・{chars} 文字（{SIGNATURE_PRESET_LIMITS.lines} 行・{SIGNATURE_PRESET_LIMITS.text} 文字まで）。
      </p>
      {showCopied && (
        <div className="signature-preset-copied">
          <p className="hint">委員会の標準をコピーして入れてあります。コピーした文は、あとで肩書きや委員会の行を変更しても変わりません。</p>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              onChange({ text: '', copied: false });
              requestAnimationFrame(() => textInput.current?.focus());
            }}
            data-testid="signature-preset-clear"
          >
            空にする
          </button>
        </div>
      )}
      {errors.text && (
        <p className="field-error" id={`${id}-text-error`}>
          {errors.text}
        </p>
      )}
      {noCommittee && (
        <p className="status warning" data-testid="signature-preset-no-committee">
          委員会の名前（{organization}）が入っていません。このままでも保存できますが、送信前のチェックで「署名が見当たりません」と出ます。
        </p>
      )}
      {sensitive.length > 0 && (
        <p className="status warning" data-testid="signature-preset-sensitive">
          メールに書いてよいか確認してください：{sensitive.join('、')}。署名は送るメール全部に入ります。
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="signature-preset-save">
          {busy ? '保存中…' : '保存'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}
