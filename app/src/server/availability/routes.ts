import { randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  audienceIncludes,
  AVAILABILITY_LIMITS,
  AVAILABILITY_PUSH_PATH,
  availabilityDays,
  AvailabilityValidationError,
  busyMinutesByDay,
  jstMidnight,
  normalizeCalendarId,
  showsBusy,
  validateAudience,
  validateDetail,
  type AvailabilityAudience,
  type AvailabilityChallengeView,
  type AvailabilityConnectionView,
  type AvailabilityListResponse,
  type AvailabilityMeResponse,
  type AvailabilityPerson,
  type AvailabilityPhoneIssued,
  type AvailabilityPushResponse,
} from '../../shared/availability.js';
import { addDays, dateLabel, daysBetween, isDateOnly, jstDate } from '../../shared/calendar.js';
import { compareDepartments } from '../../shared/departments.js';
import { departmentsOfLabel, TEMPORARY_STAFF_DEPARTMENT } from '../../shared/mailbox.js';
import { clientAddress, FailureCounter, newIcalToken, tokenHash } from '../calendar/ical.js';
import { DomainError, type User } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import type { FreeBusySource } from './google.js';
import { parsePhonePush } from './phone.js';
import type { AvailabilityService } from './service.js';
import type { AvailabilityStore, ChallengeRow, ConnectionRow, PhoneRow } from './store.js';

// Free/busy routes (2026-11-20). Every route needs a signed-in committee member (temporary staff and disabled
// accounts are refused). A member connects their own calendar only: the screen gives a time, the member puts an
// event there in Google Calendar, and the server sees that time turn busy (only someone who can write to the
// calendar can do that). Who may see a member's busy periods is the member's choice, checked here on every read;
// the calendar's ID is shown to its owner only. How coarse is the owner's choice too, and it is applied here: a
// member who shares parts of the day (午前・午後・夜) has no times in any answer.
//
// A member may connect an iPhone instead (2026-12-28, off unless configured): the server makes a key, a shortcut on the
// phone sends the busy periods with it (AVAILABILITY_PUSH_PATH, the one route here without a sign-in). The key can do
// that one thing for that one member; the server keeps its hash. Who may see them and how coarse work the same.

export interface AvailabilityRuntime {
  store: AvailabilityStore;
  service: AvailabilityService;
}

/** What the composition gives buildApp: the store and Google (or the demo's stand-in); buildApp makes the service. */
export interface AvailabilityOptions {
  store: AvailabilityStore;
  source: FreeBusySource;
  serviceAccount: string;
  refreshMinutes: number;
  horizonDays: number;
  /** Members may connect an iPhone (default false). */
  iphone?: boolean;
  /** Read Google every refreshMinutes (default true; tests call refreshAll themselves). */
  autoRefresh?: boolean;
  /** Given the service once it is made (tests read Google through it at the moment they choose). */
  onService?: (service: AvailabilityService) => void;
}

export interface AvailabilityRouteDeps {
  requireUser: (request: FastifyRequest) => User;
  /** Temporary staff (the Discord login names them). The request is null when the person is not the one asking. */
  isTemporary: (user: User, request: FastifyRequest | null) => boolean;
  lookupUser: (userId: string) => User | undefined;
  listUsers: () => User[];
  /** The person's ID in the Task service (what a task's assignee holds), or null. */
  taskUserFor: (userId: string) => string | null;
  /** Whether a request came through the committee's own proxy (its X-Forwarded-For then names the client). */
  fromTrustedProxy: (request: FastifyRequest) => boolean;
  clock: () => string;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const rangeQuery = z.strictObject({ from: z.string().max(10), to: z.string().max(10) });
const challengeBody = z.strictObject({ calendarId: z.unknown(), audience: z.unknown(), detail: z.unknown() });
const settingsBody = z.strictObject({ audience: z.unknown(), detail: z.unknown() });

/**
 * The check's event: 25 minutes starting between 03:00 and 05:00 (an hour nobody books), on the first day from two days
 * ahead that has such a free time. Two weeks are looked at in one query: a calendar can be busy for days on end (an
 * all-day event marked busy, a trip), and the check must still find a time.
 */
const SLOT_DAYS_AHEAD = 2;
const SLOT_DAYS_SEARCHED = 14;
const SLOT_MINUTES = 25;

/**
 * The first free check time on the days given: a random start in the first two hours when it is free, else the first
 * free start on a 5-minute step from 03:00 to 05:00. Null when every day is busy in those hours.
 */
export function freeCheckSlot(busy: readonly { start: number; end: number }[], days: readonly string[], randomMinute: () => number): { start: number; end: number } | null {
  for (const day of days) {
    const base = Date.parse(jstMidnight(day)) + 3 * 3600_000;
    for (const minute of [randomMinute(), ...Array.from({ length: 25 }, (_, i) => i * 5)]) {
      const start = base + minute * 60_000;
      const end = start + SLOT_MINUTES * 60_000;
      if (!busy.some((p) => p.start < end && p.end > start)) return { start, end };
    }
  }
  return null;
}
/** A check not finished within this time is dropped (start again). */
const CHALLENGE_TTL_MS = 7 * 86_400_000;

/** The key as the shortcut sends it (32 random bytes, base64url). */
const PUSH_KEY = /^Bearer +([A-Za-z0-9_-]{43})$/i;
/** Room for the most periods a request may hold (a line is about 52 characters). */
const PUSH_BODY_LIMIT = 128 * 1024;

const OFF = { error: 'not_found', message: 'API が見つかりません。' } as const;

/** A per-person limit on the requests that ask Google (a mistake loop must not spend the account's quota). */
class Budget {
  private readonly uses = new Map<string, number[]>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}
  take(key: string, now: number): boolean {
    const recent = (this.uses.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) {
      this.uses.set(key, recent);
      return false;
    }
    recent.push(now);
    this.uses.set(key, recent);
    return true;
  }
}

function checkedInput<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof AvailabilityValidationError) throw new DomainError('validation', err.message, { field: err.field });
    throw err;
  }
}

const hhmm = (iso: string) => new Date(Date.parse(iso) + 9 * 3600_000).toISOString().slice(11, 16);

export function registerAvailabilityRoutes(app: FastifyInstance, runtime: AvailabilityRuntime | null, deps: AvailabilityRouteDeps): void {
  const challenges = new Budget(10, 3600_000);
  const verifies = new Budget(30, 3600_000);

  function member(request: FastifyRequest): User {
    const user = deps.requireUser(request);
    if (user.disabled || deps.isTemporary(user, request)) throw new DomainError('forbidden', '空き具合は委員だけが使えます。');
    return user;
  }

  /** The current committee members (whose calendars may be read and who may be chosen as viewers). */
  const members = (): User[] => deps.listUsers().filter((u) => !u.disabled && !deps.isTemporary(u, null));

  const departmentChoices = (): string[] => {
    const names = new Set<string>();
    for (const u of members()) for (const d of departmentsOfLabel(u.roleLabel)) names.add(d);
    names.delete(TEMPORARY_STAFF_DEPARTMENT);
    return [...names].sort(compareDepartments);
  };

  /** The audience as chosen, kept to departments and people that exist (the owner is never listed). */
  const sanitized = (audience: AvailabilityAudience, ownerId: string): AvailabilityAudience => {
    const departments = new Set(departmentChoices());
    const people = new Set(members().map((u) => u.id));
    return { everyone: audience.everyone, departments: audience.departments.filter((d) => departments.has(d)), people: audience.people.filter((p) => p !== ownerId && people.has(p)) };
  };

  if (!runtime) {
    app.get('/api/availability/me', async (request): Promise<AvailabilityMeResponse> => {
      member(request);
      return { enabled: false, serviceAccount: null, iphone: false, connection: null, challenge: null, choices: { departments: [], people: [] }, horizonDays: 0, refreshMinutes: 0 };
    });
    app.get('/api/availability', async (request): Promise<AvailabilityListResponse> => {
      member(request);
      const today = jstDate(new Date(deps.clock()));
      return { enabled: false, from: today, to: today, coveredTo: today, people: [] };
    });
    const off = async (request: FastifyRequest) => {
      member(request);
      throw new HttpError(404, OFF);
    };
    app.all('/api/availability/me/*', off);
    app.put('/api/availability/me', off);
    app.delete('/api/availability/me', off);
    return;
  }
  const { store, service } = runtime;

  const connectionView = (c: ConnectionRow): AvailabilityConnectionView => {
    const b = service.busyOf(c.userId);
    return { source: 'google', calendarId: c.calendarId, audience: c.audience, detail: c.detail, connectedAt: c.connectedAt, updatedAt: c.updatedAt, state: b.state, fetchedAt: b.fetchedAt, iphone: null };
  };
  const phoneView = (p: PhoneRow): AvailabilityConnectionView => {
    const b = service.busyOf(p.userId);
    // What lies ahead, as the member can count it on the phone (the days before are kept too).
    const now = Date.parse(deps.clock());
    return {
      source: 'iphone',
      calendarId: null,
      audience: p.audience,
      detail: p.detail,
      connectedAt: p.connectedAt,
      updatedAt: p.updatedAt,
      state: b.state,
      fetchedAt: b.fetchedAt,
      iphone: { keyIssuedAt: p.keyIssuedAt, periods: b.busy.filter((x) => x.end > now).length, coveredTo: b.to },
    };
  };
  /** The member's iPhone; none while the feature is off. */
  const phoneOf = (userId: string): PhoneRow | null => (service.iphone ? store.phone(userId) : null);
  const challengeView = (ch: ChallengeRow): AvailabilityChallengeView => ({
    calendarId: ch.calendarId,
    date: jstDate(new Date(ch.slotStart)),
    start: hhmm(ch.slotStart),
    end: hhmm(ch.slotEnd),
    createdAt: ch.createdAt,
  });
  /** The member's pending check, dropped when it is too old. */
  const liveChallenge = (userId: string): ChallengeRow | null => {
    const ch = store.challenge(userId);
    if (ch && Date.parse(deps.clock()) - Date.parse(ch.createdAt) > CHALLENGE_TTL_MS) {
      store.removeChallenge(userId);
      return null;
    }
    return ch;
  };

  const me = (user: User): AvailabilityMeResponse => {
    const c = store.connection(user.id);
    const p = c ? null : phoneOf(user.id);
    const ch = liveChallenge(user.id);
    return {
      enabled: true,
      serviceAccount: service.serviceAccount,
      iphone: service.iphone,
      connection: c ? connectionView(c) : p ? phoneView(p) : null,
      challenge: ch ? challengeView(ch) : null,
      choices: {
        departments: departmentChoices(),
        people: members()
          .filter((u) => u.id !== user.id)
          .map((u) => ({ id: u.id, displayName: u.displayName }))
          .sort((a, b) => a.displayName.localeCompare(b.displayName, 'ja')),
      },
      horizonDays: service.options.horizonDays,
      refreshMinutes: service.options.refreshMinutes,
    };
  };

  app.get('/api/availability/me', async (request): Promise<AvailabilityMeResponse> => me(member(request)));

  // Step 1: the calendar's ID and the choices. The server checks the calendar is shared with the account, then
  // gives a free time to put an event at. Nothing is connected yet.
  app.post('/api/availability/me/challenge', async (request): Promise<AvailabilityMeResponse> => {
    const user = member(request);
    const body = deps.parse(challengeBody, request.body);
    const calendarId = checkedInput(() => normalizeCalendarId(body.calendarId));
    const audience = sanitized(checkedInput(() => validateAudience(body.audience)), user.id);
    const detail = checkedInput(() => validateDetail(body.detail));
    if (phoneOf(user.id)) throw new DomainError('conflict', 'iPhone のカレンダーをつないでいます。Google カレンダーに替えるときは、先に共有を停止してください。');
    const owner = store.ownerOfCalendar(calendarId);
    if (owner !== null && owner !== user.id) throw new DomainError('conflict', 'このカレンダーは、ほかの委員がすでにつないでいます。自分のカレンダーの ID か確認してください。');
    if (!challenges.take(user.id, Date.parse(deps.clock()))) throw new HttpError(429, { error: 'rate_limited', message: '確認の手続きを何度も始めています。1 時間ほど待ってから、もう一度始めてください。' });
    const first = addDays(jstDate(new Date(deps.clock())), SLOT_DAYS_AHEAD);
    const days = Array.from({ length: SLOT_DAYS_SEARCHED }, (_, i) => addDays(first, i));
    const answer = await service.busyBetween(calendarId, jstMidnight(first), jstMidnight(addDays(first, SLOT_DAYS_SEARCHED)));
    if (answer.kind === 'not_shared') {
      throw new DomainError('validation', `このカレンダーは、まだ委員会のアカウント（${service.serviceAccount}）に共有されていません。Google カレンダーの「設定と共有」→「特定のユーザーまたはグループと共有する」で、このアドレスを「予定の表示（時間枠のみ、詳細は非表示）」で追加してから、もう一度押してください。`, { field: 'calendarId' });
    }
    if (answer.kind === 'error') throw new HttpError(503, { error: 'google_unavailable', message: 'Google カレンダーを読めませんでした。少し待ってから、もう一度押してください。' });
    const slot = freeCheckSlot(answer.busy, days, () => randomInt(0, 120));
    if (!slot) {
      throw new HttpError(503, {
        error: 'no_free_slot',
        message: '2 日後から 2 週間、早朝（3〜5 時台）がすべて「予定あり」になっていて、確認に使える時間がありません。何日も続く予定や終日の予定が「予定あり」になっていないか、Google カレンダーで確認してください。',
      });
    }
    store.putChallenge({ userId: user.id, calendarId, slotStart: new Date(slot.start).toISOString(), slotEnd: new Date(slot.end).toISOString(), audience, detail, createdAt: deps.clock() });
    return me(user);
  });

  // Step 2: the member has put the event. The time is busy now → the calendar is connected with the choices of step 1.
  app.post('/api/availability/me/verify', async (request): Promise<AvailabilityMeResponse> => {
    const user = member(request);
    const ch = liveChallenge(user.id);
    if (!ch) throw new DomainError('not_found', '確認の手続きがありません。最初からやり直してください。');
    if (!verifies.take(user.id, Date.parse(deps.clock()))) throw new HttpError(429, { error: 'rate_limited', message: '何度も確認しています。少し待ってから、もう一度押してください。' });
    const check = await service.checkSlot(ch.calendarId, ch.slotStart, ch.slotEnd);
    if (check.kind === 'not_shared') throw new DomainError('validation', `このカレンダーが委員会のアカウント（${service.serviceAccount}）に共有されていません。共有を確認してください。`);
    if (check.kind === 'error') throw new HttpError(503, { error: 'google_unavailable', message: 'Google カレンダーを読めませんでした。少し待ってから、もう一度押してください。' });
    if (!check.covered) {
      throw new DomainError('validation', `まだ ${challengeView(ch).date} ${challengeView(ch).start}〜${challengeView(ch).end} に予定が見つかりません。その時間に予定を入れて（「予定あり」のまま）、1 分ほど待ってからもう一度押してください。`);
    }
    const result = store.connect({ ...ch, audience: sanitized(ch.audience, user.id) }, deps.clock());
    if (result === 'taken') throw new DomainError('conflict', 'このカレンダーは、ほかの委員がすでにつないでいます。');
    await service.refreshOne(user.id);
    return me(user);
  });

  app.delete('/api/availability/me/challenge', async (request): Promise<AvailabilityMeResponse> => {
    const user = member(request);
    store.removeChallenge(user.id);
    return me(user);
  });

  app.put('/api/availability/me', async (request): Promise<AvailabilityMeResponse> => {
    const user = member(request);
    const body = deps.parse(settingsBody, request.body);
    const audience = sanitized(checkedInput(() => validateAudience(body.audience)), user.id);
    const detail = checkedInput(() => validateDetail(body.detail));
    const now = deps.clock();
    const done = store.connection(user.id) ? store.updateSettings(user.id, audience, detail, now) !== null : phoneOf(user.id) !== null && store.updatePhoneSettings(user.id, audience, detail, now);
    if (!done) throw new DomainError('not_found', 'つないでいるカレンダーがありません。');
    return me(user);
  });

  // An iPhone: the choices, then a key for its shortcut. No check like Google's is needed: the key is made for the
  // signed-in member and only ever speaks for them.
  app.post('/api/availability/me/iphone', async (request, reply): Promise<AvailabilityPhoneIssued> => {
    const user = member(request);
    if (!service.iphone) throw new HttpError(404, OFF);
    const body = deps.parse(settingsBody, request.body);
    const audience = sanitized(checkedInput(() => validateAudience(body.audience)), user.id);
    const detail = checkedInput(() => validateDetail(body.detail));
    if (store.connection(user.id)) throw new DomainError('conflict', 'Google カレンダーをつないでいます。iPhone に替えるときは、先に共有を停止してください。');
    if (store.phone(user.id)) throw new DomainError('conflict', 'iPhone はすでにつないでいます。画面を再読み込みしてください。');
    const key = newIcalToken();
    store.connectPhone(user.id, tokenHash(key), audience, detail, deps.clock());
    reply.header('Cache-Control', 'no-store');
    return { key, me: me(user) };
  });

  app.post('/api/availability/me/iphone/key', async (request, reply): Promise<AvailabilityPhoneIssued> => {
    const user = member(request);
    if (!service.iphone) throw new HttpError(404, OFF);
    const key = newIcalToken();
    if (!store.replacePhoneKey(user.id, tokenHash(key), deps.clock())) throw new DomainError('not_found', 'つないでいる iPhone がありません。');
    reply.header('Cache-Control', 'no-store');
    return { key, me: me(user) };
  });

  // What the shortcut sends. Wrong keys are counted per address and in all (a key in use never is, so guessing cannot
  // stop it); the member is checked every time: someone who has left the committee is refused like a wrong key.
  const perAddress = new FailureCounter(20, 10 * 60_000);
  const everyone = new FailureCounter(300, 10 * 60_000);
  const pushes = new Budget(30, 3600_000);
  app.post(AVAILABILITY_PUSH_PATH, { bodyLimit: PUSH_BODY_LIMIT }, async (request, reply: FastifyReply): Promise<AvailabilityPushResponse | FastifyReply> => {
    if (!service.iphone) throw new HttpError(404, OFF);
    const now = Date.parse(deps.clock());
    const key = PUSH_KEY.exec(request.headers.authorization ?? '')?.[1];
    const userId = key ? store.phoneOfKey(tokenHash(key)) : null;
    if (userId === null || !members().some((u) => u.id === userId)) {
      if (!perAddress.allow(clientAddress(request, deps.fromTrustedProxy(request)), now) || !everyone.allow('*', now)) {
        return reply.code(429).header('Retry-After', '600').send({ error: 'rate_limited', message: 'しばらく待ってから、もう一度送ってください。' });
      }
      throw new HttpError(401, { error: 'unauthenticated', message: '送信用の鍵が正しくありません。ヘッダの Authorization が「Bearer 」と鍵になっているか確認してください。鍵を作り直したときは、新しい鍵に替えてください。' });
    }
    if (!pushes.take(userId, now)) throw new HttpError(429, { error: 'rate_limited', message: '1 時間に送れる回数を超えました。しばらく待ってから、もう一度送ってください。' });
    const { received, kept } = service.receivePhone(userId, checkedInput(() => parsePhonePush(request.body)));
    return { received, from: kept.from, to: kept.to, message: `予定あり ${received} 件を受け取りました（${dateLabel(kept.to)}まで）。` };
  });

  // Stopping: the connection and what is kept (in memory, or what the iPhone sent) go at once. The member also removes
  // the sharing in Google.
  app.delete('/api/availability/me', async (request): Promise<AvailabilityMeResponse> => {
    const user = member(request);
    store.disconnect(user.id);
    service.forget(user.id);
    return me(user);
  });

  app.get('/api/availability', async (request): Promise<AvailabilityListResponse> => {
    const viewer = member(request);
    const q = deps.parse(rangeQuery, request.query);
    if (!isDateOnly(q.from) || !isDateOnly(q.to) || q.from > q.to) throw new DomainError('validation', '期間の日付は 2026-04-01 のように入力してください。');
    if (daysBetween(q.from, q.to) > AVAILABILITY_LIMITS.rangeDaysMax) throw new DomainError('validation', `一度に見られる期間は ${AVAILABILITY_LIMITS.rangeDaysMax} 日までです。`);
    const window = service.window();
    const viewerDepartments = departmentsOfLabel(viewer.roleLabel);
    const current = new Map(members().map((u) => [u.id, u]));
    const people: AvailabilityPerson[] = [];
    const google = store.connections().map((c) => ({ ...c, source: 'google' as const }));
    const connected = new Set(google.map((c) => c.userId));
    const phones = service.iphone ? store.phones().filter((p) => !connected.has(p.userId)).map((p) => ({ ...p, source: 'iphone' as const })) : [];
    for (const c of [...google, ...phones]) {
      const owner = current.get(c.userId);
      if (!owner || !audienceIncludes(c.audience, owner.id, { id: viewer.id, departments: viewerDepartments })) continue;
      const b = service.busyOf(owner.id);
      // Only the asked days that were read: days before the window (BACK_DAYS before today) and after the horizon are not known.
      const from = q.from > b.from ? q.from : b.from;
      const to = q.to < b.to ? q.to : b.to;
      const days = showsBusy(b.state) && from <= to ? availabilityDays(busyMinutesByDay(b.busy, from, to), c.detail) : [];
      people.push({ userId: owner.id, taskUserId: deps.taskUserFor(owner.id), displayName: owner.displayName, self: owner.id === viewer.id, detail: c.detail, source: c.source, state: b.state, fetchedAt: b.fetchedAt, coveredFrom: b.from, coveredTo: b.to, days });
    }
    people.sort((a, b) => Number(b.self) - Number(a.self) || a.displayName.localeCompare(b.displayName, 'ja'));
    return { enabled: true, from: q.from, to: q.to, coveredFrom: window.from, coveredTo: window.to, people };
  });
}
