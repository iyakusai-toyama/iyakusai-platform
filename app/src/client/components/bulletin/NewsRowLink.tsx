import { NEWS_KIND_LABELS, newsDayLabel, newsItemHref, type NewsKind, type NewsSummary } from '../../../shared/news';

export function NewsKindMark({ kind }: { kind: NewsKind }) {
  return <span className={`bulletin-mark news-kind news-kind-${kind}`}>{NEWS_KIND_LABELS[kind]}</span>;
}

/** A line of News on the home screen: its kind and title, then the day and the screen it is about. */
export function NewsRowLink({ item }: { item: NewsSummary['items'][number] }) {
  return (
    <a href={newsItemHref(item.id)} className="bulletin-row is-unread" data-testid="news-row">
      <span className="bulletin-row-title">
        <NewsKindMark kind={item.kind} />
        <span className="bulletin-row-text">{item.title}</span>
      </span>
      <span className="facts-line">
        <span>{newsDayLabel(item.at)}</span>
        <span>{item.area}</span>
      </span>
    </a>
  );
}
