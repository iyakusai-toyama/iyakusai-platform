import { createHmac, randomBytes } from 'node:crypto';
import type { LivePageAnswer, LivePageHello, LiveScreen } from '../../shared/live-view.js';

// The pages open now, and the newest copy of those being looked at (2027-01-01, ../../../docs/live-view.md). In memory
// only: nothing here is written to a file, a page is forgotten when it closes, and its copy as soon as nobody looks.

/** A page's request is held this long while nothing changes, then answered (the page asks again). */
const HOLD_MS = 25_000;
/** A page that does not ask again is gone: after its request was cut (closed, hidden, reloaded), and after an answer. */
const CUT_MS = 3_000;
const SILENT_MS = 30_000;
/** Nobody looks any more when no viewer has asked for this long. */
const LOOK_MS = 6_000;
/** Visible pages of one person kept at once; a further one takes the place of the oldest. Nobody has this many windows in view. */
const PAGES_PER_PERSON = 20;

export interface LiveOwner {
  userId: string;
  /** The sign-in of the browser the page is open in. */
  signIn: string;
}

interface Page {
  id: string;
  key: string;
  owner: LiveOwner;
  hello: LivePageHello;
  /** When the person last touched the page (epoch ms). */
  touchedAt: number;
  askedAt: number;
  hold: { answer: (state: LivePageAnswer['state']) => void; timer: NodeJS.Timeout } | null;
  leaving: NodeJS.Timeout | null;
  /** Set while it is looked at. */
  looking: NodeJS.Timeout | null;
  shot: { number: number; gzip: Buffer } | null;
}

const later = (run: () => void, ms: number): NodeJS.Timeout => setTimeout(run, ms).unref();

export class LivePages {
  private readonly byKey = new Map<string, Page>();
  private readonly byId = new Map<string, Page>();
  private shots = 0;
  private closed = false;
  /** The id a page has for the viewers: the same when it comes back (another browser tab was in front of it). */
  private readonly idKey = randomBytes(32);

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * A page says it is open. Resolves when what it believes about being looked at is no longer so, or after HOLD_MS.
   * `cut` is called with what to do when the request is cut before that.
   */
  hello(owner: LiveOwner, hello: LivePageHello, cut: (gone: () => void) => void): Promise<LivePageAnswer['state']> {
    if (this.closed) return Promise.resolve('idle');
    const page = this.place(owner, hello);
    const state = this.stateOf(page);
    if (state !== (hello.watched ? 'watched' : 'idle')) {
      page.leaving = later(() => this.drop(page), SILENT_MS);
      return Promise.resolve(state);
    }
    return new Promise((resolve) => {
      const answer = (now: LivePageAnswer['state']) => {
        if (page.hold !== hold) return;
        clearTimeout(hold.timer);
        page.hold = null;
        page.leaving = later(() => this.drop(page), SILENT_MS);
        resolve(now);
      };
      const hold = { answer, timer: later(() => answer(this.stateOf(page)), HOLD_MS) };
      page.hold = hold;
      cut(() => {
        if (page.hold !== hold) return;
        answer(this.stateOf(page));
        clearTimeout(page.leaving!);
        page.leaving = later(() => this.drop(page), CUT_MS);
      });
    });
  }

  /** Whether a copy of this page is wanted now. */
  wanted(owner: LiveOwner, pageId: string): boolean {
    return !!this.byKey.get(keyOf(owner, pageId))?.looking;
  }

  /** Keeps the newest copy; false when nobody looks at the page any more. */
  putShot(owner: LiveOwner, pageId: string, gzip: Buffer): boolean {
    const page = this.byKey.get(keyOf(owner, pageId));
    if (!page?.looking) return false;
    page.shot = { number: ++this.shots, gzip };
    return true;
  }

  /** The pages open now but the viewer's own browser's, and from now the named ones are looked at. */
  watch(viewer: LiveOwner, look: readonly string[], nameOf: (userId: string) => { name: string; role: string } | null): LiveScreen[] {
    for (const id of look) {
      const page = this.byId.get(id);
      if (page && page.owner.signIn !== viewer.signIn) this.look(page);
    }
    const screens: LiveScreen[] = [];
    for (const page of this.byKey.values()) {
      const who = page.owner.signIn === viewer.signIn ? null : nameOf(page.owner.userId);
      if (!who) continue;
      const { title, width, height, touch, tooLarge } = page.hello;
      screens.push({
        id: page.id,
        person: page.owner.userId,
        ...who,
        title,
        width,
        height,
        touch,
        idleSeconds: Math.max(0, Math.round((this.now() - page.touchedAt) / 1000)),
        shot: page.shot?.number ?? null,
        tooLarge,
        own: page.owner.userId === viewer.userId,
      });
    }
    return screens.sort((a, b) => a.name.localeCompare(b.name, 'ja') || a.id.localeCompare(b.id));
  }

  shotOf(viewer: LiveOwner, id: string): { userId: string; gzip: Buffer } | null {
    const page = this.byId.get(id);
    return page?.shot && page.owner.signIn !== viewer.signIn ? { userId: page.owner.userId, gzip: page.shot.gzip } : null;
  }

  /** The server stops: every held request is answered, and one that was on its way is not held any more. */
  close(): void {
    this.closed = true;
    for (const page of [...this.byKey.values()]) this.drop(page);
  }

  private place(owner: LiveOwner, hello: LivePageHello): Page {
    const key = keyOf(owner, hello.page);
    const now = this.now();
    const said = { hello, touchedAt: now - hello.idleSeconds * 1000, askedAt: now };
    const known = this.byKey.get(key);
    if (known) {
      // The page asks again before the last request was answered (its screen changed): that one is of no use.
      known.hold?.answer(this.stateOf(known));
      if (known.leaving) clearTimeout(known.leaving);
      return Object.assign(known, said, { leaving: null });
    }
    const own = [...this.byKey.values()].filter((p) => p.owner.userId === owner.userId);
    if (own.length >= PAGES_PER_PERSON) this.drop(own.reduce((a, b) => (b.askedAt < a.askedAt ? b : a)));
    const page: Page = { id: createHmac('sha256', this.idKey).update(key).digest('hex').slice(0, 24), key, owner, ...said, hold: null, leaving: null, looking: null, shot: null };
    this.byKey.set(key, page);
    this.byId.set(page.id, page);
    return page;
  }

  private stateOf(page: Page): LivePageAnswer['state'] {
    if (!page.looking) return 'idle';
    return page.shot || page.hello.tooLarge ? 'watched' : 'send';
  }

  private look(page: Page): void {
    if (page.looking) clearTimeout(page.looking);
    const first = !page.looking;
    page.looking = later(() => {
      page.looking = null;
      page.shot = null;
      page.hold?.answer('idle');
    }, LOOK_MS);
    if (first) page.hold?.answer('send');
  }

  private drop(page: Page): void {
    page.hold?.answer('idle');
    if (page.leaving) clearTimeout(page.leaving);
    if (page.looking) clearTimeout(page.looking);
    page.looking = null;
    page.shot = null;
    this.byKey.delete(page.key);
    this.byId.delete(page.id);
  }
}

const keyOf = (owner: LiveOwner, pageId: string) => `${owner.userId} ${owner.signIn} ${pageId}`;
