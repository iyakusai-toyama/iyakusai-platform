import { fmtListDate } from '../../api';
import { BULLETIN_PHASE_LABELS, bulletinAudienceLabel, bulletinPeriodLabel, type BulletinListItem } from '../../../shared/bulletin';
import { boardPostHref } from './bulletinApi';

// Apart from the board's screen (2026-12-18, #315): the home lists the notices too, without loading the board's code.

/** A row of a list of notices (the board and the home screen): marks, the title, then who it is for and until when. */
export function BulletinRowLink({ item, selected = false, showPhase = false }: { item: BulletinListItem; selected?: boolean; showPhase?: boolean }) {
  return (
    <a href={boardPostHref(item.id)} className={`bulletin-row ${item.unread ? 'is-unread' : ''}`} aria-current={selected ? 'true' : undefined} data-testid="bulletin-row">
      <span className="bulletin-row-title">
        {item.unread && <span className="bulletin-mark bulletin-mark-new">新着</span>}
        {item.important && <span className="bulletin-mark bulletin-mark-important">重要</span>}
        {showPhase && item.phase === 'withdrawn' && <span className={`bulletin-phase bulletin-phase-${item.phase}`}>{BULLETIN_PHASE_LABELS[item.phase]}</span>}
        <span className="bulletin-row-text">{item.title}</span>
      </span>
      {item.excerpt && <span className="bulletin-row-excerpt">{item.excerpt}</span>}
      <span className="facts-line">
        <span>対象：{bulletinAudienceLabel(item.departments)}</span>
        <span>{bulletinPeriodLabel(item.startsOn, item.endsOn)}</span>
        <span>
          {item.authorName}・{fmtListDate(item.announcedAt)}
        </span>
      </span>
    </a>
  );
}
