// What the demo's first screen (components/DemoEntrance.tsx, 2026-12-28) says about the app and its people. The demo
// is also published as static pages (scripts/pages-demo/), so a reader may know nothing about the committee.
import { NAV_LAYOUT, type NavKey } from './navLayout.js';

/** The person with every permission (src/server/demo-extras/context.ts). Not in the basic demo (SMM_DEMO_DATA=basic). */
export const FULL_PERSONA_ID = 'u-full';

export const HOME_HREF = '#/home';

/** The published pages: demo-boot.js answers the API there, and the rental screens (/rental) do not exist. */
export const isPagesDemo = (): boolean => '__iyakusaiPagesDemo' in window;

const FEATURES: Record<Exclude<NavKey, 'home'>, { href: string; about: string }> = {
  tasks: { href: '#/tasks', about: '担当と期限を決めて、進み具合を確認' },
  calendar: { href: '#/calendar', about: '委員会の予定と、タスクの期限' },
  inbox: { href: '#/all', about: '委員会に届いたメールの対応と返信' },
  line: { href: '#/line', about: '団体などからの LINE への返信と一斉送信' },
  contacts: { href: '#/contacts', about: '出展団体や外部の相手先の連絡先' },
  site: { href: '#/site', about: '公式サイトを編集する画面への入口' },
  books: { href: '#/books', about: '立替の申請、記帳、収支のレポート' },
  rental: { href: '/rental', about: '備品の貸出と返却' },
  office: { href: '#/board', about: 'お知らせ、印刷、白パス、パスワード帳など' },
  bot: { href: '#/bot', about: 'AI への質問、リマインド、議事録' },
  settings: { href: '#/settings', about: '委員ごとの権限と、機能の切り替え' },
};

export interface EntranceFeature {
  key: NavKey;
  label: string;
  href: string;
  about: string;
}

/** The tabs in their own order and with their own names; home is what 「すべての機能を見る」 opens. */
export function entranceFeatures(pagesDemo: boolean): EntranceFeature[] {
  return NAV_LAYOUT.flatMap(({ key, label }) => (key === 'home' || (pagesDemo && key === 'rental') ? [] : [{ key, label, ...FEATURES[key] }]));
}

/** The other people, from the most usual. What each can do is set by the demo's seeds (src/server/connector/fixtures.ts and the seeds of each feature). */
const PEOPLE: ReadonlyArray<{ id: string; title: string; about: string }> = [
  { id: 'u-noaccess-d', title: '一般の委員', about: 'タスクを進め、立替を申請する。メールは閲覧だけ' },
  { id: 'u-editor-a', title: 'メールと物品の担当', about: 'メールに対応し、物品を貸し出す。会計は立替の申請だけ' },
  { id: 'u-editor-c', title: '会計の担当', about: '帳簿に記帳し、立替を確認する。公式LINE にも返信する' },
  { id: 'u-viewer-b', title: '会計を閲覧する人', about: '帳簿とレポートを見る。記帳はできず、タスクと Bot も使えない' },
  { id: 'u-admin', title: '権限の管理者', about: '委員ごとの権限を設定する。メールは読めない' },
];

export interface EntrancePerson {
  id: string;
  name: string;
  title: string;
  about: string;
}

/** Everyone but the person with every permission. Someone without words here is still listed, by the server's label. */
export function entrancePeople(personas: ReadonlyArray<{ id: string; displayName: string; roleLabel: string }>): EntrancePerson[] {
  const rank = (id: string) => {
    const at = PEOPLE.findIndex((p) => p.id === id);
    return at < 0 ? PEOPLE.length : at;
  };
  return personas
    .filter((p) => p.id !== FULL_PERSONA_ID)
    .sort((a, b) => rank(a.id) - rank(b.id))
    .map((p) => {
      const words = PEOPLE.find((w) => w.id === p.id);
      return { id: p.id, name: p.displayName, title: words?.title ?? p.displayName, about: words?.about ?? p.roleLabel };
    });
}
