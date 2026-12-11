import type { UpdateLogFile } from './update-log.js';

// The demo's record of changes (SMM_AUTH_MODE=demo, the public demo): synthetic. The real record is placed on the
// server by the host's tool and never comes into the repository, the tests or the demo.

export function demoUpdateLogSeed(now: Date = new Date()): UpdateLogFile {
  const day = (daysAgo: number, hour: number, minute = 0): string => {
    const d = new Date(now.getTime() - daysAgo * 86_400_000);
    const jst = new Date(d.getTime() + 9 * 3_600_000);
    const y = jst.getUTCFullYear();
    const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(jst.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${dd}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+09:00`;
  };
  return {
    version: 1,
    updatedAt: day(0, 9),
    entries: [
      {
        id: 'demo-app-3',
        at: day(1, 21, 40),
        target: 'app',
        title: '一覧の行を詰める・設定の説明を足す',
        from: 'a1b2c3d',
        to: 'b2c3d4e',
        prs: [
          { number: 9003, title: '一覧の行を詰める（デモ）' },
          { number: 9002, title: '設定の説明を足す（デモ）' },
        ],
        by: '委員長の承認',
      },
      { id: 'demo-bot-2', at: day(2, 23, 48), target: 'bot', title: 'Bot の知らせを音なしにする', prs: [{ number: 9001, title: '知らせを音なしにする（デモ）' }] },
      { id: 'demo-app-2', at: day(4, 13, 8), target: 'app', title: '公式LINE を読める人を書き出す', from: '0f1e2d3', to: 'a1b2c3d', result: 'failed', detail: '入れ替えのあとの確かめで外れたため、自動で前の版に戻りました（デモ）。' },
      { id: 'demo-site-1', at: day(6, 12, 24), precision: 'approx', target: 'site', title: 'Web サイトを新しい編集の仕組みに切り替え' },
      { id: 'demo-server-1', at: day(20, 0), precision: 'day', target: 'server', title: '本番を新しいサーバーへ移した' },
      { id: 'demo-app-1', at: day(30, 0, 20), target: 'app', title: 'タスクの起票支援', to: '0f1e2d3' },
    ],
  };
}
