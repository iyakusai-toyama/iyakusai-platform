import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { addVaultDemoExtras, VAULT_EXTRAS } from '../../src/server/demo-extras/vault.js';
import type { VaultCipher } from '../../src/server/vault/cipher.js';
import { demoVaultCipher, seedVaultDemo } from '../../src/server/vault/seed.js';
import { VaultStore } from '../../src/server/vault/store.js';

// デモの追加層（パスワード帳）。既存の種のあとに足し、2 回目は何も足さないこと。すべて合成データ。

const NOW = new Date().toISOString();
const users = [...SAMPLE_USERS, FULL_USER];
const ctx: DemoExtrasContext = { now: NOW, users };

let dir: string;
let store: VaultStore;
let cipher: VaultCipher;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-vault-'));
  store = new VaultStore(dir);
  cipher = demoVaultCipher();
  // runtime.ts と同じ選び方（u-full は利用者の並びの最後なので、最初の管理者は u-admin のまま）。
  const admin = users.find((u) => u.canManageAccess && !u.disabled)!.id;
  const others = users.filter((u) => !u.canManageAccess && !u.disabled && !u.roleLabel.includes('臨時')).map((u) => u.id);
  const department = users.find((u) => !u.canManageAccess && !u.disabled && !u.roleLabel.includes('・') && !u.roleLabel.includes('臨時'))?.roleLabel ?? null;
  expect(admin).toBe('u-admin');
  seedVaultDemo(store, cipher, { admin, others, department }, NOW);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const entryTotal = () => store.entries(store.sections().map((s) => s.id)).length;
const eventTotal = () => store.sections().reduce((n, s) => n + store.events(s.id, 1000).length, 0);

it('グループとパスワードを足す（既存と合わせて 4 グループ・9 件）', () => {
  expect(store.sections()).toHaveLength(2);
  expect(entryTotal()).toBe(3);
  expect(addVaultDemoExtras(store, cipher, ctx)).toBe(true);
  expect(store.sections().map((s) => s.name)).toEqual(expect.arrayContaining(['システム（合成）', '会計（合成）', ...VAULT_EXTRAS.sectionNames]));
  expect(store.sections()).toHaveLength(4);
  expect(entryTotal()).toBe(3 + VAULT_EXTRAS.entries);
  expect(entryTotal()).toBe(9);
});

it('u-full はすべてのグループの「管理する」で、既存の見られる人はそのまま', () => {
  const before = new Map(store.sections().map((s) => [s.name, store.members(s.id)]));
  addVaultDemoExtras(store, cipher, ctx);
  for (const s of store.sections()) {
    const members = store.members(s.id);
    expect(VaultStore.roleIn(members, FULL_USER_ID, [FULL_USER.roleLabel])).toBe('manage');
    expect(members.some((m) => m.kind === 'user' && m.target === FULL_USER_ID && m.role === 'manage')).toBe(true);
    const had = before.get(s.name);
    if (had) expect(members.filter((m) => m.target !== FULL_USER_ID)).toEqual(had);
  }
  // 加えたことは既存のグループの記録に残る（u-full が自分を加えた）。
  const system = store.sections().find((s) => s.name === 'システム（合成）')!;
  expect(store.events(system.id).some((e) => e.action === 'member_set' && e.actorId === FULL_USER_ID && e.detail.target === FULL_USER_ID)).toBe(true);
});

it('中身は開けて、アドレスと URL は予約ドメインだけ・パスワードは架空と分かる文字列', () => {
  addVaultDemoExtras(store, cipher, ctx);
  const secrets = store.entries(store.sections().map((s) => s.id)).map((e) => cipher.open(e.sectionId, e.id, e.sealed));
  expect(secrets).toHaveLength(9);
  for (const s of secrets) {
    expect(s.name).toContain('（合成）');
    expect(s.password).toMatch(/^Demo-Only-Pass-\d{4}$/);
    if (s.email) expect(s.email).toMatch(/^[a-z]+@[a-z.-]+\.(invalid|example)$/);
    if (s.url) expect(new URL(s.url).hostname).toMatch(/\.(invalid|example)$/);
    for (const text of [s.notes, s.purpose, s.username]) expect(text).not.toMatch(/https?:\/\/|@/);
  }
  expect(new Set(secrets.map((s) => s.password)).size).toBe(9);
});

it('記録の時刻は ctx.now 以前', () => {
  addVaultDemoExtras(store, cipher, ctx);
  for (const s of store.sections()) {
    for (const e of store.events(s.id, 1000)) expect(Date.parse(e.at)).toBeLessThanOrEqual(Date.parse(NOW));
  }
});

it('2 回目は何も足さない（u-full を外したあとでも付け直さない）', () => {
  addVaultDemoExtras(store, cipher, ctx);
  const sections = store.sections().length;
  const entries = entryTotal();
  const accounting = store.sections().find((s) => s.name === '会計（合成）')!;
  expect(store.setMember(accounting.id, accounting.version, 'user', FULL_USER_ID, null, 'u-admin', NOW)).toMatchObject({ id: accounting.id });
  const events = eventTotal();
  expect(addVaultDemoExtras(store, cipher, ctx)).toBe(false);
  expect(store.sections()).toHaveLength(sections);
  expect(entryTotal()).toBe(entries);
  expect(eventTotal()).toBe(events);
  expect(store.members(accounting.id).some((m) => m.target === FULL_USER_ID)).toBe(false);
});

it('足したグループを画面で改名したあとでも、2 回目は投げず何も足さない', () => {
  addVaultDemoExtras(store, cipher, ctx);
  const koho = store.sections().find((s) => s.name === VAULT_EXTRAS.sectionNames[0])!;
  expect(store.updateSection(koho.id, koho.version, '広報（改名した合成）', koho.note, FULL_USER_ID, NOW)).toMatchObject({ id: koho.id });
  const sections = store.sections().length;
  const entries = entryTotal();
  const events = eventTotal();
  expect(addVaultDemoExtras(store, cipher, ctx)).toBe(false);
  expect(store.sections()).toHaveLength(sections);
  expect(entryTotal()).toBe(entries);
  expect(eventTotal()).toBe(events);
});
