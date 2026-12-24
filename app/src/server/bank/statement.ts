import { BANK_ENVIRONMENT_LABELS, type BankStatementAvailability } from '../../shared/bank.js';
import { parseStatementDate, type StatementRowInput } from '../../shared/payments.js';
import { DomainError } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import type { BankAccountRow, BankTransaction } from './client.js';
import { BankFlowError, type BankService } from './service.js';

// The statement read from the bank, for the two screens that import one (2026-12-24): 入金確認 (its first ordinary
// deposit account) and 会計 › 口座 (each account by its 口座番号). What both do the same is here: whether the bank can be
// read now, the period one reading may have, the rows as a CSV's cells, and the answer to a refusal.

const DAY_MS = 86_400_000;
/** The longest period of one reading, in days. */
export const BANK_PERIOD_DAYS = 366;

const FLOW_STATUS: Record<BankFlowError['reason'], number> = { state: 400, busy: 409, not_connected: 409, expired: 409, reconnect: 409, account: 409, bank: 502 };

/** A refusal of the bank connection as this app's answer, with its words. */
export const bankFlowAnswer = (err: BankFlowError): HttpError => new HttpError(FLOW_STATUS[err.reason], { error: `bank_${err.reason}`, message: err.message });

/** Whether the bank can be read now, without asking it. */
export function bankAvailability(bank: BankService | null | undefined): BankStatementAvailability {
  if (!bank) return { available: false, environmentLabel: null, message: '銀行の連携が設定されていません。' };
  const environmentLabel = BANK_ENVIRONMENT_LABELS[bank.config.environment];
  const state = bank.status().state;
  if (state === 'connected') return { available: true, environmentLabel, message: null };
  return { available: false, environmentLabel, message: state === 'disconnected' ? '銀行とまだ接続していません。権限管理者に依頼してください。' : '銀行との接続が切れています。権限管理者に再接続を依頼してください。' };
}

/** 409 with the reason when the bank cannot be read now. */
export function requireBank(bank: BankService | null | undefined): BankService {
  const { available, message } = bankAvailability(bank);
  if (!bank || !available) throw new HttpError(409, { error: 'bank_unavailable', message: message ?? '銀行から読めません。' });
  return bank;
}

/** The period of one reading: real days, in order, not after today, a year at most. */
export function checkBankPeriod(dateFrom: string, dateTo: string, today: string): void {
  if (!parseStatementDate(dateFrom) || !parseStatementDate(dateTo) || dateFrom > dateTo) throw new DomainError('validation', '期間は「から」が「まで」より前の日付になるように選んでください。');
  if (dateTo > today) throw new DomainError('validation', '「まで」は今日より後にできません。');
  if (Date.parse(dateTo) - Date.parse(dateFrom) > BANK_PERIOD_DAYS * DAY_MS) throw new DomainError('validation', '一度に読める期間は 1 年までです。');
}

/**
 * The bank's rows as the cells of a CSV, so both ways of importing read a line the same (`line`: its number in the
 * answer, from 1). A kind that is neither 1 (入金) nor 2 (出金) gets no amount: the row shows as 読めない行.
 */
export function bankStatementRows(transactions: readonly BankTransaction[]): StatementRowInput[] {
  return transactions.map((t, i) => ({
    line: i + 1,
    date: t.date,
    description: t.remarks,
    deposit: t.type === '1' ? t.amount : '',
    withdrawal: t.type === '2' ? t.amount : '',
    balance: t.balance,
  }));
}

const lastDigits = (number: string) => number.replace(/\D/g, '').slice(-4);

/** 口座番号 of 7 digits, and the branch's 3 when the number was written with it (`101-1234567`, `1011234567`); null for any other length. */
function readNumber(number: string): { account: string; branch: string } | null {
  const parts = number.normalize('NFKC').replace(/\s/g, '').split('-');
  const joined = parts.length === 1 ? parts[0]! : '';
  if (joined.length > 7 && joined.length !== 10) return null;
  const account = parts.length === 1 ? joined.slice(-7) : parts[parts.length - 1]!;
  const branch = parts.length === 1 ? joined.slice(-10, -7) : parts[parts.length - 2]!;
  if (!/^\d{1,7}$/.test(account)) return null;
  return { account: account.padStart(7, '0'), branch: /^\d{3}$/.test(branch) ? branch : '' };
}

/** Whether two numbers of 設定 › 科目 are one account of the bank (the branch counts when both have it). */
export function sameAccountNumber(a: string, b: string): boolean {
  const [x, y] = [readNumber(a), readNumber(b)];
  return x !== null && y !== null && x.account === y.account && (!x.branch || !y.branch || x.branch === y.branch);
}

const isOrdinary = (a: BankAccountRow) => a.accountTypeCode === null || a.accountTypeCode === '01' || a.accountTypeCode === '02';

/**
 * The bank's account with this 口座番号 (設定 › 科目). The person never picks one from the bank's list: the number ties
 * the two, so a statement cannot go into another account, and the made-up accounts of a test bank match none of ours.
 */
export function bankAccountOf(accounts: readonly BankAccountRow[], number: string): BankAccountRow {
  const wanted = readNumber(number);
  const found = wanted
    ? accounts.filter((a) => {
        const own = a.accountNumber ? readNumber(a.accountNumber) : null;
        return own !== null && own.account === wanted.account && (!wanted.branch || !a.branchCode || a.branchCode === wanted.branch);
      })
    : [];
  // Among those with the number, one with a statement to read (a time deposit may have the same number).
  const ordinary = found.filter(isOrdinary);
  const account = ordinary[0] ?? found[0];
  if (!account) throw new BankFlowError('account', `接続している銀行に、口座番号の末尾が ${lastDigits(number)} の口座がありません。会計設定の「科目」で口座番号を確かめてください（ほかの銀行の口座は CSV で取り込みます）。`);
  if (ordinary.length > 1) throw new BankFlowError('account', `口座番号の末尾が ${lastDigits(number)} の口座が、銀行に ${ordinary.length} 件あります。会計設定の「科目」で、口座番号を「支店番号-口座番号」の形で入力してください。`);
  if (!isOrdinary(account)) throw new BankFlowError('account', `この口座（${account.accountTypeName ?? '普通預金以外'}）の入出金明細は、銀行から読めません。CSV で取り込んでください。`);
  return account;
}
