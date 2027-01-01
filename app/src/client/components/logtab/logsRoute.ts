import type { ArchivesMeta } from '../../../shared/archives';

// The addresses of the records under 事務 (`#/logs…`, 2026-12-18, #315): apart from their screens, so the app's routes read
// them without loading the screens' code.

export type LogsSection = 'bot' | 'gchat' | 'updates' | 'ai' | 'site';

export interface LogsRoute {
  section: LogsSection;
  /** The chat logs: the space shown and the message to open it at, or a search. */
  space: string | null;
  at: number | null;
  q: string | null;
}

/**
 * The screen shown at an address: the past chats only for the people they are offered to (their readers, and the
 * administrators, who choose the readers), the Bot's requests otherwise. Until the server has answered, as asked.
 */
export function shownLogsSection(route: LogsRoute, archives: ArchivesMeta | null): LogsSection {
  if (route.section !== 'gchat') return route.section;
  return !archives || archivesOffered(archives) ? 'gchat' : 'bot';
}

export const archivesOffered = (archives: ArchivesMeta | null): boolean => !!archives && (archives.canRead || archives.canManage);

export const DEFAULT_LOGS_ROUTE: LogsRoute = { section: 'bot', space: null, at: null, q: null };

export function parseLogsRoute(part: string | undefined, params: URLSearchParams): LogsRoute {
  if (part === 'updates') return { ...DEFAULT_LOGS_ROUTE, section: 'updates' };
  if (part === 'ai') return { ...DEFAULT_LOGS_ROUTE, section: 'ai' };
  if (part === 'site') return { ...DEFAULT_LOGS_ROUTE, section: 'site' };
  if (part !== 'gchat') return DEFAULT_LOGS_ROUTE;
  const space = params.get('space');
  const at = Number(params.get('at'));
  const q = params.get('q');
  return {
    section: 'gchat',
    space: space && /^[A-Za-z0-9_-]{1,64}$/.test(space) ? space : null,
    at: Number.isInteger(at) && at > 0 ? at : null,
    q: q && q.trim() ? q.trim().slice(0, 100) : null,
  };
}

export function logsHash(route: LogsRoute | null): string {
  if (!route || route.section === 'bot') return '#/logs';
  if (route.section === 'updates') return '#/logs/updates';
  if (route.section === 'ai') return '#/logs/ai';
  if (route.section === 'site') return '#/logs/site';
  const p = new URLSearchParams();
  if (route.q) p.set('q', route.q);
  else {
    if (route.space) p.set('space', route.space);
    if (route.space && route.at) p.set('at', String(route.at));
  }
  return p.size > 0 ? `#/logs/gchat?${p.toString()}` : '#/logs/gchat';
}
