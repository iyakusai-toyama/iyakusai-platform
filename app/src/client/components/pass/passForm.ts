import type { PassUse, PassUseInput } from '../../../shared/pass-uses.js';
import type { PrintFormMember } from '../../../shared/print-forms.js';
import { memberOf, weekdayOf, withMember } from '../print/fillRows.js';

/**
 * What is typed in a 使用報告 (PassUseForm.tsx), without the screen. The user is a member chosen from the list, or someone
 * else by name; the report itself only has the words, as the form will.
 */

export interface TypedUse extends Omit<PassUseInput, 'count'> {
  count: string;
  /** 委員以外（直接入力） was chosen, or a name typed: the entries stay open while what is typed happens to be a member's. */
  other: boolean;
  /** One saving of a new report (PASS_USE_TOKEN). */
  token: string;
  /** The version being changed: kept with the words, so that what someone saved since is not written over. 0: a new one. */
  version: number;
}

export const newUse = (today: string, me: PrintFormMember | null, token: string): TypedUse => ({ date: today, start: '', end: '', number: me?.studentId ?? '', name: me?.name ?? '', group: '', purpose: '', count: '1', other: false, token, version: 0 });

export const typedOf = ({ date, start, end, number, name, group, purpose, count, version }: PassUse): TypedUse => ({ date, start, end, number, name, group, purpose, count: String(count), other: false, token: '', version });

export const inputOf = ({ date, start, end, number, name, group, purpose, count }: TypedUse): PassUseInput => ({
  date,
  start,
  end,
  number: number.trim(),
  name: name.trim(),
  group: group.trim(),
  purpose: purpose.trim(),
  count: /^\d+$/.test(count.trim()) ? Number(count) : Number.NaN,
});

const samePerson = (a: PrintFormMember, b: PrintFormMember) => a.name === b.name && a.studentId === b.studentId;

/** The members to choose from: the person signed in is always one of them. */
export const peopleOf = (members: PrintFormMember[], me: PrintFormMember | null) => (me && !members.some((m) => samePerson(m, me)) ? [me, ...members] : members);
export const placeOf = (people: PrintFormMember[], me: PrintFormMember | null) => (me ? people.findIndex((m) => samePerson(m, me)) : -1);

/** Who is chosen: a member (their place in the list), someone else, or nobody yet. */
export function chosenOf(people: PrintFormMember[], typed: Pick<TypedUse, 'number' | 'name' | 'group' | 'other'>): number | 'other' | null {
  if (typed.other || typed.group !== '') return 'other';
  const at = memberOf(people, typed);
  if (at >= 0) return at;
  return typed.name === '' && typed.number === '' ? null : 'other';
}

export function choose(people: PrintFormMember[], typed: TypedUse, chosen: number | 'other' | null): Partial<TypedUse> {
  if (typeof chosen === 'number') return { other: false, ...withMember(typed, people, people[chosen]!) };
  // The name of the member chosen before goes; one typed by hand stays.
  const left = typeof chosenOf(people, typed) === 'number' ? { number: '', name: '' } : {};
  return chosen === 'other' ? { other: true, ...left } : { other: false, number: '', name: '', group: '' };
}

const clock = (time: string) => time.replace(/^0/, '');
export const dayText = (date: string) => `${Number(date.slice(5, 7))}月${Number(date.slice(8))}日（${weekdayOf(date)}）`;
export const timesText = ({ start, end }: Pick<PassUseInput, 'start' | 'end'>) => `${clock(start)}～${clock(end)}`;
