import type { FinancialFigures, LedgerFinancialReport } from '../../../../shared/books-financial-report.js';
import { csvText, type CsvValue } from './csvText.js';

// 財務レポート as CSV files (2026-12-12): 収支計算書 with a column for each month, and 貸借対照表 at the year's start
// and on the day. The lines as the server made them (the screen counts nothing); the same form as the other files of
// 会計 (csvText.ts). Amounts are plain numbers; a budget that is not set is an empty cell. The imports end in .js, as
// those of the other screens' modules the tests read (tsconfig.test.json).

const monthHead = (month: string) => `${Number(month.slice(0, 4))}年${Number(month.slice(5, 7))}月`;
const figures = (f: FinancialFigures, withRemaining = true): CsvValue[] => [f.budgetYen, f.actualYen, withRemaining ? f.remainingYen : null, ...f.byMonth];

/** 収支計算書: each 科目 (補助科目 together) with its budget, what arose up to the day and in each month, then the totals. */
export function financialStatementCsv(r: Pick<LedgerFinancialReport, 'months' | 'statement' | 'income' | 'expense' | 'surplus'>): string {
  const head = ['区分', 'グループ', '科目', '予算', '実績', '残り（予算 − 実績）', ...r.months.map((m) => monthHead(m.month))];
  const rows: CsvValue[][] = [];
  for (const kind of ['income', 'expense'] as const) {
    const label = kind === 'income' ? '収入' : '支出';
    for (const s of r.statement.filter((x) => x.kind === kind)) rows.push([label, s.group, s.name, ...figures(s)]);
    rows.push([label, '', `${label}の合計`, ...figures(kind === 'income' ? r.income : r.expense)]);
  }
  rows.push(['', '', '収支差額（収入 − 支出）', ...figures(r.surplus, false)]);
  return csvText(head, rows);
}

const SECTION_LABELS = { assets: '資産', liabilities: '負債', net: '正味財産' } as const;
/** An account under its line (口座の残高・預り) starts with a full-width space, as the accounting software's files do. */
const INDENT = String.fromCodePoint(0x3000);

/** 貸借対照表: each line at the end of the day before the year and of the day, with the change; an account under its line. */
export function financialSheetCsv(r: Pick<LedgerFinancialReport, 'sheet' | 'startDate' | 'date'>): string {
  const head = ['区分', '項目', `年度の初め（${r.startDate} の終わり）`, `${r.date} の終わり`, '増減'];
  return csvText(
    head,
    r.sheet.map((l): CsvValue[] => [SECTION_LABELS[l.section], l.level === 2 ? `${INDENT}${l.title}` : l.title, l.startYen, l.endYen, l.changeYen]),
  );
}

/**
 * 収入明細・支出明細 (2026-12-12): a line a transaction or item and 科目, in 収支計算書's order; a 科目's lines add up
 * to its 実績. 領収書 is the number attached (empty where there can be none).
 */
export function financialDetailCsv(r: Pick<LedgerFinancialReport, 'details'>): string {
  const head = ['区分', '科目', '科目（補助科目まで）', '発生日', '日付', '番号', '種別', '相手先', '摘要', '部局', '金額', '領収書', '出どころ'];
  const rows: CsvValue[][] = [];
  for (const g of r.details) {
    for (const l of g.lines) rows.push([g.kind === 'income' ? '収入' : '支出', g.name, l.title, l.accrualDate, l.date ?? '', l.number, l.kindLabel, l.counterparty, l.memo, l.department, l.amountYen, l.receipts, l.sourceLabel]);
  }
  return csvText(head, rows);
}
