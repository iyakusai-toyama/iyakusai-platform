import { useMemo, useState } from 'react';
import { LINE_LIMITS, type LineConversationDetail, type LineMergeTarget } from '../../shared/line';
import { api, fmtDate, toFailure } from '../api';

// Naming a conversation and showing a read-only history conversation inside a 1:1 conversation (2026-11-30).
// The server checks the grants and records both in the conversations' history; these only ask and show.

const NAME_MAX = LINE_LIMITS.nameMaxLength;
/** Conversations drawn at first in the list of まとめ先, and with each さらに表示. */
const TARGETS_STEP = 30;
const conversationLink = (accountId: string, conversationId: string) => `#/line/${encodeURIComponent(accountId)}?conv=${encodeURIComponent(conversationId)}`;

/** LINE's own name under the heading, and the form to give the conversation a name of the committee's own. */
export function ConversationName({ detail, onChanged }: { detail: LineConversationDetail; onChanged: () => void }) {
  const naming = detail.naming;
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const length = Array.from(name.trim()).length;

  async function save(next: string) {
    setBusy(true);
    setError(null);
    try {
      await api('PUT', `/api/line/conversations/${encodeURIComponent(detail.conversationId)}/name`, { name: next });
      setEditing(false);
      onChanged();
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="line-naming" data-testid="line-naming">
      {(detail.lineName || naming?.custom) && (
        <p className="hint" data-testid="line-own-name">
          {detail.lineName && <>LINE の名前: {detail.lineName}</>}
          {naming?.custom && (
            <>
              {detail.lineName ? ' ／ ' : ''}委員会で付けた名前（自動の名前は「{naming.automatic}」）
            </>
          )}
        </p>
      )}
      {naming?.canRename && !editing && (
        <button
          type="button"
          className="secondary"
          data-testid="line-rename-open"
          onClick={() => {
            setName(naming.custom ?? detail.title);
            setError(null);
            setEditing(true);
          }}
        >
          名前を変更
        </button>
      )}
      {naming?.canRename && editing && (
        <form
          className="line-rename"
          onSubmit={(e) => {
            e.preventDefault();
            void save(name);
          }}
        >
          <label>
            この会話の名前（アプリの中だけ。相手の LINE には出ません）
            <input value={name} onChange={(e) => setName(e.target.value)} disabled={busy} aria-invalid={length > NAME_MAX ? true : undefined} data-testid="line-rename-input" autoFocus />
          </label>
          {length > NAME_MAX && (
            <p className="field-error" role="alert">
              名前は {NAME_MAX} 文字までです（いま {length} 文字）。
            </p>
          )}
          <p className="hint">空にして保存すると自動の名前（{naming.automatic}）に戻ります。</p>
          <div className="actions">
            <button type="submit" disabled={busy || length > NAME_MAX} data-testid="line-rename-save">
              保存
            </button>
            {naming.custom && (
              <button type="button" className="secondary" disabled={busy} onClick={() => void save('')} data-testid="line-rename-reset">
                自動の名前に戻す
              </button>
            )}
            <button type="button" className="secondary" disabled={busy} onClick={() => setEditing(false)}>
              キャンセル
            </button>
          </div>
        </form>
      )}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

/** On a history conversation: where it is shown, or the form to show it inside a 1:1 conversation. On a 1:1: what is shown in it. */
export function HistoryMerge({ detail, onChanged }: { detail: LineConversationDetail; onChanged: () => void }) {
  const merge = detail.merge;
  const isHistory = detail.account.kind === 'legacy_archive';
  const [targets, setTargets] = useState<LineMergeTarget[] | null>(null);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(TARGETS_STEP);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useMemo(() => {
    const q = fold(query);
    return (targets ?? []).filter((t) => !q || fold(`${t.title}${t.lineName ?? ''}`).includes(q));
  }, [targets, query]);
  if (!merge) return null;
  const choice = targets?.find((t) => t.conversationId === picked) ?? null;

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      setTargets(null);
      setPicked(null);
      onChanged();
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }
  const undo = (historyId: string) => run(() => api('DELETE', `/api/line/conversations/${encodeURIComponent(historyId)}/merge`));

  async function open() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ targets: LineMergeTarget[] }>('GET', `/api/line/conversations/${encodeURIComponent(detail.conversationId)}/merge-targets`);
      setTargets(res.targets);
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }

  const errorLine = error && (
    <p className="status error" role="alert">
      {error}
    </p>
  );

  if (!isHistory) {
    if (merge.from.length === 0) return null;
    return (
      <section className="line-merge" aria-label="まとめた旧履歴" data-testid="line-merged-from">
        {merge.from.map((h) => (
          <p key={h.conversationId} className="hint">
            管理画面の旧履歴「<a href={conversationLink(h.accountId, h.conversationId)}>{h.title}</a>」（{h.messageCount} 件）をこの会話にまとめて表示しています。
            {merge.canMerge && (
              <button type="button" className="secondary" disabled={busy} onClick={() => void undo(h.conversationId)} data-testid="line-unmerge">
                まとめを解除
              </button>
            )}
          </p>
        ))}
        {errorLine}
      </section>
    );
  }

  if (merge.into) {
    return (
      <section className="line-merge" aria-label="旧履歴のまとめ" data-testid="line-merged-into">
        <p className="status info">
          この旧履歴は「<a href={conversationLink(merge.into.accountId, merge.into.conversationId)}>{merge.into.title}</a>」の会話にまとめて表示しています（一覧には出ません）。
        </p>
        {merge.canMerge && (
          <button type="button" className="secondary" disabled={busy} onClick={() => void undo(detail.conversationId)} data-testid="line-unmerge">
            まとめを解除
          </button>
        )}
        {errorLine}
      </section>
    );
  }

  if (!merge.canMerge) return null;
  return (
    <section className="line-merge" aria-label="旧履歴のまとめ" data-testid="line-merge">
      {targets === null ? (
        <>
          <p className="hint">相手との 1:1 の会話があれば、この旧履歴をその会話にまとめて表示できます。</p>
          <button type="button" className="secondary" disabled={busy} onClick={() => void open()} data-testid="line-merge-open">
            1:1 の会話にまとめる
          </button>
        </>
      ) : (
        <div className="line-merge-picker">
          <label>
            まとめ先の会話を検索
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setLimit(TARGETS_STEP);
              }}
              placeholder="名前で絞り込む"
              data-testid="line-merge-search"
            />
          </label>
          {shown.length === 0 ? (
            <p className="hint">当てはまる 1:1 の会話がありません。</p>
          ) : (
            <ul className="line-merge-targets" data-testid="line-merge-targets">
              {shown.slice(0, limit).map((t) => (
                <li key={t.conversationId}>
                  <label>
                    <input type="radio" name="line-merge-target" checked={picked === t.conversationId} onChange={() => setPicked(t.conversationId)} />
                    {t.title}
                    <span className="hint">
                      {t.lineName ? ` LINE の名前: ${t.lineName}` : ''} ID {t.maskedId}
                      {t.latestAt ? ` ・ 最新 ${fmtDate(t.latestAt)}` : ''}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {shown.length > limit && (
            <button type="button" className="secondary" onClick={() => setLimit((n) => n + TARGETS_STEP)} data-testid="line-merge-more">
              さらに表示（残り {shown.length - limit} 件）
            </button>
          )}
          {choice && (
            <div className="compose-preview" data-testid="line-merge-confirm">
              <p>
                旧履歴「{detail.title}」（{detail.messages.length} 件）を、1:1 の会話「{choice.title}」
                {choice.lineName ? `（LINE の名前: ${choice.lineName}・ID ${choice.maskedId}）` : `（ID ${choice.maskedId}）`}にまとめて表示します。
              </p>
              <p className="hint">あとで「まとめを解除」で元に戻せます。</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(() => api('PUT', `/api/line/conversations/${encodeURIComponent(detail.conversationId)}/merge`, { targetId: choice.conversationId }))}
                data-testid="line-merge-confirm-button"
              >
                まとめる
              </button>
            </div>
          )}
          <button type="button" className="secondary" disabled={busy} onClick={() => { setTargets(null); setPicked(null); }}>
            キャンセル
          </button>
        </div>
      )}
      {errorLine}
    </section>
  );
}
