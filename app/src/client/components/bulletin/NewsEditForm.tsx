import { useId, useState, type FormEvent } from 'react';
import { NEWS_AREAS, NEWS_KIND_LABELS, NEWS_KINDS, NEWS_EDIT_LIMITS, NEWS_LINKS, newsFormProblem, type NewsArea, type NewsInput, type NewsItem, type NewsKind } from '../../../shared/news';
import { toFailure } from '../../api';
import { OverLimit } from '../OverLimit';
import { bulletinApi } from './bulletinApi';

/** An access administrator corrects what the Bot wrote, in the item's place. */
export function NewsEditForm({ item, onSaved, onCancel }: { item: NewsItem; onSaved: (item: NewsItem) => void; onCancel: () => void }) {
  const id = useId();
  const [title, setTitle] = useState(item.title);
  const [body, setBody] = useState(item.body);
  const [area, setArea] = useState<NewsArea>(item.area);
  const [kind, setKind] = useState<NewsKind>(item.kind);
  const [href, setHref] = useState(item.href ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const input: NewsInput = { title: title.trim(), body: body.replace(/\r\n/g, '\n').trim(), area, kind, href: href || null };
    const problem = newsFormProblem(input);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onSaved((await bulletinApi.editNews(item.id, { ...input, hidden: item.hidden === true, expectedRevision: item.revision! })).item);
    } catch (err) {
      setError(toFailure(err).message);
      setBusy(false);
    }
  }

  return (
    <form className="bulletin-form news-form" onSubmit={submit} aria-label="News を編集" noValidate data-testid="news-form">
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="field">
        <label htmlFor={`${id}-title`}>題</label>
        <input id={`${id}-title`} type="text" value={title} onChange={(e) => setTitle(e.target.value)} data-testid="news-form-title" />
        <OverLimit label="題" value={title.trim()} max={NEWS_EDIT_LIMITS.title} />
      </div>
      <div className="field">
        <label htmlFor={`${id}-body`}>本文</label>
        <textarea id={`${id}-body`} rows={6} value={body} onChange={(e) => setBody(e.target.value)} data-testid="news-form-body" />
        <OverLimit label="本文" value={body.trim()} max={NEWS_EDIT_LIMITS.body} />
        <p className="hint">空の行で段落が分かれます。</p>
      </div>
      <div className="field-row news-form-row">
        <div className="field">
          <label htmlFor={`${id}-area`}>どの画面の話か</label>
          <select id={`${id}-area`} value={area} onChange={(e) => setArea(e.target.value as NewsArea)}>
            {NEWS_AREAS.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-kind`}>種類</label>
          <select id={`${id}-kind`} value={kind} onChange={(e) => setKind(e.target.value as NewsKind)}>
            {NEWS_KINDS.map((k) => (
              <option key={k} value={k}>
                {NEWS_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-href`}>リンク先</label>
          <select id={`${id}-href`} value={href} onChange={(e) => setHref(e.target.value)}>
            <option value="">なし</option>
            {NEWS_LINKS.map((l) => (
              <option key={l.href} value={l.href}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="form-actions">
        <button type="submit" disabled={busy} data-testid="news-form-save">
          保存
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}
