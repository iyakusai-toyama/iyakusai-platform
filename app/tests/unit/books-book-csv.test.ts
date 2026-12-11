import { describe, expect, it } from 'vitest';
import { cashbookCsv, fileName, generalCsv, journalCsv, trialCsv } from '../../src/client/components/books/ledger/bookCsv.js';
import type { GeneralLedgerAccount, LedgerJournal } from '../../src/shared/books-double-entry.js';
import type { LedgerCashbook } from '../../src/shared/books-ledger-reports.js';

// 出納帳・仕訳帳・総勘定元帳 as CSV files (2026-12-12): the header, a line a row with 前の残高 first, plain numbers,
// and a cell a spreadsheet would run kept as text. Synthetic names and amounts only.

const lines = (text: string) => text.replace(/^\ufeff/, '').trimEnd().split('\r\n');

describe('the CSV files of the books to hand in', () => {
  it('writes the 出納帳 with 前の残高 first and the balance after each row', () => {
    const book: LedgerCashbook = {
      accounts: [{ accountId: 'ac_0000000000000001', title: '現金', active: true }],
      account: { accountId: 'ac_0000000000000001', title: '現金', active: true },
      from: '2026-04-01',
      to: '2026-04-30',
      openingYen: 20_000,
      closingYen: 16_700,
      rows: [
        { txId: 'tx_0000000000000001', number: 'T-2026-000004', date: '2026-04-03', accrualDate: '2026-04-01', kind: 'expense', kindLabel: '支出', source: 'cash', sourceLabel: '現金', counterparty: '合成ホームセンター', memo: '=養生テープ', department: '当日運営課', what: '消耗品費', inYen: 0, outYen: 3_300, balanceYen: 16_700 },
      ],
    };
    const text = cashbookCsv(book);
    expect(text.startsWith('\ufeff')).toBe(true);
    expect(text.endsWith('\r\n')).toBe(true);
    expect(lines(text)).toEqual([
      '"日付","発生日","番号","区分","科目","相手先","摘要","部局","入金","出金","残高","出どころ"',
      '"2026-04-01","","","前の残高","","","","","","","20000",""',
      // A cell that starts like a formula is kept as text.
      '"2026-04-03","2026-04-01","T-2026-000004","支出","消耗品費","合成ホームセンター","\'=養生テープ","当日運営課","","3300","16700","現金"',
    ]);
  });

  it('writes the 仕訳帳 with both sides and their amounts', () => {
    const journal: LedgerJournal = {
      fiscalYear: 2026,
      yearFrom: '2026-01-01',
      yearTo: '2026-12-31',
      from: '2026-01-01',
      to: '2026-12-31',
      totalYen: 12_000,
      rows: [
        {
          key: 'tx_0000000000000002:accrual',
          date: '2026-12-20',
          number: 'T-2026-000010',
          piece: 'accrual',
          pieceLabel: '発生',
          debit: { key: 'ac_0000000000000002', name: '消耗品費', sub: '', title: '消耗品費' },
          credit: { key: 'ac_0000000000000003', name: '立替金', sub: '委員', title: '立替金（委員）' },
          amountYen: 12_000,
          counterparty: '合成の委員',
          memo: '年末の"立替"',
          department: '',
          sourceLabel: '立替精算',
          txId: 'tx_0000000000000002',
        },
      ],
    };
    expect(lines(journalCsv(journal))).toEqual([
      '"日付","番号","種別","借方科目","借方補助科目","借方金額","貸方科目","貸方補助科目","貸方金額","相手先","摘要","部局","出どころ"',
      '"2026-12-20","T-2026-000010","発生","消耗品費","","12000","立替金","委員","12000","合成の委員","年末の""立替""","","立替精算"',
    ]);
  });

  it('writes the 総勘定元帳 an account after another, and the list of the accounts', () => {
    const payable: GeneralLedgerAccount = {
      key: 'ac_0000000000000004',
      name: '未払金',
      sub: '',
      title: '未払金',
      kind: 'liability',
      kindLabel: '負債',
      role: 'list',
      side: 'credit',
      openingYen: 1_000,
      debitYen: 8_800,
      creditYen: 8_800,
      closingYen: 1_000,
      rows: [
        { key: 'a', date: '2026-06-01', number: 'T-2026-000007', pieceLabel: '発生', counter: '賃借料', counterparty: '合成リース', memo: '', department: '総務課', debitYen: 0, creditYen: 8_800, balanceYen: 9_800 },
        { key: 'b', date: '2026-06-20', number: 'T-2026-000007', pieceLabel: '決済', counter: '普通預金', counterparty: '合成リース', memo: '', department: '総務課', debitYen: 8_800, creditYen: 0, balanceYen: 1_000 },
      ],
    };
    const cost: GeneralLedgerAccount = { ...payable, key: 'ac_0000000000000005', name: '賃借料', title: '賃借料', kind: 'expense', kindLabel: '支出', role: 'category', side: 'debit', openingYen: 0, debitYen: 8_800, creditYen: 0, closingYen: 8_800, rows: [] };
    expect(lines(generalCsv({ from: '2026-06-01' }, [payable, cost]))).toEqual([
      '"科目","補助科目","区分","日付","番号","種別","相手科目","相手先","摘要","部局","借方","貸方","残高"',
      '"未払金","","負債","2026-06-01","","前の残高","","","","","","","1000"',
      '"未払金","","負債","2026-06-01","T-2026-000007","発生","賃借料","合成リース","","総務課","","8800","9800"',
      '"未払金","","負債","2026-06-20","T-2026-000007","決済","普通預金","合成リース","","総務課","8800","","1000"',
      '"賃借料","","支出","2026-06-01","","前の残高","","","","","","","0"',
    ]);
    expect(lines(trialCsv({ accounts: [payable, cost] }))).toEqual(['"区分","科目","補助科目","前の残高","借方","貸方","残高"', '"負債","未払金","","1000","8800","8800","1000"', '"支出","賃借料","","0","8800","0","8800"']);
  });

  it('names a file without the characters a file system refuses', () => {
    expect(fileName('出納帳', '普通預金（合成 支店/口座）', '2026-01-01', '2026-12-31')).toBe('出納帳_普通預金（合成-支店-口座）_2026-01-01_2026-12-31.csv');
    expect(fileName('仕訳帳', '2026年度')).toBe('仕訳帳_2026年度.csv');
  });
});
