import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import type { MailboxSummary, SessionResponse } from '../shared/api';
import type { LineAccountSummary } from '../shared/line';
import type { DemoMailStatusResponse, MailSendOptions, MailStatusResponse } from '../shared/mailbox';
import type { MailDraftsResponse } from '../shared/mailDrafts';
import type { TaskContextResponse } from '../shared/tasks';
import { calendarDateParam } from '../shared/calendar';
import { BATCH_ID_PATTERN } from '../shared/connect';
import { api, ApiFailure } from './api';
import { AccountBar } from './components/AccountBar';
import { AccountLogin } from './components/AccountLogin';
import { AdminPanel } from './components/AdminPanel';
import { GlobalNav, Masthead, OfficeNav, type NavEntry, type NavKey, type NavTarget, type OfficeKey } from './components/AppShell';
import { buildNav, OFFICE_LAYOUT } from './navLayout';
import { DemoBar } from './components/DemoBar';
import { DemoEntrance } from './components/DemoEntrance';
import { DiscordBar } from './components/DiscordBar';
import { DiscordLogin } from './components/DiscordLogin';
import { HeldUndo } from './components/HeldForms';
import { LiveViewNotice } from './live-view/LiveViewNotice';
import { useShareScreen } from './live-view/share';
import { HomeView } from './components/HomeView';
import { LoadStatus } from './components/LoadStatus';
import { LineBroadcast } from './components/LineBroadcast';
import { LineConversation } from './components/LineConversation';
import { MailApprovalDetailView, MailApprovalList } from './components/MailApprovals';
import { MailSentList } from './components/MailSentList';
import { ComposeDockRoot, useComposeDock } from './components/ComposeDock';
import { BatchDetailView } from './components/connect/BatchDetailView';
import { MailDraftList } from './components/MailDraftList';
import { ConfirmGate } from './components/ConfirmGate';
import { MailReauth } from './components/MailReauth';
import { ProxyBar } from './components/ProxyBar';
import { SessionUnavailableBar } from './components/SessionUnavailableBar';
import { parseSettingsSection, type SettingsSection } from './components/settingsSections';
import type { TaskFocus } from './components/tasks/TasksView';
import { parseBotSection, type BotSection } from './components/bot/botSections';
import type { ContactPrefill } from './components/contacts/ContactsView';
import { BOARD_CANDIDATES_HREF } from '../shared/board-candidates';
import { BOARD_HREF, boardHash, parseBoardQuery } from '../shared/bulletin';
import { NEWS_HREF } from '../shared/news';
import { VAULT_HREF, type VaultMetaResponse } from '../shared/vault';
import type { OidcLaunchersResponse } from '../shared/oidc';
import { SITE_HREF } from '../shared/site-editor';
import { CLAIM_ID } from '../shared/books';
import { isPassForm, parsePassRoute, passHref, passRouteOfForm, type PassRoute } from '../shared/pass-uses';
import { PRINT_FORM_ID } from '../shared/print-forms';
import { claimHref } from '../shared/books-claims';
import { decisionHref, decisionNewHref, parseDecisionPrefill, type DecisionPrefill } from './components/decisions/decisionLinks';
import { ThreadDetail } from './components/ThreadDetail';
import { ThreadList, type InboxFilter } from './components/ThreadList';
import { MailIcon } from './components/MailIcons';
import { useLoader } from './useLoader';
import { useOffice } from './useOffice';
import { checkThisDevice } from './push';
import { parseBooksSection, type BooksSection } from './components/books/booksSections';
import { openSettingsAt } from './components/books/settingsHandoff';
import { archivesOffered, DEFAULT_LOGS_ROUTE, logsHash, parseLogsRoute, shownLogsSection, type LogsRoute } from './components/logtab/logsRoute';
import { lazyScreen, ScreenSlot } from './lazyScreen';

// The tabs other than the home and the mail come as files of their own, when first opened (2026-12-18, #315; ScreenSlot).
const tasksScreen = lazyScreen(() => import('./components/tasks/TasksView').then((m) => m.TasksView));
const taskCandidatesScreen = lazyScreen(() => import('./components/tasks/CandidatesScreen').then((m) => m.CandidatesScreen));
const calendarScreen = lazyScreen(() => import('./components/calendar/CalendarTab').then((m) => m.CalendarTab));
const botScreen = lazyScreen(() => import('./components/bot/BotView').then((m) => m.BotView));
const logsScreen = lazyScreen(() => import('./components/logtab/LogsView').then((m) => m.LogsView));
const boardScreen = lazyScreen(() => import('./components/bulletin/BulletinView').then((m) => m.BulletinView));
const decisionsScreen = lazyScreen(() => import('./components/decisions/DecisionsView').then((m) => m.DecisionsView));
const contactsScreen = lazyScreen(() => import('./components/contacts/ContactsView').then((m) => m.ContactsView));
const booksScreen = lazyScreen(() => import('./components/books/BooksView').then((m) => m.BooksView));
const vaultScreen = lazyScreen(() => import('./components/vault/VaultView').then((m) => m.VaultView));
const siteScreen = lazyScreen(() => import('./components/site-editor/SiteView').then((m) => m.SiteView));
const printScreen = lazyScreen(() => import('./components/print/PrintView').then((m) => m.PrintView));
const passScreen = lazyScreen(() => import('./components/pass/PassView').then((m) => m.PassView));
const settingsScreen = lazyScreen(() => import('./components/SettingsView').then((m) => m.SettingsView));

const PROXY_ERRORS = new Set(['untrusted_proxy', 'unauthenticated', 'invalid_identity', 'unknown_identity']);

export interface Route {
  /** `line` is the official LINE tab (2026-11-03), apart from the mail tab. */
  view: 'home' | 'mail' | 'line' | 'admin' | 'tasks' | 'calendar' | 'bot' | 'logs' | 'settings' | 'contacts' | 'decisions' | 'books' | 'board' | 'vault' | 'site' | 'print' | 'pass';
  mailboxId: string | null;
  lineAccountId: string | null;
  /** Selected email thread (`thread=`) or LINE conversation (`conv=`); at most one is set. */
  threadId: string | null;
  conversationId: string | null;
  /** Tasks view: committee (`ws=`), selected task (`task=`) or the create form (`new=1`). */
  taskWorkspaceId: string | null;
  taskId: string | null;
  taskNew: boolean;
  taskRemaining: boolean;
  /** Tasks view opened from a home count (`focus=`): that filter is set when the list opens. */
  taskFocus: TaskFocus | null;
  /** Tasks view: the task candidates the Bot found (`#/tasks/candidates`, 2026-12-19; `#/bot/candidates` until then). */
  taskCandidates: boolean;
  /**
   * カレンダー (its own tab since 2026-12-07): the day it opens on (`date=YYYY-MM-DD`, from home and the day-of screen)
   * and a task opened beside it (`task=`). The older `#/tasks?cal=` links open this tab on that day.
   */
  calendarDate: string | null;
  calendarTaskId: string | null;
  /** Inbox opened from a home count (`filter=`): unhandled items or the viewer's own. */
  inboxFilter: InboxFilter | null;
  /** Committee mailbox: a link that opens the compose window (`compose=1`, read once; the window is not in the route). */
  mailCompose: boolean;
  /** Committee mailbox: the person's drafts (`drafts=1`, 2026-12-04) as the list; a thread can stay open beside it. */
  mailDrafts: boolean;
  /** Committee mailbox: the mail that waits for an approval (`approval=list`), one request (`approval=ar_…`, 2026-11-11) or one 差し込み送信 (`approval=cb_…`, 2026-12-31). */
  approval: string | null;
  /** Committee mailbox: the 送信箱 (`sent=1`, 2026-11-23) as the list, its From mailbox the route's mailbox; a thread opens beside it. */
  mailSent: boolean;
  /** Official LINE: the broadcast screen (`broadcast=1`) instead of a conversation (2026-11-02). */
  lineBroadcast: boolean;
  /** Official LINE: one 差し込み送信 (`broadcast=cb_…`), 2026-12-31. */
  lineBatch: string | null;
  /** Bot tab: the sub-view (`#/bot/<section>`) and an opened job (`?job=`). */
  botSection: BotSection | null;
  botJobId: string | null;
  /** ログ (2026-12-08): the part shown (`#/logs/<part>`) and, in the chat logs, a space (`space=`) at a message (`at=`) or a search (`q=`). */
  logs: LogsRoute | null;
  /** Contacts (inside the mailbox tab): an opened contact (`c=`), the add form (`new=1`) or the import (`import=1`). */
  contactId: string | null;
  contactNew: boolean;
  contactImport: boolean;
  /** Decision register (2026-11-03): an opened decision (`d=`) or the form (`new=1`), with a prefill from mail, LINE or minutes. */
  decisionId: string | null;
  decisionNew: boolean;
  decisionPrefill: DecisionPrefill | null;
  /** 掲示板 (2026-11-11): an opened notice (`p=`) or the form (`new=1`). */
  boardPostId: string | null;
  boardNew: boolean;
  /** News (2026-12-28, `#/board/news`), and the item it was opened at (`n=`). */
  boardNews: boolean;
  boardNewsId: string | null;
  /** お知らせの候補 (2026-12-28, `#/board/candidates`), and the draft the form is filled in from (`new=1&from=`). */
  boardCandidates: boolean;
  boardFromId: string | null;
  /** 会計 (2026-11-05): the part of the books shown (`#/books/<section>`). */
  booksSection: BooksSection | null;
  /** One of the person's own 立替 opened in 立替の申請 (`c=`, from a notification; read once, 2026-12-26). */
  booksClaimId: string | null;
  /** 設定 (2026-11-06): the part of the settings shown (`#/settings/<section>`); none is the list on a phone. */
  settingsSection: SettingsSection | null;
  /** 印刷 (2026-12-27): the form being filled in (`#/print/<form>`). */
  printFormId: string | null;
  /** 白パス (2026-12-28): the month shown and whether its report is being made (`#/pass/<month>/report`). */
  pass: PassRoute;
}

const EMPTY_ROUTE: Route = {
  view: 'mail',
  mailboxId: null,
  lineAccountId: null,
  threadId: null,
  conversationId: null,
  taskWorkspaceId: null,
  taskId: null,
  taskNew: false,
  taskRemaining: false,
  taskFocus: null,
  taskCandidates: false,
  calendarDate: null,
  calendarTaskId: null,
  inboxFilter: null,
  mailCompose: false,
  mailDrafts: false,
  approval: null,
  mailSent: false,
  lineBroadcast: false,
  lineBatch: null,
  botSection: null,
  botJobId: null,
  logs: null,
  contactId: null,
  contactNew: false,
  contactImport: false,
  decisionId: null,
  decisionNew: false,
  decisionPrefill: null,
  boardPostId: null,
  boardNew: false,
  boardNews: false,
  boardNewsId: null,
  boardCandidates: false,
  boardFromId: null,
  booksSection: null,
  booksClaimId: null,
  settingsSection: null,
  printFormId: null,
  pass: { month: null, form: null },
};

function parseFocus(value: string | null): TaskFocus | null {
  return value === 'overdue' || value === 'today' || value === 'mine' ? value : null;
}

export function parseHash(hash: string): Route {
  const [path = '', query = ''] = hash.replace(/^#/, '').split('?');
  const params = new URLSearchParams(query);
  const threadId = params.get('thread');
  const conversationId = threadId ? null : params.get('conv');
  const parts = path.split('/').filter(Boolean);
  const filter = params.get('filter');
  const inboxFilter: InboxFilter | null = filter === 'unhandled' || filter === 'mine' ? filter : null;
  if (parts[0] === 'home') return { ...EMPTY_ROUTE, view: 'home' };
  if (parts[0] === 'admin') return { ...EMPTY_ROUTE, view: 'admin' };
  // パスワード帳 has its own tab; its first address under the settings (2026-11-23) opens the tab.
  if (parts[0] === 'vault' || (parts[0] === 'settings' && parts[1] === 'vault')) return { ...EMPTY_ROUTE, view: 'vault' };
  // Webサイト has its own tab too; its first address under the settings (2026-11-23) opens the tab.
  if (parts[0] === 'site' || (parts[0] === 'settings' && parts[1] === 'site')) return { ...EMPTY_ROUTE, view: 'site' };
  if (parts[0] === 'print' && parts[1] && isPassForm(parts[1])) return { ...EMPTY_ROUTE, view: 'pass', pass: passRouteOfForm(parts[1]) };
  if (parts[0] === 'print') return { ...EMPTY_ROUTE, view: 'print', printFormId: parts[1] && PRINT_FORM_ID.test(parts[1]) ? parts[1] : null };
  if (parts[0] === 'pass') return { ...EMPTY_ROUTE, view: 'pass', pass: parsePassRoute(parts.slice(1)) };
  if (parts[0] === 'settings') return { ...EMPTY_ROUTE, view: 'settings', settingsSection: parseSettingsSection(parts[1]) };
  if (parts[0] === 'contacts') {
    const contactId = params.get('c');
    return { ...EMPTY_ROUTE, view: 'contacts', contactId: contactId && /^ct_[0-9a-f]{16}$/.test(contactId) ? contactId : null, contactNew: params.get('new') === '1', contactImport: params.get('import') === '1' };
  }
  if (parts[0] === 'decisions') {
    const decisionId = params.get('d');
    return { ...EMPTY_ROUTE, view: 'decisions', decisionId: decisionId && /^dc_[0-9a-f]{16}$/.test(decisionId) ? decisionId : null, decisionNew: params.get('new') === '1', decisionPrefill: parseDecisionPrefill(params) };
  }
  if (parts[0] === 'board') {
    const board = parseBoardQuery(params, parts[1]);
    return { ...EMPTY_ROUTE, view: 'board', boardPostId: board.postId, boardNew: board.creating, boardNews: board.news, boardNewsId: board.newsId, boardCandidates: board.candidates, boardFromId: board.fromId };
  }
  if (parts[0] === 'books') {
    const booksSection = parseBooksSection(parts[1]);
    const claimId = params.get('c');
    return { ...EMPTY_ROUTE, view: 'books', booksSection, booksClaimId: booksSection === 'claims' && claimId && CLAIM_ID.test(claimId) ? claimId : null };
  }
  // タスク候補 was a screen of the Bot tab until 2026-12-19; its address opens the candidates in the tasks tab.
  if ((parts[0] === 'tasks' || parts[0] === 'bot') && parts[1] === 'candidates') return { ...EMPTY_ROUTE, view: 'tasks', taskCandidates: true };
  if (parts[0] === 'bot') return { ...EMPTY_ROUTE, view: 'bot', botSection: parseBotSection(parts[1]), botJobId: params.get('job') };
  if (parts[0] === 'logs') return { ...EMPTY_ROUTE, view: 'logs', logs: parseLogsRoute(parts[1], params) };
  if (parts[0] === 'calendar') return { ...EMPTY_ROUTE, view: 'calendar', calendarDate: calendarDateParam(params.get('date')), calendarTaskId: params.get('task') };
  // The calendar was a view of the tasks tab until 2026-12-07; its links (`cal=`) still open it on their day.
  if (parts[0] === 'tasks' && params.has('cal')) return { ...EMPTY_ROUTE, view: 'calendar', calendarDate: calendarDateParam(params.get('cal')) };
  if (parts[0] === 'tasks') {
    return { ...EMPTY_ROUTE, view: 'tasks', taskWorkspaceId: params.get('ws'), taskId: params.get('task'), taskNew: params.get('new') === '1', taskRemaining: params.get('remaining') === '1', taskFocus: parseFocus(params.get('focus')) };
  }
  const approvalParam = params.get('approval');
  const approval = !threadId && !conversationId && approvalParam && (approvalParam === 'list' || /^(ar|cb)_[0-9a-f]{16}$/.test(approvalParam)) ? approvalParam : null;
  const mailCompose = !threadId && !conversationId && !approval && params.get('compose') === '1';
  const mailSent = !conversationId && !approval && params.get('sent') === '1';
  const mailDrafts = !conversationId && !approval && !mailSent && params.get('drafts') === '1';
  if (parts[0] === 'mailbox' && parts[1]) return { ...EMPTY_ROUTE, mailboxId: decodeURIComponent(parts[1]), threadId, inboxFilter, mailCompose, approval, mailSent, mailDrafts };
  if (parts[0] === 'line') {
    const broadcast = !threadId && !conversationId ? params.get('broadcast') : null;
    const lineBatch = broadcast && BATCH_ID_PATTERN.test(broadcast) ? broadcast : null;
    const lineBroadcast = broadcast === '1' || lineBatch !== null;
    return { ...EMPTY_ROUTE, view: 'line', lineAccountId: parts[1] ? decodeURIComponent(parts[1]) : null, conversationId, inboxFilter, lineBroadcast, lineBatch };
  }
  // An older link to a LINE conversation from the shared inbox (`#/all?conv=`) opens the LINE tab.
  if (conversationId) return { ...EMPTY_ROUTE, view: 'line', conversationId, inboxFilter };
  return { ...EMPTY_ROUTE, threadId, inboxFilter, mailCompose, approval, mailSent, mailDrafts };
}

/** The official LINE tab: also a route that names a LINE account or conversation (callers spread EMPTY_ROUTE). */
function isLineRoute(route: Route): boolean {
  return route.view === 'line' || (route.view === 'mail' && (route.lineAccountId !== null || route.conversationId !== null || route.lineBroadcast));
}

export function toHash(route: Route): string {
  if (route.view === 'home') return '#/home';
  if (route.view === 'admin') return '#/admin';
  if (route.view === 'vault') return VAULT_HREF;
  if (route.view === 'site') return SITE_HREF;
  if (route.view === 'print') return route.printFormId ? `#/print/${route.printFormId}` : '#/print';
  if (route.view === 'pass') return passHref(route.pass);
  if (route.view === 'settings') return route.settingsSection ? `#/settings/${route.settingsSection}` : '#/settings';
  if (route.view === 'contacts') {
    const q = new URLSearchParams();
    if (route.contactId) q.set('c', route.contactId);
    else if (route.contactNew) q.set('new', '1');
    else if (route.contactImport) q.set('import', '1');
    return q.size > 0 ? `#/contacts?${q.toString()}` : '#/contacts';
  }
  if (route.view === 'decisions') {
    if (route.decisionNew) return decisionNewHref(route.decisionPrefill);
    return route.decisionId ? decisionHref(route.decisionId) : '#/decisions';
  }
  if (route.view === 'board') return boardHash({ postId: route.boardPostId, creating: route.boardNew, news: route.boardNews, newsId: route.boardNewsId, candidates: route.boardCandidates, fromId: route.boardFromId });
  if (route.view === 'books' && route.booksClaimId) return claimHref(route.booksClaimId);
  if (route.view === 'books') return route.booksSection ? `#/books/${route.booksSection}` : '#/books';
  if (route.view === 'bot') {
    const base = `#/bot/${route.botSection ?? 'ask'}`;
    return route.botJobId ? `${base}?job=${encodeURIComponent(route.botJobId)}` : base;
  }
  if (route.view === 'logs') return logsHash(route.logs);
  if (route.view === 'calendar') {
    const q = new URLSearchParams();
    if (route.calendarDate) q.set('date', route.calendarDate);
    if (route.calendarTaskId) q.set('task', route.calendarTaskId);
    return q.size > 0 ? `#/calendar?${q.toString()}` : '#/calendar';
  }
  if (route.view === 'tasks') {
    if (route.taskCandidates) return '#/tasks/candidates';
    const q = new URLSearchParams();
    if (route.taskWorkspaceId) q.set('ws', route.taskWorkspaceId);
    if (route.taskId) q.set('task', route.taskId);
    if (route.taskNew) q.set('new', '1');
    if (route.taskRemaining) q.set('remaining', '1');
    if (route.taskFocus) q.set('focus', route.taskFocus);
    return q.size > 0 ? `#/tasks?${q.toString()}` : '#/tasks';
  }
  const q = new URLSearchParams();
  if (isLineRoute(route)) {
    const base = route.lineAccountId ? `#/line/${encodeURIComponent(route.lineAccountId)}` : '#/line';
    if (route.conversationId) q.set('conv', route.conversationId);
    else if (route.lineBroadcast) q.set('broadcast', route.lineBatch ?? '1');
    if (route.inboxFilter) q.set('filter', route.inboxFilter);
    return q.size > 0 ? `${base}?${q.toString()}` : base;
  }
  const base = route.mailboxId ? `#/mailbox/${encodeURIComponent(route.mailboxId)}` : '#/all';
  if (route.mailSent && !route.approval) q.set('sent', '1');
  else if (route.mailDrafts && !route.approval) q.set('drafts', '1');
  if (route.threadId) q.set('thread', route.threadId);
  else if (route.approval) q.set('approval', route.approval);
  else if (route.mailCompose) q.set('compose', '1');
  if (route.inboxFilter) q.set('filter', route.inboxFilter);
  return q.size > 0 ? `${base}?${q.toString()}` : base;
}

function useHashRoute(): [Route, (r: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    // パスワード帳's first address, under the settings, is written as its tab's (2026-11-23) without a new history entry.
    const canonical = () => {
      if (/^#\/settings\/vault\/?$/.test(window.location.hash)) window.history.replaceState(window.history.state, '', VAULT_HREF);
      if (/^#\/settings\/site\/?$/.test(window.location.hash)) window.history.replaceState(window.history.state, '', SITE_HREF);
      // So is an older link to a day of the calendar under the tasks tab (`#/tasks?cal=`, until 2026-12-07).
      if (/^#\/tasks\?(.*&)?cal=/.test(window.location.hash)) window.history.replaceState(window.history.state, '', toHash(parseHash(window.location.hash)));
    };
    canonical();
    const onChange = () => {
      canonical();
      const next = parseHash(window.location.hash);
      setRoute((prev) => (toHash(prev) === toHash(next) ? prev : next));
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  // Apply the route in the same update as the click; waiting for the async
  // hashchange would remount the list after the user may already be typing.
  const navigate = useCallback((r: Route) => {
    const hash = toHash(r);
    window.location.hash = hash;
    setRoute(parseHash(hash));
  }, []);
  return [route, navigate];
}

/** Answer of GET /api/rental/me (only the part this screen uses). */
interface RentalMe {
  permissions: string[];
  /** False while rental is stopped (設定 › 使う機能); absent on a server from before the switch. */
  enabled?: boolean;
}

// The last answer about the switch, so the tabs do not move on every load while rental is stopped (this browser only).
const RENTAL_PAUSED_KEY = 'iyakusai-rental-paused';
function rememberedRentalPaused(): boolean {
  try {
    return window.localStorage.getItem(RENTAL_PAUSED_KEY) === '1';
  } catch {
    return false;
  }
}
function rememberRentalPaused(paused: boolean): void {
  try {
    if (paused) window.localStorage.setItem(RENTAL_PAUSED_KEY, '1');
    else window.localStorage.removeItem(RENTAL_PAUSED_KEY);
  } catch {
    // Not kept: the tab may show for a moment on the next load.
  }
}

/** Set by the rental phone screen before it sends a signed-out person to this screen. */
const RENTAL_RETURN_KEY = 'iyakusai-return';
const RENTAL_RETURN_PATH = /^\/(rental\/?|i\/IY-[A-Z0-9-]+)$/;

/** The sites to open are read again on coming back to the app at most this often. */
const LAUNCHERS_AGAIN_MS = 15_000;

/** The app's screens with the compose window above them (2026-12-04): the window stays open across every screen. */
export function App() {
  return (
    <ComposeDockRoot>
      <AppScreens />
      <HeldUndo />
      <LiveViewNotice />
    </ComposeDockRoot>
  );
}

function AppScreens() {
  const [route, navigate] = useHashRoute();
  const dock = useComposeDock();
  const { setHost: setDockHost, openNew: openNewMail, openResubmit, openBatchResubmit, openDraft, forgetDraft } = dock;
  const [refresh, setRefresh] = useState(0);
  const bump = useCallback(() => setRefresh((n) => n + 1), []);
  // The LINE list alone is read again once a conversation was marked read (2026-11-13): its unread count goes, while
  // the open conversation (and the place it holds) is left as it is.
  const [lineReadTick, setLineReadTick] = useState(0);
  const lineRead = useCallback(() => setLineReadTick((n) => n + 1), []);

  const loadSession = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<SessionResponse>('GET', '/api/session', undefined, signal);
    },
    [refresh],
  );
  const session = useLoader(loadSession);
  const user = session.data?.user ?? null;
  // 設定 › みんなの画面 (2027-01-01): this page's part in it.
  useShareScreen(user && session.data && 'liveView' in session.data && session.data.liveView ? user.id : null);
  // Mock authentication is shown only when the session explicitly confirms demo mode. Trusted-proxy
  // mode is known from the session or a proxy rejection; anything else (loading, 5xx, network) is unknown.
  const demoMode = session.data?.demoAuthentication === true;
  const accountSession = session.data && 'authMode' in session.data && session.data.authMode === 'account' ? session.data : null;
  const discordSession = session.data && 'authMode' in session.data && session.data.authMode === 'discord' ? session.data : null;
  const proxyMode = !accountSession && !discordSession && (session.data ? session.data.demoAuthentication === false : PROXY_ERRORS.has(session.error?.body?.error ?? ''));
  // Discord login (the committee's real login) puts the signed-in user into the common header; the
  // test and demo modes keep their own bar under a plain header.
  const bar = demoMode ? (
    <>
      <Masthead serverStatus={!!user} />
      <DemoBar user={user} onChanged={bump} />
    </>
  ) : discordSession ? (
    <DiscordBar
      session={discordSession}
      onLoggedOut={() => {
        navigate(EMPTY_ROUTE);
        bump();
      }}
      onOpenSettings={() => navigate({ ...EMPTY_ROUTE, view: 'settings' })}
    />
  ) : accountSession ? (
    <>
      <Masthead />
      <AccountBar
        session={accountSession}
        onLoggedOut={() => {
          navigate(EMPTY_ROUTE);
          bump();
        }}
      />
    </>
  ) : proxyMode ? (
    <>
      <Masthead />
      <ProxyBar user={user} />
    </>
  ) : (
    <>
      <Masthead />
      <SessionUnavailableBar />
    </>
  );

  // Task gateway status for the signed-in user (one request; gates the per-case task panels).
  const loadTaskContext = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return user ? api<TaskContextResponse>('GET', '/api/tasks/context', undefined, signal) : Promise.resolve(null);
    },
    [refresh, user],
  );
  const taskContext = useLoader(loadTaskContext);
  const caseTasks = !!taskContext.data?.enabled && !!taskContext.data.bound;
  // The session's startup (2026-12-18, #314): what the home may start with before /api/tasks/context and /api/mail/status
  // answer for this session. Read from the session each time (never kept), so another person never gets the one before's.
  // Those answers decide once they are in; without a startup (an older server, another sign-in) all waits as before.
  const startup = discordSession && user ? (discordSession.startup ?? null) : null;
  const taskStartup = startup && taskContext.loading && !taskContext.dataIsCurrent ? startup.tasks : null;
  const homeTaskBound = taskStartup ? taskStartup.enabled && taskStartup.bound : undefined;

  // Rental permissions of the signed-in account: the 物品 entry appears only when the account holds one.
  // Not configured (404), not signed in (401) and no permission all mean no entry.
  const loadRental = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return user ? api<RentalMe>('GET', '/api/rental/me', undefined, signal).catch(() => null) : Promise.resolve(null);
    },
    [refresh, user],
  );
  const rental = useLoader(loadRental);
  // Stopped (設定 › 使う機能): the tab, the home part and the day-of links go; the ledger stays on the server.
  const rentalPaused = rental.data ? rental.data.enabled === false : rental.loading && rememberedRentalPaused();
  useEffect(() => {
    if (rental.data) rememberRentalPaused(rental.data.enabled === false);
  }, [rental.data]);
  const rentalEntry = (rental.data?.permissions.length ?? 0) > 0 && !rentalPaused;

  // パスワード帳 (2026-11-23): its tab is there for the members of a section and the access administrators, once the
  // server says so (vault.json). Everyone else never sees it; an error or an older server means no tab.
  const loadVaultMeta = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return user ? api<VaultMetaResponse>('GET', '/api/vault/meta', undefined, signal).catch(() => null) : Promise.resolve(null);
    },
    [refresh, user],
  );
  const vaultMeta = useLoader(loadVaultMeta);
  const vaultTab = !!vaultMeta.data?.enabled && vaultMeta.data.canOpen;
  // 事務 (2026-12-28): the screens under it, one row of them, each with its own address. Which one is shown:
  const office = useOffice({
    who: user?.id ?? null,
    shown: ['board', 'print', 'pass', 'logs', 'vault'].includes(route.view),
    onNews: route.view === 'board' && route.boardNews,
    // Also while a notice is made of one: saved, there is one less.
    onCandidates: route.view === 'board' && (route.boardCandidates || route.boardFromId !== null),
    refresh,
    vaultAnswered: !vaultMeta.loading,
  });
  const officeScreen: OfficeKey | null =
    route.view === 'board'
      ? route.boardNews
        ? 'news'
        : route.boardCandidates && office.candidates
          ? 'candidates'
          : 'board'
      : route.view === 'logs'
        ? shownLogsSection(route.logs ?? DEFAULT_LOGS_ROUTE, office.archives.data)
        : route.view === 'print' || route.view === 'pass' || route.view === 'vault'
          ? route.view
          : null;

  // Webサイト (2026-11-23; rebuilt 2026-12-16): the sites a member opens with the app's sign-in (WebGenEngine, a client of
  // the sign-in provider with a launch URL), this member's website role and what the tab says about it. None until the
  // first answer; an older server (404) never answers one. Read again when the person comes back to this app (at most every 15 seconds) and on opening the
  // Webサイト tab, so a site registered meanwhile shows without a reload (the chair saw it only after one, 2026-12-13).
  // A read that fails keeps the list as it was (the loader keeps its last answer), so the tab does not blink away.
  const [launchersAsk, setLaunchersAsk] = useState(0);
  useEffect(() => {
    let askedAt = Date.now();
    const again = () => {
      if (document.visibilityState !== 'visible' || Date.now() - askedAt < LAUNCHERS_AGAIN_MS) return;
      askedAt = Date.now();
      setLaunchersAsk((n) => n + 1);
    };
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, []);
  const loadLaunchers = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void launchersAsk;
      return user ? api<OidcLaunchersResponse>('GET', '/api/oidc/launchers', undefined, signal) : Promise.resolve(null);
    },
    [refresh, user, launchersAsk],
  );
  const siteAccess = useLoader(loadLaunchers);
  // The tab is there for a member with a website role (none for temporary staff: the server answers none) and for the
  // access administrators, who give the roles. A read that fails keeps the last answer, so the tab does not blink away.
  const siteTab = !!siteAccess.data?.role || siteAccess.data?.manageRoles === true;

  // Coming back from the rental screen: after signing in, return to the item that was being read.
  useEffect(() => {
    if (!user) return;
    let target: string | null;
    try {
      target = sessionStorage.getItem(RENTAL_RETURN_KEY);
      sessionStorage.removeItem(RENTAL_RETURN_KEY);
    } catch {
      return;
    }
    if (target && RENTAL_RETURN_PATH.test(target)) window.location.assign(target);
  }, [user]);

  // Committee mailbox (Discord login with the mail store): whether it exists here, whether this account may
  // open it yet, and whether this device must type the password again. 404: the synthetic inbox instead.
  const loadMailStatus = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      if (!user || !discordSession) return Promise.resolve(null);
      return api<MailStatusResponse>('GET', '/api/mail/status', undefined, signal).catch((err: unknown) => {
        if (err instanceof ApiFailure && err.status === 404) return null;
        throw err;
      });
    },
    [refresh, user, discordSession],
  );
  const mailStatus = useLoader(loadMailStatus);
  const committeeMail = mailStatus.data?.enabled === true ? mailStatus.data : null;
  const mailLocked = !!committeeMail && committeeMail.canOpen && committeeMail.reauthRequired;
  // Until the first answer, the kind of inbox is unknown: nothing about mail is loaded or decided yet.
  const mailStatusSettled = !discordSession || !mailStatus.loading || mailStatus.data !== null;
  // Until the status answers for this session, the startup says whether the mail may be read (2026-12-18): the mailboxes,
  // the official LINE and the home's unhandled mail start with it. undefined: no startup in use; null: no committee mailbox.
  const mailStartup = startup && mailStatus.loading && !mailStatus.dataIsCurrent ? startup.mail : undefined;
  const mailKnown = mailStartup !== undefined || mailStatusSettled;
  const mailGate = mailStartup !== undefined ? mailStartup : committeeMail;
  const committeeOpen = !!mailGate && mailGate.canOpen && !mailGate.reauthRequired;
  // Read again for another person; the same person keeps the answer (the values below, not the objects, are the keys).
  const readerId = user?.id ?? null;
  const mailboxesWanted = !!user && mailKnown && (mailGate ? committeeOpen : !user.canManageAccess || !!user.sharedMailReader);

  const loadMailboxes = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void readerId;
      // Everyone in the committee reads the committee mailbox; the synthetic inbox keeps administrators out of mail,
      // except the demo's persona with every permission (sharedMailReader, 2026-12-16).
      return mailboxesWanted ? api<MailboxSummary[]>('GET', '/api/mailboxes', undefined, signal) : Promise.resolve([]);
    },
    [refresh, readerId, mailboxesWanted],
  );
  const mailboxes = useLoader(loadMailboxes);

  // Sending from the committee mailbox: the From addresses this person holds a send grant for. Asked once,
  // when the mailbox or the Bot's mail screen is on screen (the other screens never need it; the Bot's mail screen
  // offers its own draft form only to those who cannot write in the mailbox).
  const sendScreen = route.view === 'mail' || route.view === 'contacts' || (route.view === 'bot' && route.botSection === 'mail');
  // The demo's sending (2026-12-16, its full data): the synthetic current members write mail too (模擬送信, nothing goes
  // out). The reading of the mail (the synthetic inbox) stays as it is; only sending, drafts, approvals and 送信箱 are added.
  const demoMail = !committeeMail && user?.demoMail === true;
  const mailOpen = (committeeMail ? committeeMail.canOpen && !committeeMail.reauthRequired : demoMail) && sendScreen;
  // Read again for another person (another sign-in, the demo's persona switch); the same person keeps the answer.
  const sendUserId = user?.id ?? null;
  const loadSendOptions = useCallback(
    (signal: AbortSignal) => {
      void sendUserId;
      return mailOpen ? api<MailSendOptions>('GET', '/api/mail/send/options', undefined, signal).catch(() => null) : Promise.resolve(null);
    },
    [mailOpen, sendUserId],
  );
  const sendLoader = useLoader(loadSendOptions);
  // Until it is read for this person, none (2026-12-16): the answer for the one before (their name and signature) is never
  // given to the next person's compose window.
  const sendOptions = sendLoader.dataIsCurrent ? sendLoader.data : null;
  const canSendMail = !!sendOptions?.enabled && sendOptions.from.length > 0;
  // The person's drafts, for the count beside 下書き (read again when a draft is made, sent or discarded).
  const draftsTick = dock.draftsTick;
  const loadDraftList = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void draftsTick;
      if (!canSendMail) return Promise.resolve(null);
      return api<MailDraftsResponse>('GET', '/api/mail/drafts', undefined, signal).catch((err: unknown) => {
        if (err instanceof ApiFailure && err.status === 404) return null;
        throw err;
      });
    },
    [refresh, draftsTick, canSendMail],
  );
  const draftList = useLoader(loadDraftList);
  // The demo's sending: the approvals' counts and the 送信箱, as /api/mail/status gives them on the committee mailbox.
  const loadDemoMailStatus = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void sendUserId;
      return demoMail ? api<DemoMailStatusResponse>('GET', '/api/demo/mail', undefined, signal).catch(() => null) : Promise.resolve(null);
    },
    [refresh, demoMail, sendUserId],
  );
  const demoStatus = useLoader(loadDemoMailStatus).data;
  // Contacts <-> mail (memory only): a sender to add as a contact. New mail (to a contact, from a Bot draft, or a
  // returned request) opens in the compose window (2026-12-04). The search typed on home is handed over the same way
  // (never in the address bar, so not in the history). Each is forgotten as soon as its screen is left.
  const [contactPrefill, setContactPrefill] = useState<ContactPrefill | null>(null);
  const [contactQuery, setContactQuery] = useState('');
  const clearContactPrefill = useCallback(() => setContactPrefill(null), []);
  // The line after a new mail was sent (2026-11-03): shown once on its thread, and forgotten when another thread opens.
  const [newMailNote, setNewMailNote] = useState<{ threadId: string; text: string } | null>(null);
  if (newMailNote && route.threadId !== newMailNote.threadId) setNewMailNote(null);
  // The compose window (2026-12-04) lives above the screens: it is told who writes, and where a sent mail opens. Another
  // person (a sign-out, a session that ended, another sign-in, the demo's persona switch) closes the window (2026-12-16):
  // told before the screen is painted, so the window of the one before is never shown under the next one's name.
  useLayoutEffect(() => {
    setDockHost(
      user
        ? {
            userId: user.id,
            options: canSendMail && sendOptions ? sendOptions : null,
            openThread: (threadId, note) => {
              navigate({ ...EMPTY_ROUTE, threadId });
              setNewMailNote({ threadId, text: note });
            },
            openApproval: (id) => navigate({ ...EMPTY_ROUTE, approval: id }),
            openSent: () => navigate({ ...EMPTY_ROUTE, mailSent: true }),
            onChanged: bump,
          }
        : null,
    );
  }, [setDockHost, user, canSendMail, sendOptions, navigate, bump]);
  // An older link (`compose=1`, e.g. from the home screen) opens the window once and leaves the address (after the
  // window was told who writes, just above: its layout effect runs before this one).
  useEffect(() => {
    if (!route.mailCompose || !canSendMail) return;
    openNewMail({ mailboxId: route.mailboxId });
    navigate({ ...route, mailCompose: false });
  }, [route, canSendMail, openNewMail, navigate]);
  const [handoffScreen, setHandoffScreen] = useState({ contactNew: route.contactNew, contacts: route.view === 'contacts' });
  if (handoffScreen.contactNew !== route.contactNew || handoffScreen.contacts !== (route.view === 'contacts')) {
    setHandoffScreen({ contactNew: route.contactNew, contacts: route.view === 'contacts' });
    if (!route.contactNew) setContactPrefill(null);
    if (route.view !== 'contacts') setContactQuery('');
  }

  // LINE accounts the user may read. 404 means LINE is not enabled on this server.
  // The committee's official LINE (2026-10-28) opens with its mailbox and, like it, to administrators too.
  const lineOpen = mailGate ? committeeOpen : !!user && (!user.canManageAccess || !!user.sharedMailReader);
  const lineWanted = !!user && mailKnown && lineOpen;
  const loadLineAccounts = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void lineReadTick;
      void readerId;
      if (!lineWanted) return Promise.resolve([] as LineAccountSummary[]);
      return api<LineAccountSummary[]>('GET', '/api/line/accounts', undefined, signal).catch((err: unknown) => {
        if (err instanceof ApiFailure && err.status === 404) return [] as LineAccountSummary[];
        throw err;
      });
    },
    [refresh, lineReadTick, readerId, lineWanted],
  );
  const lineAccounts = useLoader(loadLineAccounts);
  // Read with the startup, shown with the status (2026-12-18): until it answers the screens see none, as before.
  const statusPending = !!discordSession && !mailStatusSettled;
  const mailboxData = statusPending && mailboxes.data !== null ? [] : mailboxes.data;
  const lineData = statusPending && lineAccounts.data !== null ? [] : lineAccounts.data;

  // The unified app hides the inbox until a mailbox or LINE account is connected, and opens on the home
  // screen (an empty address, or the inbox address while there is no inbox).
  const inboxCount = (mailboxData?.length ?? 0) + (lineData?.length ?? 0);
  const inboxEntry = !discordSession || (committeeMail ? committeeMail.canOpen : inboxCount > 0);
  const inboxKnown = mailStatusSettled && mailboxData !== null && lineData !== null;
  const landing = /^#?\/?$/.test(window.location.hash);
  useEffect(() => {
    if (user && discordSession && route.view === 'mail' && landing) navigate({ ...EMPTY_ROUTE, view: 'home' });
  }, [user, discordSession, landing, route.view, navigate]);
  // Push notifications (2026-12-04): once a member signs in, a subscription someone else turned on on this device stops.
  const memberId = discordSession && user ? user.id : null;
  useEffect(() => {
    if (memberId) void checkThisDevice();
  }, [memberId]);
  // Tabs are never hidden (a tab that comes and goes is confusing): an inbox that cannot be used says why.
  const inboxProblem =
    !discordSession || !inboxKnown
      ? null
      : committeeMail
        ? committeeMail.canOpen
          ? null
          : '受信箱はまだ公開前です。公開されるまでお待ちください。'
        : inboxCount === 0
          ? '閲覧できる受信箱がありません。'
          : null;

  useEffect(() => {
    const names: Record<Exclude<Route['view'], 'board' | 'logs' | 'print' | 'pass' | 'vault'>, string> = { home: 'ホーム', tasks: 'タスク', calendar: 'カレンダー', bot: 'Bot', mail: 'メール', line: '公式LINE', admin: '設定', settings: '設定', contacts: '連絡先', decisions: '決定事項', books: '会計', site: 'Webサイト' };
    // The screens of 事務 by their names in its row.
    const name = officeScreen ? OFFICE_LAYOUT.find((item) => item.key === officeScreen)!.label : names[route.view as keyof typeof names];
    document.title = user ? `${name}｜医薬祭 委員会アプリ` : '医薬祭 委員会アプリ';
  }, [route.view, officeScreen, user]);

  if (!session.data) {
    return (
      <div className="app">
        {bar}
        <main className="center">
          <LoadStatus loader={session} what="セッション" />
        </main>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="app">
        {bar}
        {discordSession ? (
          <DiscordLogin session={discordSession} onLoggedIn={bump} />
        ) : accountSession ? (
          <AccountLogin session={accountSession} onLoggedIn={bump} />
        ) : (
          <DemoEntrance
            onEntered={(href) => {
              // The rental screens are pages of their own.
              if (!href.startsWith('#')) return window.location.assign(href);
              navigate(parseHash(href));
              bump();
            }}
          />
        )}
      </div>
    );
  }

  // Same tabs, same order on every screen: the order and names are in navLayout.ts (the rental screens repeat
  // them in src/rental-web/index.html and supplies.html). Here is only where each one goes.
  const navEntries: NavEntry[] = buildNav<NavTarget>({
    home: { href: '#/home', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'home' }) },
    tasks: { href: '#/tasks', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'tasks' }) },
    calendar: { href: '#/calendar', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'calendar' }) },
    inbox: { href: '#/all', onSelect: () => navigate(EMPTY_ROUTE) },
    line: { href: '#/line', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'line' }) },
    contacts: { href: '#/contacts', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'contacts' }) },
    books: { href: '#/books', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'books' }) },
    rental: rentalPaused ? null : { href: '/rental' },
    // Its screens are in officeTargets, below. The tab opens お知らせ.
    office: { href: BOARD_HREF, onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'board' }) },
    // Only for the members with a website role and the access administrators (see siteTab).
    site: siteTab
      ? {
          href: SITE_HREF,
          onSelect: () => {
            setLaunchersAsk((n) => n + 1);
            navigate({ ...EMPTY_ROUTE, view: 'site' });
          },
        }
      : null,
    bot: { href: '#/bot', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'bot', botSection: 'ask' }) },
    settings: { href: '#/settings', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'settings' }) },
  });
  // The row of 事務. A late screen (navLayout.ts) is left out until the server has answered about all of them.
  const logsTarget = (section: LogsRoute['section']): NavTarget => {
    const logs = { ...DEFAULT_LOGS_ROUTE, section };
    return { href: logsHash(logs), onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'logs', logs }) };
  };
  const officeTargets: Record<OfficeKey, NavTarget | null> = {
    board: { href: BOARD_HREF, onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'board' }) },
    news: office.news ? { href: NEWS_HREF, onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'board', boardNews: true }) } : null,
    candidates: office.candidates ? { href: BOARD_CANDIDATES_HREF, onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'board', boardCandidates: true }) } : null,
    // For everyone: the PDF is cut in this browser, and nothing goes to the server.
    print: { href: '#/print', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'print' }) },
    // 白パス (2026-12-28): for every member; it opens this month.
    pass: { href: '#/pass', onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'pass' }) },
    // The Bot's requests are everyone's, and every member reads the changes in production.
    bot: logsTarget('bot'),
    updates: logsTarget('updates'),
    ai: logsTarget('ai'),
    site: office.site.data?.enabled ? logsTarget('site') : null,
    gchat: archivesOffered(office.archives.data) ? logsTarget('gchat') : null,
    // Only for the people who can open it (see vaultTab).
    vault: office.answered && vaultTab ? { href: VAULT_HREF, onSelect: () => navigate({ ...EMPTY_ROUTE, view: 'vault' }) } : null,
  };
  // The decision register has no tab of its own (the tabs stay as they are): it is reached from home, so home stays marked.
  const currentNav: NavKey = officeScreen ? 'office' : route.view === 'home' || route.view === 'decisions' ? 'home' : route.view === 'tasks' ? 'tasks' : route.view === 'calendar' ? 'calendar' : route.view === 'bot' ? 'bot' : route.view === 'contacts' ? 'contacts' : route.view === 'books' ? 'books' : route.view === 'line' ? 'line' : route.view === 'mail' ? 'inbox' : route.view === 'site' ? 'site' : 'settings';
  // Contacts exist with the committee mailbox (Discord login), for every committee member.
  const contactsEnabled = !!committeeMail;
  const topNav = (
    <>
      <GlobalNav entries={navEntries} current={currentNav} />
      {officeScreen && <OfficeNav targets={officeTargets} current={officeScreen} unreadNews={office.unreadNews} openCandidates={office.openCandidates} />}
    </>
  );

  if (route.view === 'home') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <HomeView
            userName={user.displayName}
            rental={rentalEntry}
            books={contactsEnabled || demoMode}
            tasks={taskContext.data ?? null}
            taskBound={homeTaskBound}
            mailReadable={mailStartup ? mailStartup.canOpen && !mailStartup.reauthRequired : undefined}
            mailboxes={mailboxData ?? []}
            lineAccounts={lineData ?? []}
            inbox={committeeMail ? committeeMail.canOpen : inboxEntry && inboxCount > 0}
            inboxLocked={mailLocked}
            inboxUnhandledTotal={committeeMail?.unhandledTotal ?? null}
            approvals={committeeMail?.approvals ?? demoStatus?.approvals ?? null}
            onOpenApprovals={() => navigate({ ...EMPTY_ROUTE, approval: 'list' })}
            refresh={refresh}
            onRefresh={bump}
            onOpenTasks={() => navigate({ ...EMPTY_ROUTE, view: 'tasks' })}
            onOpenInbox={(filter) => navigate({ ...EMPTY_ROUTE, inboxFilter: filter ?? null })}
            onOpenMailbox={(mailboxId) => navigate({ ...EMPTY_ROUTE, mailboxId, inboxFilter: 'unhandled' })}
            onOpenThread={(threadId) => navigate({ ...EMPTY_ROUTE, threadId, inboxFilter: 'unhandled' })}
            onOpenLine={(lineAccountId, filter) => navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: lineAccountId ?? null, inboxFilter: filter === undefined ? 'unhandled' : filter })}
            onOpenBot={(section) => navigate({ ...EMPTY_ROUTE, view: 'bot', botSection: section ?? 'ask' })}
            onOpenCandidates={() => navigate({ ...EMPTY_ROUTE, view: 'tasks', taskCandidates: true })}
            onOpenBoard={() => navigate({ ...EMPTY_ROUTE, view: 'board' })}
            onOpenBookFiles={() => {
              openSettingsAt('external');
              navigate({ ...EMPTY_ROUTE, view: 'books', booksSection: 'settings' });
            }}
            onOpenOwnClaims={() => navigate({ ...EMPTY_ROUTE, view: 'books', booksSection: 'claims' })}
            onOpenContacts={
              contactsEnabled
                ? (query) => {
                    setContactQuery(query);
                    navigate({ ...EMPTY_ROUTE, view: 'contacts' });
                  }
                : undefined
            }
          />
        </div>
      </div>
    );
  }

  if (route.view === 'tasks' && route.taskCandidates) {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="task-candidates" screen={taskCandidatesScreen}>
          {(CandidatesScreen) => (
            <div className="layout bot-layout">
              <CandidatesScreen refresh={refresh} onSelect={(section) => navigate({ ...EMPTY_ROUTE, view: 'tasks', taskCandidates: section === 'candidates' })} />
            </div>
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'tasks') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="tasks" screen={tasksScreen}>
          {(TasksView) => (
            <div className={`layout tasks-layout ${route.taskId || route.taskNew ? 'has-detail' : ''}`}>
              <TasksView
                route={{ workspaceId: route.taskWorkspaceId, taskId: route.taskId, creating: route.taskNew, remaining: route.taskRemaining, focus: route.taskFocus }}
                refresh={refresh}
                onNavigate={(r) => navigate({ ...EMPTY_ROUTE, view: 'tasks', taskWorkspaceId: r.workspaceId, taskId: r.taskId, taskNew: r.creating, taskRemaining: route.taskRemaining, taskFocus: route.taskFocus })}
                onOpenCandidates={() => navigate({ ...EMPTY_ROUTE, view: 'tasks', taskCandidates: true })}
              />
            </div>
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'calendar') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="calendar" screen={calendarScreen}>
          {(CalendarTab) => (
            <CalendarTab
              date={route.calendarDate}
              taskId={route.calendarTaskId}
              refresh={refresh}
              onNavigate={(r) => navigate({ ...EMPTY_ROUTE, view: 'calendar', calendarDate: r.date, calendarTaskId: r.taskId })}
            />
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'bot') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="bot" screen={botScreen}>
          {(BotView) => (
            <div className="layout bot-layout">
              <BotView
                section={route.botSection ?? 'ask'}
                jobId={route.botJobId}
                refresh={refresh}
                onNavigate={(section, jobId) => navigate({ ...EMPTY_ROUTE, view: 'bot', botSection: section, botJobId: jobId ?? null })}
                mail={{
                  canSend: !mailStatusSettled || sendLoader.loading ? null : canSendMail,
                  onUseDraft: (draft) => openNewMail({ botDraft: draft }),
                  onCompose: () => openNewMail(),
                }}
              />
            </div>
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'logs') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="logs" screen={logsScreen}>
          {(LogsView) => (
            <div className="layout logs-layout">
              <LogsView
                route={route.logs ?? DEFAULT_LOGS_ROUTE}
                refresh={refresh}
                office={office}
                onNavigate={(logs) => navigate({ ...EMPTY_ROUTE, view: 'logs', logs })}
                onOpenBotJob={(section, jobId) => navigate({ ...EMPTY_ROUTE, view: 'bot', botSection: section, botJobId: jobId })}
                elsewhere={{
                  sentHref: committeeMail?.canOpen ? '#/all?sent=1' : null,
                  loginHref: discordSession && user?.canManageAccess ? '#/settings/login' : null,
                }}
              />
            </div>
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'board') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="board" screen={boardScreen}>
          {(BulletinView) => (
            <BulletinView postId={route.boardPostId} creating={route.boardNew} news={route.boardNews} newsId={route.boardNewsId} candidates={route.boardCandidates} fromId={route.boardFromId} />
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'decisions') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="decisions" screen={decisionsScreen}>
          {(DecisionsView) => (
            <DecisionsView decisionId={route.decisionId} creating={route.decisionNew} prefill={route.decisionPrefill} />
          )}
        </ScreenSlot>
      </div>
    );
  }

  // The demo has synthetic contacts, organizations and accounting of its own (no committee mailbox).
  if (route.view === 'contacts' && (contactsEnabled || demoMode)) {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ConfirmGate key="contacts" what="連絡先" onConfirmed={bump} onSignedOut={bump}>
          <ScreenSlot key="contacts" screen={contactsScreen}>
            {(ContactsView) => (
              <div className={`layout contacts-layout ${route.contactId || route.contactNew || route.contactImport ? 'has-detail' : ''}`}>
                <ContactsView
                  route={{ contactId: route.contactId, creating: route.contactNew, importing: route.contactImport }}
                  initialQuery={contactQuery}
                  prefill={route.contactNew ? contactPrefill : null}
                  onPrefillUsed={clearContactPrefill}
                  canWriteMail={canSendMail}
                  onWriteMail={(recipient) => openNewMail({ to: recipient })}
                  onNavigate={(r) => navigate({ ...EMPTY_ROUTE, view: 'contacts', contactId: r.contactId, contactNew: r.creating, contactImport: r.importing })}
                  refresh={refresh}
                />
              </div>
            )}
          </ScreenSlot>
        </ConfirmGate>
      </div>
    );
  }

  // 会計 exists with the committee mailbox (Discord login), like the contacts; the demo has synthetic books.
  if (route.view === 'books') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ConfirmGate key="books" what="会計" onConfirmed={bump} onSignedOut={bump}>
          <ScreenSlot key="books" screen={booksScreen}>
            {(BooksView) => (
              <div className="layout books-layout">
                {contactsEnabled || demoMode ? (
                  <BooksView
                    section={route.booksSection}
                    onSection={(booksSection) => navigate({ ...EMPTY_ROUTE, view: 'books', booksSection })}
                    claimId={route.booksClaimId}
                    onClaimOpened={() => {
                      // Without a new history entry: 戻る goes where the person was, and the same link opens the claim again.
                      window.history.replaceState(window.history.state, '', claimHref(null));
                      navigate({ ...EMPTY_ROUTE, view: 'books', booksSection: 'claims' });
                    }}
                  />
                ) : (
                  <main className="main" aria-labelledby="books-unavailable-title">
                    <h2 id="books-unavailable-title">会計</h2>
                    {mailStatusSettled ? (
                      <p className="status error" role="alert">
                        会計は使えません。
                      </p>
                    ) : (
                      <LoadStatus loader={mailStatus} what="会計" />
                    )}
                  </main>
                )}
              </div>
            )}
          </ScreenSlot>
        </ConfirmGate>
      </div>
    );
  }

  if (route.view === 'contacts') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <main className="main" aria-labelledby="contacts-unavailable-title">
            <h2 id="contacts-unavailable-title">連絡先</h2>
            {mailStatusSettled ? (
              <p className="status error" role="alert">
                連絡先は使えません。
              </p>
            ) : (
              <LoadStatus loader={mailStatus} what="連絡先" />
            )}
          </main>
        </div>
      </div>
    );
  }

  if (route.view === 'vault') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="vault" screen={vaultScreen}>
          {(VaultView) => (
            <VaultView />
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'site') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="site" screen={siteScreen}>
          {(SiteView) => (
            <SiteView access={siteAccess} />
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'print') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="print" screen={printScreen}>
          {(PrintView) => (
            <PrintView formId={route.printFormId} userName={user.displayName} onForm={(printFormId) => navigate({ ...EMPTY_ROUTE, view: 'print', printFormId })} />
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'pass') {
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="pass" screen={passScreen}>
          {(PassView) => (
            <PassView route={route.pass} userName={user.displayName} onRoute={(pass) => navigate({ ...EMPTY_ROUTE, view: 'pass', pass })} />
          )}
        </ScreenSlot>
      </div>
    );
  }

  if (route.view === 'settings') {
    const sessionData = session.data;
    return (
      <div className="app">
        {bar}
        {topNav}
        <ScreenSlot key="settings" screen={settingsScreen}>
          {(SettingsView) => (
            <div className="layout settings-layout">
              <SettingsView
                session={sessionData}
                user={user}
                tasks={taskContext.data ?? null}
                committeeMail={!!committeeMail}
                demoMail={demoMail}
                committeeLine={!!committeeMail && (lineData?.length ?? 0) > 0}
                section={route.settingsSection}
                onSection={(settingsSection) => navigate({ ...EMPTY_ROUTE, view: 'settings', settingsSection })}
                onChanged={bump}
              />
            </div>
          )}
        </ScreenSlot>
      </div>
    );
  }

  const mailboxList = mailboxData ?? [];
  const lineList = lineData ?? [];
  // メール and 公式LINE are separate tabs (2026-11-03): each lists, opens and sends only its own kind.
  const lineTab = isLineRoute(route);
  const canSendFrom = (a: LineAccountSummary) => a.kind === 'official_account' && a.canReply && a.sending !== 'none';
  // The official account the viewer may send from: the send button and screen (2026-11-02).
  const sendableLine = lineList.find(canSendFrom) ?? null;
  // With one account there is no "all" entry: the tab opens on that account.
  const lineAccountId = route.lineAccountId ?? (lineList.length === 1 ? (lineList[0]?.id ?? null) : null);
  const broadcastAccount = lineTab && route.lineBroadcast ? (lineList.find((a) => a.id === (lineAccountId ?? sendableLine?.id) && canSendFrom(a)) ?? null) : null;
  // The synthetic inbox sends administrators to the access screen; the committee mailbox is read by everyone. The demo's
  // persona with every permission (sharedMailReader, 2026-12-16) reads the mail, and opens the access screen from the
  // mail's side column (#/admin).
  const readsMailAsAdmin = !committeeMail && user.canManageAccess && !!user.sharedMailReader;
  const isAdminView = !committeeMail && (route.view === 'admin' || (user.canManageAccess && !readsMailAsAdmin));
  // Approval before sending (2026-11-11): the waiting mail has its own list in the mail tab, when the server has it.
  // The demo's sending (2026-12-16) reads its counts from /api/demo/mail.
  const approvalCounts = committeeMail?.approvals ?? demoStatus?.approvals ?? null;
  const approvalTotal = (approvalCounts?.toReview ?? 0) + (approvalCounts?.returned ?? 0) + (approvalCounts?.failed ?? 0) + (approvalCounts?.asked ?? 0);
  const approvalView = !lineTab && !isAdminView && !!approvalCounts && !!route.approval;
  const approvalId = approvalView && route.approval !== 'list' ? route.approval : null;
  const approvalEntry = !!approvalCounts && (canSendMail || approvalTotal > 0 || approvalView);
  const approvalBadge = approvalTotal > 0 && (
    <span className="count-badge" aria-label={[approvalCounts?.toReview ? `承認待ち ${approvalCounts.toReview} 件` : '', approvalCounts?.returned ? `差し戻し ${approvalCounts.returned} 件` : '', approvalCounts?.failed ? `送信できなかった予約・止まった差し込み送信 ${approvalCounts.failed} 件` : '', approvalCounts?.asked ? `連携からの送信で確認が必要 ${approvalCounts.asked} 件` : ''].filter(Boolean).join('・')}>
      {approvalTotal}
    </span>
  );
  // The same of the official LINE (2027-01-01): on the button of its send screen, where they are.
  const lineAskedBadge = !!approvalCounts?.askedLine && (
    <span className="count-badge" aria-label={`連携からの送信で確認が必要 ${approvalCounts.askedLine} 件`}>
      {approvalCounts.askedLine}
    </span>
  );
  // 送信箱 (2026-11-23): mail sent from the committee mailboxes, for everyone who reads the mail (sending or not).
  // The demo's 送信箱 (2026-12-16) lists its 模擬送信 only.
  const sentEntry = !lineTab && !isAdminView && (committeeMail ? committeeMail.sentBox === true && committeeMail.canOpen && !committeeMail.reauthRequired : demoMail);
  const sentView = sentEntry && route.mailSent && !approvalView;
  // 下書き (2026-12-04): the person's own; the entry is there once the server answers the list (an older one has none).
  const draftsEntry = !lineTab && !isAdminView && canSendMail && !!draftList.data;
  const draftsView = !lineTab && !isAdminView && canSendMail && route.mailDrafts && !approvalView;
  const listView = approvalView || sentView || draftsView;
  // One 差し込み送信 of the official LINE: also for its author who may no longer send (they see where it stopped).
  const lineBatch = lineTab ? route.lineBatch : null;
  const inboxDetail = !isAdminView && (lineTab ? !!route.conversationId || !!broadcastAccount || !!lineBatch : !!route.threadId || !!approvalId);
  // One message in two mailboxes counts once in the committee total; the per-mailbox counts would count it twice.
  const mailUnhandled = committeeMail?.unhandledTotal ?? mailboxList.reduce((n, m) => n + m.unhandledCount, 0);
  const lineUnhandled = lineList.reduce((n, a) => n + a.unhandledCount, 0);
  const lineUnread = lineList.reduce((n, a) => n + (a.unreadCount ?? 0), 0);
  /** 「（未対応 3・未読 2）」 for the narrow-width choice; empty when both are 0. */
  const lineCounts = (unhandled: number, unread: number) => {
    const parts = [unhandled > 0 ? `未対応 ${unhandled}` : '', unread > 0 ? `未読 ${unread}` : ''].filter(Boolean);
    return parts.length > 0 ? `（${parts.join('・')}）` : '';
  };
  const allMailTitle = committeeMail ? 'すべての受信箱' : 'すべての許可された受信箱';
  const scopeKey = lineTab ? (lineAccountId ? `l:${lineAccountId}` : 'line') : route.mailboxId ? `m:${route.mailboxId}` : 'all';
  const scopeAddress = !lineTab && route.mailboxId ? (mailboxList.find((m) => m.id === route.mailboxId)?.address ?? null) : null;
  // Below 1200px the side column folds into this choice above the list (same entries and counts).
  const scopeSwitcher = isAdminView ? null : lineTab ? (
    lineList.length > 1 ? (
      <label className="scope-switcher">
        <span className="sr-only">表示する LINE アカウント</span>
        <select value={scopeKey} onChange={(e) => navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: e.target.value.startsWith('l:') ? e.target.value.slice(2) : null })}>
          <option value="line">
            すべての LINE{lineCounts(lineUnhandled, lineUnread)}
          </option>
          {lineList.map((a) => (
            <option key={a.id} value={`l:${a.id}`}>
              {a.name}
              {lineCounts(a.unhandledCount, a.unreadCount ?? 0)}
            </option>
          ))}
        </select>
      </label>
    ) : null
  ) : (
    <label className="scope-switcher">
      <span className="sr-only">表示する受信箱</span>
      <select value={scopeKey} onChange={(e) => navigate(e.target.value.startsWith('m:') ? { ...EMPTY_ROUTE, mailboxId: e.target.value.slice(2) } : { ...EMPTY_ROUTE })}>
        <option value="all">
          {allMailTitle}
          {mailUnhandled > 0 ? `（未対応 ${mailUnhandled}）` : ''}
        </option>
        {mailboxList.map((m) => (
          <option key={m.id} value={`m:${m.id}`}>
            {m.name}
            {m.unhandledCount > 0 ? `（未対応 ${m.unhandledCount}）` : ''}
          </option>
        ))}
      </select>
    </label>
  );

  if (inboxProblem) {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <main className="main" aria-labelledby="inbox-unavailable-title" data-testid="inbox-unavailable">
            <h2 id="inbox-unavailable-title">受信箱を開けません</h2>
            <p className="status error" role="alert">
              {inboxProblem}
            </p>
          </main>
        </div>
      </div>
    );
  }

  if (mailLocked) {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <MailReauth idleHours={committeeMail.idleHours} onDone={bump} />
        </div>
      </div>
    );
  }

  if (lineTab && !isAdminView && lineData !== null && lineList.length === 0) {
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className="layout home-layout">
          <main className="main" aria-labelledby="line-unavailable-title" data-testid="line-unavailable">
            <h2 id="line-unavailable-title">公式LINE</h2>
            <p className="status error" role="alert">
              閲覧できる公式LINE のアカウントがありません。
            </p>
          </main>
        </div>
      </div>
    );
  }

  // The persona with every permission (2026-12-16) is on the access screen by choice: the way back to the mail instead.
  const adminHint = readsMailAsAdmin ? (
    <button type="button" className="nav-item" onClick={() => navigate({ ...EMPTY_ROUTE })} data-testid="admin-back-to-mail">
      <MailIcon name="inboxes" />
      <span className="mailbox-name">受信箱に戻る</span>
    </button>
  ) : (
    <p className="hint">{proxyMode ? '権限管理者' : 'デモ管理者'}は権限管理とモック同期だけを行えます。メール本文は閲覧できません。</p>
  );
  // ... and the way to the access screen, under the mailboxes.
  const adminEntry = readsMailAsAdmin && !isAdminView && (
    <button type="button" className="nav-item" onClick={() => navigate({ ...EMPTY_ROUTE, view: 'admin' })} data-testid="admin-open">
      <span className="mailbox-name">権限とモック同期（デモ管理）</span>
    </button>
  );

  if (lineTab) {
    const lineName = lineAccountId ? (lineList.find((a) => a.id === lineAccountId)?.name ?? null) : null;
    const openSend = () => sendableLine && navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: sendableLine.id, lineBroadcast: true });
    return (
      <div className="app">
        {bar}
        {topNav}
        <div className={`layout inbox-layout ${inboxDetail ? 'has-detail' : ''}`}>
          <div className="sidebar">
            {sendableLine && !isAdminView && (
              <section className="sidebar-send" aria-labelledby="sidebar-send-title">
                <h2 className="sidebar-title" id="sidebar-send-title">
                  送信
                </h2>
                <button
                  type="button"
                  className={`send-entry ${broadcastAccount ? 'active' : ''}`}
                  aria-current={broadcastAccount ? 'page' : undefined}
                  onClick={openSend}
                  data-testid="line-broadcast-side"
                >
                  公式LINEを送信{lineAskedBadge}
                </button>
                <p className="hint">選んだ相手に送信します。</p>
              </section>
            )}
            <nav aria-label="公式LINE のアカウント">
              <h2 className="sidebar-title">公式LINE</h2>
              {isAdminView ? (
                adminHint
              ) : (
                <>
                  <LoadStatus loader={lineAccounts} what="LINE アカウント" compact />
                  {lineList.length > 1 && (
                    <button
                      type="button"
                      className={`nav-item ${lineAccountId === null && !broadcastAccount ? 'active' : ''}`}
                      aria-current={lineAccountId === null && !broadcastAccount ? 'page' : undefined}
                      onClick={() => navigate({ ...EMPTY_ROUTE, view: 'line' })}
                    >
                      <span className="mailbox-name">すべての LINE</span>
                      {lineUnread > 0 && (
                        <span className="unread-count" data-testid="line-all-unread">
                          未読 {lineUnread}
                        </span>
                      )}
                      {lineUnhandled > 0 && <span className="count-badge" aria-label={`未対応 ${lineUnhandled} 件`}>{lineUnhandled}</span>}
                    </button>
                  )}
                  <ul className="mailbox-list" aria-label="LINE アカウント">
                    {lineList.map((a) => (
                      <li key={a.id}>
                        <button
                          type="button"
                          className={`nav-item line-account ${lineAccountId === a.id && !broadcastAccount ? 'active' : ''}`}
                          aria-current={lineAccountId === a.id && !broadcastAccount ? 'page' : undefined}
                          title={a.name}
                          onClick={() => navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: a.id })}
                          data-line-account-id={a.id}
                        >
                          <span className="mailbox-name">{a.name}</span>
                          <span className="mailbox-meta">
                            {committeeMail ? (a.access === 'edit' ? 'メモ可' : '閲覧・対応') : a.access === 'edit' ? '編集可' : '閲覧のみ'}
                            {a.kind === 'legacy_archive' || a.sending === 'none' ? '・返信不可' : a.canReply ? (a.sending === 'mock' ? '・返信可（模擬）' : '・送信可') : '・返信権限なし'}
                          </span>
                          {(a.unreadCount ?? 0) > 0 && (
                            <span className="unread-count" data-testid="line-account-unread">
                              未読 {a.unreadCount}
                            </span>
                          )}
                          {a.unhandledCount > 0 && <span className="count-badge" aria-label={`未対応 ${a.unhandledCount} 件`}>{a.unhandledCount}</span>}
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </nav>
          </div>
          {isAdminView ? (
            <main className="main">
              <AdminPanel user={user} onChanged={bump} demoControls={demoMode} />
            </main>
          ) : (
            <>
              <section className="list-pane" aria-label="会話の一覧">
                {/* Below 1200px the side column is folded: sending shows here, marked apart from the list below. */}
                {sendableLine && (
                  <section className="list-compose" aria-labelledby="list-send-title">
                    <h2 className="list-compose-label" id="list-send-title">
                      送信
                    </h2>
                    <button type="button" className="secondary" onClick={openSend} data-testid="line-broadcast-open">
                      公式LINEを送信{lineAskedBadge}
                    </button>
                  </section>
                )}
                <ThreadList
                  key={scopeKey}
                  mailboxId={null}
                  lineAccountId={lineAccountId}
                  source="line"
                  initialFilter={route.inboxFilter}
                  onFiltersChanged={() => {
                    if (route.inboxFilter) navigate({ ...route, inboxFilter: null });
                  }}
                  switcher={scopeSwitcher}
                  allTitle="すべての LINE"
                  onReauthRequired={bump}
                  mailboxName={lineName}
                  selectedId={route.conversationId}
                  refresh={refresh + lineReadTick}
                  onChanged={bump}
                  onSelect={(selection) =>
                    navigate(
                      selection.kind === 'conversation'
                        ? { ...route, conversationId: selection.id, lineBroadcast: false, lineBatch: null }
                        : { ...EMPTY_ROUTE, threadId: selection.id },
                    )
                  }
                />
              </section>
              <section className="detail-pane" aria-label="会話の詳細">
                {inboxDetail && (
                  <button type="button" className="back-link" onClick={() => navigate({ ...route, conversationId: null, lineBroadcast: false, lineBatch: null })}>
                    ← 一覧に戻る
                  </button>
                )}
                {/* Kept while one that goes out is looked at: what is being written is still there afterwards. */}
                {broadcastAccount && (
                  <div hidden={!!lineBatch}>
                    <LineBroadcast
                      key={broadcastAccount.id}
                      accountId={broadcastAccount.id}
                      refresh={refresh}
                      onSent={bump}
                      onClose={() => navigate({ ...route, lineBroadcast: false })}
                      onOpenBatch={(id) => navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: broadcastAccount.id, lineBroadcast: true, lineBatch: id })}
                    />
                  </div>
                )}
                {lineBatch ? (
                  <BatchDetailView
                    key={lineBatch}
                    id={lineBatch}
                    kind="line"
                    refresh={refresh}
                    onChanged={bump}
                    onOpenConversation={(conversationId) => navigate({ ...EMPTY_ROUTE, view: 'line', lineAccountId: route.lineAccountId, conversationId })}
                    {...(broadcastAccount ? { onClose: () => navigate({ ...route, lineBatch: null }) } : {})}
                    mock={broadcastAccount?.sending === 'mock'}
                  />
                ) : broadcastAccount ? null : route.conversationId ? (
                  <LineConversation key={route.conversationId} conversationId={route.conversationId} refresh={refresh} onChanged={bump} onRead={lineRead} caseTasks={caseTasks} userId={user?.id ?? null} />
                ) : (
                  <div className="detail-placeholder">
                    <h2>会話を選択</h2>
                    <p>一覧から選ぶと、やりとりと対応状況・担当・ラベル・内部メモがここに出ます。</p>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    );
  }

  const openCompose = () => openNewMail({ mailboxId: route.mailboxId });
  const openApprovals = () => navigate({ ...EMPTY_ROUTE, approval: 'list' });
  const openSent = () => navigate({ ...EMPTY_ROUTE, mailSent: true });
  // The drafts keep the thread being read open beside them.
  const openDrafts = () => navigate({ ...EMPTY_ROUTE, mailDrafts: true, threadId: route.threadId });
  const draftCount = draftList.data?.drafts.length ?? 0;
  return (
    <div className="app">
      {bar}
      {topNav}
      <div className={`layout inbox-layout mail-ui ${inboxDetail ? 'has-detail' : ''}`}>
        <div className="sidebar">
          {/* Sending apart from the mailboxes: a new-mail button above the list reads as part of the inbox.
              The Gmail-like look (2026-12-03): the round compose button on top, then the mailboxes, then the mail
              that was sent or waits for an approval; each a rounded row with its count on the right. */}
          {canSendMail && !isAdminView && (
            <section className="sidebar-send" aria-labelledby="sidebar-send-title">
              <h2 className="sr-only" id="sidebar-send-title">
                送信
              </h2>
              <button type="button" className={`send-entry compose-button ${dock.active ? 'active' : ''}`} onClick={openCompose} data-testid="compose-new">
                <MailIcon name="compose" size={22} />
                メールを送信
              </button>
              <p className="hint">{sendOptions?.mock ? '模擬送信です。外部には送られず、送信箱に記録だけ残ります。' : '委員会のアドレスから送信します。'}</p>
            </section>
          )}
          <nav aria-label="受信箱">
            <h2 className="sidebar-title">受信箱</h2>
            {isAdminView ? (
              adminHint
            ) : (
              <>
                <button
                  type="button"
                  className={`nav-item ${route.view === 'mail' && route.mailboxId === null && !listView ? 'active' : ''}`}
                  aria-current={route.mailboxId === null && !listView ? 'page' : undefined}
                  onClick={() => navigate({ ...EMPTY_ROUTE })}
                >
                  <MailIcon name="inboxes" />
                  <span className="mailbox-name">{allMailTitle}</span>
                  {mailUnhandled > 0 && <span className="count-badge" aria-label={`未対応 ${mailUnhandled} 件`}>{mailUnhandled}</span>}
                </button>
                {/* The trusted-proxy mode has no mail (app/docs/requirements.md H-R05): the refusal is the design, not a
                    failure to retry, and the list is never filled. One sentence instead of the load error (with the
                    placeholder [] taken for an earlier answer) and the empty list under it. */}
                {proxyMode ? (
                  <p className="hint">この認証方式ではメールを閲覧できません（現役委員であることを確認できないため）。</p>
                ) : (
                  <>
                    <LoadStatus loader={mailboxes} what="受信箱" compact />
                    {mailboxData && mailboxList.length === 0 && <p className="empty">閲覧を許可された受信箱はありません。</p>}
                  </>
                )}
                <ul className="mailbox-list">
                  {mailboxList.map((m) => (
                    <li key={m.id}>
                      <button
                        type="button"
                        className={`nav-item ${route.mailboxId === m.id && !listView ? 'active' : ''}`}
                        aria-current={route.mailboxId === m.id && !listView ? 'page' : undefined}
                        title={`${m.name}（${m.address}）`}
                        onClick={() => navigate({ ...EMPTY_ROUTE, mailboxId: m.id })}
                        data-mailbox-id={m.id}
                      >
                        <MailIcon name="inbox" />
                        <span className="mailbox-name">{m.name}</span>
                        {/* Committee mail: every member edits the handling; the grant only adds notes (said in the detail). */}
                        {!committeeMail && <span className="mailbox-meta">{m.access === 'edit' ? '編集可' : '閲覧のみ'}</span>}
                        {m.unhandledCount > 0 && <span className="count-badge" aria-label={`未対応 ${m.unhandledCount} 件`}>{m.unhandledCount}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
                {adminEntry}
              </>
            )}
          </nav>
          {(approvalEntry || sentEntry || draftsEntry) && !isAdminView && (
            <nav className="sidebar-sent" aria-label="送信済みメール・下書き">
              {sentEntry && (
                <button type="button" className={`nav-item ${sentView ? 'active' : ''}`} aria-current={sentView ? 'page' : undefined} onClick={openSent} data-testid="sent-open">
                  <MailIcon name="sent" />
                  <span className="mailbox-name">送信箱</span>
                </button>
              )}
              {draftsEntry && (
                <button type="button" className={`nav-item ${draftsView ? 'active' : ''}`} aria-current={draftsView ? 'page' : undefined} onClick={openDrafts} data-testid="drafts-open">
                  <MailIcon name="draft" />
                  <span className="mailbox-name">下書き</span>
                  {draftCount > 0 && (
                    <span className="draft-count" aria-label={`${draftCount} 件`}>
                      {draftCount}
                    </span>
                  )}
                </button>
              )}
              {approvalEntry && (
                <button type="button" className={`nav-item ${approvalView ? 'active' : ''}`} aria-current={approvalView ? 'page' : undefined} onClick={openApprovals} data-testid="approvals-open">
                  <MailIcon name="approval" />
                  <span className="mailbox-name">承認待ち・予約</span>
                  {approvalBadge}
                </button>
              )}
            </nav>
          )}
        </div>
        {isAdminView ? (
          <main className="main">
            <AdminPanel user={user} onChanged={bump} demoControls={demoMode} />
          </main>
        ) : (
          <>
            <section className="list-pane" aria-label="スレッド一覧">
              {/* Below 1200px the side column is folded: sending shows here, marked apart from the mailbox list below. */}
              {(canSendMail || approvalEntry || sentEntry || draftsEntry) && (
                <section className="list-compose" aria-labelledby="list-send-title">
                  <h2 className="list-compose-label" id="list-send-title">
                    送信
                  </h2>
                  {canSendMail && (
                    <button type="button" className="secondary" onClick={openCompose} data-testid="compose-new-list">
                      メールを送信
                    </button>
                  )}
                  {sentEntry && !sentView && (
                    <button type="button" className="secondary" onClick={openSent} data-testid="sent-open-list">
                      送信箱
                    </button>
                  )}
                  {draftsEntry && !draftsView && (
                    <button type="button" className="secondary" onClick={openDrafts} data-testid="drafts-open-list">
                      下書き{draftCount > 0 ? `（${draftCount}）` : ''}
                    </button>
                  )}
                  {approvalEntry && !approvalView && (
                    <button type="button" className="secondary" onClick={openApprovals} data-testid="approvals-open-list">
                      承認待ち・予約{approvalBadge}
                    </button>
                  )}
                </section>
              )}
              {approvalView ? (
                <MailApprovalList refresh={refresh} selectedId={approvalId} onSelect={(id) => navigate({ ...EMPTY_ROUTE, approval: id })} onBack={() => navigate({ ...EMPTY_ROUTE })} onChanged={bump} mock={demoMail} batches={!!sendOptions?.connect} />
              ) : sentView ? (
                <MailSentList
                  mailboxId={route.mailboxId}
                  mailboxes={mailboxList}
                  selectedThreadId={route.threadId}
                  refresh={refresh}
                  onOpenThread={(threadId) => navigate({ ...EMPTY_ROUTE, mailboxId: route.mailboxId, mailSent: true, threadId })}
                  onChooseMailbox={(mailboxId) => navigate({ ...EMPTY_ROUTE, mailboxId, mailSent: true })}
                  onBack={() => navigate({ ...EMPTY_ROUTE })}
                  onReauthRequired={bump}
                  mock={demoMail}
                />
              ) : draftsView ? (
                // One list per person (2026-12-16): its 元に戻す holds the draft just discarded, and pressed by the next
                // person (another sign-in on this tab, without a sign-out) it would become their draft.
                <MailDraftList
                  key={user.id}
                  refresh={refresh + dock.draftsTick}
                  currentId={dock.draftId}
                  onOpen={openDraft}
                  onDiscarded={(id) => {
                    forgetDraft(id);
                    bump();
                  }}
                  onBack={() => navigate({ ...EMPTY_ROUTE, threadId: route.threadId })}
                  onReauthRequired={bump}
                />
              ) : (
              <ThreadList
                key={scopeKey}
                mailboxId={route.mailboxId}
                mailboxAddress={scopeAddress}
                lineAccountId={null}
                source="email"
                initialFilter={route.inboxFilter}
                onFiltersChanged={() => {
                  // The list's own filters replace a home link's (filter=), so a reload shows what is on screen.
                  if (route.inboxFilter) navigate({ ...route, inboxFilter: null });
                }}
                switcher={scopeSwitcher}
                allTitle={committeeMail ? 'すべての受信箱' : undefined}
                onReauthRequired={bump}
                mailboxName={route.mailboxId ? (mailboxList.find((m) => m.id === route.mailboxId)?.name ?? null) : null}
                selectedId={route.threadId}
                refresh={refresh}
                onChanged={bump}
                onSelect={(selection) =>
                  navigate(
                    selection.kind === 'thread'
                      ? { ...route, threadId: selection.id, mailCompose: false }
                      : { ...EMPTY_ROUTE, view: 'line', conversationId: selection.id },
                  )
                }
              />
              )}
            </section>
            <section className="detail-pane" aria-label={approvalView ? '依頼の内容' : 'スレッド詳細'}>
              {inboxDetail && (
                <button type="button" className="back-link" onClick={() => navigate({ ...route, threadId: null, mailCompose: false, approval: route.approval ? 'list' : null })}>
                  ← 一覧に戻る
                </button>
              )}
              {approvalId?.startsWith('cb_') ? (
                <BatchDetailView key={approvalId} id={approvalId} kind="mail" refresh={refresh} onChanged={bump} onResubmit={openBatchResubmit} onOpenThread={(threadId) => navigate({ ...EMPTY_ROUTE, threadId })} mock={demoMail} />
              ) : approvalId ? (
                <MailApprovalDetailView
                  key={approvalId}
                  id={approvalId}
                  refresh={refresh}
                  options={sendOptions}
                  onChanged={bump}
                  onResubmit={openResubmit}
                  onOpenThread={(threadId) => navigate({ ...EMPTY_ROUTE, threadId })}
                  mock={demoMail}
                />
              ) : route.threadId ? (
                <ThreadDetail
                  key={route.threadId}
                  threadId={route.threadId}
                  refresh={refresh}
                  notice={newMailNote?.threadId === route.threadId ? newMailNote.text : null}
                  onChanged={bump}
                  caseTasks={caseTasks}
                  onReauthRequired={bump}
                  // The demo's sending (2026-12-16) makes no replies: its threads are the synthetic inbox's.
                  sendOptions={canSendMail && !demoMail ? sendOptions : null}
                  contacts={
                    contactsEnabled
                      ? {
                          onAdd: (prefill) => {
                            setContactPrefill(prefill);
                            navigate({ ...EMPTY_ROUTE, view: 'contacts', contactNew: true });
                          },
                          onOpen: (contactId) => navigate({ ...EMPTY_ROUTE, view: 'contacts', contactId }),
                        }
                      : null
                  }
                />
              ) : (
                <div className="detail-placeholder">
                  <h2>{approvalView ? '依頼を選択' : sentView ? (demoMail ? 'デモの送信箱' : '送信済みメールを選択') : draftsView ? '下書きを選択' : '受信内容を選択'}</h2>
                  <p>
                    {approvalView
                      ? '一覧から選ぶと、送信する内容と、承認・差し戻しなどの操作がここに出ます。'
                      : sentView
                        ? demoMail
                          ? 'デモの送信箱のメールは開けません。一覧の件名・宛先・送信者で、模擬送信の記録を確かめられます。'
                          : '一覧から選ぶと、そのメールのスレッド（相手からの返信も）がここに出ます。'
                        : draftsView
                          ? '一覧から選ぶと、右下の窓で続きを書けます。'
                          : '一覧から選ぶと、本文と対応状況・担当・ラベル・内部メモがここに出ます。'}
                  </p>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
