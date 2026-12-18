import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

export interface BooksPageHeaderProps {
  title: string;
  purpose: string;
  /** Primary action button (at most one strong filled button per screen). */
  primary?: ReactNode;
  /** Secondary actions shown beside the primary button. */
  actions?: ReactNode;
  /** Short bullets shown inside the ? 使い方 popover. */
  help?: readonly string[];
}

/**
 * Shared header for every screen of 会計 (v2, 2026-12-18): screen name, one-line purpose, one primary CTA and an
 * optional ? 使い方 popover instead of long permanent hint paragraphs.
 */
export function BooksPageHeader({ title, purpose, primary, actions, help }: BooksPageHeaderProps) {
  const [open, setOpen] = useState(false);
  const popId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  return (
    <div className="books-v2-head">
      <div className="books-v2-head-titles">
        <h2>{title}</h2>
        <p className="books-v2-purpose">{purpose}</p>
      </div>
      <div className="books-v2-head-actions" ref={wrapRef}>
        {actions}
        {primary}
        {help && help.length > 0 && (
          <>
            <button type="button" className="secondary" aria-expanded={open} aria-controls={popId} onClick={() => setOpen((v) => !v)}>
              ？ 使い方
            </button>
            {open && (
              <div id={popId} className="books-v2-help-pop" role="region" aria-label={`${title}の使い方`}>
                <h3>{title}の使い方</h3>
                <ul>
                  {help.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
