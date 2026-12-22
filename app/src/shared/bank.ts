import type { StatementImportResponse } from './payments.js';
// The bank connection (GMO あおぞらネット銀行 API, 2026-11-06): types shared by the server and the settings screen.
// No secret ever crosses this boundary: the screen sees the state of the connection, never a token or a code.

/** The only scopes this app asks for or accepts: read the accounts and the virtual accounts (振込入金口座). No transfers. */
export const BANK_SCOPES = ['private:account', 'private:virtual-account'] as const;
export type BankScope = (typeof BANK_SCOPES)[number];

/** Where the bank sends the browser back after the member allows the connection (a screen, not an API path). */
export const BANK_CALLBACK_PATH = '/bank/callback';

/**
 * sunabar: the bank's public test site (bank.json). development: the bank's 開発環境 for contracted clients, where the
 * 接続試験 is done (bank.json, 2026-12-22). demo: the mock bank of the demo with its full data (2026-12-16,
 * server/demo-extras/bank.ts), never reached over the network and never chosen by bank.json.
 */
export type BankEnvironment = 'sunabar' | 'development' | 'demo';
export const BANK_ENVIRONMENT_LABELS: Record<BankEnvironment, string> = {
  sunabar: 'sunabar（試験用の銀行・架空のお金）',
  development: 'GMOあおぞらネット銀行の開発環境（接続試験用・架空のお金）',
  demo: 'デモ（模擬の銀行。実際の銀行には接続しません）',
};

/**
 * disconnected: no token held. connected: a token that can be used now. expired: the token passed its time and
 * cannot be renewed here (no refresh token), connect again. reconnect_required: the bank refused the renewal.
 */
export type BankConnectionState = 'disconnected' | 'connected' | 'expired' | 'reconnect_required';

export interface BankStatusResponse {
  /** bank.json is in place and valid; when false nothing else here is meaningful. */
  configured: boolean;
  environment: BankEnvironment | null;
  environmentLabel: string | null;
  state: BankConnectionState;
  /** The scopes the bank granted (a subset of BANK_SCOPES). */
  scopes: string[];
  connectedAt: string | null;
  /** Display name of the member who connected. */
  connectedBy: string | null;
  accessTokenExpiresAt: string | null;
  /** The bank gave a refresh token: the app renews the access token by itself before it expires. */
  refreshable: boolean;
  lastRefreshedAt: string | null;
  /** The last failure, in words (never the bank's raw answer). */
  lastError: { at: string; message: string } | null;
  /** 権限管理者: may connect and disconnect. */
  canConnect: boolean;
  /** 会計を見る: may check the connection (accounts and balances). */
  canCheck: boolean;
  /** The Redirect_uri to register at the bank (for the administrator's eyes). */
  redirectUri: string | null;
}

export interface BankStartResponse {
  /** The bank's authorization page. The browser goes there; the bank sends it back to BANK_CALLBACK_PATH. */
  authorizeUrl: string;
}

export interface BankCheckAccount {
  branchName: string | null;
  accountTypeName: string | null;
  /** Last four digits only. */
  accountNumberLast4: string | null;
  balanceYen: number | null;
}

export interface BankCheckResponse {
  checkedAt: string;
  accounts: BankCheckAccount[];
}

/** GET /api/payments/statements/bank: whether 入金確認 can read the statement from the bank now. */
export interface BankStatementAvailability {
  available: boolean;
  environmentLabel: string | null;
  /** Why not, in words (not configured, not connected, needs reconnecting). */
  message: string | null;
}

/** POST /api/payments/statements/bank: the same 下見 / 取り込み as a CSV, plus which account and period were read. */
export interface BankStatementImportResponse extends StatementImportResponse {
  account: { branchName: string | null; accountTypeName: string | null; accountNumberLast4: string | null };
  dateFrom: string;
  dateTo: string;
}

/**
 * 接続試験 (2026-12-22): the calls the bank asks to see made from the app in its 開発環境 before the real bank is opened,
 * by the numbers of the bank's test sheet (法人). 1 (リクエスト制御) is not a call: it is the count of 429 answers.
 */
export const BANK_TEST_NAMES = {
  5: '認可',
  6: 'トークン（新規発行）',
  7: 'トークン（再発行）',
  13: '口座一覧照会',
  14: '残高照会',
  15: '入出金明細照会',
  16: '振込入金明細照会',
  17: '全銀フォーマット入出金明細照会',
  59: '振込入金口座 一覧照会',
  60: '振込入金口座 入金明細照会',
  61: '振込入金口座 発行',
  62: '振込入金口座 状態変更',
  63: '振込入金口座 追加名義設定',
  64: '振込入金口座 解約申込',
} as const;
export type BankTestId = keyof typeof BANK_TEST_NAMES;
export const BANK_TEST_IDS = Object.keys(BANK_TEST_NAMES).map(Number) as BankTestId[];
/** Accounts one press of 発行 may make (the bank allows 1,000). */
export const BANK_TEST_ISSUE_MAX = 10;

/** 1=停止、2=再開、3=削除 (vaStatusChangeCode). */
export type BankTestStatusChange = '1' | '2' | '3';
/** 1=後ろにつける、2=前につける (vaHolderNamePos). */
export type BankTestNamePosition = '1' | '2';

/** POST /api/bank/connection-test/run. Accounts are named by the `ref` of the lists in BankTestView, never by number. */
export type BankTestInput =
  | { id: 7 | 13 | 14 | 64 }
  | { id: 15 | 16 | 17; account: string; dateFrom: string; dateTo: string }
  | { id: 59; account: string | null }
  | { id: 60; target: string; dateFrom: string; dateTo: string }
  /** type: 1=期限型、2=継続型 (vaTypeCode). */
  | { id: 61; account: string; type: '1' | '2'; count: number; holderName: string; position: BankTestNamePosition }
  | { id: 62; target: string; change: BankTestStatusChange }
  /** change: 1=変更、2=削除 (vaHolderNameChangeCode). */
  | { id: 63; target: string; change: '1' | '2'; holderName: string; position: BankTestNamePosition };

export interface BankTestResult {
  at: string;
  ok: boolean;
  /** Null: no HTTP answer (the bank could not be reached, or 認可, which the browser does). */
  status: number | null;
  count: number | null;
  /** A short explanation in the app's words; account numbers cut to the last four digits. */
  note: string;
  /** Display name of the member; null when the app did it by itself (a renewal before the token expires). */
  by: string | null;
}

/** An account to choose from: `ref` is the app's own name for it, because the bank's id holds the full number. */
export interface BankTestAccount {
  ref: string;
  label: string;
}
export interface BankTestVirtualAccount extends BankTestAccount {
  /** What the bank says it can change to: 1=停止・削除、2=再開・削除、3=該当なし; null when it did not say. */
  changeable: string | null;
}

/** GET /api/bank/connection-test. */
export interface BankTestView {
  tests: { id: BankTestId; last: BankTestResult | null; /** The last success, which a later failure does not hide. */ lastOk: BankTestResult | null }[];
  /** Test 1: the 429 answers since the record began. */
  tooMany: { count: number; lastAt: string | null; since: string | null; until: string | null };
  /** From the last 口座一覧照会 (円普通預金 only) and 振込入金口座 一覧照会; empty until they are run. */
  accounts: BankTestAccount[];
  virtualAccounts: BankTestVirtualAccount[];
}

export interface BankTestRunResponse {
  result: BankTestResult;
}
