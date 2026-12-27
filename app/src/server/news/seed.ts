import type { NewsInput } from '../../shared/news.js';
import type { NewsStore } from './store.js';

// News for the demo (SMM_AUTH_MODE=demo): no Bot writes there, so the board starts with a few items, by days before now.

const DAY_MS = 86_400_000;

const ITEMS: { daysAgo: number; items: NewsInput[] }[] = [
  {
    daysAgo: 1,
    items: [
      { area: '印刷', kind: 'new', title: '申請用紙に、画面で入力してから印刷できるようになりました', body: '「印刷」で用紙を選び、［入力して印刷］を押すと、画面で欄を埋めてから印刷できます。\n\n同じ用紙を何人分も作るときは、委員の一覧から選んで続けて入れられます。', href: '#/print' },
      { area: 'タスク', kind: 'change', title: 'タスクの状態から「未確認」を外しました', body: '状態は「未着手・進行中・保留・完了」の4つになりました。今までのタスクの状態は変わっていません。', href: '#/tasks' },
    ],
  },
  { daysAgo: 4, items: [{ area: '会計', kind: 'new', title: '口座の名前に銀行名が付くようになりました', body: '会計の画面で口座を選ぶところに、銀行名も出ます。似た名前の口座を取り違えにくくするためです。\n\n会計を見られる委員だけに関わる変更です。', href: '#/books' }] },
  { daysAgo: 9, items: [{ area: 'メール', kind: 'change', title: 'メールの一覧で、対応不要のメールを隠すようになりました', body: '「対応不要」にしたメールは、はじめは一覧に出ません。見たいときは、一覧の上で状態を選びます。', href: '#/all' }] },
  { daysAgo: 24, items: [{ area: 'カレンダー', kind: 'new', title: 'カレンダーが独立したタブになりました', body: '予定とタスクの期限を、1 つのカレンダーで見られます。日付を押すと、その日の予定とタスクが出ます。', href: '#/calendar' }] },
  { daysAgo: 38, items: [{ area: '公式LINE', kind: 'fix', title: '公式LINE の会話が、前回読んだところから開くようになりました', body: '会話を開くと、いちばん古いところが出ることがありました。前回読んだところの少し下から開きます。', href: '#/line' }] },
  { daysAgo: 47, items: [{ area: '掲示板', kind: 'new', title: '掲示板ができました', body: '委員へのお知らせを載せる場所です。まだ読んでいないお知らせは、ホームの上のほうにも出ます。', href: '#/board' }] },
];

/** Fills an empty News with the demo's items. Does nothing otherwise. */
export function seedNewsDemo(store: NewsStore, at: string): void {
  if (store.count(true) > 0) return;
  for (const { daysAgo, items } of ITEMS) store.publish([], new Date(Date.parse(at) - daysAgo * DAY_MS).toISOString(), items, at);
}
