import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '../../src/server/domain/types.js';
import { committeeLineState } from '../../src/server/line/committee.js';
import { validateLineConfig } from '../../src/server/line/oa-config.js';
import {
  LINE_READERS_MAX,
  LINE_READERS_REFRESH_MS,
  LineReadersExport,
  lineReaderDiscordIds,
  lineReadersFile,
  writeLineReaders,
} from '../../src/server/line/readers-export.js';

// Contract D (2026-12-10): the app writes the Discord user IDs of the people who may read the committee's official LINE
// for the relay. Synthetic accounts and IDs only (19 digits from 1).

const CONFIG = validateLineConfig({ version: 1, account: { id: 'oa', name: '合成 公式LINE' }, receiver: { url: 'http://receiver.example.invalid:8788' } }, '/data/mailbox', {
  pullToken: 'pull-token-synthetic-0001',
  accessToken: null,
});
const STATE = committeeLineState(null, CONFIG);

const user = (id: string, roleLabel: string, changes: Partial<User> = {}): User => ({ id, displayName: `合成 ${id}`, roleLabel, email: '', canManageAccess: false, ...changes });

const CHAIR = user('u-chair', '総務部', { canManageAccess: true });
const MEMBER = user('u-member', '企画部');
const PLAIN = user('u-plain', '委員');
const TEMPORARY = user('u-temporary', '臨時スタッフ');
const DISABLED = user('u-disabled', '企画部', { disabled: true });
const MAIL_ONLY = user('u-mail-only', '企画部');

const DISCORD: Record<string, string> = {
  'u-chair': '1000000000000003003',
  'u-member': '1000000000000003001',
  'u-plain': '1000000000000003002',
  'u-temporary': '1000000000000003004',
  'u-disabled': '1000000000000003005',
};
const discordUserIdOf = (userId: string) => DISCORD[userId] ?? null;
const everyone = () => true;
const PEOPLE = [CHAIR, MEMBER, PLAIN, TEMPORARY, DISABLED, MAIL_ONLY];

describe('who reads the official LINE (contract D)', () => {
  it('lists the Discord IDs of the readers in ascending order, without temporary staff, disabled accounts or accounts without a Discord ID', () => {
    expect(lineReaderDiscordIds(STATE, 'oa', PEOPLE, discordUserIdOf, everyone)).toEqual(['1000000000000003001', '1000000000000003002', '1000000000000003003']);
  });

  it('follows the trial list of the mail screens, and lists an ID once', () => {
    const onTrial = (id: string) => id !== '1000000000000003002';
    expect(lineReaderDiscordIds(STATE, 'oa', PEOPLE, discordUserIdOf, onTrial)).toEqual(['1000000000000003001', '1000000000000003003']);
    const twice = user('u-twice', '企画部');
    expect(lineReaderDiscordIds(STATE, 'oa', [MEMBER, twice], (id) => (id === 'u-twice' ? DISCORD['u-member']! : discordUserIdOf(id)), everyone)).toEqual(['1000000000000003001']);
  });

  it('leaves out a value the relay would refuse (it would refuse the whole file)', () => {
    const odd = user('u-odd', '企画部');
    // A leading zero, too short, not digits, a space, and 2^64 (one past the largest).
    for (const bad of ['0100000000000003001', '1000', 'abc', '1000000000000003001 ', '18446744073709551616']) {
      expect(lineReaderDiscordIds(STATE, 'oa', [odd], () => bad, everyone)).toEqual([]);
    }
  });
});

describe('the file for the relay', () => {
  let dir: string;
  let file: string;
  let clock: number;
  let logs: string[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-line-readers-'));
    file = lineReadersFile(dir);
    clock = Date.parse('2026-12-10T03:00:00.000Z');
    logs = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const read = () => JSON.parse(readFileSync(file, 'utf8')) as { version: number; generatedAt: string; discordUserIds: string[] };
  const exporter = (readers: () => string[], write?: (f: string, ids: readonly string[], at: number) => void) =>
    new LineReadersExport({ file, readers, now: () => clock, log: (line) => logs.push(line), ...(write ? { write } : {}) });

  it('is line-relay/readers.json beside line-state.json, with exactly the version, the time and the IDs', () => {
    expect(lineReadersFile('/data/mailbox')).toBe(path.join('/data/mailbox', 'line-relay', 'readers.json'));
    expect(exporter(() => ['1000000000000003001', '1000000000000003002']).check()).toBe('written');
    const doc = read();
    expect(Object.keys(doc).sort()).toEqual(['discordUserIds', 'generatedAt', 'version']);
    expect(doc).toEqual({ version: 1, generatedAt: '2026-12-10T03:00:00.000Z', discordUserIds: ['1000000000000003001', '1000000000000003002'] });
    // An empty list is written too: nobody reads the official LINE in the app.
    expect(exporter(() => []).check()).toBe('written');
    expect(read().discordUserIds).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps the folder at 0700 and the file at 0600, also when the folder was there before', () => {
    mkdirSync(path.dirname(file), { recursive: true });
    chmodSync(path.dirname(file), 0o755);
    writeLineReaders(file, ['1000000000000003001'], clock);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('writes on start, again when the list changes, and not again within the hour while it does not', () => {
    let ids = ['1000000000000003001'];
    const exp = exporter(() => ids);
    expect(exp.check()).toBe('written');
    const first = read().generatedAt;
    clock += LINE_READERS_REFRESH_MS - 60_000;
    expect(exp.check()).toBe('unchanged');
    expect(read().generatedAt).toBe(first);
    ids = ['1000000000000003001', '1000000000000003002'];
    expect(exp.check()).toBe('written');
    expect(read()).toMatchObject({ generatedAt: new Date(clock).toISOString(), discordUserIds: ids });
    clock += 60_000;
    expect(exp.check()).toBe('unchanged');
  });

  it('writes the same list again after an hour, and when the clock was set back', () => {
    const exp = exporter(() => ['1000000000000003001']);
    exp.check();
    clock += LINE_READERS_REFRESH_MS;
    expect(exp.check()).toBe('written');
    expect(read().generatedAt).toBe(new Date(clock).toISOString());
    clock -= 2 * LINE_READERS_REFRESH_MS;
    expect(exp.check()).toBe('written');
    expect(read().generatedAt).toBe(new Date(clock).toISOString());
  });

  it('never stops on a failed write: one line in the log without IDs, tried again on the next check', () => {
    let fail = true;
    const exp = exporter(
      () => ['1000000000000003001'],
      (f, ids, at) => {
        if (fail) throw Object.assign(new Error(`EACCES: permission denied, open '${f}'`), { code: 'EACCES' });
        writeLineReaders(f, ids, at);
      },
    );
    expect(exp.check()).toBe('failed');
    clock += 60_000;
    expect(exp.check()).toBe('failed');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('EACCES');
    expect(logs[0]).not.toContain('1000000000000003001');
    expect(logs[0]).not.toContain(dir);
    fail = false;
    clock += 60_000;
    expect(exp.check()).toBe('written');
    expect(read().discordUserIds).toEqual(['1000000000000003001']);
  });

  it('survives a real failure (the folder is a file) and a list that cannot be worked out', () => {
    writeFileSync(path.join(dir, 'line-relay'), 'not a folder');
    expect(exporter(() => ['1000000000000003001']).check()).toBe('failed');
    expect(exporter(() => {
      throw new Error('合成 太郎 1000000000000003001');
    }).check()).toBe('failed');
    expect(logs).toHaveLength(2);
    expect(logs.join('\n')).not.toMatch(/1000000000000003001|合成 太郎/);
    expect(existsSync(file)).toBe(false);
  });

  it(`writes at most ${LINE_READERS_MAX} IDs, the smallest, and says so in the log without IDs`, () => {
    const many = Array.from({ length: LINE_READERS_MAX + 1 }, (_, i) => String(1000000000000010000n + BigInt(i)));
    expect(exporter(() => many).check()).toBe('written');
    expect(read().discordUserIds).toEqual(many.slice(0, LINE_READERS_MAX));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(String(LINE_READERS_MAX + 1));
    expect(logs[0]).not.toMatch(/10000000000000\d{5}/);
  });
});
