import { useCallback, useState } from 'react';
import { api } from '../../api';
import { OFFICE_LAYOUT } from '../../navLayout';
import { useLoader } from '../../useLoader';
import type { Office } from '../../useOffice';
import { isBotDisabled } from '../bot/botSections';
import { RecentJobs } from '../bot/RecentJobs';
import { LoadStatus } from '../LoadStatus';
import { AiUsageView } from './AiUsageView';
import { ArchiveAccessEditor } from './ArchiveAccessEditor';
import { GchatView } from './GchatView';
import { SiteStatsView } from './SiteStatsView';
import { UpdatesView } from './UpdatesView';
import { shownLogsSection, type LogsRoute } from './logsRoute';
import './logs.css';

// The records to read back (ログ, 2026-12-08; ../../../../docs/logs.md): the Bot's requests (every member's, as the Bot tab
// lists them), the past chat logs (their readers only), the changes to the system in production (システムの更新, 2026-12-12),
// the public website's figures (Webサイトの閲覧数, 2026-12-25) and what the AI was used for (AI の使用量, 2027-01-01). Each is a screen of 事務 with its own place in that row
// (2026-12-28; until then they were behind one ログ with buttons of its own). Above each, the ways to the other records,
// which stay where they are (決定の記録・送信箱・ログインの記録).

export { DEFAULT_LOGS_ROUTE, logsHash, parseLogsRoute, type LogsRoute, type LogsSection } from './logsRoute';

interface Props {
  route: LogsRoute;
  refresh: number;
  onNavigate: (route: LogsRoute) => void;
  onOpenBotJob: (section: 'ask' | 'doc', jobId: string) => void;
  /** What the server says about the past chats and the website's figures (the row of 事務 reads it too). */
  office: Pick<Office, 'archives' | 'site'>;
  /** The other records' addresses, null where this person cannot open them. */
  elsewhere: { sentHref: string | null; loginHref: string | null };
}

export function LogsView({ route, refresh, onNavigate, onOpenBotJob, office, elsewhere }: Props) {
  const { archives: meta, site } = office;
  const loadDecisions = useCallback((signal: AbortSignal) => api<{ enabled: boolean }>('GET', '/api/decisions/meta', undefined, signal), []);
  const decisions = useLoader(loadDecisions);
  const [botKind, setBotKind] = useState<'ask' | 'doc'>('ask');
  // The Bot's state, to say plainly when it is off on this server or not for this person (no retry then).
  const loadBot = useCallback((signal: AbortSignal) => api<unknown>('GET', '/api/assistant/meta', undefined, signal), []);
  const bot = useLoader(loadBot);
  const botOff = bot.error && (isBotDisabled(bot.error) || bot.error.status === 403) ? bot.error : null;
  const botOffNote = botOff && (
    <p className="status error" role="alert" data-testid="logs-bot-off">
      {isBotDisabled(botOff) ? 'Bot 機能は有効になっていません。' : botOff.message}
    </p>
  );

  const shown = shownLogsSection(route, meta.data);
  const others = [
    decisions.data?.enabled ? { href: '#/decisions', label: '決定の記録' } : null,
    elsewhere.sentHref ? { href: elsewhere.sentHref, label: 'メールの送信箱' } : null,
    elsewhere.loginHref ? { href: elsewhere.loginHref, label: 'ログインの記録' } : null,
  ].filter((v): v is { href: string; label: string } => v !== null);

  return (
    <main className="main logs" aria-labelledby="logs-title" data-testid="logs">
      <div className="page-head">
        <div>
          <h1 id="logs-title">{OFFICE_LAYOUT.find((item) => item.key === shown)!.label}</h1>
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
      {shown === 'updates' && (
        <section className="logs-body" aria-label="システムの更新" data-section="updates">
          <UpdatesView refresh={refresh} />
        </section>
      )}

      {shown === 'ai' && (
        <section className="logs-body" aria-label="AI の使用量" data-section="ai">
          {botOffNote ?? <AiUsageView refresh={refresh} />}
        </section>
      )}

      {shown === 'site' && (
        <section className="logs-body" aria-label="Webサイトの閲覧数" data-section="site">
          {!site.data && <LoadStatus loader={site} what="Webサイトの閲覧数" />}
          {site.data && !site.data.enabled && (
            <p className="status" role="status" data-testid="site-stats-off">
              Webサイトの閲覧数は、このサーバーでは設定されていません。
            </p>
          )}
          {site.data?.enabled && <SiteStatsView refresh={refresh} />}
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
          {botOffNote}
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
