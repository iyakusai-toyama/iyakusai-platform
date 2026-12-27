import type { PrintFormMember } from '../../shared/print-forms.js';
import type { DiscordAccountService } from '../discord-auth/service.js';

/**
 * The people to choose from in 入力して印刷 (2026-12-27): the members listed in 委員の氏名 who have a name there. Those who
 * left are not among them; temporary staff are not committee accounts.
 */
export function printFormMembers(accounts: ReturnType<DiscordAccountService['committeeAccounts']>, names: ReadonlyMap<string, string>): PrintFormMember[] {
  return accounts
    .flatMap((a) => {
      const name = names.get(a.discordUserId);
      return a.status === 'retired' || !name ? [] : [{ name, studentId: a.studentId, departments: a.departments }];
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'ja') || (a.studentId ?? '').localeCompare(b.studentId ?? ''));
}
