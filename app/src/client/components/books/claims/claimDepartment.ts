import { departmentChoices } from '../../../../shared/departments.js';

// 部局 of a claim (記帳テスト K8, 2026-12-20): the choices are the committee's departments, the same as 記帳
// (departmentChoices), so a purchase for another department can be filed under it; before, only the names of the
// member's own roles were offered (in the demo, not even a department). The member's own comes first chosen.

/** The choices of 部局: the committee's departments, and the one a claim already has (an old name) after them. */
export function claimDepartmentOptions(current: string | null | undefined): string[] {
  return [...new Set([...departmentChoices(), ...(current ? [current] : [])])];
}

/**
 * The default 部局: the member's own department among the committee's; of several, the last in their order (a 課 comes
 * after its 部). None when the member has none of them (a role that is not a department).
 */
export function defaultDepartment(own: readonly string[]): string {
  const known = departmentChoices().filter((d) => own.includes(d));
  return known[known.length - 1] ?? '';
}
