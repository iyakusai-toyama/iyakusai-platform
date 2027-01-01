/**
 * The modules' order: one row of tabs. App.tsx builds the tabs from this list, and tests/unit/nav-consistency.test.ts
 * holds the rental screens' HTML (src/rental-web/index.html, supplies.html) to it. Rules: ../../docs/ui-guidelines.md §2.
 *
 * Neighbours stay together: the ways to reach people (公式LINE・連絡先・Webサイト), then 会計・物品貸出. Bot comes before
 * 事務 (2027-01-01, the chair; it was after it from 2026-12-28).
 *
 * 事務 (2026-12-28, the chair's decision): the board, 印刷, 白パス, the logs and パスワード帳 share one tab, and a row under the
 * tabs moves between their screens (OFFICE_LAYOUT). Everything else stays a tab of its own: from 2026-11-23 to 12-05 the
 * modules were in two groups (連絡 and 運営), and the chair found them hard to use folded away.
 */

export type NavKey = 'home' | 'tasks' | 'calendar' | 'rental' | 'inbox' | 'line' | 'contacts' | 'books' | 'office' | 'bot' | 'site' | 'settings';

/** The screens of the 事務 tab. */
export type OfficeKey = 'board' | 'candidates' | 'news' | 'print' | 'pass' | 'bot' | 'updates' | 'ai' | 'site' | 'gchat' | 'vault';

export interface NavLayoutItem {
  key: NavKey;
  label: string;
  /**
   * Where a narrow screen may wrap the label. The parts join to `label`; the tabs never break inside a part. The
   * rental screens write the same break as <wbr>.
   */
  labelBreaks?: readonly string[];
}

export const NAV_LAYOUT: readonly NavLayoutItem[] = [
  { key: 'home', label: 'ホーム' },
  { key: 'tasks', label: 'タスク' },
  // カレンダー (2026-12-07): its own tab, next to the tasks whose deadlines it shows (it was a view of the tasks tab).
  { key: 'calendar', label: 'カレンダー' },
  // The tab is "メール", not "メールボックス": mail is sent from here too. The mailboxes inside it are each a "受信箱".
  { key: 'inbox', label: 'メール' },
  // The official LINE has its own place (2026-11-03): its people, counts and sending differ from mail's.
  { key: 'line', label: '公式LINE', labelBreaks: ['公式', 'LINE'] },
  { key: 'contacts', label: '連絡先' },
  // Webサイト (2026-11-23): the committee's site and blog, for the people who may write and the access administrators.
  { key: 'site', label: 'Webサイト', labelBreaks: ['Web', 'サイト'] },
  // 会計 (2026-11-05): every member's reimbursement claims, and the books for the accounting section.
  { key: 'books', label: '会計' },
  // Absent while rental is stopped (設定 › 使う機能).
  { key: 'rental', label: '物品貸出', labelBreaks: ['物品', '貸出'] },
  { key: 'bot', label: 'Bot' },
  // 事務 (2026-12-28): the screens of OFFICE_LAYOUT, below. It opens お知らせ.
  { key: 'office', label: '事務' },
  { key: 'settings', label: '設定' },
];

export interface OfficeLayoutItem {
  key: OfficeKey;
  label: string;
  /** Not everyone has it, and only the server knows: see OFFICE_LAYOUT. */
  late?: true;
}

/**
 * The row under the tabs while 事務 is shown, one level (2026-12-28, the chair): the board's お知らせ, their drafts and News, and the
 * records that were inside ログ, stand beside 印刷 instead of in a second row of their own. The late ones come last and
 * together, once the server has answered about all of them, so that none of the others moves.
 */
export const OFFICE_LAYOUT: readonly OfficeLayoutItem[] = [
  // The board (2026-11-11): the members' notices (what is new also shows on home), then what changed in the system.
  { key: 'board', label: 'お知らせ' },
  // What the Bot found to tell the members (2026-12-28), waiting for someone to make a notice of it. For every member.
  { key: 'candidates', label: 'お知らせの候補' },
  { key: 'news', label: 'News' },
  // 印刷 (2026-11-30): a long PDF in small jobs, and the poster tool. For everyone; the PDF stays in the browser.
  { key: 'print', label: '印刷' },
  // 白パス (2026-12-28): the members report the use of 特別駐車券, and the month's report is made from them; the form
  // that applies for them is here too. For everyone.
  { key: 'pass', label: '白パス' },
  // The records to read back (ログ, 2026-12-08): the Bot's requests and the changes in production, for every member.
  { key: 'bot', label: 'Bot の依頼' },
  { key: 'updates', label: 'システムの更新' },
  // What the Bot and the jobs beside it used the AI for (2027-01-01), for every member.
  { key: 'ai', label: 'AI の使用量' },
  // Where the server reads the website's figures (site-stats.json).
  { key: 'site', label: 'Webサイトの閲覧数', late: true },
  // The past chats: their readers, and the administrators who choose them.
  { key: 'gchat', label: 'Google Chat', late: true },
  // パスワード帳 (2026-11-23): only for the people who can open it.
  { key: 'vault', label: 'パスワード帳', late: true },
];

/** Fills the layout with what each tab opens; a key mapped to null is left out (rental stopped, no website role). */
export type NavBuiltItem<T> = NavLayoutItem & { target: T };

export function buildNav<T>(targets: Record<NavKey, T | null>): Array<NavBuiltItem<T>> {
  return NAV_LAYOUT.flatMap((item) => {
    const target = targets[item.key];
    return target === null ? [] : [{ ...item, target }];
  });
}
