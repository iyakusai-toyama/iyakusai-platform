import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ConfigError } from '../../src/server/auth.js';
import { parseDiscordAuthConfig } from '../../src/server/discord-auth/config.js';

// discord-auth.json (2026-12-11): the lists of access administrators by ID and by role (adminDiscordUserIds,
// adminRoleIds) are no longer read. A file that still has them starts, whatever is in them, and the start says so once
// when they hold something; other unknown keys still stop it. Synthetic values only.

const dir = mkdtempSync(join(tmpdir(), 'iyakusai-discord-auth-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function file(name: string, text: string): string {
  n += 1;
  const path = join(dir, `${n}-${name}`);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}
const key = () => file('key.key', randomBytes(32).toString('hex'));

function config(extra: Record<string, unknown>): string {
  return file(
    'discord-auth.json',
    JSON.stringify({
      guildId: '1000000000000000001',
      bootstrapDiscordUserId: '1000000000000001001',
      excludedSharedDiscordUserIds: ['1000000000000001999'],
      registrationAudience: 'https://task.example.invalid',
      memberUrl: 'https://bot-host.example.invalid/v1/discord/member',
      registrationDmUrl: 'https://bot-host.example.invalid/v1/dm/registration-code',
      stateFile: join(dir, 'accounts.json'),
      pepperFile: key(),
      bridgeKeyFile: key(),
      ...extra,
    }),
  );
}

describe('discord-auth.json', () => {
  it('starts as before with the lists empty (as on the server), saying nothing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const parsed = parseDiscordAuthConfig(config({ adminDiscordUserIds: [], adminRoleIds: [], bulkRegistrationUntil: '2026-10-14T23:59:00+09:00' }));
      expect(parsed).not.toHaveProperty('adminDiscordUserIds');
      expect(parsed).not.toHaveProperty('adminRoleIds');
      expect(parsed.excludedSharedDiscordUserIds).toEqual(['1000000000000001999']);
      expect(parsed.bulkRegistrationUntil).toBe(Date.parse('2026-10-14T23:59:00+09:00'));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('starts with something in the lists, whatever it is, and says once that it is not used', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(() => parseDiscordAuthConfig(config({ adminDiscordUserIds: ['1000000000000001002'], adminRoleIds: 'not a list' }))).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('adminDiscordUserIds・adminRoleIds は使われなくなりました');
      // The values themselves never go to the log.
      expect(String(warn.mock.calls[0]![0])).not.toContain('1000000000000001002');
    } finally {
      warn.mockRestore();
    }
  });

  it('still refuses a key it does not know', () => {
    expect(() => parseDiscordAuthConfig(config({ adminIds: [] }))).toThrow(ConfigError);
  });
});
