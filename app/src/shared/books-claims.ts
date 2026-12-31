import { BooksValidationError, oneLine } from './books.js';

// 立替精算の返金先 (2026-12-03, 担当 A). The chair's decisions of 2026-12-03: the claims come to the app only, each
// member keeps one refund account in it, and that account is encrypted at rest (the key outside the backup, like the
// password book). Its fields are those of GMO あおぞらネット銀行's bulk transfer file (総合振込, CSV 当社所定: bank code 4,
// branch code 3, kind, number, the holder in half-width characters up to 30), so the accounting makes that file from
// the claims to pay back. The names of the bank and the branch are only shown.
// The account is seen by its member and by 会計の確定 only; 会計を見る learns whether one is there and the way of
// taking the money. It never goes to the history, the logs, the spreadsheet, the Bot or a demo.
// The fields, the half-width name and the file's shape come from PR #111 (taken back by #112), kept as they were.

/** 立替の申請, or one of the reader's own claims opened in it (notifications and the home, 2026-12-26). */
export const claimHref = (claimId: string | null): string => (claimId ? `#/books/claims?c=${encodeURIComponent(claimId)}` : '#/books/claims');

/** The switch of this part (books-features.ts). Off by default: nothing of it shows, its API answers 404. */
export const CLAIMS_REFUND_FEATURE = 'claims-refund';

/** How a member takes the money back: to the account below, or in cash from the safe. */
export const REFUND_METHODS = ['transfer', 'cash'] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];
export const REFUND_METHOD_LABELS: Record<RefundMethod, string> = { transfer: '振込', cash: '現金' };

/** The kind of the account, as the bank's file numbers it (1 普通・2 当座・4 貯蓄). */
export const REFUND_ACCOUNT_TYPES = [1, 2, 4] as const;
export type RefundAccountType = (typeof REFUND_ACCOUNT_TYPES)[number];
export const REFUND_ACCOUNT_TYPE_LABELS: Record<RefundAccountType, string> = { 1: '普通', 2: '当座', 4: '貯蓄' };

export const REFUND_LIMITS = { bankName: 40, branchName: 40, holder: 30 } as const;

/** The account itself (encrypted at rest). Empty strings while the member takes cash and gave no account. */
export interface RefundAccountFields {
  /** 4 digits (金融機関コード). */
  bankCode: string;
  bankName: string;
  /** 3 digits (支店コード). */
  branchCode: string;
  branchName: string;
  accountType: RefundAccountType;
  /** 7 digits (a 6-digit number is kept with a leading 0, as the bank does). */
  accountNumber: string;
  /** The holder as the bank knows it, in the characters a transfer takes (half-width kana, A-Z, 0-9, ( ) / - . space). */
  holder: string;
}

export interface RefundAccountInput extends RefundAccountFields {
  method: RefundMethod;
}

/**
 * 会計課が代わりに登録 (2026-12-20, 記帳テスト K2): who last saved a member's account for them (会計の確定), and when.
 * Shown to the member on their own 返金先 ("違っていたら直してください"); gone once the member saves it themselves.
 */
export interface RefundSetBy {
  name: string;
  at: string;
}

/** GET /api/books/refund-account: the member's own. */
export interface RefundAccountResponse {
  account: (RefundAccountInput & { version: number; updatedAt: string }) | null;
  /**
   * False when the server has no key for the accounts (books-refund.json): nothing can be saved or read, and the
   * screen says so. A saved account that the key cannot open (another key) reads as `unreadable`.
   */
  available: boolean;
  unreadable: boolean;
  /** The version to send when saving (0: none yet). Kept apart from `account`, which is null while unreadable. */
  version: number;
  /** Saved last by someone else for this member (代わりに登録); absent: by the member, or nothing saved. */
  setBy?: RefundSetBy;
}

/** GET/PUT /api/books/refund-accounts/:memberId (会計の確定): another member's account, saved for them. */
export interface RefundAccountForResponse extends RefundAccountResponse {
  member: { id: string; name: string };
}

/** What a claim's screens show of its claimant's refund account. `line` only to the claimant and 会計の確定. */
export interface RefundSummary {
  method: RefundMethod | null;
  /** An account to transfer to is there (and the key opens it). */
  registered: boolean;
  /** An account is saved but the server's key cannot open it (another key): the member enters it again. */
  unreadable: boolean;
  line: string | null;
  /**
   * The account is there but its bank code or branch code is not (コード未入力, 2026-12-20): the bank's transfer file
   * leaves it out until the codes are entered.
   */
  codesMissing: boolean;
  /** Saved last by someone else for the member (代わりに登録, 2026-12-20); null: by the member, or nothing saved. */
  setBy: RefundSetBy | null;
  /**
   * The person asking saved it for the member (this time or before, since the member last saved it themselves): they
   * do not pay this member back (返金済みにする・総合振込のファイル) until the member saves it again.
   */
  setByYou: boolean;
}

/** GET /api/books/claims and /api/books/claims/:id carry these while the part is switched on. */
export interface ClaimsRefundExtra {
  /** The claimants' refund accounts, by member id (the claims waiting for a check or a payment). */
  refunds: Record<string, RefundSummary>;
  /** False when the server has no key for the accounts. */
  refundAvailable: boolean;
}

const fail = (field: string | null, message: string): never => {
  throw new BooksValidationError(field, message);
};

const FULL_KANA = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲンァィゥェォャュョッヵヶヮヰヱ';
const HALF_KANA = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜｦﾝｱｲｳｴｵﾔﾕﾖﾂｶｹﾜｲｴ';
const SMALL_HALF = 'ｧｨｩｪｫｬｭｮｯ';
const LARGE_HALF = 'ｱｲｳｴｵﾔﾕﾖﾂ';
/** The characters a transfer's name takes (GMO's guide: カナ・英数字・( ) / - . and a space). */
export const ZENGIN_NAME = /^[0-9A-Zｦｱ-ﾝﾞﾟ ()/.-]+$/;

/**
 * A holder's name as a bank transfer takes it: hiragana and full-width katakana to half-width (a voiced sound mark as
 * its own character), small kana to their large form, letters to upper case, the long vowel and dashes to '-', 中黒 and
 * full-width spaces to a space. What is left outside ZENGIN_NAME is refused by the validation, not dropped.
 */
export function zenginName(text: string): string {
  const s = text
    .normalize('NFKC')
    .replace(/[ぁ-ゖ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60))
    .normalize('NFD')
    .toUpperCase();
  let out = '';
  for (const ch of s) {
    const full = FULL_KANA.indexOf(ch);
    if (full >= 0) out += HALF_KANA[full];
    else if (ch === '゙' || ch === '゛') out += 'ﾞ';
    else if (ch === '゚' || ch === '゜') out += 'ﾟ';
    else if (SMALL_HALF.includes(ch)) out += LARGE_HALF[SMALL_HALF.indexOf(ch)];
    else if ('ーｰ‐－―−'.includes(ch)) out += '-';
    else if (ch === '・' || ch === '･' || ch === '　') out += ' ';
    else out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** An account is there (cash without an account keeps every field empty). */
export const hasRefundAccount = (a: RefundAccountFields): boolean => a.accountNumber !== '';

/** Both codes the bank's transfer file needs are there (金融機関コード 4 桁・支店コード 3 桁). */
export const hasRefundCodes = (a: RefundAccountFields): boolean => /^\d{4}$/.test(a.bankCode) && /^\d{3}$/.test(a.branchCode);

/**
 * The one line the accounting copies: 0310 GMOあおぞら / 101 法人営業部 / 普通 1234567 / ｱｵｿﾞﾗ ﾀﾛｳ. A code not entered
 * (コード未入力, 2026-12-20) leaves its name alone: 合成銀行 / 合成支店 / 普通 1234567 / ｺﾞｳｾｲ ﾀﾛｳ.
 */
export function refundLine(a: RefundAccountFields): string | null {
  if (!hasRefundAccount(a)) return null;
  const bank = [a.bankCode, a.bankName].filter(Boolean).join(' ');
  const branch = [a.branchCode, a.branchName].filter(Boolean).join(' ');
  return `${bank} / ${branch} / ${REFUND_ACCOUNT_TYPE_LABELS[a.accountType]} ${a.accountNumber} / ${a.holder}`;
}

export const EMPTY_REFUND_FIELDS: RefundAccountFields = { bankCode: '', bankName: '', branchCode: '', branchName: '', accountType: 1, accountNumber: '', holder: '' };

/**
 * Checks a refund account. コード未入力 (2026-12-20, 記帳テスト K2): a member who does not know the bank code or the
 * branch code may leave it empty when the name is given (the account is kept, and the bank's transfer file leaves it
 * out until the code is entered); a code that is given is still 4 (3) digits. There is no list of the banks' codes in
 * the app: a code guessed from a list could send the money to the wrong account.
 */
export function validateRefundAccount(input: unknown): RefundAccountInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(null, '返金先の形式が正しくありません。');
  const o = input as Record<string, unknown>;
  const method = o.method;
  if (method !== 'transfer' && method !== 'cash') return fail('method', '受け取り方を選んでください。');
  const digits = (value: unknown) => (typeof value === 'string' ? value.normalize('NFKC').replace(/[\s-]/g, '') : '');
  const bankCode = digits(o.bankCode);
  const branchCode = digits(o.branchCode);
  const number = digits(o.accountNumber);
  const holder = typeof o.holder === 'string' ? zenginName(o.holder) : '';
  const empty = !bankCode && !branchCode && !number && !holder;
  // Cash only: the account may be left out. Once any part of it is given, all of it is checked.
  if (method === 'cash' && empty) return { method, ...EMPTY_REFUND_FIELDS };
  const bankName = oneLine(o.bankName, REFUND_LIMITS.bankName, '金融機関名', 'bankName');
  const branchName = oneLine(o.branchName, REFUND_LIMITS.branchName, '支店名', 'branchName');
  if (bankCode ? !/^\d{4}$/.test(bankCode) : !bankName) {
    return fail('bankCode', bankCode ? '金融機関コードを 4 桁の数字で入力してください（ゆうちょ銀行は 9900）。' : '金融機関コード（4 桁）か金融機関名を入力してください。コードが分からなければ、金融機関名だけで保存できます。');
  }
  if (branchCode ? !/^\d{3}$/.test(branchCode) : !branchName) {
    return fail('branchCode', branchCode ? '支店コードを 3 桁の数字で入力してください（ゆうちょ銀行は「振込用」の店番）。' : '支店コード（3 桁）か支店名を入力してください。コードが分からなければ、支店名だけで保存できます。');
  }
  const accountType = Number(o.accountType);
  if (!REFUND_ACCOUNT_TYPES.includes(accountType as RefundAccountType)) return fail('accountType', '預金の種類を選んでください。');
  if (!/^\d{6,7}$/.test(number)) return fail('accountNumber', '口座番号を 7 桁の数字で入力してください（ゆうちょ銀行は「振込用」の口座番号）。');
  if (!holder) return fail('holder', '口座の名義をカナで入力してください。');
  if (holder.length > REFUND_LIMITS.holder) return fail('holder', `口座の名義は ${REFUND_LIMITS.holder} 文字まで（半角に直した数）です。`);
  if (!ZENGIN_NAME.test(holder)) return fail('holder', '口座の名義に、振込で使えない文字があります。カナ・英数字・( ) / - . とスペースで入力してください。');
  return {
    method,
    bankCode,
    bankName,
    branchCode,
    branchName,
    accountType: accountType as RefundAccountType,
    accountNumber: number.padStart(7, '0'),
    holder,
  };
}

/**
 * One line of GMO あおぞらネット銀行's bulk transfer file (総合振込, CSV 当社所定, no header): bank code, branch code,
 * kind, number, holder, amount, and two optional fields left empty (顧客番号・EDI 情報). The file is Shift_JIS, CRLF.
 */
export function transferFileLine(a: RefundAccountFields, amountYen: number): string {
  return [a.bankCode, a.branchCode, String(a.accountType), a.accountNumber, a.holder, String(amountYen), '', ''].join(',');
}

/**
 * A committee member a claim may be recorded for (代わりに登録, 2026-12-19): 会計の確定 records a claim from a receipt
 * handed over by its member (GET /api/books/claims/claimants).
 */
export interface ClaimantChoice {
  id: string;
  name: string;
  departments: string[];
  /** The person asking: recorded as an ordinary claim of their own; their 返金先 is saved on their own screen. */
  self?: boolean;
}

// ---- 立替の確認の決まり (2026-12-20, 記帳テスト N7): set in 会計設定, shown where a claim is filed and checked.

/**
 * What the screen says about a claim without a receipt: `unset` keeps the words it had (付けてもらうなら差し戻して
 * ください); `reject`: the committee sends such a claim back; `allow`: it may be approved. Nothing is refused by it.
 */
export const CLAIM_NO_RECEIPT_RULES = ['unset', 'reject', 'allow'] as const;
export type ClaimNoReceiptRule = (typeof CLAIM_NO_RECEIPT_RULES)[number];

export const CLAIM_RULE_LIMITS = { deadlineDaysMax: 365 } as const;
/**
 * 0: no rule until 会計課 sets one (2026-12-20). The 30 days are next year's draft of the rules (細則草案 第9条, not
 * adopted yet; 要件定義 v5 §1-3), and this year's claims were asked for by 12/14 (会計課, 2026-11-18), so the screens do
 * not show a draft as the committee's rule. Once it is adopted, 会計課 enters it in 会計設定.
 */
export const CLAIM_DEADLINE_DAYS_DEFAULT = 0;

/** GET /api/books/claims/rules (and the claims' overview). */
export interface ClaimRules {
  /** A claim is filed within this many days of the day paid (the committee's rule). 0: no such rule. */
  deadlineDays: number;
  noReceipt: ClaimNoReceiptRule;
  /** The version to send when saving (409 for an older screen). */
  version: number;
}

export type ClaimRulesInput = Omit<ClaimRules, 'version'>;

export function validateClaimRules(input: unknown): ClaimRulesInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(null, '決まりの形式が正しくありません。');
  const o = input as Record<string, unknown>;
  const days = o.deadlineDays;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > CLAIM_RULE_LIMITS.deadlineDaysMax) {
    return fail('deadlineDays', `日数を 0〜${CLAIM_RULE_LIMITS.deadlineDaysMax} の数字で入力してください（0 は決まりなし）。`);
  }
  if (!CLAIM_NO_RECEIPT_RULES.includes(o.noReceipt as ClaimNoReceiptRule)) return fail('noReceipt', '領収書の無い申請の扱いを選んでください。');
  return { deadlineDays: days, noReceipt: o.noReceipt as ClaimNoReceiptRule };
}

/** GET /api/books/claims carries these (the form's line, the check's notes) and, for 会計の確定, the transfer's account. */
export interface ClaimsRulesExtra {
  rules: ClaimRules;
  /**
   * The money account a bank transfer of refunds leaves from, put in 「返金した口座」 once the bank's file is made
   * (2026-12-20, N6): 設定 › 記帳の決まり's 入金確認の入金先 when it is a bank account, else the only money account that
   * is not cash. Null: none known (the member chooses). Only for 会計の確定.
   */
  transferMoneyAccountId: string | null;
}
