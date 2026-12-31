import { useState } from 'react';
import { isLongDayOfText } from '../../../shared/dayof';

/** A text of the board; a long one is folded so that it does not push the other notices off the screen. */
export function FoldedText({ text, className, long = isLongDayOfText(text) }: { text: string; className?: string; long?: boolean }) {
  const [whole, setWhole] = useState(false);
  return (
    <>
      <p className={[className, long && !whole ? 'dayof-fold' : ''].filter(Boolean).join(' ') || undefined}>{text}</p>
      {long && (
        <button type="button" className="link-button" aria-expanded={whole} onClick={() => setWhole(!whole)}>
          {whole ? 'たたむ' : 'すべて表示'}
        </button>
      )}
    </>
  );
}
