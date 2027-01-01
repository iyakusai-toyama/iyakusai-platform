import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { GAS_EVENT_KINDS, GAS_LISTENER_NAME_MAX } from '../../shared/gasEvents.js';
import { GAS_LISTENER_ID, type GasEvents } from './events.js';
import type { ConnectRouteDeps } from './routes.js';

// The settings of what the app tells Google Apps Script of (2027-01-01, events.ts), behind the same gate as the mail
// screens, and the clock that has it look and tell.

const ROUND_MS = 5_000;

const input = {
  name: z.string().trim().min(1, '名前を入力してください。').max(GAS_LISTENER_NAME_MAX, `名前は ${GAS_LISTENER_NAME_MAX} 文字以内にしてください。`),
  url: z.string().max(2000),
  events: z.array(z.enum(GAS_EVENT_KINDS)),
  mailboxId: z.string().min(1).max(40).nullable(),
  detail: z.enum(['headers', 'body']),
};
const listenerId = z.strictObject({ id: z.string().regex(GAS_LISTENER_ID) });
const step = z.discriminatedUnion('action', [z.strictObject({ action: z.literal('update'), ...input }), z.strictObject({ action: z.enum(['rotate', 'delete', 'takeover', 'test', 'resend', 'drop']) })]);

const PATH = '/api/connect/listeners';

export function registerEventRoutes(app: FastifyInstance, events: GasEvents, { reader, parse, roundMs }: Pick<ConnectRouteDeps, 'reader' | 'parse' | 'roundMs'>): void {
  app.get(PATH, async (request) => events.settings(reader(request, false)));
  app.post(PATH, async (request, reply) => {
    const user = reader(request, true);
    // The answer has the new key: no cache keeps it.
    return reply.header('Cache-Control', 'no-store').code(201).send(events.create(user, parse(z.strictObject(input), request.body)));
  });
  app.post(`${PATH}/:id`, async (request, reply) => {
    const user = reader(request, true);
    const { id } = parse(listenerId, request.params);
    const { action, ...body } = parse(step, request.body);
    reply.header('Cache-Control', 'no-store');
    switch (action) {
      case 'update':
        return events.update(user, id, body as Omit<Extract<z.infer<typeof step>, { action: 'update' }>, 'action'>);
      case 'rotate':
        return events.newKey(user, id);
      case 'delete':
        return events.remove(user, id);
      case 'takeover':
        return events.takeOver(user, id);
      case 'test':
        return events.test(user, id);
      case 'resend':
        return events.resend(user, id);
      case 'drop':
        return events.drop(user, id);
    }
  });

  const every = setInterval(() => events.round(), roundMs ?? ROUND_MS);
  every.unref();
  app.addHook('preClose', async () => {
    clearInterval(every);
    await events.close();
  });
}
