import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { NEWS_LIMITS, type NewsArea, type NewsInput, type NewsKind } from '../../shared/news.js';

// 掲示板 › News (2026-12-28, ../../../docs/news.md), in the notice board's file (bulletin.sqlite3): the items, which
// changes of ログ › システムの更新 are dealt with (and how), and until when each person has seen News. The tables are added
// to the file as it is: an app from before them opens it and leaves them alone. An item is never deleted (an
// administrator hides it), and a correction keeps the item as it was (news_history).

const SCHEMA = `
CREATE TABLE IF NOT EXISTS news(
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  area TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  href TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  published_at TEXT NOT NULL,
  edited_at TEXT,
  edited_by TEXT
);
CREATE INDEX IF NOT EXISTS news_at ON news(at_ms DESC, seq);
CREATE TABLE IF NOT EXISTS news_releases(
  release_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  problem TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS news_seen(user_id TEXT PRIMARY KEY, seen_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS news_history(id INTEGER PRIMARY KEY AUTOINCREMENT, news_id TEXT NOT NULL, at TEXT NOT NULL, actor_id TEXT NOT NULL, before_json TEXT NOT NULL);
`;

const META = { openedAt: 'news_opened_at', since: 'news_since', writing: 'news_writing' } as const;

/** written: an item or more; none: nothing for the members in it; retry: to be given again; failed: given up. */
export type NewsReleaseState = 'written' | 'none' | 'retry' | 'failed';

export interface NewsReleaseRow {
  id: string;
  state: NewsReleaseState;
  attempts: number;
  problem: string | null;
}

export interface NewsRow extends NewsInput {
  id: string;
  at: string;
  hidden: boolean;
  revision: number;
  publishedAt: string;
  editedAt: string | null;
  editedBy: string | null;
}

interface RawNews {
  id: string;
  at: string;
  area: string;
  kind: string;
  title: string;
  body: string;
  href: string | null;
  hidden: number;
  revision: number;
  published_at: string;
  edited_at: string | null;
  edited_by: string | null;
}

const row = (r: RawNews): NewsRow => ({
  id: r.id,
  at: r.at,
  area: r.area as NewsArea,
  kind: r.kind as NewsKind,
  title: r.title,
  body: r.body,
  href: r.href,
  hidden: Number(r.hidden) === 1,
  revision: Number(r.revision),
  publishedAt: r.published_at,
  editedAt: r.edited_at,
  editedBy: r.edited_by,
});

export interface NewsStoreOptions {
  /** The first start of News: what is put on for a change before it is not new for anyone. */
  now: string;
  /** Changes from here on are written about (the first start only; default: backfillDays before `now`). */
  since?: string;
}

export class NewsStore {
  constructor(
    private readonly db: DatabaseSync,
    options: NewsStoreOptions,
  ) {
    db.exec(SCHEMA);
    const since = options.since ?? new Date(Date.parse(options.now) - NEWS_LIMITS.backfillDays * 86_400_000).toISOString();
    const add = db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)');
    add.run(META.openedAt, options.now);
    add.run(META.since, since);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private meta(key: string): string | null {
    return (this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  get openedAt(): string {
    return this.meta(META.openedAt)!;
  }

  get since(): string {
    return this.meta(META.since)!;
  }

  get writing(): boolean {
    return this.meta(META.writing) !== 'off';
  }

  setWriting(on: boolean): void {
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(META.writing, on ? 'on' : 'off');
  }

  // ---- the changes dealt with

  releases(): Map<string, NewsReleaseRow> {
    const rows = this.db.prepare('SELECT release_id, state, attempts, problem FROM news_releases').all() as { release_id: string; state: string; attempts: number; problem: string | null }[];
    return new Map(rows.map((r) => [r.release_id, { id: r.release_id, state: r.state as NewsReleaseState, attempts: Number(r.attempts), problem: r.problem }]));
  }

  private setRelease(id: string, state: NewsReleaseState, attempts: number, problem: string | null, now: string): void {
    this.db
      .prepare('INSERT INTO news_releases(release_id,state,attempts,problem,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(release_id) DO UPDATE SET state=excluded.state, attempts=excluded.attempts, problem=excluded.problem, updated_at=excluded.updated_at')
      .run(id, state, attempts, problem, now);
  }

  /** Puts the items on (none: the changes hold nothing for the members) and marks their changes as dealt with. */
  publish(releaseIds: string[], at: string, items: NewsInput[], now: string): void {
    this.tx(() => {
      items.forEach((item, seq) => {
        this.db
          .prepare('INSERT INTO news(id,at,at_ms,seq,area,kind,title,body,href,published_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(`nw_${randomBytes(8).toString('hex')}`, at, Date.parse(at), seq, item.area, item.kind, item.title.trim(), item.body.trim(), item.href, now);
      });
      for (const id of releaseIds) this.setRelease(id, items.length > 0 ? 'written' : 'none', 0, null, now);
    });
  }

  /** An answer that could not be used: the changes are given again, or given up after the last attempt. */
  refuse(releaseIds: string[], problem: string, now: string): void {
    this.tx(() => {
      const known = this.releases();
      for (const id of releaseIds) {
        const attempts = (known.get(id)?.attempts ?? 0) + 1;
        this.setRelease(id, attempts >= NEWS_LIMITS.attempts ? 'failed' : 'retry', attempts, problem.slice(0, 300), now);
      }
    });
  }

  /** The changes given up are given to the Bot again. */
  retryFailed(now: string): number {
    return Number(this.db.prepare("UPDATE news_releases SET state='retry', attempts=0, updated_at=? WHERE state='failed'").run(now).changes);
  }

  // ---- the items

  count(withHidden: boolean): number {
    return Number((this.db.prepare(`SELECT count(*) AS n FROM news${withHidden ? '' : ' WHERE hidden=0'}`).get() as { n: number }).n);
  }

  /** The newest changes first; the items of one batch in the order they were written. */
  list(count: number, withHidden: boolean): NewsRow[] {
    return (this.db.prepare(`SELECT * FROM news${withHidden ? '' : ' WHERE hidden=0'} ORDER BY at_ms DESC, seq, id LIMIT ?`).all(count) as unknown as RawNews[]).map(row);
  }

  get(id: string): NewsRow | null {
    const raw = this.db.prepare('SELECT * FROM news WHERE id=?').get(id) as unknown as RawNews | undefined;
    return raw ? row(raw) : null;
  }

  edit(id: string, expectedRevision: number, input: NewsInput, hidden: boolean, actorId: string, now: string): NewsRow | 'conflict' | null {
    return this.tx(() => {
      const before = this.get(id);
      if (!before) return null;
      if (before.revision !== expectedRevision) return 'conflict';
      this.db.prepare('INSERT INTO news_history(news_id,at,actor_id,before_json) VALUES(?,?,?,?)').run(id, now, actorId, JSON.stringify(before));
      this.db
        .prepare('UPDATE news SET area=?,kind=?,title=?,body=?,href=?,hidden=?,revision=revision+1,edited_at=?,edited_by=? WHERE id=?')
        .run(input.area, input.kind, input.title.trim(), input.body.trim(), input.href, hidden ? 1 : 0, now, actorId, id);
      return this.get(id)!;
    });
  }

  // ---- who has seen News

  seenAt(userId: string): string | null {
    return (this.db.prepare('SELECT seen_at FROM news_seen WHERE user_id=?').get(userId) as { seen_at: string } | undefined)?.seen_at ?? null;
  }

  /** Moves the person's mark forward, never back. */
  markSeen(userId: string, seenAt: string): void {
    this.db.prepare('INSERT INTO news_seen(user_id,seen_at) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET seen_at=excluded.seen_at WHERE excluded.seen_at > news_seen.seen_at').run(userId, seenAt);
  }
}
