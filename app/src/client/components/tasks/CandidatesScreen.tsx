import { useCallback, useState } from 'react';
import type { AssistantMeta } from '../../../shared/assistant';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { CandidatesView } from '../bot/CandidatesView';
import { isBotDisabled } from '../bot/botSections';
import { TaskSections, usePendingCandidates, type TaskSection } from './TaskSections';

/**
 * タスク › 候補 (2026-12-19): the task candidates the Bot found, moved from the Bot tab so that what may become a task
 * is beside the tasks. The candidates still come from the Bot, so this screen reads the Bot's state as the Bot tab
 * did and says why the list cannot be used (the Bot is off on this server, no permission, the Bot not answering).
 */
export function CandidatesScreen({ refresh, onSelect }: { refresh: number; onSelect: (section: TaskSection) => void }) {
  const loadMeta = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<AssistantMeta>('GET', '/api/assistant/meta', undefined, signal);
    },
    [refresh],
  );
  const meta = useLoader(loadMeta);
  const failure = meta.error;
  // A candidate handled here changes the count on the switch: it is read again after each action.
  const [changed, setChanged] = useState(0);
  const pending = usePendingCandidates(refresh, changed);
  const countAgain = useCallback(() => setChanged((n) => n + 1), []);

  return (
    <main className="main bot task-candidates" aria-labelledby="task-candidates-title" data-testid="task-candidates">
      <header className="pane-head">
        <div className="pane-title">
          <h1 id="task-candidates-title" className="sr-only">
            タスク候補
          </h1>
          <TaskSections current="candidates" onSelect={onSelect} pending={pending} />
        </div>
      </header>
      <p className="hint">Bot が Discord と委員会メールから拾った、タスクにする前の仕事です。確かめて起票するか、閉じてください。</p>
      {meta.data?.mock && (
        <p className="status info" data-testid="bot-mock-notice">
          デモ（模擬の Bot）です。AI には接続していません。候補は合成の例で、Discord には何も送りません。
        </p>
      )}
      {meta.loading && !meta.data && <LoadStatus loader={meta} what="Bot の状態" compact />}
      {failure && isBotDisabled(failure) && (
        <p className="status error" role="alert" data-testid="bot-disabled">
          Bot 機能は有効になっていません。管理者に連絡してください。
        </p>
      )}
      {failure && !isBotDisabled(failure) && failure.status === 403 && (
        <p className="status error" role="alert" data-testid="bot-forbidden">
          {failure.message}
        </p>
      )}
      {failure && !isBotDisabled(failure) && failure.status !== 403 && <LoadStatus loader={meta} what="Bot の状態" />}
      {meta.data && !meta.data.bot.alive && (
        <p className="banner banner-warning" role="status" data-testid="bot-not-alive">
          Bot が応答していません。操作は、Bot が動き出すと順に処理されます。
        </p>
      )}
      {meta.data && (
        <section className="bot-body" aria-label="タスク候補" data-section="candidates">
          <CandidatesView meta={meta.data} onChanged={countAgain} />
        </section>
      )}
    </main>
  );
}
