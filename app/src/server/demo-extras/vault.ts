import { randomBytes } from 'node:crypto';
import type { VaultSecret } from '../../shared/vault.js';
import type { VaultCipher } from '../vault/cipher.js';
import type { SectionRow, VaultStore } from '../vault/store.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層：パスワード帳。既存の種（vault/seed.ts：グループ 2・パスワード 3）が入ったあとに呼ぶ。
// 権限管理者でも、見られる人に入っていないグループの中身は見られない（docs/vault.md）。全権限のペルソナは
// 「自分を見られる人に加えた」形で、すべてのグループの「管理する」になる（加えたことは各グループの記録に残る）。
// 名前・アドレス・ID・パスワードはすべて架空。アドレスは予約ドメイン（.invalid）だけ。

const DAY = 86_400_000;

const secret = (name: string, purpose: string, url: string, username: string, email: string, password: string, notes: string): VaultSecret => ({
  name,
  purpose,
  url,
  username,
  email,
  password,
  notes,
});

/** 新しく作るグループ。先頭の名前が「足し済み」の印。 */
const NEW_SECTIONS: readonly {
  name: string;
  note: string;
  daysAgo: number;
  members: readonly { kind: 'user' | 'department'; target: string; role: 'view' | 'edit' | 'manage' }[];
  entries: readonly VaultSecret[];
}[] = [
  {
    name: '広報（合成）',
    note: '合成データです。告知に使うアカウント。',
    daysAgo: 12,
    members: [
      { kind: 'user', target: 'u-editor-a', role: 'edit' },
      { kind: 'user', target: 'u-viewer-b', role: 'view' },
    ],
    entries: [
      secret('SNS の公式アカウント（合成）', '告知の投稿・返信', 'https://sns.example.invalid', 'demo-koho', 'koho@example.invalid', 'Demo-Only-Pass-0005', '合成データです。\n確認コードは広報の共用端末に届く想定です。'),
      secret('ウェブサイトの更新（合成）', 'お知らせ・出展一覧の更新', 'https://cms.example.invalid', 'demo-web', 'koho@example.invalid', 'Demo-Only-Pass-0006', ''),
      secret('動画配信の管理（合成）', 'ステージ企画の配信', 'https://stream.example.invalid', 'demo-live', 'koho@example.invalid', 'Demo-Only-Pass-0007', '合成データです。配信の前日に動作を確かめる。'),
    ],
  },
  {
    name: '会場・物品（合成）',
    note: '合成データです。会場の予約と備品の発注。',
    daysAgo: 9,
    members: [
      { kind: 'user', target: 'u-editor-c', role: 'edit' },
      { kind: 'department', target: FULL_USER.roleLabel, role: 'view' },
    ],
    entries: [
      secret('会場予約の窓口（合成）', '教室・ホールの予約', 'https://reserve.example.invalid', 'demo-kaijo', 'kaijo@example.invalid', 'Demo-Only-Pass-0008', '合成データです。予約は使う日の 2 週間前まで。'),
      secret('備品レンタルの発注（合成）', 'テント・発電機の発注', 'https://rental-order.example.invalid', 'demo-buppin', 'kaijo@example.invalid', 'Demo-Only-Pass-0009', '合成データです。'),
    ],
  },
];

/** 既存の種のグループに足すパスワード（グループの名前で引く。無ければ足さない）。 */
const EXISTING_ADDITIONS: readonly { section: string; entry: VaultSecret }[] = [
  {
    section: 'システム（合成）',
    entry: secret('バックアップの保存先（合成）', '夜間のバックアップの置き場所', 'https://backup.example.invalid', 'demo-backup', 'system@example.invalid', 'Demo-Only-Pass-0004', '合成データです。\n実在のサービスではありません。'),
  },
];

const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString('hex')}`;

/**
 * 「足し済み」の印。vault.sqlite3 の meta に 1 行（画面からは変えられない）。グループの名前を印にすると、画面で改名された
 * あとの起動で印が外れ、同じ名前の作成が断られて起動が止まるため。印は足す前に書く（途中で落ちても足し直さない）。
 */
const MARK = 'demo_extras';

/** 拒否（文字列）や見つからない（null）を握りつぶさない。デモの種で起きるなら作りの誤り。 */
function section(out: SectionRow | string | null, what: string): SectionRow {
  if (out === null || typeof out === 'string') throw new Error(`demo extras: vault ${what} refused (${String(out)})`);
  return out;
}

/**
 * パスワード帳に足す：u-full をすべてのグループの「管理する」に加え（既存の 2 グループ）、グループ 2（広報・会場・物品）と
 * パスワード 6（既存のシステムに 1、新しいグループに 3 と 2）を足す。既存と合わせてグループ 4・パスワード 9。
 * 冪等：meta に印（demo_extras）があるか、「広報（合成）」のグループがあれば何も足さない（画面で u-full を外したり
 * グループを改名したりしても、再起動で付け直さない）。同じ名前のグループが先にあれば、そのグループは作らずに飛ばす。
 * 既存の種（seedVaultDemo）のあとに呼ぶこと：先に呼ぶと、既存の種はグループがあるのを見て何も入れなくなる。
 */
export function addVaultDemoExtras(store: VaultStore, cipher: VaultCipher, ctx: DemoExtrasContext): boolean {
  if (store.db.prepare('SELECT 1 AS hit FROM meta WHERE key=?').get(MARK) !== undefined) return false;
  if (store.sections().some((s) => s.name === NEW_SECTIONS[0]!.name)) return false;
  store.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)').run(MARK, ctx.now);
  const now = Date.parse(ctx.now);
  const iso = (daysAgo: number, minutes = 0) => new Date(now - daysAgo * DAY + minutes * 60_000).toISOString();
  const known = new Set(ctx.users.map((u) => u.id));
  const addEntry = (sectionId: string, value: VaultSecret, at: string) => {
    const entryId = newId('ve');
    const out = store.insertEntry(entryId, sectionId, cipher.seal(sectionId, entryId, value), null, FULL_USER_ID, at);
    if (out === null || typeof out === 'string') throw new Error(`demo extras: vault entry refused (${String(out)})`);
  };

  // 既存のグループ：作られた時刻（既存の種は起動の時刻）より前の記録にならないよう、ctx.now で付ける。
  for (const existing of store.sections()) {
    if (store.members(existing.id).some((m) => m.kind === 'user' && m.target === FULL_USER_ID)) continue;
    section(store.setMember(existing.id, existing.version, 'user', FULL_USER_ID, 'manage', FULL_USER_ID, ctx.now), 'member');
  }
  for (const add of EXISTING_ADDITIONS) {
    const target = store.sections().find((s) => s.name === add.section);
    if (target) addEntry(target.id, add.entry, ctx.now);
  }

  // 新しいグループ：u-full が作る（作った人が最初の「管理する」）。記録の古い順に、作成 → 見られる人 → パスワード。
  for (const plan of NEW_SECTIONS) {
    const made = store.createSection(newId('vs'), plan.name, plan.note, FULL_USER_ID, iso(plan.daysAgo));
    if (made === 'duplicate_name') continue;
    let current = section(made, 'section');
    for (const m of plan.members) {
      if (m.kind === 'user' && !known.has(m.target)) continue;
      current = section(store.setMember(current.id, current.version, m.kind, m.target, m.role, FULL_USER_ID, iso(plan.daysAgo, 5)), 'member');
    }
    plan.entries.forEach((entry, i) => addEntry(current.id, entry, iso(plan.daysAgo - 1 - i * 2)));
  }
  return true;
}

/** 試験用：足すグループの名前と、足すパスワードの数。 */
export const VAULT_EXTRAS = {
  sectionNames: NEW_SECTIONS.map((s) => s.name),
  entries: NEW_SECTIONS.reduce((n, s) => n + s.entries.length, 0) + EXISTING_ADDITIONS.length,
} as const;
