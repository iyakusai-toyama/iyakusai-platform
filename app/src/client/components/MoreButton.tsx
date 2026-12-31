/** The button under a list that reads on, with what usePages gives; nothing at the end of the list. */
export function MoreButton({ of: { more, busy, error }, label = 'もっと見る', className = 'secondary', testId }: { of: { more: (() => Promise<void>) | null; busy: boolean; error: string | null }; label?: string; className?: string; testId: string }) {
  return (
    <>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      {more && (
        <button type="button" className={className} onClick={() => void more()} disabled={busy} data-testid={testId}>
          {busy ? '読み込み中…' : label}
        </button>
      )}
    </>
  );
}
