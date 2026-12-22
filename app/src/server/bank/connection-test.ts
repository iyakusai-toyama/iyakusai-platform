import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { BANK_TEST_IDS, type BankTestId, type BankTestInput, type BankTestView } from '../../shared/bank.js';
import { ZENGIN_NAME, zenginName } from '../../shared/books-claims.js';
import { parseStatementDate } from '../../shared/payments.js';
import { DomainError } from '../domain/types.js';
import { BankApiError, bankErrorCode, listAccounts, listBalances, listTransactions, rateLimited, readAnswer, type BankAccountRow, type BankFetch } from './client.js';
import type { BankConfig } from './config.js';
import type { BankTestEntry, BankTestLog, BankTestOutcome } from './connection-log.js';

// 接続試験 (2026-12-22): the calls the bank wants to see made from the app in its 開発環境 (オープンAPI仕様書 法人口座編
// 1.21.0), one press at a time. The paths are listed here and nowhere else; there is no transfer among them.
// - Only for environment "development": the class cannot be made for another bank, and the calls are not exported. Four
//   of them (61-64) change something at the bank, and the scope private:virtual-account allows them on any bank.
// - A press that changes something sends its request once. A lost answer may have been carried out (仕様書「更新処理に
//   関する注意事項」), so it is reported as unknown and left to the member to check.
// - The bank's account ids hold the full account numbers. They stay here; the screen gets a `ref` and the last 4 digits.

const CALLS = {
  16: ['GET', '/accounts/deposit-transactions'],
  17: ['GET', '/accounts/transactions/zengin-format'],
  59: ['POST', '/va/list'],
  60: ['GET', '/va/deposit-transactions'],
  61: ['POST', '/va/issue'],
  62: ['POST', '/va/status-change'],
  63: ['POST', '/va/holdername-setting'],
  64: ['POST', '/va/close-request'],
} as const;
type CallId = keyof typeof CALLS;

/** The calls that change something at the bank. */
const CHANGES: readonly BankTestId[] = [61, 62, 63, 64];
const STATEMENT_LIMIT = 3_000;

const REFUSED: Record<number, string> = {
  400: '銀行が入力の内容を受け付けませんでした',
  403: 'この API を使う許可が銀行にありません',
  404: '銀行に対象が見つかりませんでした',
};

/** What to look at before pressing again when the answer to a change was lost. */
const lookFirst = (id: CallId) => (id === 64 ? '銀行の画面で解約の申込みの有無を確認してください。' : '「振込入金口座 一覧照会」で状態を確認してから、必要なときだけもう一度実行してください。');

/** One request. `params` go in the query (GET) or the JSON body (POST); an item left out is NULL for the bank. */
async function call(config: BankConfig, fetchImpl: BankFetch, accessToken: string, id: CallId, params: Record<string, unknown>): Promise<unknown> {
  const [method, path] = CALLS[id];
  const post = method === 'POST';
  const query = post ? '' : `?${new URLSearchParams(params as Record<string, string>).toString()}`;
  const headers: Record<string, string> = { Accept: 'application/json;charset=UTF-8', 'x-access-token': accessToken };
  if (post) headers['Content-Type'] = 'application/json;charset=UTF-8';
  const lost = (code: string | null = null) =>
    CHANGES.includes(id)
      ? new BankApiError('unavailable', `銀行の応答を確認できませんでした。銀行側では実行されている可能性があります。${lookFirst(id)}`, code)
      : new BankApiError('unavailable', '銀行が応答できませんでした。時間をおいてもう一度試してください。', code);
  let res: Response;
  let answer: unknown;
  try {
    // The time limit is the paced fetch's (client.ts): it starts when the request's turn comes.
    res = await fetchImpl(`${config.endpoints.api}${path}${query}`, { method, headers, redirect: 'error', ...(post ? { body: JSON.stringify(params) } : {}) });
    answer = await readAnswer(res);
  } catch {
    throw lost();
  }
  const code = bankErrorCode(answer);
  if (res.status === 429) throw rateLimited();
  if (res.status === 401) throw new BankApiError('unauthorized', `銀行がトークンを受け付けませんでした。${CHANGES.includes(id) ? lookFirst(id) : ''}`, code);
  if (res.status >= 500) throw lost(code);
  if (!res.ok) throw new BankApiError('unexpected', `${REFUSED[res.status] ?? '銀行が受け付けませんでした'}。`, code);
  return answer;
}

function read<T>(id: CallId, schema: z.ZodType<T>, answer: unknown): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw new BankApiError('unexpected', CHANGES.includes(id) ? `銀行は受け付けましたが、応答を読めませんでした。${lookFirst(id)}` : '銀行の応答を読めませんでした。');
  return parsed.data;
}

const text = z.string().max(200).optional().nullable();
const more = { hasNext: z.union([z.boolean(), z.enum(['true', 'false'])]).optional() };
const rows = z.array(z.unknown()).max(5_000);
const depositsAnswer = z.object({ ...more, paymentArrivals: rows });
const zenginAnswer = z.object({ ...more, transactions: rows });
const vaDepositsAnswer = z.object({ ...more, vaTransactions: rows });
const vaId = z.string().min(4).max(40);
const vaRow = z.object({ vaId, vaHolderNameKana: text, vaTypeName: text, vaStatusName: text, vaStatusChangePossibleCode: text });
type VaRow = z.infer<typeof vaRow>;
const vaListAnswer = z.object({ ...more, vAccounts: z.array(vaRow).max(1_000) });
const vaChangeAnswer = z.object({ vAccounts: z.array(vaRow).min(1).max(100) });
const vaIssueAnswer = z.object({ vaList: z.array(z.object({ vaId })).min(1).max(1_000) });
const vaNameAnswer = z.object({ vaHolderNameResults: z.array(z.object({ vaId, vaHolderNameKana: text, resultCode: z.string().max(4) })).min(1).max(100) });
const closeAnswer = z.object({ acceptDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

const last4 = (number: string | null) => number?.replace(/\D/g, '').slice(-4) || '—';
/** One page is enough for a test; the note says when there was more. */
const page = (answer: { hasNext?: boolean | string }, list: unknown[]): BankTestOutcome => ({ count: list.length, note: String(answer.hasNext) === 'true' ? '続きのページがあります（最初のページだけを読みました）。' : '' });
const CHANGE_NAMES = { 1: '停止', 2: '再開', 3: '削除' } as const;

export interface BankConnectionTestDeps {
  /** The service's paced fetch: the tests wait in the same line as every other request. */
  fetch: BankFetch;
  log: BankTestLog;
  /** Runs `use` with a usable token; with `repeat` false it is never run a second time. */
  withToken: <T>(use: (accessToken: string) => Promise<T>, repeat: boolean) => Promise<T>;
  /** Renews the token now, before its time (test 7). */
  renew: (userId: string) => Promise<void>;
}

export class BankConnectionTest {
  readonly #config: BankConfig;
  readonly #deps: BankConnectionTestDeps;
  /** The lists last read, by ref, in memory only. */
  readonly #accounts = new Map<string, BankAccountRow>();
  readonly #virtual = new Map<string, VaRow>();
  /** The same account keeps its ref when the list is read again. */
  readonly #refs = new Map<string, string>();
  #running = false;

  constructor(config: BankConfig, deps: BankConnectionTestDeps) {
    if (config.environment !== 'development') throw new Error('the connection test is only for the development bank');
    this.#config = config;
    this.#deps = deps;
  }

  /**
   * Runs one test and gives back its record, failed or not. What stopped it before the bank was asked (no connection,
   * an account no longer in the list, another test running) is thrown instead.
   */
  async run(userId: string, input: BankTestInput): Promise<BankTestEntry> {
    if (this.#running) throw new DomainError('conflict', 'ほかの試験を実行しているところです。終わってからもう一度実行してください。');
    this.#running = true;
    const { log } = this.#deps;
    const before = log.last(input.id);
    try {
      await this.#send(userId, input);
    } catch (err) {
      if (!(err instanceof BankApiError) || log.last(input.id) === before) throw err;
    } finally {
      this.#running = false;
    }
    return log.last(input.id)!;
  }

  view(): Omit<BankTestView, 'tests'> & { tests: { id: BankTestId; last: BankTestEntry | null; lastOk: BankTestEntry | null }[] } {
    const { log } = this.#deps;
    return {
      tests: BANK_TEST_IDS.map((id) => ({ id, last: log.last(id), lastOk: log.lastOk(id) })),
      tooMany: log.tooMany(),
      accounts: [...this.#accounts].map(([ref, a]) => ({ ref, label: [`下4桁 ${last4(a.accountNumber)}`, a.branchName, a.accountTypeName].filter(Boolean).join('・') })),
      virtualAccounts: [...this.#virtual].map(([ref, v]) => ({ ref, label: [`下4桁 ${last4(v.vaId)}`, v.vaTypeName, v.vaStatusName, v.vaHolderNameKana].filter(Boolean).join('・'), changeable: v.vaStatusChangePossibleCode ?? null })),
    };
  }

  async #send(userId: string, input: BankTestInput): Promise<void> {
    const config = this.#config;
    const use = <T>(id: BankTestId, ask: (fetchImpl: BankFetch, token: string) => Promise<T>, outcome: (value: T) => BankTestOutcome) =>
      this.#deps.withToken((token) => this.#deps.log.observe(this.#deps.fetch, id, userId, (f) => ask(f, token), outcome), !CHANGES.includes(id));
    const api = <T>(id: CallId, params: Record<string, unknown>, schema: z.ZodType<T>, outcome: (value: T) => BankTestOutcome) =>
      use(id, async (f, token) => read(id, schema, await call(config, f, token, id, params)), outcome);

    switch (input.id) {
      case 7:
        return this.#deps.renew(userId);
      case 13:
        await use(13, (f, token) => listAccounts(config, f, token), (list) => {
          this.#accounts.clear();
          // The statement calls take 円普通預金 only (科目 01・02).
          for (const a of list) if (!a.accountTypeCode || ['01', '02'].includes(a.accountTypeCode)) this.#accounts.set(this.#refOf(a.accountId), a);
          return { count: list.length };
        });
        return;
      case 14:
        await use(14, (f, token) => listBalances(config, f, token), (balances) => ({ count: balances.size }));
        return;
      case 15: {
        const q = { accountId: this.#account(input.account), ...period(input) };
        await use(15, (f, token) => listTransactions(config, f, token, q, STATEMENT_LIMIT), (list) => ({ count: list.length }));
        return;
      }
      case 16:
        await api(16, { accountId: this.#account(input.account), ...period(input) }, depositsAnswer, (a) => page(a, a.paymentArrivals));
        return;
      case 17:
        await api(17, { accountId: this.#account(input.account), ...period(input) }, zenginAnswer, (a) => page(a, a.transactions));
        return;
      case 59:
        await api(59, input.account === null ? {} : { raId: this.#account(input.account) }, vaListAnswer, (a) => {
          this.#virtual.clear();
          for (const v of a.vAccounts) this.#virtual.set(this.#refOf(v.vaId), v);
          return page(a, a.vAccounts);
        });
        return;
      case 60: {
        // One of the two is required: every virtual account of a parent account, or one virtual account.
        const target = this.#accounts.has(input.target) ? { raId: this.#account(input.target) } : { vaId: this.#virtualAccount(input.target).vaId };
        await api(60, { ...target, ...period(input) }, vaDepositsAnswer, (a) => page(a, a.vaTransactions));
        return;
      }
      case 61: {
        const name = holderName(input.holderName);
        const params = { vaTypeCode: input.type, issueRequestCount: String(input.count), raId: this.#account(input.account), ...(name ? { vaHolderNameKana: name, vaHolderNamePos: input.position } : {}) };
        await api(61, params, vaIssueAnswer, ({ vaList }) => ({ count: vaList.length, note: `発行した口座は 下4桁 ${vaList.map((v) => last4(v.vaId)).join('・')} です。「振込入金口座 一覧照会」を実行すると選べるようになります。` }));
        return;
      }
      case 62: {
        const target = this.#virtualAccount(input.target);
        await api(62, { vaStatusChangeCode: input.change, vaIdList: [{ vaId: target.vaId }] }, vaChangeAnswer, ({ vAccounts }) => {
          for (const v of vAccounts) this.#virtual.set(this.#refOf(v.vaId), v);
          return { count: vAccounts.length, note: `${CHANGE_NAMES[input.change]}：下4桁 ${last4(target.vaId)} は「${vAccounts[0]!.vaStatusName ?? '—'}」になりました。` };
        });
        return;
      }
      case 63: {
        const target = this.#virtualAccount(input.target);
        const name = input.change === '1' ? holderName(input.holderName) : '';
        if (input.change === '1' && !name) throw new DomainError('validation', '追加名義を入力してください。');
        const setting = { vaId: target.vaId, ...(name ? { vaHolderNameKana: name, vaHolderNamePos: input.position } : {}) };
        await api(63, { vaHolderNameChangeCode: input.change, vaHolderNameSettingList: [setting] }, vaNameAnswer, ({ vaHolderNameResults: results }) => {
          // HTTP 200 also when an account was not changed: each has its own result (1=成功、2=失敗、3=不明).
          const result = results[0]!;
          const ok = results.every((r) => r.resultCode === '1');
          if (ok) this.#virtual.set(this.#refOf(target.vaId), { ...target, vaHolderNameKana: result.vaHolderNameKana });
          return { ok, count: results.length, note: `${input.change === '1' ? '追加名義の変更' : '追加名義の削除'}（下4桁 ${last4(target.vaId)}）：${ok ? `名義は「${result.vaHolderNameKana ?? '—'}」です。` : `銀行の処理結果が「${result.resultCode === '2' ? '失敗' : '不明'}」でした。${lookFirst(63)}`}` };
        });
        return;
      }
      case 64:
        await api(64, {}, closeAnswer, (a) => ({ note: `解約の申込みを受け付けました（受付日 ${a.acceptDate}）。` }));
        return;
    }
  }

  #refOf(id: string): string {
    const ref = this.#refs.get(id) ?? randomBytes(9).toString('base64url');
    this.#refs.set(id, ref);
    return ref;
  }

  #account(ref: string): string {
    const found = this.#accounts.get(ref);
    if (!found) throw new DomainError('conflict', '選んだ口座が一覧にありません。「口座一覧照会」を実行してから、もう一度選んでください。');
    return found.accountId;
  }

  #virtualAccount(ref: string): VaRow {
    const found = this.#virtual.get(ref);
    if (!found) throw new DomainError('conflict', '選んだ振込入金口座が一覧にありません。「振込入金口座 一覧照会」を実行してから、もう一度選んでください。');
    return found;
  }
}

function period(q: { dateFrom: string; dateTo: string }): { dateFrom: string; dateTo: string } {
  if (parseStatementDate(q.dateFrom) !== q.dateFrom || parseStatementDate(q.dateTo) !== q.dateTo || q.dateFrom > q.dateTo) throw new DomainError('validation', '期間は「開始日」が「終了日」より前の日付になるように選んでください。');
  return { dateFrom: q.dateFrom, dateTo: q.dateTo };
}

/** The name as the bank takes it (half-width kana), '' when there is none. */
function holderName(input: string): string {
  const name = zenginName(input);
  if (name && (!ZENGIN_NAME.test(name) || name.length > 40)) throw new DomainError('validation', '追加名義に使えるのは、カナ・英数字・( ) / - . と空白だけです（半角カナで 40 文字まで）。');
  return name;
}
