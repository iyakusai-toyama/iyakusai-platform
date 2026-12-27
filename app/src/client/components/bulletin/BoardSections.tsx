import { BOARD_HREF } from '../../../shared/bulletin';
import { NEWS_HREF } from '../../../shared/news';

/**
 * The board's two parts (2026-12-28): お知らせ, the members' notices, and News, what changed in the system. Drawn like the
 * sections of ログ and Bot: buttons under the row of 事務, which is underlined.
 */
export function BoardSections({ current, unreadNews }: { current: 'notices' | 'news'; unreadNews: number }) {
  return (
    <nav className="bot-sections board-sections" aria-label="掲示板の種類">
      <ul>
        <li>
          <a href={BOARD_HREF} aria-current={current === 'notices' ? 'page' : undefined} data-testid="board-section-notices">
            お知らせ
          </a>
        </li>
        <li>
          <a href={NEWS_HREF} aria-current={current === 'news' ? 'page' : undefined} data-testid="board-section-news">
            News
            {unreadNews > 0 && (
              <span className="count-badge" aria-label={`新着 ${unreadNews} 件`}>
                {unreadNews}
              </span>
            )}
          </a>
        </li>
      </ul>
    </nav>
  );
}
