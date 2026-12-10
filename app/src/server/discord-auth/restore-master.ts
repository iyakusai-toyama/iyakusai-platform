import { chmodSync, constants, copyFileSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileDurable } from '../durable-file.js';
import { AccessManagerError, type DiscordAccountService } from './service.js';
import { isTemporaryStaffAccount } from './temporary-staff.js';
import type { AccountState } from './store.js';

// The way back when nobody can open the settings any more (2026-12-11, ../../../docs/auth-settings.md §4): the only
// master left, gone from the Discord server, or the masters changed by mistake. The settings no longer take setters
// from the private configuration (adminDiscordUserIds and adminRoleIds), so the operator's way is one command:
//   docker exec <container> node dist/server/discord-auth/cli.js restore-master <state file> <Discord ID>
// then a restart of the app. The command only checks the account and leaves a request beside the account file; the app
// carries it out when it starts. The running app holds the accounts in memory and writes the whole file at every
// change, so a file written beside it would be lost at its next write (and would undo what it wrote meanwhile). When it
// starts, the app copies the account file (accounts.before-restore-master-<time>.json), makes that member a master
// (written like every change: a temporary file and a rename), and renames the request to .applied-<time> (or
// .refused-<time>, with the reason in the log, when the account can no longer be one). The start never fails on it.

export const RESTORE_MASTER_REQUEST = 'restore-master.request.json';

const UID = /^[1-9]\d{16,19}$/;
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

export const restoreMasterRequestFile = (stateFile: string): string => join(dirname(stateFile), RESTORE_MASTER_REQUEST);

/** Why `uid` cannot be made a master in `state`, or null. */
export function restoreMasterProblem(state: Readonly<AccountState>, uid: string): string | null {
  if (!UID.test(uid)) return 'Discord の ID（17〜20 桁の数字）を指定してください。';
  const account = state.accounts[uid];
  if (!account || isTemporaryStaffAccount(account)) return 'その Discord ID の委員のアカウントがありません。先に Discord で /register から利用登録してもらってください。';
  if (account.status === 'pending') return 'そのアカウントは利用登録の途中です。登録（パスワードの設定）を済ませてもらってから、もう一度実行してください。';
  if (account.status !== 'active') return 'そのアカウントは Discord のサーバーを抜けたため無効です。サーバーに戻って /register から登録し直してもらってください。';
  return null;
}

/**
 * Leaves the request for the app's next start (the command's part); the account file is only read. A request left
 * before and not carried out yet is replaced. Nothing is left for someone who is a master already (before any change of
 * masters the configuration's chair is the only one, which the command does not read: then the app's start says so).
 */
export function writeRestoreMasterRequest(stateFile: string, state: Readonly<AccountState>, uid: string, now: number): { initialLoginId: string; alreadyMaster: boolean } {
  const problem = restoreMasterProblem(state, uid);
  if (problem) throw new Error(problem);
  const initialLoginId = state.accounts[uid]!.initialLoginId;
  if (state.accessManagers?.masters.includes(uid)) return { initialLoginId, alreadyMaster: true };
  writeFileDurable(restoreMasterRequestFile(stateFile), `${JSON.stringify({ version: 1, discordUserId: uid, requestedAt: new Date(now).toISOString() })}\n`);
  return { initialLoginId, alreadyMaster: false };
}

export type RestoreMasterOutcome = { kind: 'none' } | { kind: 'restored' | 'already'; initialLoginId: string } | { kind: 'refused'; reason: 'unreadable' | 'not_found' | 'inactive' | 'write_failed' };

/**
 * Carries out a request left by the command, if there is one (the app's part, at start, before it serves anyone).
 * Never throws: a request that cannot be carried out is set aside with the reason in the log, and the app starts as it
 * is. A failed write leaves the request for the next start.
 */
export function applyRestoreMasterRequest(o: { stateFile: string; service: DiscordAccountService; now?: () => number; log?: Pick<Console, 'log' | 'error'> }): RestoreMasterOutcome {
  const now = o.now ?? Date.now;
  const log = o.log ?? console;
  const file = restoreMasterRequestFile(o.stateFile);
  if (!existsSync(file)) return { kind: 'none' };
  const setAside = (suffix: 'applied' | 'refused') => {
    try {
      renameSync(file, file.replace(/\.request\.json$/, `.${suffix}-${stamp(now())}.json`));
    } catch {
      // Left in place: looked at again at the next start.
    }
  };
  let uid: unknown;
  try {
    uid = (JSON.parse(readFileSync(file, 'utf8')) as { discordUserId?: unknown }).discordUserId;
  } catch {
    uid = undefined;
  }
  if (typeof uid !== 'string' || !UID.test(uid)) {
    log.error(`${RESTORE_MASTER_REQUEST} を読めないため、マスター管理者に戻す依頼は行いませんでした。`);
    setAside('refused');
    return { kind: 'refused', reason: 'unreadable' };
  }
  try {
    const done = o.service.restoreMaster(uid, () => {
      // A copy of the account file just before it changes; a file of the same name is never overwritten.
      const copy = o.stateFile.replace(/\.json$/, `.before-restore-master-${stamp(now())}.json`);
      copyFileSync(o.stateFile, copy, constants.COPYFILE_EXCL);
      chmodSync(copy, 0o600);
    });
    log.log(done.result === 'restored' ? `マスター管理者に戻しました（ログイン ID ${done.initialLoginId}）。` : `すでにマスター管理者です（ログイン ID ${done.initialLoginId}）。何も変えていません。`);
    setAside('applied');
    return { kind: done.result, initialLoginId: done.initialLoginId };
  } catch (err) {
    if (err instanceof AccessManagerError) {
      log.error(`マスター管理者に戻す依頼を行えませんでした（${err.code === 'inactive' ? 'そのアカウントは有効ではありません' : 'その Discord ID の委員のアカウントがありません'}）。`);
      setAside('refused');
      return { kind: 'refused', reason: err.code === 'inactive' ? 'inactive' : 'not_found' };
    }
    log.error(`マスター管理者に戻す依頼を行えませんでした（${err instanceof Error ? err.message : '書き込みの失敗'}）。次の起動でもう一度試します。`);
    return { kind: 'refused', reason: 'write_failed' };
  }
}
