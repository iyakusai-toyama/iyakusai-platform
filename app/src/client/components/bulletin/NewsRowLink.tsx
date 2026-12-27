import { NEWS_KIND_LABELS, newsDayLabel, newsItemHref, type NewsKind, type NewsSummary } from '../../../shared/news';

export function NewsKindMark({ kind }: { kind: NewsKind }) {
  return <span className={`bulletin-mark news-kind news-kind-${kind}`}>{NEWS_KIND_LABELS[kind]}</span>;
}

/** A line of News on the home screen: whether it is new, its kind and title, then the day and the screen it is about. */
export function NewsRowLink({ item }: { item: NewsSummary['items'][number] }) {
  return (
    <a href={newsItemHref(item.id)} className={`bulletin-row ${item.unread ? 'is-unread' : ''}`} data-testid="news-row">
      <span className="bulletin-row-title">
        {item.unread && <span className="bulletin-mark bulletin-mark-new">新着</span>}
        <NewsKindMark kind={item.kind} />
        <span className="bulletin-row-text">{item.title}</span>
      </span>
      <span className="facts-line">
        <span>News</span>
        <span>{item.area}</span>
        <span>{newsDayLabel(item.at)}</span>
      </span>
    </a>
  );
}
