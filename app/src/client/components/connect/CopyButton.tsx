import { useState } from 'react';

/** Copies a text and says so beside the button; when the browser does not let it, what to do instead. */
export function CopyButton({ text, label = 'コピー', failed, testid }: { text: string; label?: string; failed: string; testid?: string }) {
  // Of this text: another one is not copied yet.
  const [copied, setCopied] = useState<{ text: string; ok: boolean } | null>(null);
  const said = copied?.text === text ? copied : null;
  const copy = () => {
    const done = (ok: boolean) => setCopied({ text, ok });
    if (!navigator.clipboard) return done(false);
    navigator.clipboard.writeText(text).then(
      () => done(true),
      () => done(false),
    );
  };
  return (
    <>
      <button type="button" className="secondary" onClick={copy} data-testid={testid}>
        {label}
      </button>
      {said && (
        <span className={said.ok ? 'hint' : 'field-error'} role="status">
          {said.ok ? 'コピーしました。' : failed}
        </span>
      )}
    </>
  );
}
