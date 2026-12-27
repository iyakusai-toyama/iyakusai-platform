import { addDays, jstDate } from '../../shared/calendar.js';
import type { PassUseInput } from '../../shared/pass-uses.js';
import type { PassUseStore } from './store.js';

// Synthetic reports for the demo (SMM_AUTH_MODE=demo): every name, number and reason is made up.

const MEMBERS = [
  { number: '10000001', name: '合成 一郎', group: '' },
  { number: '100A0003', name: '合成 花子', group: '' },
  { number: '10000007', name: '合成 次郎', group: '' },
];
const VENDOR = { number: '', name: '合成 太郎', group: '見本音響' };

/** Days before today, and what was done. This month and the one before have some, whatever day the demo starts. */
const USES: Array<[daysAgo: number, use: Omit<PassUseInput, 'date'>]> = [
  [0, { start: '09:00', end: '12:30', ...MEMBERS[0]!, purpose: '備品の搬入', count: 1 }],
  [2, { start: '13:00', end: '17:00', ...MEMBERS[1]!, purpose: '定例ミーティング', count: 1 }],
  [2, { start: '13:00', end: '17:00', ...MEMBERS[2]!, purpose: '定例ミーティング', count: 1 }],
  [9, { start: '13:00', end: '17:00', ...MEMBERS[1]!, purpose: '定例ミーティング', count: 1 }],
  [12, { start: '10:00', end: '15:00', ...VENDOR, purpose: '音響の下見', count: 2 }],
  [33, { start: '13:00', end: '17:00', ...MEMBERS[0]!, purpose: '定例ミーティング', count: 1 }],
  [36, { start: '18:00', end: '20:30', ...MEMBERS[2]!, purpose: '看板の運搬', count: 1 }],
];

/** Fills an empty file with a few reports, written by the demo's people in turn. */
export function seedPassUsesDemo(store: PassUseStore, userIds: string[], at: string): void {
  if (!store.isEmpty() || userIds.length === 0) return;
  const today = jstDate(new Date(at));
  for (const [i, [daysAgo, use]] of USES.entries()) store.create({ ...use, date: addDays(today, -daysAgo) }, userIds[i % userIds.length]!, at, `demo-pass-uses-${String(i).padStart(4, '0')}`);
}
