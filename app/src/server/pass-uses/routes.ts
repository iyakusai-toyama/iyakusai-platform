import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { jstDate } from '../../shared/calendar.js';
import { isMonth, PASS_USE_ID, PASS_USE_LIMITS, PASS_USE_TOKEN, passUseProblem, type PassUse, type PassUseInput, type PassUseResponse, type PassUsesResponse } from '../../shared/pass-uses.js';
import type { PrintFormMember } from '../../shared/print-forms.js';
import type { ToolAccess } from '../bundled-tool/routes.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import type { PassUseRow, PassUseStore } from './store.js';

// 白パスの使用報告 (2026-12-28): every committee member reports and reads (the names and student IDs are open to them, the
// chair 2026-12-27), and anyone corrects or takes away a report: whoever does the month's form puts them in order. Who
// did it is kept. Temporary staff are refused, as for the forms themselves.

const PURPOSES_OFFERED = 10;

export interface PassUseRouteDeps {
  access: (request: FastifyRequest) => ToolAccess;
  /** The person signed in (asked after `access` said they are a member). */
  userOf: (request: FastifyRequest) => User;
  /** The person as they are written on a form; null: their name is not registered. */
  personOf: (user: User) => PrintFormMember | null;
  /** The name of an account on the screens (never an ID). */
  nameOf: (userId: string) => string;
  clock: () => string;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const line = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !CONTROL.test(s), { message: '使えない文字が入っています。' })
    .transform((s) => s.trim());
const inputShape = {
  date: z.string().max(10),
  start: z.string().max(5),
  end: z.string().max(5),
  number: line(PASS_USE_LIMITS.number),
  name: line(PASS_USE_LIMITS.name),
  group: line(PASS_USE_LIMITS.group),
  purpose: line(PASS_USE_LIMITS.purpose),
  count: z.number(),
};
const createBody = z.strictObject({ ...inputShape, clientToken: z.string().regex(PASS_USE_TOKEN) });
const expectedVersion = z.number().int().min(1);
const updateBody = z.strictObject({ ...inputShape, expectedVersion });
const versionBody = z.strictObject({ expectedVersion });
const useParams = z.strictObject({ useId: z.string().regex(PASS_USE_ID) });
const monthQuery = z.strictObject({ month: z.string().refine(isMonth, { message: '月は 2026-12 の形で指定してください。' }).optional() });

function settled(outcome: PassUseRow | 'conflict' | null): PassUseRow {
  if (outcome === null) throw notFound();
  if (outcome === 'conflict') throw new DomainError('conflict', 'ほかの人が先に変更しました。最新の内容を再読み込みしてから、もう一度操作してください。');
  return outcome;
}

/** A null store (its file cannot be opened): every address says that the reports cannot be used. */
export function registerPassUseRoutes(app: FastifyInstance, store: PassUseStore | null, deps: PassUseRouteDeps): void {
  const today = () => jstDate(new Date(deps.clock()));
  const open = (request: FastifyRequest): { store: PassUseStore; user: User } => {
    const access = deps.access(request);
    if (access === 'signed_out') throw new DomainError('unauthenticated', 'ログインしてください。');
    if (access !== 'member') throw new DomainError('forbidden', '白パスの使用報告は、委員だけが使えます。');
    if (!store) throw new DomainError('not_found', '白パスの使用報告は、いま使えません。');
    return { store, user: deps.userOf(request) };
  };
  const view = (row: PassUseRow): PassUse => ({
    ...row.input,
    id: row.id,
    version: row.version,
    reportedBy: deps.nameOf(row.createdBy),
    edited: row.version > 1 ? { by: deps.nameOf(row.updatedBy), at: row.updatedAt } : null,
  });
  const checked = (input: PassUseInput): PassUseInput => {
    const problem = passUseProblem(input, today());
    if (problem) throw new DomainError('validation', problem.message, { field: problem.field });
    return input;
  };

  app.get('/api/pass-uses', async (request): Promise<PassUsesResponse> => {
    const { store, user } = open(request);
    const day = today();
    const month = deps.parse(monthQuery, request.query).month ?? day.slice(0, 7);
    return { month, today: day, uses: store.month(month).map(view), me: deps.personOf(user), purposes: store.purposes(PURPOSES_OFFERED) };
  });

  app.post('/api/pass-uses', async (request, reply) => {
    const { store, user } = open(request);
    const { clientToken, ...input } = deps.parse(createBody, request.body);
    return reply.code(201).send({ use: view(store.create(checked(input), user.id, deps.clock(), clientToken)) } satisfies PassUseResponse);
  });

  app.put('/api/pass-uses/:useId', async (request): Promise<PassUseResponse> => {
    const { store, user } = open(request);
    const { useId } = deps.parse(useParams, request.params);
    const { expectedVersion: version, ...input } = deps.parse(updateBody, request.body);
    return { use: view(settled(store.update(useId, version, checked(input), user.id, deps.clock()))) };
  });

  for (const [action, deleted] of [['delete', true], ['restore', false]] as const) {
    app.post(`/api/pass-uses/:useId/${action}`, async (request): Promise<PassUseResponse> => {
      const { store, user } = open(request);
      const { useId } = deps.parse(useParams, request.params);
      const { expectedVersion: version } = deps.parse(versionBody, request.body);
      return { use: view(settled(store.setDeleted(useId, version, deleted, user.id, deps.clock()))) };
    });
  }
}
