// 会計 on the app's home (2026-12-26, 会計とUIの見直し §5): 会計課 sees what waits in 会計, every member how their own 立替
// stand. Counts only: the home is open without the confirmation of the 会計 tab (server/http/confirm-gate.ts), so the
// answer says no name, amount or purpose.

/** The screens of 会計 with a count of work on the home, in the order shown, and what the count is of. */
export const HOME_BOOKS_WORDS = {
  'claims-review': '確認待ちの立替',
  /** 立替精算 of the books of version '1', which has no screen of its own for the check. */
  claims: '確認待ちの立替',
  statements: '未処理の銀行明細',
  filebox: '未処理の証憑',
  deposits: '帳簿に登録する入金',
  cash: '確認待ちの現金の出し入れ',
  'cash-witness': 'あなたの確認を待つ現金の出し入れ',
  'backup-import': '控えの未処理の行',
} as const;
export type HomeBooksSection = keyof typeof HOME_BOOKS_WORDS;

/** GET /api/home/books */
export interface HomeBooks {
  /** This member keeps the books (会計の確定; 会計を見る too in version '1'): nothing waiting is said as such. */
  works: boolean;
  /** What waits for this member in 会計, by the screen that shows it; the ones with nothing are left out. */
  waiting: { section: HomeBooksSection; n: number }[];
  /** This member's own 立替 not finished yet, of any fiscal year. */
  claims: { submitted: number; approved: number; rejected: number };
}
