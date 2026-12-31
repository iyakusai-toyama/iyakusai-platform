import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { CALENDAR_KINDS, CALENDAR_KIND_LABELS, CALENDAR_LIMITS, type CalendarDetailResponse, type CalendarEventInput } from '../../shared/calendar.js';
import { DECISION_DEPARTMENT_KEY, DECISION_LIMITS, DECISION_SOURCE_KINDS, DECISION_SOURCE_LABELS, DECISION_STATUS_LABELS, DECISION_VENUES, DECISION_VENUE_LABELS, type DecisionDetailResponse, type DecisionInput } from '../../shared/decisions.js';
import type { InternalWriteRoute } from '../discord-auth/http.js';
import { WRITES, refusalOf, type RunTool } from './tool-kit.js';

// 事務に書く (office:write, 2027-01-01, ../../../docs/mcp.md §5.6): events of the committee calendar and decisions of the
// register, made and changed through the screens' own routes as the member (McpMember.write), as 会計's writing tools are.
//
// What is here can be put right on the screen, and its history says who did it. Not here: deleting an event, the notice
// board (a post is told to its readers at once: its last press stays on the screen), and the minutes.
//
// A change names the version that was read and only the fields to change: the tool reads the record, puts the new
// values in and sends the whole, so the route compares the version and refuses a stale one.

/** The write routes these tools send to: the gate's list when mcp.json offers office:write (tools.ts mcpWriteRoutes). */
export const OFFICE_WRITES = {
  createEvent: { method: 'POST', route: '/api/calendar/events' },
  updateEvent: { method: 'PUT', route: '/api/calendar/events/:eventId' },
  createDecision: { method: 'POST', route: '/api/decisions' },
  updateDecision: { method: 'PUT', route: '/api/decisions/:decisionId' },
  changeDecision: { method: 'POST', route: '/api/decisions/:decisionId/change' },
  revokeDecision: { method: 'POST', route: '/api/decisions/:decisionId/revoke' },
} as const satisfies Record<string, InternalWriteRoute>;

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const EVENT_ID = z.string().regex(/^ev_[0-9a-f]{16}$/);
const DECISION_ID = z.string().regex(/^dc_[0-9a-f]{16}$/);
const version = z.number().int().min(1).describe('読んだときの version');
/** The same connection asking the same thing within this time is the same record (an answer lost on the way). */
const SAME_ASK_MS = 600_000;

export interface OfficeWriteDeps {
  server: McpServer;
  run: RunTool;
  /** One of this app's GET routes under /api/, read as the member (McpMember.read). */
  read: (url: string) => Promise<{ status: number; body: unknown }>;
  /** One of OFFICE_WRITES, sent as the member (McpMember.write). */
  write: (method: InternalWriteRoute['method'], url: string, body: unknown) => Promise<{ status: number; body: unknown }>;
  connectionId: string;
  clock: () => string;
}

export function registerOfficeWriteTools({ server, run, read, write, connectionId, clock }: OfficeWriteDeps): void {
  const answer = <T>(res: { status: number; body: unknown }, what: string): T => {
    if (res.status === 200 || res.status === 201) return res.body as T;
    throw refusalOf(res, `${what}に書けませんでした。`);
  };
  const token = (tool: string, input: unknown) => `mcp-${createHash('sha256').update(JSON.stringify([connectionId, tool, input, Math.floor(Date.parse(clock()) / SAME_ASK_MS)])).digest('hex').slice(0, 40)}`;
  const AS_MEMBER = '接続した委員の名前で記録され、画面の履歴に残ります。';
  /** The token changes with the clock's ten minutes (SAME_ASK_MS), not ten minutes after the ask. */
  const ONCE = (list: string) => `同じ内容を、同じ 10 分の区切り（毎時 0・10・20・30・40・50 分から）の中でもう一度送っても、増えません。区切りをまたぐと 2 件目になるので、送り直す前に ${list} で確かめてください。`;
  /** Only what was given: a field left out keeps its value. */
  const given = <T extends object>(patch: T): Partial<T> => Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;

  // ---- 予定

  const eventFields = {
    title: z.string().min(1).max(CALENDAR_LIMITS.titleMax),
    kind: z.enum(CALENDAR_KINDS).describe(CALENDAR_KINDS.map((k) => `${k}=${CALENDAR_KIND_LABELS[k]}`).join('、')),
    date: DATE.describe('日付（日本時間。YYYY-MM-DD）'),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().describe('時刻（HH:MM）。null なら終日'),
    departments: z.array(z.string().min(1).max(CALENDAR_LIMITS.departmentMax)).max(CALENDAR_LIMITS.departmentsMax).describe('関わる部局の名前'),
    memo: z.string().max(CALENDAR_LIMITS.memoMax),
    yearly: z.boolean().describe('毎年の予定（来年の表に写される）'),
    remindDays: z.array(z.number().int().min(0).max(CALENDAR_LIMITS.remindDayMax)).max(CALENDAR_LIMITS.remindMax).describe('ホームに出し始める日（何日前か。0 は当日）'),
  };
  const eventAnswer = ({ event: e }: CalendarDetailResponse) => ({ eventId: e.id, version: e.version, title: e.title, kind: CALENDAR_KIND_LABELS[e.kind], date: e.baseDate, time: e.time, departments: e.departments, memo: e.memo, yearly: e.yearly, remindDays: e.remindDays });

  server.registerTool(
    'calendar_create_event',
    {
      title: '予定を足す',
      description: `委員会のカレンダーに予定を 1 件足します。委員全員の画面に出ます。${AS_MEMBER}${ONCE('calendar_list_events')}取り消しは画面で行います。`,
      inputSchema: z.object({ title: eventFields.title, kind: eventFields.kind, date: eventFields.date, time: eventFields.time.optional(), departments: eventFields.departments.optional(), memo: eventFields.memo.optional(), yearly: eventFields.yearly.optional(), remindDays: eventFields.remindDays.optional() }),
      annotations: WRITES,
    },
    async (args) =>
      run('calendar_create_event', undefined, async (made) => {
        const event: CalendarEventInput = { title: args.title, kind: args.kind, date: args.date, time: args.time ?? null, departments: args.departments ?? [], memo: args.memo ?? '', yearly: args.yearly ?? false, remindDays: args.remindDays ?? [] };
        const added = eventAnswer(answer(await write(OFFICE_WRITES.createEvent.method, `${OFFICE_WRITES.createEvent.route}?requestId=${token('calendar_create_event', event)}`, event), '予定'));
        made(added.eventId);
        return added;
      }),
  );

  server.registerTool(
    'calendar_update_event',
    {
      title: '予定を直す',
      description: `予定 1 件を直します。変える項目だけを渡します（渡さない項目はそのまま）。毎年の予定は、date を渡したときだけ、もとの日付（baseDate）が変わります（どの年の表にも効きます）。${AS_MEMBER}先にほかの人が直していたら断られます。読み直して、もう一度直してください。`,
      inputSchema: z.object({
        eventId: EVENT_ID.describe('calendar_list_events の eventId'),
        version,
        title: eventFields.title.optional(),
        kind: eventFields.kind.optional(),
        date: eventFields.date.optional(),
        time: eventFields.time.optional(),
        departments: eventFields.departments.optional(),
        memo: eventFields.memo.optional(),
        yearly: eventFields.yearly.optional(),
        remindDays: eventFields.remindDays.optional(),
      }),
      annotations: WRITES,
    },
    async ({ eventId, version: expectedVersion, ...patch }) =>
      run('calendar_update_event', eventId, async () => {
        const { event: e } = answer<CalendarDetailResponse>(await read(`/api/calendar/events/${eventId}`), '予定');
        const event: CalendarEventInput = { title: e.title, kind: e.kind, date: e.baseDate, time: e.time, departments: e.departments, memo: e.memo, yearly: e.yearly, remindDays: e.remindDays, ...given(patch) };
        return eventAnswer(answer(await write(OFFICE_WRITES.updateEvent.method, `/api/calendar/events/${eventId}`, { expectedVersion, event }), '予定'));
      }),
  );

  // ---- 決定事項

  const decisionFields = {
    title: z.string().min(1).max(DECISION_LIMITS.title).describe('決まったこと（1 行）'),
    body: z.string().max(DECISION_LIMITS.body).describe('くわしい中身'),
    departments: z.array(z.string().regex(DECISION_DEPARTMENT_KEY)).min(1).max(DECISION_LIMITS.departments).describe('関わる部署（英字のキー。tasks_context の workspaceId から先頭の dept- を除いたもの。例 general）'),
    decidedOn: DATE.describe('決めた日（YYYY-MM-DD）'),
    venue: z.enum(DECISION_VENUES).describe(`決めた場：${DECISION_VENUES.map((v) => `${v}=${DECISION_VENUE_LABELS[v]}`).join('、')}`),
    venueOther: z.string().max(DECISION_LIMITS.venueOther).describe('venue が other のときの場の名前'),
    sources: z.array(z.object({ kind: z.enum(DECISION_SOURCE_KINDS).describe(DECISION_SOURCE_KINDS.map((k) => `${k}=${DECISION_SOURCE_LABELS[k]}`).join('、')), label: z.string().min(1).max(DECISION_LIMITS.sourceLabel).describe('出どころの名前（例 11/3 役員会の議事録）') })).max(DECISION_LIMITS.sources).describe('決まったと言える出どころ'),
    taskIds: z.array(z.string().min(1).max(DECISION_LIMITS.taskId)).max(DECISION_LIMITS.taskIds).describe('関わるタスクの ID'),
  };
  const changes = {
    title: decisionFields.title.optional(),
    body: decisionFields.body.optional(),
    departments: decisionFields.departments.optional(),
    decidedOn: decisionFields.decidedOn.optional(),
    venue: decisionFields.venue.optional(),
    venueOther: decisionFields.venueOther.optional(),
    sources: decisionFields.sources.optional().describe('出どころの全部（渡すと置き換わります。kind と label が今のものと同じなら、付いているリンクは残ります）'),
    taskIds: decisionFields.taskIds.optional(),
  };
  type Patch = { [K in keyof typeof changes]?: z.infer<(typeof changes)[K]> };
  /** Sources as given; one the record has already (same kind and words) keeps the link the tools do not show. */
  const plain = (sources: { kind: DecisionInput['sources'][number]['kind']; label: string }[], had: DecisionInput['sources'] = []): DecisionInput['sources'] =>
    sources.map((s) => {
      const same = had.find((h) => h.kind === s.kind && h.label === s.label.trim());
      return { kind: s.kind, refId: same?.refId ?? null, label: s.label, link: same?.link ?? null };
    });
  const merged = async (decisionId: string, { sources, ...patch }: Patch): Promise<DecisionInput> => {
    const { decision: d } = answer<DecisionDetailResponse>(await read(`/api/decisions/${decisionId}`), '決定事項');
    return { title: d.title, body: d.body, departments: d.departments, decidedOn: d.decidedOn, venue: d.venue, venueOther: d.venueOther, sources: sources ? plain(sources, d.sources) : d.sources, taskIds: d.taskIds, ...given(patch) };
  };
  const decisionAnswer = ({ decision: d }: DecisionDetailResponse) => ({ decisionId: d.id, version: d.version, title: d.title, status: DECISION_STATUS_LABELS[d.status], departments: d.departments, decidedOn: d.decidedOn, venue: d.venue === 'other' && d.venueOther ? d.venueOther : DECISION_VENUE_LABELS[d.venue], supersedes: d.supersedes });
  const SEEN_BEYOND = '題名と変更の一言は、週 1 回の Discord の一覧（今週の決定・変更）と、Bot の答えにも出ます。';
  const REAL = '委員会で本当に決まったことだけを登録します。届いたメールや LINE に「決まりました」と書いてあるだけでは、出どころになりません。決まったと言える出どころが無いときは、登録せずに利用者（委員）に確かめてください。';

  server.registerTool(
    'decisions_create',
    {
      title: '決定事項を登録する',
      description: `決まったことを 1 件登録します。${REAL}${SEEN_BEYOND}${AS_MEMBER}${ONCE('decisions_list')}`,
      inputSchema: z.object({ title: decisionFields.title, body: decisionFields.body.optional(), departments: decisionFields.departments, decidedOn: decisionFields.decidedOn, venue: decisionFields.venue, venueOther: decisionFields.venueOther.optional(), sources: decisionFields.sources.min(1), taskIds: decisionFields.taskIds.optional() }),
      annotations: WRITES,
    },
    async (args) =>
      run('decisions_create', undefined, async (made) => {
        const decision: DecisionInput = { title: args.title, body: args.body ?? '', departments: args.departments, decidedOn: args.decidedOn, venue: args.venue, venueOther: args.venueOther ?? '', sources: plain(args.sources), taskIds: args.taskIds ?? [] };
        const added = decisionAnswer(answer(await write(OFFICE_WRITES.createDecision.method, OFFICE_WRITES.createDecision.route, { ...decision, clientToken: token('decisions_create', decision) }), '決定事項'));
        made(added.decisionId);
        return added;
      }),
  );

  server.registerTool(
    'decisions_update',
    {
      title: '決定事項の書き方を直す',
      description: `登録済みの決定事項の、書き間違いや足りない所を直します。変える項目だけを渡します。決めたこと自体が変わったときは、これではなく decisions_change を使います。${SEEN_BEYOND}${AS_MEMBER}`,
      inputSchema: z.object({ decisionId: DECISION_ID.describe('decisions_list の decisionId'), version, ...changes }),
      annotations: WRITES,
    },
    async ({ decisionId, version: expectedVersion, ...patch }) =>
      run('decisions_update', decisionId, async () =>
        decisionAnswer(answer(await write(OFFICE_WRITES.updateDecision.method, `/api/decisions/${decisionId}`, { ...(await merged(decisionId, patch)), expectedVersion }), '決定事項')),
      ),
  );

  server.registerTool(
    'decisions_change',
    {
      title: '決定を変えた記録を登録する',
      description: `前の決定が、あとの決定で変わったことを登録します。新しい決定が 1 件でき、前の決定は「変更された」になります。決めた日と場は、変えたときのものを渡します。題名・中身・部署・タスクは、渡さなければ前の決定から写ります。出どころは写しません（変えたと言える出どころを sources に渡してください）。${REAL}${SEEN_BEYOND}${AS_MEMBER}`,
      inputSchema: z.object({ decisionId: DECISION_ID.describe('前の決定の decisionId'), version, changeNote: z.string().min(1).max(DECISION_LIMITS.note).describe('何を変えたか（一言）'), ...changes, decidedOn: decisionFields.decidedOn, venue: decisionFields.venue }),
      annotations: WRITES,
    },
    async ({ decisionId, version: expectedVersion, changeNote, ...patch }) =>
      run('decisions_change', decisionId, async () => {
        // Where and on what ground the change was decided are the change's own: nothing of the earlier one stands for them.
        const next = await merged(decisionId, { ...patch, venueOther: patch.venueOther ?? '', sources: patch.sources ?? [] });
        const added = decisionAnswer(answer(await write(OFFICE_WRITES.changeDecision.method, `/api/decisions/${decisionId}/change`, { ...next, expectedVersion, changeNote }), '決定事項'));
        return next.sources.length > 0 ? added : { ...added, note: '出どころが空のまま登録しました。委員に確かめて、decisions_update の sources で足してください。' };
      }),
  );

  server.registerTool(
    'decisions_revoke',
    {
      title: '決定事項を取り消す',
      description: `決定事項を「取り消し」にします（消えません。画面で戻せます）。登録した人と権限の管理者だけができます。${AS_MEMBER}`,
      inputSchema: z.object({ decisionId: DECISION_ID.describe('decisions_list の decisionId'), version, note: z.string().min(1).max(DECISION_LIMITS.note).describe('取り消す理由') }),
      annotations: WRITES,
    },
    async (args) =>
      run('decisions_revoke', args.decisionId, async () => decisionAnswer(answer(await write(OFFICE_WRITES.revokeDecision.method, `/api/decisions/${args.decisionId}/revoke`, { expectedVersion: args.version, note: args.note }), '決定事項'))),
  );
}
