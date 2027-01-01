import { useWatched } from './share';

/** While a master administrator looks at this page (2027-01-01): said on the page itself. It takes no clicks. */
export function LiveViewNotice() {
  const watched = useWatched();
  if (watched === null) return null;
  return (
    <div id="live-view-notice" role="status" data-testid="live-view-notice">
      {watched && <span>管理者がこの画面を見ています</span>}
    </div>
  );
}
