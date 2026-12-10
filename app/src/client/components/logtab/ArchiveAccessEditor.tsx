import { useCallback, useState } from 'react';
import type { ArchivesAccessAnswer } from '../../../shared/archives';
import { compareDepartments, departmentChoices } from '../../../shared/departments';
import { api, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';

// Who may read the past chat logs besides the administrators (2026-12-08): departments and people, for the access
// administrators only (the server answers everyone else 404). At first the 役員会. Saved with the version read; when
// someone saved first the server answers 409 and the choice is read again.

const toggle = (list: string[], value: string) => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

export function ArchiveAccessEditor() {
  const [reload, setReload] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void reload;
      return api<ArchivesAccessAnswer>('GET', '/api/archives/access', undefined, signal);
    },
    [reload],
  );
  const current = useLoader(load);
  const [edit, setEdit] = useState<{ version: number; departments: string[]; userIds: string[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const data = current.data;
  const editing = edit && data && edit.version === data.version ? edit : null;
  const departments = editing?.departments ?? data?.departments ?? [];
  const userIds = editing?.userIds ?? data?.userIds ?? [];
  const deptChoices = [...new Set([...departmentChoices(), ...(data?.departments ?? [])])].sort(compareDepartments);
  const members = data?.members ?? [];
  const peopleChoices = [...members.map((m) => m.id), ...userIds.filter((id) => !members.some((m) => m.id === id))];
  const nameOf = (id: string) => members.find((m) => m.id === id)?.name ?? `（名簿にない人：${id}）`;
  const change = (next: { departments?: string[]; userIds?: string[] }) => {
    if (!data) return;
    setMessage(null);
    setEdit({ version: data.version, departments: next.departments ?? departments, userIds: next.userIds ?? userIds });
  };

  const save = async () => {
    if (!data || !editing) return;
    setSaving(true);
    setMessage(null);
    try {
      await api<ArchivesAccessAnswer>('PUT', '/api/archives/access', { departments: editing.departments, userIds: editing.userIds, expectedVersion: data.version });
      setEdit(null);
      setMessage({ kind: 'ok', text: '保存しました。' });
      setReload((n) => n + 1);
    } catch (err) {
      const failure = toFailure(err);
      if (failure.status === 409) {
        setEdit(null);
        setReload((n) => n + 1);
      }
      setMessage({ kind: 'error', text: failure.message });
    } finally {
      setSaving(false);
    }
  };

  return (
    <details className="logs-access" data-testid="gchat-access">
      <summary>Google Chat のログを見られる人（管理者だけが変えられます）</summary>
      {!data && <LoadStatus loader={current} what="見られる人" />}
      {data && (
        <div className="logs-access-body">
          <p className="hint">
            管理者（マスター管理者・権限設定者）はいつでも見られます。ほかに、下で選んだ部署の人と、選んだ人が見られます。
            {data.version === 0 ? '今は初めの設定（役員会）です。' : data.updatedByName ? `最後に変えた人：${data.updatedByName}` : ''}
          </p>
          {data.unreadable && (
            <p className="status error" role="alert">
              保存した設定を読めなかったため、初めの設定（役員会）で動いています（{data.unreadable}）。選び直して保存してください。
            </p>
          )}
          <fieldset>
            <legend>部署</legend>
            <div className="site-access-chips">
              {deptChoices.map((d) => (
                <label key={d} className="status-option">
                  <input type="checkbox" name="archives-dept" checked={departments.includes(d)} disabled={!data.saveable} onChange={() => change({ departments: toggle(departments, d) })} />
                  {d}
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset>
            <legend>人</legend>
            {peopleChoices.length === 0 && <p className="hint">候補がありません。</p>}
            <div className="site-access-chips">
              {peopleChoices.map((id) => (
                <label key={id} className="status-option">
                  <input type="checkbox" name="archives-person" checked={userIds.includes(id)} disabled={!data.saveable} onChange={() => change({ userIds: toggle(userIds, id) })} />
                  {nameOf(id)}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="logs-access-actions">
            <button type="button" onClick={() => void save()} disabled={!editing || saving || !data.saveable} data-testid="gchat-access-save">
              {saving ? '保存しています…' : '保存'}
            </button>
            {editing && (
              <button type="button" className="secondary" onClick={() => setEdit(null)} disabled={saving}>
                キャンセル
              </button>
            )}
          </div>
          {message && (
            <p className={message.kind === 'ok' ? 'status' : 'status error'} role={message.kind === 'ok' ? 'status' : 'alert'}>
              {message.text}
            </p>
          )}
        </div>
      )}
    </details>
  );
}
