import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MEMBER_NAMES_FILE, MemberNameConflict, NameRoster } from '../../src/server/discord-auth/names.js';
import { MEMBER_NAME_LIMITS } from '../../src/shared/member-names.js';
import { CHAIR, MEMBER, OTHER } from './helpers.js';

// The roster of names (2026-12-07): which one applies (saved on the screen, else the roster file), that the first save
// copies the roster file, what an unreadable file does, and that no name reaches the log. Synthetic IDs and names only.

const AT = '2026-12-07T01:00:00.000Z';

let dir: string;
let rosterFile: string;
let savedFile: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-member-names-'));
  rosterFile = path.join(dir, 'names.json');
  savedFile = path.join(dir, MEMBER_NAMES_FILE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const writeRoster = (names: Record<string, unknown>) => writeFileSync(rosterFile, JSON.stringify({ version: 1, names }));
const savedNames = () => JSON.parse(readFileSync(savedFile, 'utf8')) as { version: number; names: Record<string, string>; history: unknown[] };

describe('the names that apply', () => {
  it('are the roster file’s until the first save, which copies them, then the saved ones, also at the next start', () => {
    writeRoster({ [CHAIR]: '合成 委員長', [MEMBER]: ' 合成 総務 ', [OTHER]: '' });
    const roster = new NameRoster(rosterFile, savedFile);
    expect(roster.current()).toMatchObject({ source: 'config', version: 0, unreadable: null, initialUnreadable: null });
    expect(roster.nameOf(MEMBER)).toBe('合成 総務');
    expect(roster.nameOf(OTHER)).toBeNull();

    // One name put right: everyone else's names stay (copied from the roster file first).
    const after = roster.setName(OTHER, '合成 企画', CHAIR, AT, 0);
    expect(after).toMatchObject({ source: 'saved', version: 1, updatedBy: CHAIR, updatedAt: AT });
    expect(Object.fromEntries(after.names)).toEqual({ [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画' });
    expect(after.history).toEqual([{ at: AT, actor: CHAIR, discordUserId: OTHER, before: null, after: '合成 企画' }]);
    expect(savedNames()).toMatchObject({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画' } });

    // The roster file changes afterwards: it no longer applies, now or at the next start.
    writeRoster({ [CHAIR]: '別の名前' });
    expect(roster.nameOf(CHAIR)).toBe('合成 委員長');
    const again = new NameRoster(rosterFile, savedFile);
    expect(again.current()).toMatchObject({ source: 'saved', version: 1 });
    expect(again.nameOf(OTHER)).toBe('合成 企画');
  });

  it('follow the roster file as it changes until the first save (as before)', () => {
    writeRoster({ [MEMBER]: '合成 総務' });
    const roster = new NameRoster(rosterFile, savedFile);
    expect(roster.nameOf(MEMBER)).toBe('合成 総務');
    writeRoster({ [MEMBER]: '合成 総務部長です' });
    expect(roster.nameOf(MEMBER)).toBe('合成 総務部長です');
    expect(existsSync(savedFile)).toBe(false);
  });

  it('start from an empty roster without a roster file, and take a name out', () => {
    const roster = new NameRoster(null, savedFile);
    expect(roster.configured).toBe(true);
    roster.setName(MEMBER, '合成 総務', CHAIR, AT, 0);
    const removed = roster.setName(MEMBER, null, CHAIR, '2026-12-07T02:00:00.000Z', 1);
    expect(removed).toMatchObject({ version: 2 });
    expect(removed.names.size).toBe(0);
    expect(removed.history.map((h) => [h.before, h.after])).toEqual([
      [null, '合成 総務'],
      ['合成 総務', null],
    ]);
    // A missing roster file is no roster, not an unreadable one.
    expect(new NameRoster(path.join(dir, 'absent.json'), path.join(dir, 'other.json')).current().initialUnreadable).toBeNull();
  });

  it('refuse a save from a version read before, write nothing when the name is the same, and keep the changes', () => {
    const roster = new NameRoster(null, savedFile);
    roster.setName(MEMBER, '合成 総務', CHAIR, AT, 0);
    expect(() => roster.setName(MEMBER, '合成 別名', CHAIR, AT, 0)).toThrow(MemberNameConflict);
    expect(roster.setName(MEMBER, '合成 総務', OTHER, AT, 1)).toMatchObject({ version: 1, updatedBy: CHAIR });
    for (let i = 0; i < 34; i += 1) roster.setName(MEMBER, `合成 総務 ${i}`, CHAIR, AT, roster.current().version);
    expect(roster.current().history).toHaveLength(35);
    expect(new NameRoster(null, savedFile).current().history).toHaveLength(35);
    // Years later: the oldest goes, so the file does not grow without end.
    const file = savedNames();
    writeFileSync(savedFile, JSON.stringify({ ...file, history: Array.from({ length: MEMBER_NAME_LIMITS.history }, () => file.history[0]) }));
    const old = new NameRoster(null, savedFile);
    old.setName(MEMBER, '合成 新しい名', CHAIR, AT, old.current().version);
    expect(old.current().history).toHaveLength(MEMBER_NAME_LIMITS.history);
    expect(old.current().history.at(-1)).toMatchObject({ after: '合成 新しい名' });
    // Some 36 durable writes (each with fsync): slow on a loaded Windows machine.
  }, 30_000);

  it('cannot be saved without a place to save (the roster file only)', () => {
    writeRoster({ [MEMBER]: '合成 総務' });
    const roster = new NameRoster(rosterFile);
    expect(roster.savable).toBe(false);
    expect(roster.configured).toBe(true);
    expect(() => roster.setName(MEMBER, '合成 別名', CHAIR, AT, 0)).toThrow();
    expect(new NameRoster(null).configured).toBe(false);
  });
});

describe('a file that cannot be read', () => {
  it('a roster file that cannot be read is not copied as empty: the save says so, and goes on only from an empty roster', () => {
    writeFileSync(rosterFile, '{ "version": 1, "names": { ');
    const roster = new NameRoster(rosterFile, savedFile);
    expect(roster.current()).toMatchObject({ source: 'config', initialUnreadable: 'JSON として読めません。' });
    expect(roster.nameOf(MEMBER)).toBeNull();
    try {
      roster.setName(MEMBER, '合成 総務', CHAIR, AT, 0);
      expect.unreachable();
    } catch (err) {
      expect((err as MemberNameConflict).reason).toBe('initial_unreadable');
    }
    expect(existsSync(savedFile)).toBe(false);

    // Fixed meanwhile: copied after all, even when the screen said to start empty.
    writeRoster({ [CHAIR]: '合成 委員長' });
    expect(Object.fromEntries(roster.setName(MEMBER, '合成 総務', CHAIR, AT, 0, true).names)).toEqual({ [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務' });
  });

  it('a roster file that cannot be read: an empty roster when the screen says so', () => {
    writeFileSync(rosterFile, JSON.stringify({ version: 2, people: {} }));
    const roster = new NameRoster(rosterFile, savedFile);
    expect(roster.current().initialUnreadable).toContain('version: 1');
    expect(Object.fromEntries(roster.setName(MEMBER, '合成 総務', CHAIR, AT, 0, true).names)).toEqual({ [MEMBER]: '合成 総務' });
  });

  it('a saved roster that cannot be read is not used at all; the roster file applies, the log names no one, and a save puts it right', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      writeRoster({ [CHAIR]: '合成 委員長' });
      // One name too long makes the whole file unreadable (a part of it is never used).
      const broken = JSON.stringify({ version: 4, names: { [MEMBER]: '合成 総務', [OTHER]: `合成${'長'.repeat(MEMBER_NAME_LIMITS.name)}` } });
      writeFileSync(savedFile, broken);
      const roster = new NameRoster(rosterFile, savedFile);
      expect(roster.current()).toMatchObject({ source: 'config', version: 0 });
      expect(roster.current().unreadable).toContain('名前の形が正しくない項目');
      expect(roster.current().unreadable).toContain(OTHER.slice(-4));
      expect(roster.nameOf(CHAIR)).toBe('合成 委員長');
      expect(roster.nameOf(MEMBER)).toBeNull();
      expect(error).toHaveBeenCalled();
      const logged = error.mock.calls.flat().join('\n');
      expect(logged).not.toContain('合成');
      expect(roster.current().unreadable).not.toContain('合成');

      // A save copies the roster file's names, and keeps the unreadable file under another name.
      expect(roster.setName(MEMBER, '合成 総務', CHAIR, AT, 0)).toMatchObject({ source: 'saved', version: 1, unreadable: null });
      const aside = readdirSync(dir).filter((n) => n.startsWith('member-names.unreadable-'));
      expect(aside).toHaveLength(1);
      expect(readFileSync(path.join(dir, aside[0]!), 'utf8')).toBe(broken);
      expect(Object.fromEntries(new NameRoster(null, savedFile).current().names)).toEqual({ [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務' });

      writeFileSync(savedFile, 'not json');
      expect(new NameRoster(rosterFile, savedFile).current().unreadable).toBe('JSON として読めません。');
    } finally {
      error.mockRestore();
    }
  });
});
