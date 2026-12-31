import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DAYOF_PRIORITY_LABELS, type DayOfBoardResponse } from '../../shared/dayof.js';
import { DECISION_STATUS_LABELS } from '../../shared/decisions.js';
import type { OverviewItem, RentalStore, RentalSummary } from '../rental/store.js';
import type { SupplyStore } from '../rental/supplies/store.js';
import { READ_ONLY, refusalOf, urlOf, type RunTool } from './tool-kit.js';

// 物品と当日, for an assistant to read (items:read, 2027-01-01, ../../../docs/mcp.md §5.8): the items lent with a card and
// the counted supplies of 物品貸出, and the festival-day board. Each tool reads the screen's own route as the member
// (§5.1): the rental permission, the switch that stops rental and the board's period are the routes' to say.
//
// Not given: the photos of a loan, the cards' printing and numbering, and who holds which permission.

const ITEM_CODE = z.string().regex(/^IY-[A-Z0-9][A-Z0-9-]{2,39}$/);
const SUPPLY_ID = z.string().regex(/^S-[0-9a-f]{32}$/);
const PHASES = ['loaned', 'review', 'planned', 'returned', 'unassigned'] as const satisfies readonly OverviewItem['phase'][];
const PHASE_LABELS: Record<OverviewItem['phase'], string> = { loaned: '貸出中', review: '要確認', planned: '貸出の予定', returned: '返却済み', unassigned: '未割当' };
const CONDITION_LABELS: Record<string, string> = { normal: '異常なし', maintenance: '要清掃・整備', damage: '破損・不足' };
const MOVE_LABELS: Record<string, string> = { stock: '在庫の増減', lend: '貸出', return: '返却', consume: '消費', reverse: '取り消し' };
const condition = (c: string | null) => (c === null ? null : (CONDITION_LABELS[c] ?? c));
const PAGE = 100;

export interface ItemsToolDeps {
  server: McpServer;
  run: RunTool;
  /** One of this app's GET routes under /api/, read as the member (McpMember.read). */
  read: (url: string) => Promise<{ status: number; body: unknown }>;
}

type Board = ReturnType<SupplyStore['board']>;
type Attachments = Board['supplies'][number]['attachments'];

export function registerItemsTools({ server, run, read }: ItemsToolDeps): void {
  const get = async <T>(what: string, path: string, query: Record<string, string | number | undefined> = {}): Promise<T> => {
    const res = await read(urlOf(path, query));
    if (res.status === 200) return res.body as T;
    // 物品貸出's routes write what they say in `error`, where the others have `message`.
    const said = res.body as { message?: unknown; error?: unknown } | null;
    const words = typeof said?.message !== 'string' && path.startsWith('/api/rental') && typeof said?.error === 'string' ? { status: res.status, body: { message: said.error } } : res;
    throw refusalOf(words, `${what}を読めませんでした（このサーバーで使っていないか、読む権限がありません）。`);
  };
  const missing = (list: Attachments) => list.map((a) => ({ name: a.name, expected: a.expected, missing: a.missing, note: a.check_note || a.note, checkedAt: a.checked_at }));

  server.registerTool(
    'items_list',
    {
      title: '貸出物品の一覧',
      description: `カードを付けて貸し出す物品の一覧と、状態ごとの数、団体ごとの貸出中の数を返します。phase：${PHASES.map((p) => `${p}=${PHASE_LABELS[p]}`).join('、')}。q は名前と個体コードの語句、group は団体の名前（一部でも可）。1 ページ ${PAGE} 件です。貸出と返却は画面で行います。`,
      inputSchema: z.object({ phase: z.enum(PHASES).optional(), group: z.string().min(1).max(80).optional(), q: z.string().min(1).max(80).optional(), page: z.number().int().min(1).max(1000).optional() }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('items_list', undefined, async () => {
        const [all, sum] = [await get<ReturnType<RentalStore['overview']>>('物品', '/api/rental/overview'), await get<RentalSummary>('物品', '/api/rental/summary')];
        const has = (text: string, part: string | undefined) => !part || text.normalize('NFKC').toLowerCase().includes(part.normalize('NFKC').toLowerCase());
        const found = all.items.filter((i) => (!args.phase || i.phase === args.phase) && (!args.group || (i.group !== null && has(i.group.name, args.group))) && has(`${i.code} ${i.name}`, args.q));
        const page = args.page ?? 1;
        return {
          summary: { total: sum.total, ready: sum.counts.ready, loaned: sum.counts.loaned, review: sum.counts.review, planned: sum.planned, loanedByGroup: sum.loanedByGroup.map((g) => ({ group: g.borrower, loaned: g.loaned, since: g.since })) },
          found: found.length,
          page,
          pages: Math.max(1, Math.ceil(found.length / PAGE)),
          items: found.slice((page - 1) * PAGE, page * PAGE).map((i) => ({
            code: i.code,
            name: i.name,
            phase: PHASE_LABELS[i.phase],
            group: i.group?.name ?? null,
            scope: i.item_scope,
            owner: i.item_owner,
            lentAt: i.lent_at,
            ...(i.lent_note ? { lentNote: i.lent_note } : {}),
            returnedAt: i.returned_at,
            returnCondition: condition(i.return_condition),
            ...(i.return_note ? { returnNote: i.return_note } : {}),
          })),
        };
      }),
  );

  server.registerTool(
    'items_get',
    {
      title: '貸出物品を 1 つ読む',
      description: '物品 1 つの今の状態、最後の貸出・返却と点検、同じ団体が今借りている物品を返します。写真は返しません。',
      inputSchema: z.object({ code: ITEM_CODE.describe('個体コード（IY- で始まる。items_list の code）') }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('items_get', args.code, async () => {
        const r = await get<ReturnType<RentalStore['inspection']>>('物品', `/api/rental/items/${args.code}/inspection`);
        const item = r.item as Record<string, unknown>;
        const text = (v: unknown) => (typeof v === 'string' ? v : null);
        return {
          code: args.code,
          name: text(item.name),
          status: item.status === 'loaned' || item.status === 'borrowed' ? '貸出中' : item.status === 'review' ? '要確認' : '貸し出せる',
          scope: text(item.item_scope),
          owner: text(item.item_owner),
          latest: r.latest ? { action: r.latest.action === 'borrow' ? '貸出' : r.latest.action === 'return' ? '返却' : r.latest.action === 'check' ? '点検' : r.latest.action, condition: condition(text(r.latest.condition)), note: r.latest.note, at: r.latest.server_at } : null,
          lastCheck: r.last_check ? { condition: condition(text(r.last_check.condition)), note: r.last_check.note, at: r.last_check.server_at, photos: r.last_check.photos.length } : null,
          loan: r.loan ? { now: r.loan.active, group: r.loan.borrower, at: r.loan.server_at, condition: condition(r.loan.condition), note: r.loan.note, photos: r.loan.photos.length } : null,
          group: r.group ? { name: r.group.name, from: { current: '今の貸出先', planned: '貸出の予定', last_loan: '最後の貸出先' }[r.group.source], loanedNow: r.group.inventory.map((i) => ({ name: i.name, quantity: i.quantity, codes: i.codes })) } : null,
        };
      }),
  );

  server.registerTool(
    'supplies_list',
    {
      title: '数で管理する物品と在庫',
      description: '数で管理する物品（貸し出すものと、使い切るもの）の在庫・貸出中・使った数と、団体ごとの貸出中の数、付属品の決まりを返します。low は、決めた数を下回っているものです。',
      annotations: READ_ONLY,
    },
    async () =>
      run('supplies_list', undefined, async () => {
        const r = await get<ReturnType<SupplyStore['snapshot']>>('物品', '/api/rental/supplies');
        return { at: r.generated_at, supplies: r.items.map((i) => ({ supplyId: i.id, name: i.name, unit: i.unit, kind: i.kind === 'lend' ? '貸し出す' : '使い切る', onHand: i.on_hand, lent: i.lent, consumed: i.consumed, low: i.low, outOfStock: i.out_of_stock, lowThreshold: i.low_threshold, note: i.note, lentByGroup: i.lent_by_group, attachments: i.attachments.map((a) => ({ name: a.name, perUnit: a.expected_per_unit })) })) };
      }),
  );

  server.registerTool(
    'supplies_movements',
    {
      title: '数で管理する物品の動き',
      description: '貸出・返却・消費・在庫の増減の記録を、新しい順に返します（だれが登録したかも）。',
      inputSchema: z.object({ supplyId: SUPPLY_ID.optional().describe('supplies_list の supplyId。省くと全部の物品'), limit: z.number().int().min(1).max(200).optional().describe('件数（既定 40）') }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('supplies_movements', args.supplyId, async () => {
        const r = await get<{ movements: { item_name: string; unit: string; kind: string; group: string | null; qty: number; lost: number; delta_on_hand: number; note: string; actor_name: string; server_at: string; reversed: boolean }[] }>('物品の動き', '/api/rental/supplies/movements', { item_id: args.supplyId, limit: args.limit });
        return { movements: r.movements.map((m) => ({ at: m.server_at, name: m.item_name, what: MOVE_LABELS[m.kind] ?? m.kind, group: m.group, quantity: m.qty, unit: m.unit, ...(m.lost ? { lost: m.lost } : {}), onHandChange: m.delta_on_hand, note: m.note, by: m.actor_name, ...(m.reversed ? { reversed: true } : {}) })) };
      }),
  );

  server.registerTool(
    'items_collection',
    {
      title: '団体ごとの回収の状況',
      description: 'group を省くと、物品を借りた団体の一覧（まだ戻っていない数と、回収が済んだか）と、足りない付属品を返します。group に団体の名前を渡すと、その団体がまだ返していない物品を全部返します。',
      inputSchema: z.object({ group: z.string().min(1).max(80).optional().describe('団体の名前（一覧の name のとおり）') }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('items_collection', undefined, async () => {
        if (args.group !== undefined) {
          const b = await get<Board>('団体の貸出', '/api/rental/supplies/board', { group: args.group });
          return {
            group: b.group,
            collected: b.collected,
            items: b.cards.map((c) => ({ code: c.code, name: c.name, ...(c.quantity !== null ? { quantity: c.quantity, unit: c.unit } : {}), lentAt: c.lent_at, attachments: missing(c.attachments) })),
            supplies: b.supplies.map((s) => ({ supplyId: s.item_id, name: s.name, lent: s.lent, unit: s.unit, attachments: missing(s.attachments) })),
          };
        }
        const { groups } = await get<{ groups: ReturnType<SupplyStore['collection']> }>('回収の状況', '/api/rental/supplies/collection');
        const { shortages } = await get<{ shortages: ReturnType<SupplyStore['shortages']> }>('足りない付属品', '/api/rental/supplies/shortages');
        return {
          groups: groups.map((g) => ({ name: g.name, itemsOut: g.cards_out, suppliesOut: g.units_out, collected: g.collected })),
          missingAttachments: shortages.map((s) => ({ of: s.owner_name, group: s.group, at: s.server_at, missing: s.lines.map((l) => ({ name: l.name, missing: l.missing, note: l.note })) })),
        };
      }),
  );

  server.registerTool(
    'dayof_board',
    {
      title: '当日の連絡板',
      description: '開催当日だけ出る連絡板（本部の連絡、その場で決めたこと、その日の予定、まだ戻っていない物品の数）を返します。期間の外では active が false で、期間だけが分かります。書き込みは画面で行います。',
      annotations: READ_ONLY,
    },
    async () =>
      run('dayof_board', undefined, async () => {
        const b = await get<DayOfBoardResponse>('当日の連絡板', '/api/dayof/board');
        return {
          active: b.active,
          today: b.today,
          period: b.period,
          day: b.day,
          rules: b.rules,
          posts: b.posts.map((p) => ({ priority: DAYOF_PRIORITY_LABELS[p.priority], status: p.status === 'open' ? '掲示中' : '対応済み', body: p.body, place: p.place, departments: p.departments, by: p.authorName, at: p.createdAt, edited: p.edited, resolvedAt: p.resolvedAt, resolvedBy: p.resolvedByName })),
          decisions: b.decisions?.map((d) => ({ decisionId: d.id, title: d.title, status: DECISION_STATUS_LABELS[d.status], departments: d.departments, body: d.body, at: d.createdAt })) ?? null,
          events: b.events?.map((e) => ({ eventId: e.id, title: e.title, time: e.time, kind: e.kindLabel, departments: e.departments })) ?? null,
          stillOut: b.supplies ? { items: b.supplies.cardsOut, supplies: b.supplies.unitsOut, groups: b.supplies.groupsOpen } : null,
        };
      }),
  );
}
