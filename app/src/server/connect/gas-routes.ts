import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LINE_LIMITS } from '../../shared/line.js';
import { MAIL_BODY_MAX, MAIL_SUBJECT_MAX, splitRecipients } from '../../shared/mailbox.js';
import { GAS_CONNECTION_ID, GAS_REQUEST_ID, type GasIntegrations } from './gas.js';
import type { ConnectRouteDeps } from './routes.js';

// Two doors (2027-01-01, ../../../docs/connect.md). The program's: a key in the Authorization header, no session, from
// another server. The members': the settings and what waits for them, behind the same gate as the mail screens.

export const GAS_SEND_PATHS = { mail: '/v1/connect/mail', line: '/v1/connect/line' } as const;

/** A long text (its characters may take six bytes each), or thousands of the waiting ones chosen at once. */
const BYTES = { bodyLimit: 2 * 1024 * 1024 };
/** What a stop left on the way is looked for this often. */
const RETRY_MS = 30_000;

// The one who wrote the script reads these messages in its log.
const filled = (label: string, max: number) =>
  z
    .string(`${label}を文字列で指定してください。`)
    .max(max, `${label}は ${max.toLocaleString('ja-JP')} 文字以内にしてください。`)
    .refine((v) => v.trim() !== '', `${label}が空です。`);

const kind = z.enum(['mail', 'line']);
const mode = z.enum(['automatic', 'confirm']);
const connectionId = z.strictObject({ id: z.string().regex(GAS_CONNECTION_ID) });
const requestId = z.string().regex(GAS_REQUEST_ID);
const version = z.number().int().positive();

const mail = { subject: filled('件名', MAIL_SUBJECT_MAX), body: filled('本文', MAIL_BODY_MAX) };
const text = filled('本文', LINE_LIMITS.replyMaxLength);
const asked = { requestId: filled('requestId', 200) };
const askedMail = z.strictObject({
  ...asked,
  to: z
    .union([z.string(), z.array(z.string())], '宛先（to）を、文字列か文字列の配列で指定してください。')
    .transform((to) => (typeof to === 'string' ? [to] : to).flatMap(splitRecipients))
    .refine((to) => to.length > 0, '宛先（to）が空です。'),
  ...mail,
});
const askedLine = z.strictObject({ ...asked, name: filled('相手の名前（name）', 400), body: text });

const newConnection = z.strictObject({ name: z.string().trim().min(1).max(120), kind, accountId: z.string().min(1).max(40), mode });
const connectionStep = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('mode'), mode }),
  z.strictObject({ action: z.enum(['rotate', 'delete', 'takeover']) }),
]);
const corrected = z.strictObject({
  version,
  message: z.union([z.strictObject({ to: z.array(z.string().max(400)), ...mail }), z.strictObject({ conversationId: z.string().regex(/^lc_[0-9a-f]{16}$/), body: text })]),
});
const chosen = z.strictObject({ action: z.enum(['send', 'discard', 'seen']), items: z.array(z.strictObject({ id: requestId, version })) });

export function registerGasRoutes(app: FastifyInstance, gas: GasIntegrations, { reader, parse }: Pick<ConnectRouteDeps, 'reader' | 'parse'>): void {
  app.post(GAS_SEND_PATHS.mail, BYTES, async (request, reply) => {
    const connection = gas.authorize('mail', request.headers.authorization);
    const { requestId: id, ...message } = parse(askedMail, request.body);
    return reply.code(202).send(await gas.submit(connection, id, message));
  });
  app.post(GAS_SEND_PATHS.line, BYTES, async (request, reply) => {
    const connection = gas.authorize('line', request.headers.authorization);
    const { requestId: id, ...message } = parse(askedLine, request.body);
    return reply.code(202).send(await gas.submit(connection, id, message));
  });

  // Whether the key works (checkConnection of the script).
  app.get(GAS_SEND_PATHS.mail, async (request) => gas.check('mail', request.headers.authorization));
  app.get(GAS_SEND_PATHS.line, async (request) => gas.check('line', request.headers.authorization));

  app.get('/api/connect/integrations', async (request) => gas.settings(reader(request, false)));
  app.post('/api/connect/integrations', async (request, reply) => {
    const user = reader(request, true);
    // The answer has the new key: no cache keeps it.
    return reply.header('Cache-Control', 'no-store').code(201).send(gas.create(user, parse(newConnection, request.body)));
  });
  app.post('/api/connect/integrations/:id', async (request, reply) => {
    const user = reader(request, true);
    const { id } = parse(connectionId, request.params);
    const step = parse(connectionStep, request.body);
    reply.header('Cache-Control', 'no-store');
    switch (step.action) {
      case 'mode':
        return gas.setMode(user, id, step.mode);
      case 'rotate':
        return gas.newKey(user, id);
      case 'delete':
        return gas.remove(user, id);
      case 'takeover':
        return gas.takeOver(user, id);
    }
  });

  app.get('/api/connect/waiting', async (request) => gas.queue(reader(request, false), parse(z.strictObject({ kind }), request.query).kind));
  app.post('/api/connect/waiting', BYTES, async (request) => {
    const user = reader(request, true);
    const { action, items } = parse(chosen, request.body);
    return { done: gas.many(user, action, items) };
  });
  app.post('/api/connect/waiting/:id', BYTES, async (request) => {
    const user = reader(request, true);
    const { id } = parse(z.strictObject({ id: requestId }), request.params);
    const step = parse(corrected, request.body);
    return gas.send(user, id, step.version, step.message);
  });

  const every = setInterval(() => gas.retry(), RETRY_MS);
  every.unref();
  app.addHook('onReady', async () => gas.retry());
  app.addHook('preClose', async () => {
    clearInterval(every);
    await gas.close();
  });
}
