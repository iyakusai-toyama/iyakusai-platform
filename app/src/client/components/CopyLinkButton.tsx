import { useEffect, useState } from 'react';
import { appLink } from '../appLink';

/** How long the button says it was copied: then it can be pressed again and say so again. */
const SAID_MS = 3000;

/**
 * リンクをコピー (2027-01-01): the address of what is open, to paste in Discord or elsewhere. Only the address: what it
 * opens (a subject, a name) is not copied with it. The two labels are as long as each other, so nothing beside it moves.
 */
export function CopyLinkButton({ href }: { href: string }) {
  const url = appLink(href, import.meta.env.BASE_URL, window.location.href);
  // Of this address: another one (the next thread in the same place) is not copied yet.
  const [result, setResult] = useState<{ url: string; ok: boolean } | null>(null);
  const shown = result?.url === url ? result : null;

  useEffect(() => {
    if (!result?.ok) return;
    const timer = window.setTimeout(() => setResult(null), SAID_MS);
    return () => window.clearTimeout(timer);
  }, [result]);

  const copy = () => {
    const done = (ok: boolean) => setResult({ url, ok });
    if (!navigator.clipboard) return done(false);
    navigator.clipboard.writeText(url).then(
      () => done(true),
      () => done(false),
    );
  };

  return (
    <>
      <button type="button" className="secondary" onClick={copy} data-testid="copy-link">
        {shown?.ok ? 'コピーしました' : 'リンクをコピー'}
      </button>
      <span className="sr-only" role="status">
        {shown?.ok ? 'リンクをコピーしました。' : ''}
      </span>
      {shown && !shown.ok && (
        <label className="copy-link-by-hand">
          <span className="field-error" role="alert">
            コピーできませんでした。下のリンクを選択してコピーしてください。
          </span>
          <input type="text" readOnly value={url} onFocus={(e) => e.currentTarget.select()} data-testid="copy-link-by-hand" />
        </label>
      )}
    </>
  );
}
