import { useState } from 'react';
import { toFailure } from './api';

/**
 * Reads on from the first page a loader brought. `next` gives the reader of the page after those read, or null at the
 * end. Another first page (a reload, another question) starts over.
 */
export function usePages<P>(first: P | null, next: (read: P[]) => (() => Promise<P>) | null) {
  const [rest, setRest] = useState<{ first: P; pages: P[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pages = first === null ? [] : [first, ...(rest?.first === first ? rest.pages : [])];
  const read = first === null ? null : next(pages);
  const more =
    first === null || read === null
      ? null
      : async () => {
          setBusy(true);
          setError(null);
          try {
            const page = await read();
            setRest({ first, pages: [...pages.slice(1), page] });
          } catch (err) {
            setError(toFailure(err).message);
          } finally {
            setBusy(false);
          }
        };
  return { pages, more, busy, error };
}
