import { jstDate } from '../../shared/calendar.js';
import { NEWS_AREAS, NEWS_LIMITS, NEWS_LINKS, newsTextProblem, type NewsInput, type NewsStatus, type NewsSummary } from '../../shared/news.js';
import type { UpdateLogItem, UpdateTarget } from '../../shared/update-log.js';
import type { NewsReleaseRow, NewsRow, NewsStore } from './store.js';

// 事務 › News (2026-12-28, ../../../docs/news.md): which changes in production the Bot is still to write about, and what
// becomes of its answer. The changes are those of ログ › システムの更新 (the button's runs and the record placed by hand); a
// change that failed or was taken back gives nothing. The Bot is given one day's changes at a time, the oldest first.

/** ログ › システムの更新 as News reads it. */
export interface NewsSource {
  items: () => UpdateLogItem[];
  /** The other id the same change may have had: a run of the button that the record took over later. */
  aliasOf: (id: string) => string | null;
}

export interface NewsBatch {
  /** The day (Japan time) the changes went in. */
  day: string;
  releases: { id: string; at: string; target: UpdateTarget; title: string; detail: string | null; prs: { number: number; title: string }[] }[];
  /** Why the last answer for these changes could not be used, or null. */
  problem: string | null;
  /** What was put on lately (the newest first), so that nothing is told twice. */
  recent: { day: string; area: string; title: string }[];
}

/**
 * The choices the Bot writes within. How many items a day's changes give has no limit (2026-12-28, the chair): with one,
 * the changes past it were left out without a word. `items` stays for a Bot from before that, which reads it as "at most".
 */
export const NEWS_GUIDE = {
  areas: NEWS_AREAS,
  links: NEWS_LINKS,
  limits: { items: NEWS_LIMITS.batchPrs, title: NEWS_LIMITS.title, body: NEWS_LIMITS.body, paragraphs: NEWS_LIMITS.paragraphs },
} as const;

export interface NewsAnswer {
  releases: string[];
  /** written: `items`; none: nothing in the changes is for the members; failed: the Bot has no text to give. */
  outcome: 'written' | 'none' | 'failed';
  items: NewsInput[];
  reason: string | null;
}

const settled = (r: NewsReleaseRow | undefined): boolean => r !== undefined && r.state !== 'retry';

export class NewsService {
  private botSeenAt: string | null = null;

  constructor(
    readonly store: NewsStore,
    private readonly source: NewsSource,
    private readonly clock: () => string,
  ) {}

  /** The changes not dealt with yet, the oldest first. */
  private waiting(): { item: UpdateLogItem; row: NewsReleaseRow | undefined }[] {
    const known = this.store.releases();
    const from = Date.parse(this.store.since);
    const until = Date.parse(this.clock()) - NEWS_LIMITS.quietMinutes * 60_000;
    return this.source
      .items()
      .filter((i) => {
        const at = Date.parse(i.at);
        if (i.result !== 'done' || !(at >= from && at <= until) || settled(known.get(i.id))) return false;
        const alias = this.source.aliasOf(i.id);
        return !(alias && settled(known.get(alias)));
      })
      .map((item) => ({ item, row: known.get(item.id) }))
      .sort((a, b) => Date.parse(a.item.at) - Date.parse(b.item.at) || (a.item.id < b.item.id ? -1 : 1));
  }

  /** What the Bot is to write about next, or null: nothing waits, or the writing is off. */
  next(): NewsBatch | null {
    if (!this.store.writing) return null;
    const waiting = this.waiting();
    const first = waiting[0];
    if (!first) return null;
    const dayOf = (at: string) => jstDate(new Date(Date.parse(at)));
    const day = dayOf(first.item.at);
    const batch: typeof waiting = [];
    let prs = 0;
    for (const w of waiting) {
      if (dayOf(w.item.at) !== day || batch.length >= NEWS_LIMITS.batchReleases) break;
      prs += w.item.prs.length;
      if (batch.length > 0 && prs > NEWS_LIMITS.batchPrs) break;
      batch.push(w);
    }
    return {
      day,
      // One change with more pull requests than the Bot reads at a time: the titles of the rest go in its description, so
      // that none is left out without a word.
      releases: batch.map(({ item }) => {
        const rest = item.prs.slice(NEWS_LIMITS.batchPrs);
        const detail = rest.length === 0 ? item.detail : [item.detail, `ほかに入った変更：${rest.map((p) => p.title).join('／')}`].filter(Boolean).join('\n');
        return { id: item.id, at: item.at, target: item.target, title: item.title, detail, prs: item.prs.slice(0, NEWS_LIMITS.batchPrs) };
      }),
      problem: batch.map((w) => w.row?.problem).find((p) => !!p) ?? null,
      recent: this.store.list(NEWS_LIMITS.recent, true).map((n) => ({ day: dayOf(n.at), area: n.area, title: n.title })),
    };
  }

  /** The Bot's answer: null when it was taken, else why it was not. Changes dealt with meanwhile are left as they are. */
  take(answer: NewsAnswer): string | null {
    const waiting = new Map(this.waiting().map((w) => [w.item.id, w.item]));
    const items = answer.releases.map((id) => waiting.get(id));
    if (!this.store.writing || items.some((i) => i === undefined)) return 'この変更の News は、もう扱いが決まっています。';
    const now = this.clock();
    if (answer.outcome === 'none') {
      this.store.publish(answer.releases, now, [], now);
      return null;
    }
    const problem =
      answer.outcome === 'failed'
        ? (answer.reason ?? 'Bot が文章を作れませんでした。')
        : answer.items.length === 0
          ? '記事がありません。'
          : (answer.items.map((i) => newsTextProblem(i)).find((p) => p !== null) ?? null);
    if (problem) {
      this.store.refuse(answer.releases, problem, now);
      return problem;
    }
    const at = items.map((i) => i!.at).reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
    this.store.publish(answer.releases, at, answer.items, now);
    return null;
  }

  botAsked(): void {
    this.botSeenAt = this.clock();
  }

  status(): NewsStatus {
    const failed = [...this.store.releases().values()].filter((r) => r.state === 'failed');
    return { writing: this.store.writing, waiting: this.waiting().length, failed: failed.length, problem: failed.at(-1)?.problem ?? null, botSeenAt: this.botSeenAt };
  }

  /** New for this person: put on since they last opened News, for a change of the last two weeks (and not before News began). */
  unreadFor(userId: string): (item: NewsRow) => boolean {
    const seen = this.store.seenAt(userId);
    const from = Math.max(Date.parse(this.store.openedAt), Date.parse(this.clock()) - NEWS_LIMITS.freshDays * 86_400_000);
    return (item) => !item.hidden && Date.parse(item.at) >= from && (seen === null || item.publishedAt > seen);
  }

  summary(userId: string): NewsSummary {
    const isUnread = this.unreadFor(userId);
    const items = this.store.list(NEWS_LIMITS.page, false).map((row) => ({ ...row, unread: isUnread(row) }));
    return {
      unread: items.filter((i) => i.unread).length,
      items: items.slice(0, NEWS_LIMITS.homeItems).map(({ id, at, area, kind, title, unread }) => ({ id, at, area, kind, title, unread })),
    };
  }
}
