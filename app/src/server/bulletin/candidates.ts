import { randomBytes } from 'node:crypto';
import { isDateOnly, jstDate } from '../../shared/calendar.js';
import {
  BOARD_CANDIDATE_LIMITS,
  boardCandidateStatus,
  type BoardCandidateBefore,
  type BoardCandidateDraft,
  type BoardCandidateList,
  type BoardCandidateSource,
  type BoardCandidateState,
  type BoardCandidateStatus,
  type BoardReturnState,
  type BoardSearchState,
} from '../../shared/board-candidates.js';
import { BULLETIN_LISTS, bulletinPhase, BULLETIN_PHASE_LABELS } from '../../shared/bulletin.js';
import type { BulletinStore } from './store.js';

// お知らせの候補 (2026-12-28, ../../../docs/bulletin.md), in the notice board's file (bulletin.sqlite3): the searches a member
// asked for, the drafts the Bot handed in, and how far it has read (the cursor, kept here so that what it could not hand
// in is read again), and the drafts given back with a comment, each with what the Bot made of it. The tables are added to
// the file as it is: an app from before them leaves them alone.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS board_candidates(
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  important INTEGER NOT NULL,
  departments_json TEXT NOT NULL,
  ends_on TEXT,
  reason TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  found_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  search_id INTEGER NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  post_id TEXT
);
CREATE INDEX IF NOT EXISTS board_candidates_state ON board_candidates(state, found_at DESC, seq);
CREATE TABLE IF NOT EXISTS board_searches(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  state TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  given_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  finished_at TEXT,
  messages INTEGER NOT NULL DEFAULT 0,
  found INTEGER NOT NULL DEFAULT 0,
  backlog INTEGER NOT NULL DEFAULT 0,
  problem TEXT
);
CREATE TABLE IF NOT EXISTS board_returns(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_id TEXT NOT NULL,
  state TEXT NOT NULL,
  comment TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  given_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  finished_at TEXT,
  note TEXT,
  problem TEXT,
  before_json TEXT
);
CREATE INDEX IF NOT EXISTS board_returns_candidate ON board_returns(candidate_id, id);
`;
const CURSOR = 'board_candidates_cursor';

/** The Bot asks every 30 seconds: one not taken for this long is not going to be. */
const WAIT_MS = 3 * 60_000;
/** Four rounds of the AI and the reading fit in here, and so does looking things up for a draft. */
const RUN_MS = 20 * 60_000;
/** A search, or a draft given back, is given again when the Bot comes back without an answer (it was restarted), up to this many times. */
const ATTEMPTS = 3;
/** Why a draft given back was not corrected: someone dealt with it first. */
const SETTLED = '書き直す前に、この候補が処理済みになりました。';
/** How far back the Bot is told what there already is. */
const KNOWN_DAYS = 60;
const KNOWN_MAX = 1000;

export interface CandidateRow extends BoardCandidateDraft {
  id: string;
  state: BoardCandidateState;
  foundAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  postId: string | null;
}

interface RawCandidate {
  id: string;
  state: string;
  title: string;
  body: string;
  important: number;
  departments_json: string;
  ends_on: string | null;
  reason: string;
  sources_json: string;
  found_at: string;
  decided_at: string | null;
  decided_by: string | null;
  post_id: string | null;
}

const row = (r: RawCandidate): CandidateRow => ({
  id: r.id,
  state: r.state as BoardCandidateState,
  title: r.title,
  body: r.body,
  important: Number(r.important) === 1,
  departments: JSON.parse(r.departments_json) as string[],
  endsOn: r.ends_on,
  reason: r.reason,
  sources: JSON.parse(r.sources_json) as BoardCandidateSource[],
  foundAt: r.found_at,
  decidedAt: r.decided_at,
  decidedBy: r.decided_by,
  postId: r.post_id,
});

interface RawSearch {
  id: number;
  state: 'requested' | 'running' | 'done' | 'failed';
  requested_at: string;
  requested_by: string;
  given_at: string | null;
  attempts: number;
  finished_at: string | null;
  messages: number;
  found: number;
  backlog: number;
  problem: string | null;
}

export interface CandidateSearch {
  state: BoardSearchState;
  at: string | null;
  by: string | null;
  messages: number;
  found: number;
  backlog: number;
  problem: string | null;
}

/** What the Bot is given to search with. */
export interface BoardSearchOrder {
  id: number;
  /** How far each channel (its ID) and `mail` have been read: UTC times. */
  cursor: Record<string, string>;
  departments: string[];
  /** The notices for everyone and the drafts of late; only a draft still open has an id (it may be replaced). */
  known: { id: string | null; title: string; state: string }[];
}

export interface BoardSearchAnswer {
  search: number;
  outcome: 'done' | 'failed';
  items: (BoardCandidateDraft & { replaces: string | null })[];
  cursor: Record<string, string>;
  messages: number;
  backlog: number;
  reason: string | null;
}

interface RawReturn {
  id: number;
  candidate_id: string;
  state: 'requested' | 'running' | 'done' | 'failed';
  comment: string;
  requested_at: string;
  requested_by: string;
  given_at: string | null;
  attempts: number;
  finished_at: string | null;
  note: string | null;
  problem: string | null;
  before_json: string | null;
}

export interface CandidateReturn {
  state: BoardReturnState;
  comment: string;
  by: string;
  at: string;
  note: string | null;
  problem: string | null;
  before: BoardCandidateBefore | null;
}

/** What the Bot is given to correct a draft with. */
export interface BoardReviseOrder {
  id: number;
  comment: string;
  /** The user id of who gave it back (the route tells the Bot the name). */
  by: string;
  /** The comments it was corrected by before, oldest first, and what the Bot said to each. */
  earlier: string[];
  earlierNotes: (string | null)[];
  draft: BoardCandidateDraft;
  departments: string[];
}

export interface BoardReviseAnswer {
  revise: number;
  outcome: 'done' | 'failed';
  /** The draft as corrected; any after the first are new ones (a draft divided by its matters). None: it stays as it is. */
  items: BoardCandidateDraft[];
  note: string | null;
  reason: string | null;
}

/** At most `max` UTF-16 units (the unit of the notice's own limits), no half of a pair at the end. */
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '')}…`);
// eslint-disable-next-line no-control-regex
const line = (text: string, max: number): string => clip(text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(), max);
// eslint-disable-next-line no-control-regex
const block = (text: string, max: number): string => clip(text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim(), max);

export class BoardCandidates {
  constructor(
    private readonly board: BulletinStore,
    private readonly clock: () => string,
  ) {
    board.db.exec(SCHEMA);
  }

  private tx<T>(fn: () => T): T {
    this.board.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.board.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.board.db.exec('ROLLBACK');
      throw err;
    }
  }

  private today(): string {
    return jstDate(new Date(this.clock()));
  }

  // ---- the drafts

  status(c: CandidateRow): BoardCandidateStatus {
    return boardCandidateStatus(c, this.today());
  }

  get(id: string): CandidateRow | null {
    const raw = this.board.db.prepare('SELECT * FROM board_candidates WHERE id=?').get(id) as unknown as RawCandidate | undefined;
    return raw ? row(raw) : null;
  }

  private opened(): CandidateRow[] {
    return (this.board.db.prepare("SELECT * FROM board_candidates WHERE state='open' ORDER BY found_at DESC, seq, rowid").all() as unknown as RawCandidate[]).map(row);
  }

  /** open: the newest search first, in the Bot's order. handled: the latest dealt with first, the expired ones by when they were found. */
  list(list: BoardCandidateList): CandidateRow[] {
    if (list === 'open') return this.opened().filter((c) => this.status(c) === 'open');
    const settled = (this.board.db.prepare("SELECT * FROM board_candidates WHERE state<>'open' ORDER BY coalesce(decided_at, found_at) DESC, seq LIMIT ?").all(BOARD_CANDIDATE_LIMITS.handled) as unknown as RawCandidate[]).map(row);
    const at = (c: CandidateRow) => c.decidedAt ?? c.foundAt;
    return [...settled, ...this.opened().filter((c) => this.status(c) === 'expired')].sort((a, b) => at(b).localeCompare(at(a))).slice(0, BOARD_CANDIDATE_LIMITS.handled);
  }

  openTotal(): number {
    return this.list('open').length;
  }

  /** 不要, and back again. Answers the draft as it is now; one already made into a notice, or replaced, stays that. */
  decide(id: string, state: 'dismissed' | 'open', actorId: string): CandidateRow | null {
    const from = state === 'dismissed' ? 'open' : 'dismissed';
    this.board.db
      .prepare('UPDATE board_candidates SET state=?, decided_at=?, decided_by=? WHERE id=? AND state=?')
      .run(state, state === 'open' ? null : this.clock(), state === 'open' ? null : actorId, id, from);
    return this.get(id);
  }

  posted(id: string, postId: string, actorId: string): void {
    this.board.db.prepare("UPDATE board_candidates SET state='posted', decided_at=?, decided_by=?, post_id=? WHERE id=? AND state<>'posted'").run(this.clock(), actorId, postId, id);
  }

  // ---- the searches

  private last(): RawSearch | null {
    return (this.board.db.prepare('SELECT * FROM board_searches ORDER BY id DESC LIMIT 1').get() as unknown as RawSearch | undefined) ?? null;
  }

  private stateOf<S extends 'done' | 'failed'>(s: { state: S | 'requested' | 'running'; requested_at: string; given_at: string | null }): S | 'waiting' | 'running' | 'stalled' {
    const since = (at: string) => Date.parse(this.clock()) - Date.parse(at);
    if (s.state === 'requested') return this.botAtWork() || since(this.lastTaken(s.requested_at)) <= WAIT_MS ? 'waiting' : 'stalled';
    if (s.state === 'running') return since(s.given_at ?? s.requested_at) > RUN_MS ? 'stalled' : 'running';
    return s.state;
  }

  /** The Bot does one thing at a time: while it is at one (and not for too long), the others wait their turn. */
  private botAtWork(): boolean {
    const from = new Date(Date.parse(this.clock()) - RUN_MS).toISOString();
    return this.board.db.prepare("SELECT 1 FROM board_searches WHERE state='running' AND given_at>=? UNION ALL SELECT 1 FROM board_returns WHERE state='running' AND given_at>=? LIMIT 1").get(from, from) !== undefined;
  }

  /** `from`, or when the Bot last ended something, whichever is later: what waits is counted from there. */
  private lastTaken(from: string): string {
    const last = this.board.db.prepare('SELECT max(at) AS at FROM (SELECT max(finished_at) AS at FROM board_searches WHERE given_at IS NOT NULL UNION ALL SELECT max(finished_at) FROM board_returns WHERE given_at IS NOT NULL)').get() as { at: string | null };
    return last.at !== null && last.at > from ? last.at : from;
  }

  search(): CandidateSearch {
    const s = this.last();
    if (!s) return { state: 'none', at: null, by: null, messages: 0, found: 0, backlog: 0, problem: null };
    return { state: this.stateOf(s), at: s.finished_at ?? s.requested_at, by: s.requested_by, messages: Number(s.messages), found: Number(s.found), backlog: Number(s.backlog), problem: s.problem };
  }

  /** 今すぐ抽出する. While one is waiting or running, that one is it. */
  request(actorId: string): void {
    this.tx(() => {
      const s = this.last();
      const state = s ? this.stateOf(s) : 'none';
      if (state === 'waiting' || state === 'running') return;
      if (s && state === 'stalled') this.finish(s.id, 'failed', { problem: 'Bot が受け取らないまま時間が過ぎました。' });
      this.board.db.prepare("INSERT INTO board_searches(state,requested_at,requested_by) VALUES('requested',?,?)").run(this.clock(), actorId);
    });
  }

  private finish(id: number, state: 'done' | 'failed', o: { messages?: number; found?: number; backlog?: number; problem?: string | null }): void {
    this.board.db
      .prepare('UPDATE board_searches SET state=?, finished_at=?, messages=?, found=?, backlog=?, problem=? WHERE id=?')
      .run(state, this.clock(), o.messages ?? 0, o.found ?? 0, o.backlog ?? 0, o.problem ?? null, id);
  }

  private cursor(): Record<string, string> {
    const raw = this.board.db.prepare('SELECT value FROM meta WHERE key=?').get(CURSOR) as { value: string } | undefined;
    return raw ? (JSON.parse(raw.value) as Record<string, string>) : {};
  }

  /** The titles there already are: a notice for some departments only is not told (the Bot's draft is for everyone to see). */
  private known(): BoardSearchOrder['known'] {
    const today = this.today();
    const from = new Date(Date.parse(this.clock()) - KNOWN_DAYS * 86_400_000).toISOString();
    const notices = [...new Map(BULLETIN_LISTS.flatMap((l) => this.board.list(l, today)).map((p) => [p.id, p])).values()]
      .filter((p) => p.status === 'open' && p.input.departments.length === 0 && p.updatedAt >= from)
      .map((p) => ({ id: null, title: p.input.title, state: BULLETIN_PHASE_LABELS[bulletinPhase({ status: p.status, ...p.input }, today)] }));
    const drafts = (this.board.db.prepare("SELECT * FROM board_candidates WHERE state<>'replaced' AND found_at >= ? ORDER BY found_at DESC, seq").all(from) as unknown as RawCandidate[]).map(row).map((c) => {
      const open = this.status(c) === 'open';
      return { id: open ? c.id : null, title: c.title, state: open ? '候補' : c.state === 'posted' ? 'お知らせにした候補' : c.state === 'dismissed' ? '不要とした候補' : '期限が過ぎた候補' };
    });
    return [...drafts, ...notices].slice(0, KNOWN_MAX);
  }

  /** The search for the Bot, or null: nobody asked. One it was given before and did not answer is given again. */
  next(departments: string[]): BoardSearchOrder | null {
    return this.tx(() => {
      const s = this.last();
      if (!s || s.state === 'done' || s.state === 'failed') return null;
      if (Number(s.attempts) >= ATTEMPTS) {
        this.finish(s.id, 'failed', { problem: 'Bot が抽出の途中で止まりました。' });
        return null;
      }
      this.board.db.prepare("UPDATE board_searches SET state='running', given_at=?, attempts=attempts+1 WHERE id=?").run(this.clock(), s.id);
      return { id: Number(s.id), cursor: this.cursor(), departments, known: this.known() };
    });
  }

  /** The Bot's answer: null when it was taken, else why it was not. The cursor moves only with the drafts kept. */
  take(answer: BoardSearchAnswer, departments: string[]): string | null {
    return this.tx(() => {
      const s = this.last();
      if (!s || s.state !== 'running' || Number(s.id) !== answer.search) return 'この抽出は、もう終わっています。';
      if (answer.outcome === 'failed') {
        this.finish(s.id, 'failed', { backlog: answer.backlog, problem: line(answer.reason ?? '', 200) || 'Bot が候補を作れませんでした。' });
        return null;
      }
      const now = this.clock();
      let found = 0;
      for (const item of answer.items.slice(0, BOARD_CANDIDATE_LIMITS.items)) {
        const draft = this.cleaned(item, departments);
        if (!draft) continue;
        if (item.replaces) this.board.db.prepare("UPDATE board_candidates SET state='replaced', decided_at=? WHERE id=? AND state='open'").run(now, item.replaces);
        this.add(draft, now, found++, Number(s.id));
      }
      this.board.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(CURSOR, JSON.stringify(answer.cursor));
      this.finish(s.id, 'done', { messages: answer.messages, found, backlog: answer.backlog });
      return null;
    });
  }

  // ---- given back with a comment

  /** The last time this draft was given back; null: never. */
  returned(id: string): CandidateReturn | null {
    const r = this.board.db.prepare('SELECT * FROM board_returns WHERE candidate_id=? ORDER BY id DESC LIMIT 1').get(id) as unknown as RawReturn | undefined;
    if (!r) return null;
    return { state: this.stateOf(r), comment: r.comment, by: r.requested_by, at: r.finished_at ?? r.requested_at, note: r.note, problem: r.problem, before: r.before_json === null ? null : (JSON.parse(r.before_json) as BoardCandidateBefore) };
  }

  /**
   * コメントして差し戻す. not_open: it was dealt with meanwhile; pending: it is already with the Bot (the same comment of the
   * same person again, a button pressed twice, is that one).
   */
  giveBack(id: string, comment: string, actorId: string): CandidateRow | 'not_open' | 'pending' | null {
    return this.tx(() => {
      const c = this.get(id);
      if (!c) return null;
      if (this.status(c) !== 'open') return 'not_open';
      const text = block(comment, BOARD_CANDIDATE_LIMITS.comment);
      const last = this.returned(id);
      if (last?.state === 'waiting' || last?.state === 'running') return last.by === actorId && last.comment === text ? c : 'pending';
      this.board.db.prepare("UPDATE board_returns SET state='failed', finished_at=?, problem='Bot が受け取らないまま時間が過ぎました。' WHERE candidate_id=? AND state IN ('requested','running')").run(this.clock(), id);
      this.board.db.prepare("INSERT INTO board_returns(candidate_id,state,comment,requested_at,requested_by) VALUES(?,'requested',?,?,?)").run(id, text, this.clock(), actorId);
      return c;
    });
  }

  private endReturn(id: number, state: 'done' | 'failed', o: { note?: string | null; problem?: string | null; before?: BoardCandidateBefore | null }): void {
    this.board.db
      .prepare('UPDATE board_returns SET state=?, finished_at=?, note=?, problem=?, before_json=? WHERE id=?')
      .run(state, this.clock(), o.note ?? null, o.problem ?? null, o.before ? JSON.stringify(o.before) : null, id);
  }

  /** The draft for the Bot to correct now, the longest waiting first, or null. One it did not answer is given again, like a search. */
  nextReturn(departments: string[]): BoardReviseOrder | null {
    return this.tx(() => {
      const waiting = this.board.db.prepare("SELECT * FROM board_returns WHERE state IN ('requested','running') ORDER BY id").all() as unknown as RawReturn[];
      for (const r of waiting) {
        const c = this.get(r.candidate_id);
        if (!c || c.state !== 'open') this.endReturn(r.id, 'failed', { problem: SETTLED });
        else if (Number(r.attempts) >= ATTEMPTS) this.endReturn(r.id, 'failed', { problem: 'Bot が書き直しの途中で止まりました。' });
        else {
          this.board.db.prepare("UPDATE board_returns SET state='running', given_at=?, attempts=attempts+1 WHERE id=?").run(this.clock(), r.id);
          const earlier = this.board.db.prepare("SELECT comment, note FROM board_returns WHERE candidate_id=? AND id<? AND state='done' ORDER BY id").all(c.id, r.id) as { comment: string; note: string | null }[];
          const { title, body, important, departments: to, endsOn, reason, sources } = c;
          return { id: Number(r.id), comment: r.comment, by: r.requested_by, earlier: earlier.map((e) => e.comment), earlierNotes: earlier.map((e) => e.note), draft: { title, body, important, departments: to, endsOn, reason, sources }, departments };
        }
      }
      return null;
    });
  }

  /** The Bot's correction: null when it was taken, else why it was not. The draft keeps its place, its id and when it was found. */
  takeReturn(answer: BoardReviseAnswer, departments: string[]): string | null {
    return this.tx(() => {
      const r = this.board.db.prepare("SELECT * FROM board_returns WHERE id=? AND state='running'").get(answer.revise) as unknown as RawReturn | undefined;
      if (!r) return 'この差し戻しは、もう終わっています。';
      const place = this.board.db.prepare("SELECT * FROM board_candidates WHERE id=? AND state='open'").get(r.candidate_id) as unknown as (RawCandidate & { seq: number; search_id: number }) | undefined;
      if (!place) {
        this.endReturn(r.id, 'failed', { problem: SETTLED });
        return null;
      }
      if (answer.outcome === 'failed') {
        this.endReturn(r.id, 'failed', { problem: line(answer.reason ?? '', 200) || 'Bot が書き直せませんでした。' });
        return null;
      }
      const [first, ...more] = answer.items.slice(0, BOARD_CANDIDATE_LIMITS.items).flatMap((item) => this.cleaned(item, departments) ?? []);
      const old = row(place);
      const before = { title: old.title, body: old.body, important: old.important, departments: old.departments, endsOn: old.endsOn };
      let changed = false;
      if (first) {
        const { title, body, important, departments: to, endsOn } = first;
        changed = more.length > 0 || JSON.stringify({ title, body, important, departments: to, endsOn }) !== JSON.stringify(before);
        this.board.db
          .prepare('UPDATE board_candidates SET title=?, body=?, important=?, departments_json=?, ends_on=?, reason=?, sources_json=? WHERE id=?')
          .run(title, body, important ? 1 : 0, JSON.stringify(to), endsOn, first.reason, JSON.stringify(first.sources), old.id);
        for (const item of more) this.add(item, old.foundAt, Number(place.seq), Number(place.search_id));
      }
      this.endReturn(r.id, 'done', { note: line(answer.note ?? '', BOARD_CANDIDATE_LIMITS.note) || null, before: changed ? before : null });
      return null;
    });
  }

  /** What the Bot wrote, within what a notice may hold. Null: there is no title or nothing it is from. */
  private cleaned(item: BoardCandidateDraft, departments: string[]): BoardCandidateDraft | null {
    const title = line(item.title, BOARD_CANDIDATE_LIMITS.title);
    const sources = item.sources.slice(0, BOARD_CANDIDATE_LIMITS.sources).map((s) => ({ ...s, label: line(s.label, 400), author: line(s.author, 60), excerpt: block(s.excerpt, BOARD_CANDIDATE_LIMITS.excerpt) }));
    if (!title || sources.length === 0) return null;
    return {
      title,
      body: block(item.body, BOARD_CANDIDATE_LIMITS.body),
      important: item.important,
      departments: departments.filter((d) => item.departments.includes(d)),
      endsOn: item.endsOn !== null && isDateOnly(item.endsOn) && item.endsOn >= this.today() ? item.endsOn : null,
      reason: line(item.reason, BOARD_CANDIDATE_LIMITS.reason),
      sources,
    };
  }

  /** Puts one draft in the file (also the demo's). */
  add(d: BoardCandidateDraft, foundAt: string, seq: number, searchId: number): string {
    const id = `bc_${randomBytes(8).toString('hex')}`;
    this.board.db
      .prepare("INSERT INTO board_candidates(id,state,title,body,important,departments_json,ends_on,reason,sources_json,found_at,seq,search_id) VALUES(?,'open',?,?,?,?,?,?,?,?,?,?)")
      .run(id, d.title, d.body, d.important ? 1 : 0, JSON.stringify(d.departments), d.endsOn, d.reason, JSON.stringify(d.sources), foundAt, seq, searchId);
    return id;
  }
}
