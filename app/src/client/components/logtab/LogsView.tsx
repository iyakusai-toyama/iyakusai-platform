import { useCallback, useState, type MouseEvent } from 'react';
import type { ArchivesMeta } from '../../../shared/archives';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { isBotDisabled } from '../bot/BotView';
import { RecentJobs } from '../bot/RecentJobs';
import { LoadStatus } from '../LoadStatus';
import { ArchiveAccessEditor } from './ArchiveAccessEditor';
import { GchatView } from './GchatView';
import { UpdatesView } from './UpdatesView';
import './logs.css';

// ログ (2026-12-08; ../../../../docs/logs.md): the records to read back in one place — the Bot's requests (every
// member's, as the Bot tab lists them), the past chat logs (their readers only), the changes to the system in
// production (システムの更新, 2026-12-12) and the ways to the other records, which stay where they are
// (決定の記録・送信箱・ログインの記録).

export type LogsSection = 'bot' | 'gchat' | 'updates';

export interface LogsRoute {
  section: LogsSection;
  /** The chat logs: the space shown and the message to open it at, or a search. */
  space: string | null;
  at: number | null;
  q: string | null;
}

export const DEFAULT_LOGS_ROUTE: LogsRoute = { section: 'bot', space: null, at: null, q: null };

export function parseLogsRoute(part: string | undefined, params: URLSearchParams): LogsRoute {
  if (part === 'updates') return { ...DEFAULT_LOGS_ROUTE, section: 'updates' };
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
  const p = new URLSearchParams();
  if (route.q) p.set('q', route.q);
  else {
    if (route.space) p.set('space', route.space);
    if (route.space && route.at) p.set('at', String(route.at));
  }
  return p.size > 0 ? `#/logs/gchat?${p.toString()}` : '#/logs/gchat';
}

interface Props {
  route: LogsRoute;
  refresh: number;
  onNavigate: (route: LogsRoute) => void;
  onOpenBotJob: (section: 'ask' | 'doc', jobId: string) => void;
  /** The other records' addresses, null where this person cannot open them. */
  elsewhere: { sentHref: string | null; loginHref: string | null };
}

export function LogsView({ route, refresh, onNavigate, onOpenBotJob, elsewhere }: Props) {
  const loadMeta = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<ArchivesMeta>('GET', '/api/archives/meta', undefined, signal);
    },
    [refresh],
  );
  const meta = useLoader(loadMeta);
  const loadDecisions = useCallback((signal: AbortSignal) => api<{ enabled: boolean }>('GET', '/api/decisions/meta', undefined, signal), []);
  const decisions = useLoader(loadDecisions);
  const [botKind, setBotKind] = useState<'ask' | 'doc'>('ask');
  // The Bot's state, to say plainly when it is off on this server or not for this person (no retry then).
  const loadBot = useCallback((signal: AbortSignal) => api<unknown>('GET', '/api/assistant/meta', undefined, signal), []);
  const bot = useLoader(loadBot);
  const botOff = bot.error && (isBotDisabled(bot.error) || bot.error.status === 403) ? bot.error : null;

  // The chat part is offered to its readers, and to the administrators (to choose the readers, also before the import).
  const chatOffered = !!meta.data && (meta.data.canRead || meta.data.canManage);
  const shown: LogsSection = route.section === 'updates' ? 'updates' : route.section === 'gchat' && (chatOffered || !meta.data) ? 'gchat' : 'bot';
  const select = (target: LogsSection) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    onNavigate({ ...DEFAULT_LOGS_ROUTE, section: target });
  };
  const others = [
    decisions.data?.enabled ? { href: '#/decisions', label: '決定の記録' } : null,
    elsewhere.sentHref ? { href: elsewhere.sentHref, label: 'メールの送信箱' } : null,
    elsewhere.loginHref ? { href: elsewhere.loginHref, label: 'ログインの記録' } : null,
  ].filter((v): v is { href: string; label: string } => v !== null);

  return (
    <main className="main logs" aria-labelledby="logs-title" data-testid="logs">
      <div className="page-head">
        <div>
          <h1 id="logs-title">ログ</h1>
          <p className="hint">過去の記録を読む場所です。書き換えはできません。</p>
        </div>
      </div>
      {others.length > 0 && (
        <nav className="logs-elsewhere" aria-label="ほかの記録" data-testid="logs-elsewhere">
          <span className="hint">ほかの記録：</span>
          <ul>
            {others.map((o) => (
              <li key={o.href}>
                <a href={o.href}>{o.label}</a>
              </li>
            ))}
          </ul>
        </nav>
      )}
      <nav className="bot-sections" aria-label="ログの種類">
        <ul>
          <li>
            <a href="#/logs" data-testid="logs-section-bot" aria-current={shown === 'bot' ? 'page' : undefined} onClick={select('bot')}>
              Bot の依頼
            </a>
          </li>
          {chatOffered && (
            <li>
              <a href="#/logs/gchat" data-testid="logs-section-gchat" aria-current={shown === 'gchat' ? 'page' : undefined} onClick={select('gchat')}>
                Google Chat
              </a>
            </li>
          )}
          <li>
            <a href="#/logs/updates" data-testid="logs-section-updates" aria-current={shown === 'updates' ? 'page' : undefined} onClick={select('updates')}>
              システムの更新
            </a>
          </li>
        </ul>
      </nav>

      {shown === 'updates' && (
        <section className="logs-body" aria-label="システムの更新" data-section="updates">
          <UpdatesView refresh={refresh} />
        </section>
      )}

      {shown === 'bot' && (
        <section className="logs-body" aria-label="Bot の依頼" data-section="bot">
          <div className="logs-kinds" role="group" aria-label="依頼の種類">
            <button type="button" className={botKind === 'ask' ? undefined : 'secondary'} aria-pressed={botKind === 'ask'} onClick={() => setBotKind('ask')} data-testid="logs-bot-ask">
              質問
            </button>
            <button type="button" className={botKind === 'doc' ? undefined : 'secondary'} aria-pressed={botKind === 'doc'} onClick={() => setBotKind('doc')} data-testid="logs-bot-doc">
              文書
            </button>
          </div>
          {botOff && (
            <p className="status error" role="alert" data-testid="logs-bot-off">
              {isBotDisabled(botOff) ? 'Bot 機能は有効になっていません。' : botOff.message}
            </p>
          )}
          {!botOff && (
          <RecentJobs
            key={botKind}
            kind={botKind}
            title={botKind === 'ask' ? '質問（全員・新しい順）' : '文書（全員・新しい順）'}
            reloadKey={refresh}
            onOpen={(jobId) => onOpenBotJob(botKind, jobId)}
            testId="logs-bot-recent"
          />
          )}
        </section>
      )}

      {shown === 'gchat' && (
        <section className="logs-body" aria-label="Google Chat" data-section="gchat">
          {!meta.data && <LoadStatus loader={meta} what="ログの状態" />}
          {meta.data && !meta.data.canRead && !meta.data.canManage && (
            <p className="status error" role="alert" data-testid="gchat-forbidden">
              Google Chat のログを見る権限がありません。
            </p>
          )}
          {meta.data && meta.data.canRead && (
            <>
              <p className="hint">
                委員会が Discord に移る前の、Google Chat でのやりとりです{meta.data.period ? `（${meta.data.period.first.slice(0, 10).replaceAll('-', '/')}〜${meta.data.period.last.slice(0, 10).replaceAll('-', '/')}）` : ''}。
                パスワードと会議の番号は伏せてあります。
              </p>
              <GchatView route={route} onNavigate={onNavigate} />
            </>
          )}
          {meta.data && !meta.data.imported && meta.data.canManage && (
            <p className="status" role="status" data-testid="gchat-not-imported">
              Google Chat のログは、まだこのサーバーに取り込まれていません。取り込む前に、見られる人を下で決めておけます。
            </p>
          )}
          {meta.data?.canManage && <ArchiveAccessEditor />}
        </section>
      )}
    </main>
  );
}
