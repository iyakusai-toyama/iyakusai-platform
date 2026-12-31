import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanSenderDomain, senderDomainProblem } from '../../src/shared/feature-settings.js';
import { featureSettingsLevel, featureWatchLevels } from '../../src/shared/feature-config.js';
import { FEATURE_SETTINGS_FILE, FeatureSettings, FeatureSettingsError, type FeatureSettingsBase } from '../../src/server/ops/feature-settings.js';

// 設定 › 機能の設定: the monthly LINE limit and safety settings apply their own rules. Each save is recorded, a broken
// file falls back to the files' values and says why, and a broken part leaves the others in force. Synthetic data only.

const BASE: FeatureSettingsBase = {
  line: { monthlyLimit: 200, allowGroups: true },
  minutes: { audioRetentionDays: 14 },
  restrictedSenderDomains: ['bank.example.jp'],
  ownDomains: ['committee.example', 'committee-alias.example'],
};
const AT = '2026-12-11T03:00:00.000Z';
const ACTOR = 'iy-00000001';

let dir: string;
let said: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-feature-settings-'));
  said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  said.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const file = () => path.join(dir, FEATURE_SETTINGS_FILE);
const refused = (run: () => unknown, code: FeatureSettingsError['code'], reason?: RegExp) => {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(FeatureSettingsError);
    expect((err as FeatureSettingsError).code).toBe(code);
    if (reason) expect((err as FeatureSettingsError).reason).toMatch(reason);
    return;
  }
  throw new Error('not refused');
};

describe('the values in force', () => {
  it("are the files' until something is saved, and nothing is written by reading", () => {
    const s = new FeatureSettings(dir, BASE);
    expect(s.effective()).toEqual({ line: { monthlyLimit: 200, allowGroups: true }, minutes: { audioRetentionDays: 14 }, restrictedSenderDomains: ['bank.example.jp'] });
    expect(s.state().version).toBe(0);
    expect(s.status()).toEqual({ file: FEATURE_SETTINGS_FILE, unreadable: null, problems: [] });
    expect(existsSync(file())).toBe(false);
  });

  it('take a lower limit, stopped groups, fewer days and more senders, apply at once and are recorded', () => {
    const s = new FeatureSettings(dir, BASE);
    const seen: unknown[] = [];
    s.onChange((e) => seen.push(e));
    s.save({ kind: 'lineMonthlyLimit', value: 150 }, ACTOR, AT, 0);
    s.save({ kind: 'lineGroupSending', stopped: true }, ACTOR, AT, 1);
    s.save({ kind: 'minutesAudioRetentionDays', value: 7 }, ACTOR, AT, 2);
    s.save({ kind: 'restrictedSenderDomains', add: '@Pay.Example.NET' }, ACTOR, AT, 3);
    expect(s.effective()).toEqual({ line: { monthlyLimit: 150, allowGroups: false }, minutes: { audioRetentionDays: 7 }, restrictedSenderDomains: ['bank.example.jp', 'pay.example.net'] });
    expect(seen).toHaveLength(4);
    expect(seen.at(-1)).toEqual(s.effective());
    expect(s.state().version).toBe(4);
    expect(s.state().history.map((h) => [h.item, h.before, h.after, h.reset])).toEqual([
      ['lineMonthlyLimit', '200', '150', false],
      ['lineGroupSending', 'allowed', 'stopped', false],
      ['minutesAudioRetentionDays', '14', '7', false],
      ['restrictedSenderDomains', null, 'pay.example.net', false],
    ]);
    // Read again at the next start: the same values.
    expect(new FeatureSettings(dir, BASE).effective()).toEqual(s.effective());
    const kept = JSON.parse(readFileSync(file(), 'utf8'));
    expect(kept).toMatchObject({ version: 4, lineMonthlyLimit: { value: 150, updatedBy: ACTOR }, restrictedSenderDomains: { added: ['pay.example.net'] } });
  });

  it('go back to the file with null (or stopped false), and saving the same value again writes nothing', () => {
    const s = new FeatureSettings(dir, BASE);
    s.save({ kind: 'lineMonthlyLimit', value: 150 }, ACTOR, AT, 0);
    expect(s.save({ kind: 'lineMonthlyLimit', value: 150 }, ACTOR, AT, 1)).toEqual(s.effective());
    expect(s.state().version).toBe(1);
    s.save({ kind: 'lineMonthlyLimit', value: null }, ACTOR, AT, 1);
    s.save({ kind: 'lineGroupSending', stopped: true }, ACTOR, AT, 2);
    s.save({ kind: 'lineGroupSending', stopped: false }, ACTOR, AT, 3);
    expect(s.effective().line).toEqual({ monthlyLimit: 200, allowGroups: true });
    expect(s.state().history.map((h) => [h.item, h.after, h.reset])).toEqual([
      ['lineMonthlyLimit', '150', false],
      ['lineMonthlyLimit', '200', true],
      ['lineGroupSending', 'stopped', false],
      ['lineGroupSending', 'allowed', true],
    ]);
  });

  it('rejects invalid limits and recordings kept longer than the file says', () => {
    const s = new FeatureSettings(dir, BASE);
    refused(() => s.save({ kind: 'lineMonthlyLimit', value: 0 }, ACTOR, AT, 0), 'invalid');
    refused(() => s.save({ kind: 'lineMonthlyLimit', value: 1.5 }, ACTOR, AT, 0), 'invalid');
    refused(() => s.save({ kind: 'minutesAudioRetentionDays', value: 15 }, ACTOR, AT, 0), 'invalid', /1〜14/);
    refused(() => s.save({ kind: 'minutesAudioRetentionDays', value: 0 }, ACTOR, AT, 0), 'invalid');
    const none = new FeatureSettings(dir, { ...BASE, line: null, minutes: null });
    refused(() => none.save({ kind: 'lineMonthlyLimit', value: 10 }, ACTOR, AT, 0), 'unavailable');
    refused(() => none.save({ kind: 'minutesAudioRetentionDays', value: 3 }, ACTOR, AT, 0), 'unavailable');
    refused(() => s.save({ kind: 'lineMonthlyLimit', value: 100 }, ACTOR, AT, 5), 'conflict');
    expect(existsSync(file())).toBe(false);
  });

  it('allows group sending that the file stops, and is read so after a restart', () => {
    const base = { ...BASE, line: { monthlyLimit: 200, allowGroups: false } };
    const s = new FeatureSettings(dir, base);
    // As the file has it: nothing to save.
    s.save({ kind: 'lineGroupSending', stopped: true }, ACTOR, AT, 0);
    expect(existsSync(file())).toBe(false);
    expect(s.save({ kind: 'lineGroupSending', stopped: false }, ACTOR, AT, 0).line).toEqual({ monthlyLimit: 200, allowGroups: true });
    const again = new FeatureSettings(dir, base);
    expect(again.effective().line?.allowGroups).toBe(true);
    expect(again.save({ kind: 'lineGroupSending', stopped: true }, ACTOR, AT, 1).line?.allowGroups).toBe(false);
    expect(again.state().saved?.lineGroupSending).toBeUndefined();
  });

  it('keeps the saved LINE limit and follows a lowered audio retention limit from the file', () => {
    new FeatureSettings(dir, BASE).save({ kind: 'lineMonthlyLimit', value: 150 }, ACTOR, AT, 0);
    new FeatureSettings(dir, BASE).save({ kind: 'minutesAudioRetentionDays', value: 10 }, ACTOR, AT, 1);
    const lowered = new FeatureSettings(dir, { ...BASE, line: { monthlyLimit: 100, allowGroups: true }, minutes: { audioRetentionDays: 5 } });
    expect(lowered.effective()).toMatchObject({ line: { monthlyLimit: 150 }, minutes: { audioRetentionDays: 5 } });
    expect(lowered.problem('lineMonthlyLimit')).toBeNull();
    expect(lowered.status().problems.map((p) => p.label)).toEqual(['議事録の録音を残す日数']);
    // A feature the server no longer has keeps its value, unused.
    const without = new FeatureSettings(dir, { ...BASE, line: null });
    expect(without.effective().line).toBeNull();
    expect(without.status().problems).toEqual([]);
  });

  it('gives line.json with the values in force to the official LINE, and leaves a read-only one alone', () => {
    const s = new FeatureSettings(dir, BASE);
    s.save({ kind: 'lineMonthlyLimit', value: 120 }, ACTOR, AT, 0);
    s.save({ kind: 'lineGroupSending', stopped: true }, ACTOR, AT, 1);
    const send = { accessToken: 'token-synthetic', monthlyLimit: 200, allowGroups: true, apiBase: 'https://api.line.me', publicBaseUrl: null };
    const config = { account: { id: 'oa', name: '合成', botUserId: null }, send } as unknown as Parameters<FeatureSettings['lineConfig']>[0];
    expect(s.lineConfig(config).send).toEqual({ ...send, monthlyLimit: 120, allowGroups: false });
    expect(config.send).toEqual(send);
    const readOnly = { ...config, send: null };
    expect(s.lineConfig(readOnly)).toBe(readOnly);
  });
});

describe('the senders shown to the access administrators only', () => {
  it("refuse the committee's own domains, shared parts, personal mail and what is already hidden", () => {
    const own = BASE.ownDomains;
    const listed = ['bank.example.jp'];
    expect(cleanSenderDomain(' ＠Mail.Bank2.Example.JP. ')).toBe('mail.bank2.example.jp');
    expect(senderDomainProblem('pay.example.net', own, listed)).toBeNull();
    expect(senderDomainProblem('', own, listed)).toMatch(/入力/);
    expect(senderDomainProblem('localhost', own, listed)).toMatch(/形/);
    expect(senderDomainProblem('a..example.jp', own, listed)).toMatch(/形/);
    expect(senderDomainProblem('-bad.example.jp', own, listed)).toMatch(/形/);
    expect(senderDomainProblem('co.jp', own, listed)).toMatch(/多くの組織/);
    expect(senderDomainProblem('gmail.com', own, listed)).toMatch(/個人のメール/);
    expect(senderDomainProblem('committee.example', own, listed)).toMatch(/委員会のドメイン/);
    expect(senderDomainProblem('mail.committee.example', own, listed)).toMatch(/委員会のドメイン/);
    // A parent of the committee's domain would hide it as well.
    expect(senderDomainProblem('example', own, listed)).not.toBeNull();
    expect(senderDomainProblem('bank.example.jp', own, listed)).toMatch(/すでに/);
    expect(senderDomainProblem('info.bank.example.jp', own, listed)).toMatch(/すでに/);
  });

  it('keeps over 50 senders and refuses duplicates and committee domains', () => {
    const s = new FeatureSettings(dir, BASE);
    s.save({ kind: 'restrictedSenderDomains', add: 'pay.example.net' }, ACTOR, AT, 0);
    refused(() => s.save({ kind: 'restrictedSenderDomains', add: 'pay.example.net' }, ACTOR, AT, 1), 'invalid', /すでに/);
    refused(() => s.save({ kind: 'restrictedSenderDomains', add: 'committee.example' }, ACTOR, AT, 1), 'invalid');
    for (let i = 1; i < 50; i += 1) s.save({ kind: 'restrictedSenderDomains', add: `s${i}.example.net` }, ACTOR, AT, i);
    s.save({ kind: 'restrictedSenderDomains', add: 'one-more.example.net' }, ACTOR, AT, 50);
    expect(s.effective().restrictedSenderDomains).toHaveLength(52);
    // The record keeps every change (until 2026-12-31, the last 50).
    expect(s.state().history).toHaveLength(51);
  });
});

describe('a file that cannot be used', () => {
  it("is not used at all: the files' values apply, 期限と見張り says why, and a save keeps it under another name", () => {
    writeFileSync(file(), '{ "version": 3, "lineMonthlyLimit": ');
    const s = new FeatureSettings(dir, BASE);
    expect(s.effective()).toEqual(new FeatureSettings(mkdtempSync(path.join(dir, 'x-')), BASE).effective());
    expect(s.status()).toMatchObject({ unreadable: 'JSON として読めません。', problems: [] });
    expect(featureSettingsLevel(s.status())).toBe('alert');
    expect(said.mock.calls.flat().join('\n')).toMatch(/feature-settings\.json を読めない/);
    s.save({ kind: 'restrictedSenderDomains', add: 'pay.example.net' }, ACTOR, AT, 0);
    expect(s.status().unreadable).toBeNull();
    expect(readdirSync(dir).filter((n) => n.startsWith('feature-settings.unreadable-'))).toHaveLength(1);
    expect(new FeatureSettings(dir, BASE).effective().restrictedSenderDomains).toEqual(['bank.example.jp', 'pay.example.net']);
  });

  it('leaves one broken value out by itself, keeping the others (and every sender that can be read)', () => {
    writeFileSync(
      file(),
      JSON.stringify({
        version: 2,
        lineMonthlyLimit: { value: 'many', updatedAt: AT, updatedBy: ACTOR },
        minutesAudioRetentionDays: { value: 7, updatedAt: AT, updatedBy: ACTOR },
        restrictedSenderDomains: { added: ['pay.example.net', 'NOT A DOMAIN', 42], updatedAt: AT, updatedBy: ACTOR },
        history: [{ at: AT, actor: ACTOR, item: 'unknown' }, { at: AT, actor: ACTOR, item: 'minutesAudioRetentionDays', before: '14', after: '7' }],
      }),
    );
    const s = new FeatureSettings(dir, BASE);
    expect(s.effective()).toEqual({ line: { monthlyLimit: 200, allowGroups: true }, minutes: { audioRetentionDays: 7 }, restrictedSenderDomains: ['bank.example.jp', 'pay.example.net'] });
    expect(s.status().problems.map((p) => p.label)).toEqual(['公式LINE の月の送信の上限', '権限管理者だけに表示する送信元']);
    expect(s.problem('restrictedSenderDomains')).toMatch(/2 件/);
    expect(featureSettingsLevel(s.status())).toBe('warn');
    expect(featureWatchLevels({ readAt: AT, items: [], screen: s.status() })).toEqual(['warn']);
    expect(s.state().history).toHaveLength(1);
    // The next save writes what could be read, keeping the file before under another name.
    s.save({ kind: 'lineMonthlyLimit', value: 180 }, ACTOR, AT, 2);
    expect(s.status().problems).toEqual([]);
    expect(readdirSync(dir).filter((n) => n.startsWith('feature-settings.unreadable-'))).toHaveLength(1);
    const again = new FeatureSettings(dir, BASE);
    expect(again.status().problems).toEqual([]);
    expect(again.effective()).toEqual({ line: { monthlyLimit: 180, allowGroups: true }, minutes: { audioRetentionDays: 7 }, restrictedSenderDomains: ['bank.example.jp', 'pay.example.net'] });
  });

  it('is put right by saving a value that is already in force (nothing else to change)', () => {
    writeFileSync(file(), '{ broken');
    const s = new FeatureSettings(dir, BASE);
    s.save({ kind: 'lineMonthlyLimit', value: 200 }, ACTOR, AT, 0);
    expect(s.status().unreadable).toBeNull();
    expect(s.effective().line?.monthlyLimit).toBe(200);
    // It is the screen's value from now on (the record says so, with the same number).
    expect(s.state().history.map((h) => [h.item, h.before, h.after])).toEqual([['lineMonthlyLimit', '200', '200']]);
  });

  it('without a version or as another shape is unreadable', () => {
    writeFileSync(file(), JSON.stringify({ lineMonthlyLimit: { value: 10 } }));
    expect(new FeatureSettings(dir, BASE).status().unreadable).toMatch(/version/);
    writeFileSync(file(), '[]');
    expect(new FeatureSettings(dir, BASE).status().unreadable).toMatch(/形/);
  });
});
