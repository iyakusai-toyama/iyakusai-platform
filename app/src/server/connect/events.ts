import { randomBytes } from 'node:crypto';
import { GAS_EVENT_KINDS, isMailEvent, webAppProblem, type GasEventKind, type GasEventMessage, type GasEventState, type GasListener, type GasListenerEvent, type GasListenerInput, type GasListenerSaved, type GasListenersResponse } from '../../shared/gasEvents.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import type { ApprovalNotifier } from '../mailbox/approval-notice.js';
import type { People, Standing } from '../mailbox/service.js';
import { postEvent, proofOf, signedEvent, type Fetch } from './event-post.js';
import type { EventSource } from './event-sources.js';
import { EventStore, type EventRow, type ListenerRow } from './event-store.js';
import type { ConnectStore } from './store.js';

// Telling the committee's Google Apps Script of mail and official LINE messages (2027-01-01, ../../../docs/connect.md):
// a member gives the address of a web app and says what it is told. The mailbox and the official LINE are looked
// through every few seconds for what is new; each event is written down and then told, one after another for each
// address, until the program says that it has it. A listener belongs to a member and tells only what that member may
// read, as it is at each event, and only a program that showed that it holds the listener's key.

/** Looked through again: a mail is stored with the time its sending began, a minute or more before. */
const OVERLAP_MS = 10 * 60_000;
const MINUTE = 60_000;
/** The waits before the tries after the first one, about two days in all; then a person decides. */
const WAITS_MS = [1, 5, 15, 60, 180, 360, 720, 1440].map((m) => m * MINUTE);
/** After a try that did not get through, the others for the same address wait too. */
const HOLD_MS = MINUTE;
/** From this try on the person in charge is told (about twenty minutes after the first). */
const TELL_FROM_TRY = 4;
const TELL_AGAIN_MS = 24 * 60 * MINUTE;
const KEPT_MS = 30 * 24 * 60 * MINUTE;
const SHOWN = 10;

/** Without anything new, how far the look went is written down this often: well within OVERLAP_MS. */
const NOTED_MS = MINUTE;
/** Whether someone whose events stand still is a member again is asked this often. */
const ASK_AGAIN_MS = 10 * MINUTE;

const NOT_CHECKED = '担当者がいまも委員会のメンバーかどうかを確認できません。';
const GONE = '元のメールかメッセージが見つからないため、知らせていません。';
const NOT_CHOSEN = '知らせるときや受信箱を変えたため、知らせていません。';
const NOT_READ = '見る権限のない知らせは選べません。チェックを外してください。';
const NOT_MADE = 'アプリの中で問題が起き、知らせる内容を用意できませんでした。続くときは、システムの担当に連絡してください。';

export const GAS_LISTENER_ID = /^gl_[0-9a-f]{24}$/;

const validation = (message: string, field: string) => new DomainError('validation', message, { field });

export interface EventDeps {
  store: ConnectStore;
  people: People;
  standing: Standing;
  /** What there is on this server: the mail, and the official LINE once its routes are made. */
  sources: EventSource[];
  mailboxes: readonly { id: string; name: string }[];
  notifier: ApprovalNotifier | null;
  /** Null: nothing leaves this server, and everything counts as taken (the demo). */
  fetch: Fetch | null;
  now: () => number;
}

export class GasEvents {
  private readonly data: EventStore;
  private readonly running = new Map<string, Promise<void>>();
  private readonly stop = new AbortController();
  /** Who turned out to be no member, also while their account stands. */
  private readonly gone = new Set<string>();
  private readonly askedAt = new Map<string, number>();
  private forgotten = 0;

  constructor(private readonly deps: EventDeps) {
    this.data = new EventStore(deps.store);
  }

  private at(ms = this.deps.now()): string {
    return new Date(ms).toISOString();
  }

  // ---- who may read what

  private readable(user: User): GasEventKind[] {
    if (user.disabled) return [];
    const kinds = new Set(this.deps.sources.filter((s) => s.mayRead(user)).flatMap((s) => s.kinds));
    return GAS_EVENT_KINDS.filter((k) => kinds.has(k));
  }

  private kinds(row: ListenerRow): GasEventKind[] {
    return JSON.parse(row.events_json) as GasEventKind[];
  }

  private readsAll(user: User, row: ListenerRow): boolean {
    const own = this.readable(user);
    return this.kinds(row).every((k) => own.includes(k));
  }

  /** What can be told from this server now: the official LINE may be off, and its events wait until it is back. */
  private offered(): GasEventKind[] {
    return GAS_EVENT_KINDS.filter((k) => this.source(k));
  }

  /** The person in charge, while they are a member who may read all it tells of from here. */
  private owner(row: ListenerRow): User | null {
    const user = this.deps.people.lookup(row.owner_id);
    if (!user || user.disabled || this.gone.has(user.id)) return null;
    const own = this.readable(user);
    return this.kinds(row).every((k) => own.includes(k) || !this.source(k)) ? user : null;
  }

  // ---- the settings

  private event(e: EventRow): GasListenerEvent {
    return { id: e.id, kind: e.kind, at: e.at, title: e.title, state: e.state, reason: e.reason };
  }

  private view(user: User, row: ListenerRow): GasListener {
    const active = this.owner(row) !== null;
    const mine = row.owner_id === user.id;
    const theirs = mine || user.canManageAccess;
    const waiting = this.data.count(row.id, 'waiting');
    const list = (states: GasEventState[]) => (mine ? this.data.latest(row.id, states, SHOWN).map((e) => this.event(e)) : []);
    return {
      id: row.id,
      name: row.name,
      // Who only may take it over sees that it is there, not where it leads.
      url: theirs ? row.url : '',
      events: this.kinds(row),
      unavailable: this.kinds(row).filter((k) => !this.source(k)),
      mailboxId: row.mailbox_id,
      mailboxName: row.mailbox_id === null ? null : (this.deps.mailboxes.find((m) => m.id === row.mailbox_id)?.name ?? '（今は使えない受信箱）'),
      detail: row.detail,
      ownerName: this.deps.people.lookup(row.owner_id)?.displayName ?? '（不明な利用者）',
      mine,
      active,
      mayTakeOver: !active && !mine && this.readsAll(user, row),
      mayDelete: theirs,
      createdAt: row.created_at,
      trouble: active && waiting > 0 && row.trouble && row.trouble_at && row.hold_until ? { reason: row.trouble, at: row.trouble_at, nextAt: this.nextTry(row) } : null,
      waiting,
      failed: list(['failed']),
      failedCount: this.data.count(row.id, 'failed'),
      recent: list(['sent', 'dropped']),
    };
  }

  private nextTry(row: ListenerRow): string {
    const next = this.data.nextDue(row.id, this.offered()) ?? row.hold_until!;
    return next > row.hold_until! ? next : row.hold_until!;
  }

  /** A person's own; those that stand still, for whoever may go on with them; and all of them for those who give the rights, since each sends the committee's mail on. */
  settings(user: User): GasListenersResponse {
    const theirs = (row: ListenerRow) => row.owner_id === user.id || (!user.disabled && user.canManageAccess) || (!this.owner(row) && this.readsAll(user, row));
    return { listeners: this.data.listeners().filter(theirs).map((row) => this.view(user, row)), events: this.readable(user), mailboxes: this.deps.mailboxes.map(({ id, name }) => ({ id, name })) };
  }

  /** `row`: what is changed; what it was told of stays chosen while this server has none of it. */
  private checked(user: User, input: GasListenerInput, row?: ListenerRow): Pick<ListenerRow, 'name' | 'url' | 'events_json' | 'mailbox_id' | 'detail'> {
    const own = [...this.readable(user), ...(row ? this.kinds(row).filter((k) => !this.source(k)) : [])];
    const events = GAS_EVENT_KINDS.filter((k) => input.events.includes(k));
    if (events.length === 0) throw validation('知らせるものを 1 つ以上選んでください。', 'events');
    if (events.some((k) => !own.includes(k))) throw new DomainError('forbidden', NOT_READ);
    const url = input.url.trim();
    const problem = webAppProblem(url);
    if (problem) throw validation(problem, 'url');
    const mailbox = events.some(isMailEvent) ? input.mailboxId : null;
    if (mailbox !== null && !this.deps.mailboxes.some((m) => m.id === mailbox)) throw validation('受信箱が見つかりません。選び直してください。', 'mailboxId');
    return { name: input.name, url, events_json: JSON.stringify(events), mailbox_id: mailbox, detail: input.detail };
  }

  create(user: User, input: GasListenerInput): GasListenerSaved {
    const checked = this.checked(user, input);
    const id = `gl_${randomBytes(12).toString('hex')}`;
    const secret = randomBytes(32).toString('base64url');
    const at = this.at();
    this.data.addListener({ id, ...checked, secret, owner_id: user.id, created_at: at, from_at: at, scanned_at: at });
    return this.saved(user, id, secret);
  }

  private saved(user: User, id: string, key?: string): GasListenerSaved {
    const row = this.data.listener(id);
    return { listener: row && this.view(user, row), ...(key ? { key } : {}) };
  }

  private mine(user: User, id: string): ListenerRow {
    const row = this.data.listener(id);
    if (!row || row.owner_id !== user.id) throw notFound();
    return row;
  }

  update(user: User, id: string, input: GasListenerInput): GasListenerSaved {
    const row = this.mine(user, id);
    const checked = this.checked(user, input, row);
    const before = this.kinds(row);
    const more = input.events.some((k) => !before.includes(k)) || (row.mailbox_id !== null && checked.mailbox_id !== row.mailbox_id);
    const owner = more ? this.owner(row) : null;
    if (owner) {
      // What came in since the last look is still of what was chosen until now.
      try {
        this.look(row, owner);
      } catch (err) {
        failed(err);
      }
    }
    // Told from now on: what came in before it was chosen is not.
    this.data.changeListener(id, { ...checked, ...(more ? { from_at: this.at() } : {}) });
    if (checked.url !== row.url) this.provenAnew(id);
    return this.saved(user, id);
  }

  /** The program is asked to show that it holds the key, at once; then what waits goes. */
  private provenAnew(id: string): void {
    this.data.changeListener(id, { proven: 0, hold_until: null, trouble: null, trouble_at: null });
    this.data.again(id, ['waiting'], this.at());
  }

  /** Signed with it from now on: the program does not take anything until it has the new one. */
  newKey(user: User, id: string): GasListenerSaved {
    this.mine(user, id);
    const secret = randomBytes(32).toString('base64url');
    this.data.changeListener(id, { secret });
    this.provenAnew(id);
    return this.saved(user, id, secret);
  }

  remove(user: User, id: string): GasListenerSaved {
    const row = this.data.listener(id);
    if (!row || (row.owner_id !== user.id && (user.disabled || !user.canManageAccess))) throw notFound();
    this.data.removeListener(id);
    return { listener: null };
  }

  /** Another who may read it all goes on with it, with a key of its own; it goes on where it stopped. */
  takeOver(user: User, id: string): GasListenerSaved {
    const row = this.data.listener(id);
    if (!row || row.owner_id === user.id || this.owner(row) || !this.readsAll(user, row)) throw notFound();
    const secret = randomBytes(32).toString('base64url');
    this.data.changeListener(id, { owner_id: user.id, secret, noticed_at: null, stopped_at: null });
    this.provenAnew(id);
    return this.saved(user, id, secret);
  }

  /** One word to the program, to see that it answers. What waited because it did not goes at once. */
  async test(user: User, id: string): Promise<GasListenerSaved> {
    const row = this.mine(user, id);
    const problem = await this.prove(row);
    if (!problem && this.sameProgram(row)) this.goOn(id, ['waiting']);
    return { ...this.saved(user, id), problem };
  }

  /** What was given up is told after all. */
  resend(user: User, id: string): GasListenerSaved {
    this.mine(user, id);
    this.goOn(id, ['failed', 'waiting']);
    return this.saved(user, id);
  }

  drop(user: User, id: string): GasListenerSaved {
    this.mine(user, id);
    this.data.drop(id, this.at());
    return this.saved(user, id);
  }

  private goOn(id: string, states: GasEventState[]): void {
    this.data.again(id, states, this.at());
    this.data.changeListener(id, { hold_until: null, trouble: null, trouble_at: null, noticed_at: null });
  }

  // ---- looking for events, and telling them

  /** One look at every listener. What one of them waits for keeps no other. */
  round(): void {
    if (this.stop.signal.aborted) return;
    try {
      const now = this.deps.now();
      if (now - this.forgotten > 60 * MINUTE) {
        // What a look may still find again stays, however long ago the last look was.
        for (const row of this.data.listeners()) this.data.forget(row.id, this.at(Math.min(now - KEPT_MS, Date.parse(row.scanned_at) - OVERLAP_MS)));
        this.forgotten = now;
      }
      for (const row of this.data.listeners()) {
        try {
          this.visit(row);
        } catch (err) {
          // The next round looks again from where the last look ended.
          failed(err);
        }
      }
    } catch (err) {
      failed(err);
    }
  }

  private visit(row: ListenerRow): void {
    if (row.stopped_at || this.gone.has(row.owner_id)) void this.askAgain(row.owner_id).catch(failed);
    const owner = this.owner(row);
    if (!owner) return this.tellStopped(row);
    this.look(row, owner);
    if (this.running.has(row.id)) return;
    const work = this.tellAll(row.id)
      .catch(failed)
      .finally(() => this.running.delete(row.id));
    this.running.set(row.id, work);
  }

  /** Someone who was no member may be one again. Once what stood still goes on, its next stop is told of too. */
  private async askAgain(userId: string): Promise<void> {
    const now = this.deps.now();
    if (now - (this.askedAt.get(userId) ?? 0) < ASK_AGAIN_MS) return;
    this.askedAt.set(userId, now);
    const standing = await this.standing(userId);
    if (this.stop.signal.aborted || standing === 'unknown') return;
    if (standing === 'gone') this.gone.add(userId);
    else this.gone.delete(userId);
    for (const row of this.data.listeners()) if (row.owner_id === userId && row.stopped_at && this.owner(row)) this.data.changeListener(row.id, { stopped_at: null });
  }

  private standing(userId: string): ReturnType<Standing> {
    return this.deps.standing(userId).catch((err: unknown) => {
      failed(err);
      return 'unknown' as const;
    });
  }

  private source(kind: GasEventKind): EventSource | undefined {
    return this.deps.sources.find((s) => s.kinds.includes(kind));
  }

  private look(row: ListenerRow, owner: User): void {
    const now = this.deps.now();
    const from = Date.parse(row.from_at);
    const scanned = Date.parse(row.scanned_at);
    const kinds = this.kinds(row);
    // Of what was told longer ago than KEPT_MS nobody knows any more that it was.
    const look = { at: this.at(Math.max(from, scanned - OVERLAP_MS)), from: this.at(Math.max(from, scanned - KEPT_MS + OVERLAP_MS)), user: owner, mailboxId: row.mailbox_id, wanted: (kind: GasEventKind, ref: string) => kinds.includes(kind) && !this.data.known(row.id, kind, ref) };
    const found = this.deps.sources.filter((s) => s.kinds.some((k) => kinds.includes(k))).flatMap((s) => s.since(look));
    if (found.length === 0 && Math.abs(now - Date.parse(row.scanned_at)) < NOTED_MS) return;
    this.data.found(
      row.id,
      this.at(now),
      found.map((e) => ({ id: `ev_${randomBytes(16).toString('hex')}`, kind: e.kind, ref: e.ref, at: e.at, title: e.title.slice(0, 400) })),
    );
  }

  private async post(row: ListenerRow, message: GasEventMessage): Promise<string | null> {
    if (!this.deps.fetch) return null;
    const now = this.deps.now();
    return postEvent(this.deps.fetch, row.url, signedEvent(message, row.secret, now), this.stop.signal, message.kind === 'test' ? proofOf(row.secret, now) : null);
  }

  /** Asks the program to show that it holds the key: nothing of a mail or a message is in what it is asked with. */
  private async prove(row: ListenerRow): Promise<string | null> {
    const problem = await this.post(row, { id: `ev_${randomBytes(16).toString('hex')}`, kind: 'test', at: this.at(), url: null });
    if (!problem && this.sameProgram(row)) this.data.changeListener(row.id, { proven: 1 });
    return problem;
  }

  /** Whether the address and the key are still what they were before an answer was waited for. */
  private sameProgram(row: ListenerRow): boolean {
    const now = this.data.listener(row.id);
    return now !== null && now.url === row.url && now.secret === row.secret;
  }

  private async tellAll(id: string): Promise<void> {
    for (;;) {
      const event = this.data.due(id, this.offered(), this.at());
      const asked = event && this.data.listener(id);
      if (!event || !asked || this.held(asked)) return;
      // Someone who left the committee is found out by asking; nobody else may have asked since.
      const standing = await this.standing(asked.owner_id);
      const row = this.data.listener(id);
      const owner = row && this.owner(row);
      if (this.stop.signal.aborted || !row || !owner || row.owner_id !== asked.owner_id) return;
      if (standing === 'gone') {
        this.gone.add(owner.id);
        this.askedAt.set(owner.id, this.deps.now());
        return this.tellStopped(row);
      }
      if (standing !== 'member') return this.hold(row, NOT_CHECKED);

      const content = this.content(event, row, owner);
      if (content && 'dropped' in content) {
        this.data.settle(event.id, { ...(content.title ? { title: content.title } : {}), state: 'dropped', reason: content.dropped, done_at: this.at() });
        continue;
      }
      let problem: string | null;
      if (!content) problem = NOT_MADE;
      else if (row.proven) problem = await this.post(row, { id: event.id, kind: event.kind, ...content });
      else {
        problem = await this.prove(row);
        // Everything is looked at anew before it is told.
        if (!problem) continue;
      }
      if (!problem) {
        this.data.settle(event.id, { state: 'sent', reason: null, done_at: this.at() });
        if (row.trouble && this.sameProgram(row)) this.data.changeListener(id, { hold_until: null, trouble: null, trouble_at: null });
        continue;
      }
      // It waits as it did: the app stops, or it goes to another address or with another key from now on.
      if (this.stop.signal.aborted) return;
      if (!this.sameProgram(row)) continue;
      const tries = event.tries + 1;
      const wait = WAITS_MS[tries - 1];
      const at = this.deps.now();
      this.data.settle(event.id, wait === undefined ? { state: 'failed', tries, reason: problem, done_at: this.at(at) } : { tries, reason: problem, next_at: this.at(at + wait) });
      this.hold(row, problem);
      if (tries >= TELL_FROM_TRY) this.tellTrouble(row, owner);
      return;
    }
  }

  /** What the program is told of it, or why it is not; null: that could not be made out, and it is tried again like one that did not get through. */
  private content(event: EventRow, row: ListenerRow, owner: User): Omit<GasEventMessage, 'id' | 'kind'> | { dropped: string; title?: string } | null {
    try {
      const source = this.source(event.kind);
      if (!source || !this.kinds(row).includes(event.kind) || !source.within(event.ref, row.mailbox_id)) return { dropped: NOT_CHOSEN };
      // Its subject may be what is not to be seen any more.
      return source.message(event, owner, row.detail) ?? { dropped: GONE, title: '（表示できないもの）' };
    } catch (err) {
      failed(err);
      return null;
    }
  }

  private held(row: ListenerRow): boolean {
    return row.hold_until !== null && row.hold_until > this.at();
  }

  /** Nothing is tried there for a moment, and the screen says why. */
  private hold(row: ListenerRow, trouble: string): void {
    const at = this.deps.now();
    this.data.changeListener(row.id, { hold_until: this.at(at + HOLD_MS), trouble, trouble_at: this.at(at) });
  }

  // ---- telling people

  private notice(row: ListenerRow, kind: 'events_trouble' | 'events_stopped', targets: User[]): boolean {
    if (!this.deps.notifier || targets.length === 0) return false;
    this.deps.notifier({ kind, requestId: row.id, version: Math.floor(this.deps.now() / 1000), actor: targets[0]!, targets, mailboxName: '', authorName: this.deps.people.lookup(row.owner_id)?.displayName ?? '（不明な利用者）', subject: row.name, listener: { name: row.name } });
    return true;
  }

  /** At most once a day, also when some get through in between. */
  private tellTrouble(row: ListenerRow, owner: User): void {
    const now = this.deps.now();
    if (row.noticed_at && now - Date.parse(row.noticed_at) < TELL_AGAIN_MS) return;
    if (this.notice(row, 'events_trouble', [owner])) this.data.changeListener(row.id, { noticed_at: this.at(now) });
  }

  /** Once for each stop, to those who give the rights: everyone else who may take it over is most of the committee. */
  private tellStopped(row: ListenerRow): void {
    if (row.stopped_at) return;
    if (this.notice(row, 'events_stopped', this.deps.people.list().filter((u) => !u.disabled && u.canManageAccess))) this.data.changeListener(row.id, { stopped_at: this.at() });
  }

  async close(): Promise<void> {
    // What is under way is told again after the next start, with the same ID.
    this.stop.abort();
    await Promise.allSettled(this.running.values());
  }

  wipe(): void {
    this.data.wipe();
  }
}

function failed(err: unknown): void {
  console.error('GAS への知らせの途中で失敗しました。', err instanceof Error ? err.name : 'error');
}
