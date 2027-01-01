// 設定 › みんなの画面 (2027-01-01, ../../docs/live-view.md): the master administrators see the screens the members have open
// now, what is being typed included. A screen is a copy of the page's document (HTML), never a picture of the device;
// it can only be looked at. What shows a secret is left out on the member's own browser (PRIVATE_ATTRIBUTE).

/** In /api/session: this sign-in's pages take part (committee members), and whether the person may look at the others'. */
export interface SessionLiveView {
  watch: boolean;
}

/** On an element whose contents never leave the browser, with what they are: the copy says so in their place. */
export const PRIVATE_ATTRIBUTE = 'data-live-private';

/** Asked by every visible page of the app: who it is, and what it believes now. Answered at once or when that changes. */
export const LIVE_PAGE_PATH = '/api/live-view/page';
/** The copy of a page that is being looked at. */
export const LIVE_SHOT_PATH = '/api/live-view/page/shot';
/** The master administrators' side; behind the confirmation of the last 12 hours (server/http/confirm-gate.ts). */
export const LIVE_WATCH_PATH = '/api/live-view/watch';

/** One open page (made by the browser for the life of the page). */
export const LIVE_PAGE_ID = /^[a-z0-9]{16,40}$/;

/** A copy larger than this is not sent (the pictures are left out first). An ordinary screen is well under 1 MB. */
export const LIVE_SHOT_MAX_BYTES = 8 * 1024 * 1024;

export interface LivePageHello {
  page: string;
  /** The screen's name (the browser tab's, without the app's). */
  title: string;
  width: number;
  height: number;
  /** The device is used with a finger. */
  touch: boolean;
  /** Seconds since the person last touched the page. */
  idleSeconds: number;
  /** Whether the page believes it is being looked at. */
  watched: boolean;
  /** The last copy was too large to send. */
  tooLarge: boolean;
}

/** `send`: looked at, and no copy has arrived yet. */
export interface LivePageAnswer {
  state: 'idle' | 'watched' | 'send';
}

export interface LiveShot {
  width: number;
  height: number;
  touch: boolean;
  /** The device's scroll bars take no room. */
  bareScroll: boolean;
  html: string;
}

export interface LiveScreen {
  id: string;
  /** The member's account: one person may have several pages open. */
  person: string;
  name: string;
  /** Departments, as the member's label has them. */
  role: string;
  title: string;
  width: number;
  height: number;
  touch: boolean;
  idleSeconds: number;
  /** The number of the copy the server has; null: none yet. It changes with every copy. */
  shot: number | null;
  tooLarge: boolean;
  /** The viewer's own account on another device. */
  own: boolean;
}

/** POST LIVE_WATCH_PATH `{ look: string[] }`: everyone's open pages, by name; the named ones are being looked at. */
export interface LiveWatchResponse {
  screens: LiveScreen[];
}
