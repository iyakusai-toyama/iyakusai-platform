import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BANK_ENVIRONMENT_LABELS, BANK_TEST_ISSUE_MAX, type BankCheckResponse, type BankStartResponse, type BankStatusResponse, type BankTestInput, type BankTestResult, type BankTestRunResponse, type BankTestView } from '../../shared/bank.js';
import type { AccountingPermission } from '../../shared/payments.js';
import { committeeMember, type ContactRouteDeps } from '../contacts/routes.js';
import { DomainError, type User } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import { BankApiError } from './client.js';
import type { BankTestEntry } from './connection-log.js';
import type { BankConnectionTest } from './connection-test.js';
import { BankFlowError, type BankService } from './service.js';

// The bank connection over HTTP (2026-11-06). Committee members only (temporary staff never), and then:
// - 権限管理者 connect and disconnect: it lets the app read the committee's bank account;
// - 会計を見る see the state and check the connection (accounts and balances, account numbers cut to 4 digits);
// - whoever has both runs the 接続試験, which exists only with the bank's 開発環境 (404 with any other).
// No response carries a token, a code, the client secret or the bank's raw answer. The bank sends the browser back to
// the screen /bank/callback (not an API path: the cross-site return would be refused there, and the Strict cookie
// would not come with it); the screen posts the code here at once, as a same-origin request with the CSRF header.

export interface BankRouteDeps extends ContactRouteDeps {
  permissionsOf: (user: User) => AccountingPermission[];
}

const completeBody = z.strictObject({
  state: z.string().max(100),
  code: z.string().max(2048).optional(),
  error: z.string().max(100).optional(),
}).refine((b) => (b.code === undefined) !== (b.error === undefined), { message: 'code か error のどちらか一方を送ってください。' });
const emptyBody = z.strictObject({}).optional();
const ref = z.string().min(1).max(40);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const nameFields = { holderName: z.string().max(100), position: z.enum(['1', '2']) };
const testBody: z.ZodType<BankTestInput> = z.discriminatedUnion('id', [
  z.strictObject({ id: z.literal([7, 13, 14, 64]) }),
  z.strictObject({ id: z.literal([15, 16, 17]), account: ref, dateFrom: day, dateTo: day }),
  z.strictObject({ id: z.literal(59), account: ref.nullable() }),
  z.strictObject({ id: z.literal(60), target: ref, dateFrom: day, dateTo: day }),
  z.strictObject({ id: z.literal(61), account: ref, type: z.enum(['1', '2']), count: z.number().int().min(1).max(BANK_TEST_ISSUE_MAX), ...nameFields }),
  z.strictObject({ id: z.literal(62), target: ref, change: z.enum(['1', '2', '3']) }),
  z.strictObject({ id: z.literal(63), target: ref, change: z.enum(['1', '2']), ...nameFields }),
]);

const FLOW_STATUS: Record<BankFlowError['reason'], number> = { state: 400, busy: 409, not_connected: 409, expired: 409, reconnect: 409, bank: 502 };

export function registerBankRoutes(app: FastifyInstance, service: BankService | null, deps: BankRouteDeps): void {
  const nameOf = (userId: string) => deps.people.lookup(userId)?.displayName ?? '（不明な利用者）';
  const member = (request: FastifyRequest): User => {
    try {
      return committeeMember(deps, request);
    } catch (err) {
      if (err instanceof DomainError && err.code === 'forbidden') throw new DomainError('forbidden', '銀行の連携は委員だけが使えます。');
      throw err;
    }
  };
  const canView = (user: User) => deps.permissionsOf(user).includes('accounting.view');
  const reader = (request: FastifyRequest): User => {
    const user = member(request);
    if (!user.canManageAccess && !canView(user)) throw new DomainError('forbidden', '銀行の連携を見るには「会計を見る」の権限が要ります。');
    return user;
  };
  const administrator = (request: FastifyRequest): User => {
    const user = member(request);
    if (!user.canManageAccess) throw new DomainError('forbidden', '銀行との接続・切断は権限管理者だけができます。');
    return user;
  };
  const checker = (request: FastifyRequest): User => {
    const user = member(request);
    if (!canView(user)) throw new DomainError('forbidden', '接続を確認するには「会計を見る」の権限が要ります。');
    return user;
  };
  const configured = (): BankService => {
    if (!service) throw new HttpError(404, { error: 'bank_not_configured', message: '銀行の連携は設定されていません（運用者が bank.json を置くと使えます）。' });
    return service;
  };
  const flow = async <T>(run: () => Promise<T> | T): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof BankFlowError) throw new HttpError(FLOW_STATUS[err.reason], { error: `bank_${err.reason}`, message: err.message });
      // The token could not be renewed before the call.
      if (err instanceof BankApiError) throw new HttpError(FLOW_STATUS.bank, { error: 'bank_bank', message: err.message });
      throw err;
    }
  };

  const statusOf = (user: User): BankStatusResponse => {
    const base = { canConnect: user.canManageAccess, canCheck: canView(user) };
    if (!service) {
      return { configured: false, environment: null, environmentLabel: null, state: 'disconnected', scopes: [], connectedAt: null, connectedBy: null, accessTokenExpiresAt: null, refreshable: false, lastRefreshedAt: null, lastError: null, redirectUri: null, ...base };
    }
    const core = service.status();
    return {
      configured: true,
      environment: service.config.environment,
      environmentLabel: BANK_ENVIRONMENT_LABELS[service.config.environment],
      ...core,
      connectedBy: core.connectedBy ? nameOf(core.connectedBy) : null,
      redirectUri: user.canManageAccess ? service.config.redirectUri : null,
      ...base,
    };
  };

  // ---- 接続試験
  const tester = (request: FastifyRequest): { user: User; test: BankConnectionTest } => {
    const user = member(request);
    if (!user.canManageAccess || !canView(user)) throw new DomainError('forbidden', '銀行の接続試験は、「会計を見る」の権限もある権限管理者だけができます。');
    const test = configured().connectionTest;
    if (!test) throw new HttpError(404, { error: 'bank_test_unavailable', message: '接続試験は、銀行の開発環境につなぐ設定のときだけ使えます。' });
    return { user, test };
  };
  const resultOf = (e: BankTestEntry): BankTestResult => ({ at: e.at, ok: e.ok, status: e.status, count: e.count, note: e.note, by: e.actor === null ? null : nameOf(e.actor) });

  app.get('/api/bank/status', async (request) => statusOf(reader(request)));

  app.get('/api/bank/connection-test', async (request): Promise<BankTestView> => {
    const { test } = tester(request);
    const view = test.view();
    return { ...view, tests: view.tests.map((t) => ({ id: t.id, last: t.last && resultOf(t.last), lastOk: t.lastOk && resultOf(t.lastOk) })) };
  });

  app.post('/api/bank/connection-test/run', async (request): Promise<BankTestRunResponse> => {
    const { user, test } = tester(request);
    const input = deps.parse(testBody, request.body);
    return { result: resultOf(await flow(() => test.run(user.id, input))) };
  });

  app.post('/api/bank/oauth/start', async (request): Promise<BankStartResponse> => {
    const user = administrator(request);
    deps.parse(emptyBody, request.body ?? undefined);
    return { authorizeUrl: configured().start(user.id) };
  });

  app.post('/api/bank/oauth/complete', async (request): Promise<BankStatusResponse> => {
    const user = administrator(request);
    const body = deps.parse(completeBody, request.body);
    await flow(() => configured().complete(user.id, body));
    return statusOf(user);
  });

  app.post('/api/bank/check', async (request): Promise<BankCheckResponse> => {
    const user = checker(request);
    deps.parse(emptyBody, request.body ?? undefined);
    return flow(() => configured().check(user.id));
  });

  app.post('/api/bank/disconnect', async (request): Promise<BankStatusResponse> => {
    const user = administrator(request);
    deps.parse(emptyBody, request.body ?? undefined);
    configured().disconnect(user.id);
    return statusOf(user);
  });
}
