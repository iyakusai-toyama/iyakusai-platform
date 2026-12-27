/**
 * The modules' order: one row of tabs. App.tsx builds the tabs from this list, and tests/unit/nav-consistency.test.ts
 * holds the rental screens' HTML (src/rental-web/index.html, supplies.html) to it. Rules: ../../docs/ui-guidelines.md §2.
 *
 * Neighbours stay together: the ways to reach people (公式LINE・連絡先・Webサイト), then the committee's running
 * (会計・物品貸出・事務).
 *
 * 事務 (2026-12-28, the chair's decision): 掲示板・印刷・ログ・パスワード帳 share one tab, and a row under the tabs moves
 * between them (OFFICE_LAYOUT); 白パス and News joined them the same day. They keep their own addresses. Everything else
 * stays a tab of its own: from 2026-11-23 to 12-05 the modules were in two groups (連絡 and 運営), and the chair found them
 * hard to use folded away.
 */

export type NavKey = 'home' | 'tasks' | 'calendar' | 'rental' | 'inbox' | 'line' | 'contacts' | 'books' | 'office' | 'bot' | 'site' | 'settings';

/** The screens of the 事務 tab. */
export type OfficeKey = 'board' | 'news' | 'print' | 'pass' | 'logs' | 'vault';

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
  // 事務 (2026-12-28): 掲示板・News・印刷・白パス・ログ・パスワード帳, below. It opens 掲示板.
  { key: 'office', label: '事務' },
  { key: 'bot', label: 'Bot' },
  { key: 'settings', label: '設定' },
];

/**
 * The row under the tabs while 事務 is shown. パスワード帳 comes last: it appears only once the server says the person can
 * open it, and at the end it moves none of the others.
 */
export const OFFICE_LAYOUT: ReadonlyArray<{ key: OfficeKey; label: string }> = [
  // 掲示板 (2026-11-11): the committee's notices (what is new on it also shows on home).
  { key: 'board', label: '掲示板' },
  // News (2026-12-28): what changed in the system. It was a part of 掲示板 for its first hours (the chair, the same day).
  { key: 'news', label: 'News' },
  // 印刷 (2026-11-30): a long PDF in small jobs, and the poster tool. For everyone; the PDF stays in the browser.
  { key: 'print', label: '印刷' },
  // 白パス (2026-12-28): the members report the use of 特別駐車券, and the month's report is made from them; the form
  // that applies for them is here too. For everyone.
  { key: 'pass', label: '白パス' },
  // ログ (2026-12-08): the records to read back — the Bot's requests, the past chat logs (their readers only), the
  // system's changes and the ways to the other records.
  { key: 'logs', label: 'ログ' },
  // パスワード帳 (2026-11-23): only for the people who can open it.
  { key: 'vault', label: 'パスワード帳' },
];

/** Fills the layout with what each tab opens; a key mapped to null is left out (rental stopped, no website role). */
export type NavBuiltItem<T> = NavLayoutItem & { target: T };

export function buildNav<T>(targets: Record<NavKey, T | null>): Array<NavBuiltItem<T>> {
  return NAV_LAYOUT.flatMap((item) => {
    const target = targets[item.key];
    return target === null ? [] : [{ ...item, target }];
  });
}
