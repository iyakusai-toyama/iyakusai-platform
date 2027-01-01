import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { APP_UPDATE_CI_LABELS, APP_UPDATE_PHASE_LABELS, shortCommit, type AppUpdateResponse, type AppUpdateVersion } from '../../shared/app-update.js';
import { orderedUnits, type AssignmentsResponse } from '../../shared/assignments.js';
import { FEATURE_CONFIG_STATE_LABELS } from '../../shared/feature-config.js';
import { FEATURE_SETTINGS_ITEM_LABELS, type FeatureSettingsResponse } from '../../shared/feature-settings.js';
import { HOLDER_STATUS_LABELS, type GrantsResponse, type RolloverMetaResponse, type RolloverRunView } from '../../shared/rollover.js';
import { SITE_STATS_DAYS, siteDeviceLabel, siteSourceLabel, type SiteStatsResponse } from '../../shared/site-stats.js';
import { SYSTEM_LEVEL_LABELS, type SystemStatusResponse } from '../../shared/system.js';
import { matchesUpdateSearch, UPDATE_HOW_LABELS, UPDATE_RESULT_LABELS, UPDATE_TARGET_LABELS, UPDATE_TARGETS, updateSearchWords, type UpdateLogResponse } from '../../shared/update-log.js';
import { WATCH_LEVEL_LABELS, type WatchResponse } from '../../shared/watch.js';
import { READ_ONLY, refusalOf, urlOf, type RunTool } from './tool-kit.js';

// 組織と設定, for an assistant to read (admin:read, 2027-01-01, ../../../docs/mcp.md §5.10): システムの更新, the server's
// state, 期限と見張り, 機能の設定, 部署の割り振り, who holds which permission, 年度の引き継ぎ and the website's figures. Each
// tool reads the screen's own route as the member (§5.1): most are for the administrators, and the routes say so.
//
// Not given: sign-ins, second factors and passwords of members, the Bot's token, パスワード帳, members' own calendars
// (スケジュールの共有: shared with the committee, not with an assistant's service), and the text of the handover file.
// Nothing here writes: an update, a permission and a setting are the screen's.

const PAGE = 50;
const percent = (n: number | null) => (n === null ? null : Math.round(n));

export interface AdminToolDeps {
  server: McpServer;
  run: RunTool;
  /** One of this app's GET routes under /api/, read as the member (McpMember.read). */
  read: (url: string) => Promise<{ status: number; body: unknown }>;
}

export function registerAdminTools({ server, run, read }: AdminToolDeps): void {
  const get = async <T>(what: string, path: string, query: Record<string, string | number | undefined> = {}): Promise<T> => {
    const res = await read(urlOf(path, query));
    if (res.status === 200) return res.body as T;
    // The routes answer 404 to who may not see them, as where the feature is absent: both are said.
    throw refusalOf(res.status === 404 ? { status: 404, body: null } : res, `${what}を読めませんでした（このサーバーで使っていないか、このアカウントでは見られません）。`);
  };

  const version = (v: AppUpdateVersion | null) => (v ? { tag: v.tag || null, commit: shortCommit(v.commit) } : null);

  server.registerTool(
    'system_version',
    {
      title: 'システムの更新の状況',
      description: '今動いている版と、main の新しい版、その間の変更（PR）、更新できるか・できない理由、最後の更新の結果を返します。更新は、マスター管理者が画面でパスワードを入れて行います（この接続の道具はありません）。読めるのはマスター管理者だけです。',
      annotations: READ_ONLY,
    },
    async () =>
      run('system_version', undefined, async () => {
        const r = await get<AppUpdateResponse>('システムの更新', '/api/app-update');
        if (!r.installed) return { installed: false };
        const a = r.available.state === 'ok' ? r.available.value : null;
        const s = r.status.state === 'ok' ? r.status.value : null;
        return {
          installed: true,
          running: version(a?.current ?? null),
          main: a ? { commit: shortCommit(a.main.commit), committedAt: a.main.committedAt, checks: APP_UPDATE_CI_LABELS[a.main.ci] } : null,
          checkedAt: a?.checkedAt ?? null,
          ...(r.available.state === 'unreadable' ? { problem: r.available.reason } : {}),
          stale: r.stale,
          upToDate: a ? a.current.commit !== '' && a.current.commit === a.main.commit : null,
          canUpdateNow: r.canRequest,
          whyNot: r.blocked,
          changes: a?.changes.map((c) => ({ pr: c.pr, title: c.title, commit: shortCommit(c.commit) })) ?? [],
          rentalScreenChanges: a?.rentalChanged ?? null,
          waitingRequest: r.request.state === 'ok' ? { commit: shortCommit(r.request.value.commit), at: r.request.value.requestedAt, by: r.request.value.requestedBy.name } : null,
          last: s ? { result: APP_UPDATE_PHASE_LABELS[s.phase], message: s.message, from: version(s.from), to: version(s.to), by: s.requestedBy.name, startedAt: s.startedAt, finishedAt: s.finishedAt } : null,
        };
      }),
  );

  server.registerTool(
    'system_update_log',
    {
      title: 'システムの更新のログ',
      description: `本番の変更の記録を、新しい順に返します（アプリ・Bot・Web サイト・サーバー）。語句（空白で区切ると、すべてを含むもの）と対象で絞れます。1 ページ ${PAGE} 件です。`,
      inputSchema: z.object({
        query: z.string().max(200).optional(),
        target: z.enum(UPDATE_TARGETS).optional().describe(UPDATE_TARGETS.map((t) => `${t}=${UPDATE_TARGET_LABELS[t]}`).join('、')),
        page: z.number().int().min(1).max(1000).optional(),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('system_update_log', undefined, async () => {
        const r = await get<UpdateLogResponse>('更新のログ', '/api/update-log');
        const words = updateSearchWords(args.query ?? '');
        const found = r.items.filter((i) => (!args.target || i.target === args.target) && matchesUpdateSearch(i, words));
        const page = args.page ?? 1;
        return {
          found: found.length,
          page,
          pages: Math.max(1, Math.ceil(found.length / PAGE)),
          ...(r.record.state === 'unreadable' ? { problem: r.record.reason } : {}),
          items: found.slice((page - 1) * PAGE, page * PAGE).map((i) => ({
            at: i.at,
            precision: { minute: '分まで', approx: 'ごろ', day: '日だけ' }[i.precision],
            target: UPDATE_TARGET_LABELS[i.target],
            title: i.title,
            ...(i.detail ? { detail: i.detail } : {}),
            from: i.from,
            to: i.to,
            prs: i.prs,
            result: UPDATE_RESULT_LABELS[i.result],
            how: UPDATE_HOW_LABELS[i.how],
            by: i.by,
          })),
        };
      }),
  );

  server.registerTool(
    'system_status',
    {
      title: 'サーバーの状態',
      description: 'サーバーの混み具合（CPU・メモリ・ディスク）と、アプリが動いている時間を返します。level は、問題なし・注意・すぐ対応の 3 つです。',
      annotations: READ_ONLY,
    },
    async () =>
      run('system_status', undefined, async () => {
        const s = await get<SystemStatusResponse>('サーバーの状態', '/api/system/status');
        return {
          at: s.sampledAt,
          level: SYSTEM_LEVEL_LABELS[s.level],
          cpu: { percent: percent(s.cpu.percent), cores: s.cpu.cores, level: SYSTEM_LEVEL_LABELS[s.cpu.level] },
          load: s.load ? { one: s.load.one, five: s.load.five, fifteen: s.load.fifteen, level: SYSTEM_LEVEL_LABELS[s.load.level] } : null,
          memory: s.memory ? { usedPercent: percent(s.memory.usedPercent), availableBytes: s.memory.availableBytes, totalBytes: s.memory.totalBytes, level: SYSTEM_LEVEL_LABELS[s.memory.level] } : null,
          disks: s.disks.map((d) => ({ label: d.label, usedPercent: percent(d.usedPercent), freeBytes: d.freeBytes, totalBytes: d.totalBytes, level: SYSTEM_LEVEL_LABELS[d.level] })),
          app: { startedAt: s.app.startedAt, uptimeSeconds: s.app.uptimeSeconds, memoryUsedPercent: percent(s.app.container?.usedPercent ?? null) },
        };
      }),
  );

  server.registerTool(
    'system_watch',
    {
      title: '期限と見張り',
      description: '黙って止まるもの（メールの取り込み・銀行・公式LINE・バックアップ・証明書・Bot の AI など）の見張りと、外の期限（ドメイン・契約など）、任意の機能が動いているかを返します。「分からない」は、確かめられなかったものです（正常ではありません）。読めるのは権限管理者だけです。',
      annotations: READ_ONLY,
    },
    async () =>
      run('system_watch', undefined, async () => {
        const w = await get<WatchResponse>('期限と見張り', '/api/system/watch');
        return {
          at: w.checkedAt,
          checks: w.items.map((i) => ({ what: i.label, level: WATCH_LEVEL_LABELS[i.level], summary: i.summary, checkedAt: i.checkedAt, expires: i.expires, daysLeft: i.daysLeft, hint: i.hint })),
          deadlines: w.deadlines.items.map((d) => ({ name: d.name, date: d.date, daysLeft: d.daysLeft, level: WATCH_LEVEL_LABELS[d.level], note: d.note })),
          ...(w.deadlines.unreadable ? { deadlinesProblem: w.deadlines.unreadable } : {}),
          features: w.features?.items.map((f) => ({ name: f.label, state: FEATURE_CONFIG_STATE_LABELS[f.state], ...(f.reason ? { reason: f.reason } : {}) })) ?? [],
          noticesWaiting: w.notices.pending.map((n) => n.text),
          lastNotice: w.notices.lastSent,
        };
      }),
  );

  server.registerTool(
    'settings_features',
    {
      title: '機能の設定の値',
      description: '画面で変えられる機能の設定の、今の値を返します：公式LINE の月の送信の上限とグループへの送信、議事録の録音を残す日数、権限管理者だけに表示する送信元。変更は画面で行います（settings_prepare_change があれば、用意までできます）。読めるのは権限管理者だけです。',
      annotations: READ_ONLY,
    },
    async () =>
      run('settings_features', undefined, async () => {
        const f = await get<FeatureSettingsResponse>('機能の設定', '/api/feature-settings');
        const by = (s: { updatedAt: string | null; updatedByName: string | null }) => (s.updatedAt ? { changedAt: s.updatedAt, changedBy: s.updatedByName } : {});
        return {
          ...(f.unreadable ? { problem: f.unreadable } : {}),
          line: f.line
            ? {
                monthlyLimit: { value: f.line.monthlyLimit.value, fromFile: f.line.monthlyLimit.file, ...(f.line.monthlyLimit.problem ? { problem: f.line.monthlyLimit.problem } : {}), ...by(f.line.monthlyLimit) },
                groupSending: { allowed: f.line.groups.allowed, ...(f.line.groups.problem ? { problem: f.line.groups.problem } : {}), ...by(f.line.groups) },
              }
            : null,
          minutesAudioDays: f.minutes ? { value: f.minutes.retention.value, max: f.minutes.retention.max, ...(f.minutes.retention.problem ? { problem: f.minutes.retention.problem } : {}), ...by(f.minutes.retention) } : null,
          restrictedSenders: { fromFile: f.restrictedSenders.file, addedOnScreen: f.restrictedSenders.added },
          history: f.history.map((h) => ({ at: h.at, by: h.actorName, what: FEATURE_SETTINGS_ITEM_LABELS[h.item], before: h.before, after: h.after, ...(h.reset ? { reset: true } : {}) })),
        };
      }),
  );

  server.registerTool(
    'org_members',
    {
      title: '部署と役職の割り振り',
      description: '部・局と課、役職、委員ごとの所属と役職を返します。unassigned は、どの部署にも割り振られていない委員です。割り振りは画面で行います（org_prepare_assignment があれば、用意までできます）。読めるのはマスター管理者だけです（部署のメンバーだけなら tasks_list_members）。',
      inputSchema: z.object({ department: z.string().min(1).max(80).optional().describe('この部・局か課の委員だけにする（名前の一部でも可。部・局なら、その課の委員も）') }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('org_members', undefined, async () => {
        const r = await get<AssignmentsResponse>('部署の割り振り', '/api/assignments');
        const unit = new Map(r.units.map((u) => [u.id, u]));
        const post = new Map(r.positions.map((p) => [p.id, p.name]));
        const part = args.department?.normalize('NFKC');
        const named = (id: string) => !!part && !!unit.get(id)?.name.normalize('NFKC').includes(part);
        const wanted = (ids: string[]) => !part || ids.some((id) => named(id) || named(unit.get(id)?.parentId ?? ''));
        const person = (p: AssignmentsResponse['people'][number]) => ({ name: p.name, departments: p.unitIds.map((id) => unit.get(id)?.name ?? id), positions: p.positionIds.map((id) => post.get(id) ?? id), discordDepartments: p.discordDepartments });
        return {
          departments: orderedUnits(r.units).map((u) => ({ name: u.name, under: u.parentId ? (unit.get(u.parentId)?.name ?? null) : null, members: r.people.filter((p) => p.unitIds.includes(u.id)).length, ...(u.retired ? { retired: true } : {}) })),
          positions: [...r.positions].sort((a, b) => a.order - b.order).map((p) => ({ name: p.name, holders: r.people.filter((x) => x.positionIds.includes(p.id)).map((x) => x.name), ...(p.retired ? { retired: true } : {}) })),
          people: r.people.filter((p) => p.unitIds.length > 0 && wanted(p.unitIds)).map(person),
          ...(part ? {} : { unassigned: r.people.filter((p) => p.unitIds.length === 0).map(person) }),
          recentChanges: r.history.slice(0, 20).map((h) => ({ at: h.at, by: h.actorName, text: h.text })),
        };
      }),
  );

  server.registerTool(
    'org_permissions',
    {
      title: '権限の棚卸し',
      description: 'だれ（またはどの部署）が、メールの受信箱・公式LINE・物品貸出などのどの権限を持っているかを返します。attention は、抜けた人や空の部署など、見直した方がよい持ち主です。付ける・外すのは画面で行います（permissions_prepare_change があれば、用意までできます）。読めるのは権限管理者だけです。',
      inputSchema: z.object({ attentionOnly: z.boolean().optional().describe('見直した方がよい持ち主だけにする') }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('org_permissions', undefined, async () => {
        const g = await get<GrantsResponse>('権限', '/api/rollover/grants');
        return {
          counts: g.counts,
          sources: g.sources,
          notes: g.notes,
          holders: g.holders
            .filter((h) => !args.attentionOnly || h.attention)
            .map((h) => ({ name: h.name, kind: h.kind === 'person' ? '委員' : '部署', role: h.roleLabel, status: HOLDER_STATUS_LABELS[h.status], ...(h.detail ? { detail: h.detail } : {}), ...(h.members !== null ? { members: h.members } : {}), ...(h.attention ? { attention: true } : {}), permissions: h.grants.map((x) => ({ part: x.sourceLabel, target: x.target, permission: x.permission })) })),
        };
      }),
  );

  const rolloverRun = (r: RolloverRunView) => ({ sourceYear: r.sourceYear, targetYear: r.targetYear, state: { running: r.stale ? '途中で止まった' : '実行中', done: '済み', undone: '取り消した' }[r.status], summary: r.summary, by: r.actorName, at: r.finishedAt ?? r.startedAt });

  server.registerTool(
    'rollover_status',
    {
      title: '年度の引き継ぎの状況',
      description: '次の年度への引き継ぎ（団体の台帳・毎年の予定・未完了のタスク・権限の棚卸し・引き継ぎの資料）の、手順ごとの状況と記録を返します。year は引き継ぎ元の年度です。実行と取り消しは画面で行います。読めるのは権限管理者だけです。',
      inputSchema: z.object({ year: z.number().int().min(2000).max(2100).optional() }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('rollover_status', undefined, async () => {
        const m = await get<RolloverMetaResponse>('年度の引き継ぎ', '/api/rollover/meta', { year: args.year });
        return { sourceYear: m.sourceYear, targetYear: m.targetYear, years: m.years, steps: m.steps.map((s) => ({ step: s.label, usable: s.available, ...(s.reason ? { whyNot: s.reason } : {}), last: s.last ? rolloverRun(s.last) : null })), runs: m.runs.map((r) => ({ step: m.steps.find((s) => s.step === r.step)?.label ?? r.step, ...rolloverRun(r) })) };
      }),
  );

  server.registerTool(
    'site_stats',
    {
      title: 'Web サイトの閲覧数',
      description: '公開の Web サイトの閲覧数・見た人・訪問の数を、期間（昨日まで）と、その前の同じ長さの期間で返します。日ごと、よく見られたページ、どこから来たか、端末も付きます。だれが見たかは入っていません。',
      inputSchema: z.object({ days: z.literal(SITE_STATS_DAYS).optional().describe('期間の日数（既定 28）') }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('site_stats', undefined, async () => {
        const s = await get<SiteStatsResponse>('閲覧数', '/api/site-stats', { days: args.days });
        return {
          site: s.site,
          from: s.range.from,
          to: s.range.to,
          fetchedAt: s.fetchedAt,
          ...(s.problem ? { problem: s.problem } : {}),
          ...(s.withheld ? { note: '人数が少ない数字は、Google が伏せています。' } : {}),
          totals: s.totals,
          previous: { from: s.range.previousFrom, to: s.range.previousTo, ...s.previous },
          today: s.today,
          daily: s.daily,
          pages: s.pages.map((p) => ({ path: p.path, title: p.title, views: p.views })),
          pageCount: s.pageCount,
          sources: s.sources.map((x) => ({ from: siteSourceLabel(x.key), visits: x.visits })),
          devices: s.devices.map((x) => ({ device: siteDeviceLabel(x.key), visits: x.visits })),
        };
      }),
  );
}
