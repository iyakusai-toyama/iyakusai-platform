import { describe, expect, it } from 'vitest';
import { financialDetailCsv, financialSheetCsv, financialStatementCsv } from '../../src/client/components/books/ledger/financialCsv.js';
import type { LedgerFinancialReport } from '../../src/shared/books-financial-report.js';

// 財務レポート as CSV files (2026-12-12): 収支計算書 with a column a month and the totals last, 貸借対照表 with both days
// and the change. The lines as the server made them; a budget not set is an empty cell. Synthetic figures only.

const lines = (text: string) => text.replace(/^\ufeff/, '').trimEnd().split('\r\n');

const report: Pick<LedgerFinancialReport, 'months' | 'statement' | 'income' | 'expense' | 'surplus' | 'sheet' | 'startDate' | 'date'> = {
  months: [
    { month: '2026-01', label: '1月', from: '2026-01-01', through: '2026-01-31' },
    { month: '2026-02', label: '2月', from: '2026-02-01', through: '2026-02-10' },
  ],
  statement: [
    { name: '協賛金', kind: 'income', group: '収入', budgetYen: 100_000, actualYen: 30_000, remainingYen: 70_000, byMonth: [10_000, 20_000] },
    { name: '=合成の科目', kind: 'expense', group: '支出', budgetYen: null, actualYen: 4_400, remainingYen: null, byMonth: [4_400, 0] },
  ],
  income: { budgetYen: 100_000, actualYen: 30_000, remainingYen: 70_000, byMonth: [10_000, 20_000] },
  expense: { budgetYen: null, actualYen: 4_400, remainingYen: null, byMonth: [4_400, 0] },
  surplus: { budgetYen: null, actualYen: 25_600, remainingYen: null, byMonth: [5_600, 20_000] },
  startDate: '2025-12-31',
  date: '2026-02-10',
  sheet: [
    { key: 'money', section: 'assets', title: '口座の残高', level: 1, startYen: 50_000, endYen: 75_600, changeYen: 25_600 },
    { key: 'money:ac_0000000000000001', section: 'assets', title: '普通預金', level: 2, startYen: 50_000, endYen: 75_600, changeYen: 25_600 },
    { key: 'assets', section: 'assets', title: '資産の合計', level: 0, startYen: 50_000, endYen: 75_600, changeYen: 25_600 },
    { key: 'liabilities', section: 'liabilities', title: '負債の合計', level: 0, startYen: 0, endYen: 0, changeYen: 0 },
    { key: 'net', section: 'net', title: '正味財産（資産 − 負債）', level: 0, startYen: 50_000, endYen: 75_600, changeYen: 25_600 },
  ],
};

describe('the CSV files of 財務レポート', () => {
  it('writes 収支計算書 with a column a month, each side with its total, and the 収支差額 last', () => {
    const text = financialStatementCsv(report);
    expect(text.startsWith('\ufeff')).toBe(true);
    expect(text.endsWith('\r\n')).toBe(true);
    expect(lines(text)).toEqual([
      '"区分","グループ","科目","予算","実績","残り（予算 − 実績）","2026年1月","2026年2月"',
      '"収入","収入","協賛金","100000","30000","70000","10000","20000"',
      '"収入","","収入の合計","100000","30000","70000","10000","20000"',
      // A budget not set is empty; a name that starts like a formula is kept as text.
      '"支出","支出","\'=合成の科目","","4400","","4400","0"',
      '"支出","","支出の合計","","4400","","4400","0"',
      '"","","収支差額（収入 − 支出）","","25600","","5600","20000"',
    ]);
  });

  it('writes 貸借対照表 at the year\'s start and on the day, an account under its line', () => {
    expect(lines(financialSheetCsv(report))).toEqual([
      '"区分","項目","年度の初め（2025-12-31 の終わり）","2026-02-10 の終わり","増減"',
      '"資産","口座の残高","50000","75600","25600"',
      `"資産","${String.fromCodePoint(0x3000)}普通預金","50000","75600","25600"`,
      '"資産","資産の合計","50000","75600","25600"',
      '"負債","負債の合計","0","0","0"',
      '"正味財産","正味財産（資産 − 負債）","50000","75600","25600"',
    ]);
  });

  it('writes 明細 a line a transaction or item, in the groups\' order, a receipt count empty where there can be none', () => {
    const text = financialDetailCsv({
      details: [
        {
          name: '協賛金',
          kind: 'income',
          totalYen: 30_000,
          lines: [{ key: 'tx:a:c', via: 'tx', number: 'T-2026-000001', kindLabel: '収入', accrualDate: '2026-01-10', date: '2026-01-12', title: '協賛金', counterparty: '合成商事', memo: '=協賛', department: '渉外課', amountYen: 30_000, receipts: 0, sourceLabel: '入金確認' }],
        },
        {
          name: '消耗品費',
          kind: 'expense',
          totalYen: 4_400,
          lines: [
            { key: 'item:b:c', via: 'item', number: '', kindLabel: '未払', accrualDate: '2026-02-01', date: null, title: '消耗品費（合成）', counterparty: '合成の委員', memo: '', department: '', amountYen: 5_500, receipts: 1, sourceLabel: '立替精算' },
            { key: 'tx:c:c', via: 'tx', number: 'T-2026-000002', kindLabel: '付け替え', accrualDate: '2026-02-05', date: null, title: '消耗品費', counterparty: '', memo: '科目の誤り', department: '', amountYen: -1_100, receipts: null, sourceLabel: '手入力' },
          ],
        },
      ],
    });
    expect(lines(text)).toEqual([
      '"区分","科目","科目（補助科目まで）","発生日","日付","番号","種別","相手先","摘要","部局","金額","領収書","出どころ"',
      '"収入","協賛金","協賛金","2026-01-10","2026-01-12","T-2026-000001","収入","合成商事","\'=協賛","渉外課","30000","0","入金確認"',
      '"支出","消耗品費","消耗品費（合成）","2026-02-01","","","未払","合成の委員","","","5500","1","立替精算"',
      '"支出","消耗品費","消耗品費","2026-02-05","","T-2026-000002","付け替え","","科目の誤り","","-1100","","手入力"',
    ]);
  });
});
