// Operator-issued local accounts for item work on the festival days. These IDs are explicitly
// not Discord identities: the account key is `staff:<student number>` in a reserved number range,
// eight digits each end (both ends included), chosen so that no real student number falls in it.
// The range (2026-12-11, ../../../docs/auth-settings.md): the one a master administrator saved on the settings screen
// (登録と臨時スタッフ, auth-settings.ts) once there is one, else SMM_TEMPORARY_STAFF_RANGE="first-last" (the first
// value). Neither: no number is a staff number. SMM_TEMPORARY_STAFF_DISABLED=1 still stops every staff sign-in.

const RANGE = /^(\d{8})-(\d{8})$/;
let parsed: { source: string; range: readonly [number, number] | null } | null = null;
/** The range saved on the settings screen (null: saved as none); undefined while the environment's applies. */
let saved: { range: readonly [number, number] | null } | undefined;

/** `first-last` as numbers, or null when it is not a range (eight digits each, first not above last). */
export function parseStaffRange(text: string): readonly [number, number] | null {
  const m = RANGE.exec(text.trim());
  return m && Number(m[1]) <= Number(m[2]) ? ([Number(m[1]), Number(m[2])] as const) : null;
}

export const formatStaffNumber = (n: number): string => String(n).padStart(8, '0');

/** The range of SMM_TEMPORARY_STAFF_RANGE (the first value), read again whenever the variable changes. */
export function environmentStaffRange(): readonly [number, number] | null {
  const source = process.env.SMM_TEMPORARY_STAFF_RANGE ?? '';
  if (parsed?.source !== source) parsed = { source, range: parseStaffRange(source) };
  return parsed.range;
}

/**
 * Puts the range saved on the settings screen in force (null: none), or with `undefined` goes back to the environment's.
 * Called by the settings (auth-settings.ts) at start, before the account file is read, and at each save.
 */
export function setSavedStaffRange(range: readonly [number, number] | null | undefined): void {
  saved = range === undefined ? undefined : { range };
}

/** The range in force and where it comes from. */
export function staffRangeInForce(): { range: readonly [number, number] | null; source: 'saved' | 'environment' } {
  return saved ? { range: saved.range, source: 'saved' } : { range: environmentStaffRange(), source: 'environment' };
}

function staffRange(): readonly [number, number] | null {
  return saved ? saved.range : environmentStaffRange();
}

/** Temporary staff sign-ins are stopped by the operator (SMM_TEMPORARY_STAFF_DISABLED=1), whatever the range. */
export const temporaryStaffDisabled = (): boolean => process.env.SMM_TEMPORARY_STAFF_DISABLED === '1';

/** A student number in the reserved temporary staff range. */
export function isStaffStudentId(value: string): boolean {
  const range = staffRange();
  if (!range || !/^\d{8}$/.test(value)) return false;
  const n = Number(value);
  return n >= range[0] && n <= range[1];
}

export const isTemporaryStaffId = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('staff:') && isStaffStudentId(value.slice(6));

export const isTemporaryStaffLoginId = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('iy-') && isStaffStudentId(value.slice(3));

/** The stored shape a temporary staff account must have exactly; anything else is not one. */
export function isTemporaryStaffAccount(a: unknown): boolean {
  if (!a || typeof a !== 'object') return false;
  const r = a as Record<string, unknown>;
  return (
    r.accountType === 'temporary_staff' &&
    isTemporaryStaffId(r.discordUserId) &&
    r.studentId === r.discordUserId.slice(6) &&
    r.initialLoginId === 'iy-' + String(r.studentId) &&
    r.guildId === null &&
    r.joinEpochMs === null &&
    r.taskUserId === null &&
    Array.isArray(r.existingRoleIds) &&
    r.existingRoleIds.length === 0 &&
    r.pending === null &&
    r.memberVerifiedAt === null &&
    r.status !== 'pending'
  );
}

export const temporaryStaffName = (studentId: string | null | undefined): string => '臨時スタッフ ' + String(studentId);

const STAFF_GET = new Set([
  '/api/session',
  '/api/rental/me',
  '/api/rental/borrowers',
  '/api/rental/summary',
  '/api/rental/overview',
  '/api/rental/items/:code',
  '/api/rental/items/:code/inspection',
  '/api/rental/operations/:id',
  '/api/rental/operations/:id/photos/:index',
  '/api/rental/issuance/:code',
  '/api/rental/items/:code/metadata',
  '/api/rental/items/:code/corrections',
  // Counted supplies, attachments and the 団体 collection board (rental/supplies/): reading is rental.loan work.
  '/api/rental/supplies',
  '/api/rental/supplies/movements',
  '/api/rental/supplies/board',
  '/api/rental/supplies/collection',
  '/api/rental/supplies/shortages',
  '/api/rental/supplies/attachments',
  // The festival-day notices marked for temporary staff (dayof/routes.ts answers only those, without names).
  '/api/dayof/notices',
]);

const STAFF_POST = new Set([
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/reauth',
  '/api/auth/password',
  '/api/rental/borrowers',
  '/api/rental/operations',
  '/api/rental/items/:code/corrections',
  // Supplies: lend, take back, use up and check attachments (rental.loan); the definitions (items, stock,
  // attachments) stay closed. A reversal is open like the corrections above; the store still refuses to
  // reverse a stock correction without rental.issue, which temporary staff never hold.
  '/api/rental/supplies/lend',
  '/api/rental/supplies/return',
  '/api/rental/supplies/consume',
  '/api/rental/supplies/attachment-checks',
  '/api/rental/supplies/movements/:id/reverse',
]);

/** API routes a temporary staff account may call; everything else answers 403 (http.ts). */
export function staffRouteAllowed(method: string, route: string | undefined): boolean {
  if (method === 'GET' || method === 'HEAD') return STAFF_GET.has(route ?? '');
  // Item details and corrections of registrations: open to temporary staff too.
  if (method === 'PATCH') return route === '/api/rental/items/:code/metadata';
  return method === 'POST' && STAFF_POST.has(route ?? '');
}
