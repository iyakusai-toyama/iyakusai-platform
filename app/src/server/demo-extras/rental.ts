import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { User } from '../domain/types.js';
import type { Actor, RentalStore } from '../rental/store.js';
import { SupplyStore } from '../rental/supplies/store.js';
import { canonical } from '../rental/validate.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層：物品貸出（個体の台帳）と備品（数で数える物品）。既存の種（rental/seed.ts・rental/supplies/seed.ts）が
// 入ったあとに呼ぶ。既存の種の物品・団体・権限・備品には手を付けず、足すだけ。
//
// 型に無いものの読み替え：
// - 返却期限は台帳に無い。「期限切れ」は、何日も前に貸して戻っていない貸出（長く出たまま）と、返却時に問題があって
//   要確認になった物品で見せる。
// - 保管場所の欄も無い。物品区分（学内・学外・委員会・未設定）と借用元をばらけさせる。
//
// 日付：個体の台帳は貸出・返却を submit() で正しく記録したあと、記録の時刻（operations.server_at・記録の中身・
// 控えのファイル・items.current_loan）を ctx.now からの相対の時刻へ置き直す。台帳の一覧は時刻で並ぶので並びは崩れない。
// 備品の記録は時刻を渡せず（utcNow）、履歴が番号順に並ぶため、置き直さない（起動の時刻＝ctx.now とほぼ同じになる）。

const HOUR = 3_600_000;

/** 既存の種と同じ「種による付与」の名義。 */
const SEED_ACTOR: Actor = { id: 'demo-seed', name: '試用データ' };

/**
 * 「足し済み」の印。台帳の config に 1 行（画面からは変えられない）。物品や備品の名前を印にすると、画面で改名された
 * あとの起動で印が外れ、同じ名前の作成が断られて起動が止まるため。印は足す前に書く（途中で落ちても足し直さない）。
 */
const CARDS_MARK = 'demo_extras_cards';
const SUPPLIES_MARK = 'demo_extras_supplies';
const marked = (store: RentalStore, key: string) => store.get('SELECT 1 AS hit FROM config WHERE key=?', key) !== undefined;
const mark = (store: RentalStore, key: string, at: string) => store.run('INSERT OR IGNORE INTO config(key,value) VALUES(?,?)', key, at);

type Scope = '学内' | '学外' | '委員会' | null;

/** 足す物品。先頭のコードが「足し済み」の印。学外の物品は写真が必須なので貸出の記録は付けない。 */
const EXTRA_ITEMS: readonly { code: string; name: string; scope: Scope; owner: string | null }[] = [
  { code: 'IY-000301', name: '試用 無線機 1号', scope: '委員会', owner: '委員会 第1倉庫' },
  { code: 'IY-000302', name: '試用 無線機 2号', scope: '委員会', owner: '委員会 第1倉庫' },
  { code: 'IY-000303', name: '試用 テント 3m×3m（白）', scope: '学内', owner: '施設管理（合成）' },
  { code: 'IY-000304', name: '試用 テント 3m×3m（青）', scope: '学内', owner: '施設管理（合成）' },
  { code: 'IY-000305', name: '試用 長机', scope: '学内', owner: '学生支援係（合成）' },
  { code: 'IY-000306', name: '試用 延長コード 20m', scope: '委員会', owner: '委員会 第2倉庫' },
  { code: 'IY-000307', name: '試用 のぼり旗', scope: '委員会', owner: '委員会 第2倉庫' },
  { code: 'IY-000308', name: '試用 拡声器', scope: '委員会', owner: '委員会 第1倉庫' },
  { code: 'IY-000309', name: '試用 ホワイトボード', scope: '学内', owner: '学生支援係（合成）' },
  { code: 'IY-000310', name: '試用 発電機', scope: '学外', owner: '合成レンタル商会' },
  { code: 'IY-000311', name: '試用 ガスコンロ', scope: '学外', owner: '合成レンタル商会' },
  { code: 'IY-000312', name: '試用 台車', scope: null, owner: null },
];

/** 足す借り手（既存の 3 団体と合わせて 8）。 */
export const EXTRA_BORROWERS: readonly string[] = ['試用 模擬店C（焼きそば）', '試用 模擬店D（クレープ）', '試用 ステージ企画', '試用 展示企画（写真）', '試用 受付'];

interface LoanStep {
  code: string;
  action: 'borrow' | 'return';
  /** ctx.now から何時間前か。 */
  hoursAgo: number;
  borrower?: string;
  condition?: 'normal' | 'maintenance' | 'damage';
  note?: string;
  /** 区分が未設定の物品は、貸出写真 2 枚の代わりに写真の省略が要る。 */
  photoSkip?: true;
  /** 記録した人（ctx.users の ID）。 */
  by: string;
}

/**
 * 貸出の記録（貸出 11・返却 5）。終わったときの物品：貸出中 6（うち 6 日以上前から出たままが 2、貸出時に破損ありが 1）、
 * 返却済み 2、要確認 2（返却時に問題あり）、まだ貸していない 2（学外）。ホワイトボードは一度戻って別の団体へ貸出中。
 * 時刻の古い順に記録するので、同じ物品の貸出は返却より前になる。
 */
const LOAN_STEPS: readonly LoanStep[] = [
  { code: 'IY-000309', action: 'borrow', hoursAgo: 10 * 24 + 3, borrower: '試用 模擬店B', by: 'u-editor-a' },
  { code: 'IY-000312', action: 'borrow', hoursAgo: 9 * 24 + 5, borrower: '試用 ステージ企画', photoSkip: true, note: '搬入用。荷台に小さな傷あり（以前から）。', by: 'u-editor-c' },
  { code: 'IY-000309', action: 'return', hoursAgo: 9 * 24 + 1, by: 'u-editor-a' },
  { code: 'IY-000306', action: 'borrow', hoursAgo: 8 * 24 + 2, borrower: '試用 ステージ企画', by: 'u-editor-a' },
  { code: 'IY-000306', action: 'return', hoursAgo: 7 * 24 + 4, by: 'u-editor-c' },
  { code: 'IY-000305', action: 'borrow', hoursAgo: 6 * 24 + 6, borrower: '試用 模擬店D（クレープ）', by: FULL_USER_ID },
  { code: 'IY-000307', action: 'borrow', hoursAgo: 5 * 24 + 2, borrower: '試用 模擬店A', by: 'u-editor-a' },
  { code: 'IY-000308', action: 'borrow', hoursAgo: 4 * 24 + 7, borrower: '試用 展示企画（写真）', by: 'u-editor-c' },
  { code: 'IY-000307', action: 'return', hoursAgo: 4 * 24 + 1, by: 'u-editor-a' },
  { code: 'IY-000303', action: 'borrow', hoursAgo: 3 * 24 + 5, borrower: '試用 模擬店C（焼きそば）', condition: 'damage', note: '天幕の右奥の角に 1cm ほどの穴。貸出前からあり。', by: FULL_USER_ID },
  { code: 'IY-000304', action: 'borrow', hoursAgo: 3 * 24 + 4, borrower: '試用 模擬店C（焼きそば）', by: FULL_USER_ID },
  { code: 'IY-000308', action: 'return', hoursAgo: 2 * 24 + 3, condition: 'maintenance', note: '電池ぶたの爪が折れている。音は出る。', by: 'u-editor-c' },
  { code: 'IY-000309', action: 'borrow', hoursAgo: 26, borrower: '試用 展示企画（写真）', by: 'u-editor-a' },
  { code: 'IY-000304', action: 'return', hoursAgo: 22, condition: 'damage', note: '支柱 1 本が曲がって戻ってきた。', by: 'u-editor-c' },
  { code: 'IY-000301', action: 'borrow', hoursAgo: 20, borrower: '試用 本部', by: FULL_USER_ID },
  { code: 'IY-000302', action: 'borrow', hoursAgo: 2, borrower: '試用 受付', by: 'u-editor-a' },
];

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const md5 = (data: Buffer) => createHash('md5').update(data).digest('hex');

function actorOf(users: readonly User[], id: string): Actor {
  const user = users.find((u) => u.id === id);
  return { id, name: user?.displayName ?? '試用スタッフ' };
}

/**
 * submit() が刻んだ記録の時刻を `at` に置き直す。記録の中身（operations.metadata）と控えのファイル（spool の
 * operation.json：大きさとハッシュも）、貸出なら物品の今の貸出（items.current_loan）をそろえる。
 */
function restamp(store: RentalStore, opId: string, at: string): void {
  store.transaction(() => {
    const op = store.get('SELECT item_code,action,metadata FROM operations WHERE id=?', opId);
    if (!op) throw new Error('demo extras: the loan record is missing');
    const archive = JSON.parse(String(op.metadata)) as Record<string, unknown>;
    archive.server_at = at;
    const encoded = canonical(archive);
    store.run('UPDATE operations SET server_at=?,metadata=? WHERE id=?', at, encoded, opId);
    const file = store.get('SELECT path FROM files WHERE operation_id=? AND idx=0', opId);
    if (file) {
      const bytes = Buffer.from(encoded, 'utf8');
      writeFileSync(path.resolve(store.root, String(file.path)), bytes);
      store.run('UPDATE files SET size=?,sha256=?,md5=? WHERE operation_id=? AND idx=0', bytes.length, sha256(bytes), md5(bytes), opId);
    }
    if (op.action === 'borrow') {
      const item = store.get('SELECT current_loan FROM items WHERE code=?', String(op.item_code));
      const loan = item?.current_loan ? (JSON.parse(String(item.current_loan)) as Record<string, unknown>) : null;
      if (loan && loan.operation_id === opId) {
        loan.server_at = at;
        store.run('UPDATE items SET current_loan=? WHERE code=?', canonical(loan), String(op.item_code));
      }
    }
  });
}

/**
 * 物品貸出（個体の台帳）に足す：u-full に rental.admin（と貸出・発行）、物品 12、借り手 5、貸出の記録 16（貸出 11・返却 5）。
 * そのあと備品も足す（addSupplyDemoExtras）。
 * 冪等：台帳の config に印（demo_extras_cards）があるか、物品 IY-000301 があれば（保管済みを含む）個体の台帳には何も
 * 足さない。備品は備品の印で別に判定する。
 * 既存の種（seedRentalDemo）のあとに呼ぶこと：先に u-full へ付与すると、既存の種が u-editor-a・c に権限を付けなくなる。
 */
export function addRentalDemoExtras(store: RentalStore, ctx: DemoExtrasContext): { cards: boolean; supplies: boolean } {
  const cards = addCardExtras(store, ctx);
  const supplies = addSupplyDemoExtras(store, ctx);
  return { cards, supplies };
}

function addCardExtras(store: RentalStore, ctx: DemoExtrasContext): boolean {
  if (marked(store, CARDS_MARK) || store.get('SELECT 1 AS hit FROM items WHERE code=?', EXTRA_ITEMS[0]!.code)) return false;
  mark(store, CARDS_MARK, ctx.now);
  const now = Date.parse(ctx.now);
  // 全権限のペルソナは物品の管理者（RentalAccess.updateAccount と同じく、管理には貸出・発行が付く）。
  store.setPermissions(FULL_USER_ID, ['rental.admin', 'rental.issue', 'rental.loan'], SEED_ACTOR);
  store.addBorrowers([...EXTRA_BORROWERS]);
  store.addItems(EXTRA_ITEMS.map((i): [string, string] => [i.code, i.name]));
  store.transaction(() => {
    for (const item of EXTRA_ITEMS) {
      // 区分が決まった物品は、学外だけ写真が必須（store.ts の prepareSchema と同じ規則）。未設定は null のまま。
      const photoRequired = item.scope === null ? null : item.scope === '学外' ? 1 : 0;
      store.run('UPDATE items SET item_scope=?,item_owner=?,photo_required=? WHERE code=?', item.scope, item.owner, photoRequired, item.code);
    }
  });
  const steps = [...LOAN_STEPS].sort((a, b) => b.hoursAgo - a.hoursAgo);
  for (const step of steps) {
    const at = new Date(now - step.hoursAgo * HOUR).toISOString();
    const version = Number(store.item(step.code).version);
    const receipt = store.submit(
      {
        operation_id: randomUUID(),
        item_code: step.code,
        item_version: version,
        action: step.action,
        borrower: step.action === 'borrow' ? step.borrower! : '',
        condition: step.condition ?? 'normal',
        note: step.note ?? '',
        client_at: at,
        client_read_at: new Date(Date.parse(at) - 5_000).toISOString(),
        ...(step.photoSkip ? { photo_skip: true } : {}),
      },
      [],
      actorOf(ctx.users, step.by),
    );
    restamp(store, receipt.operation_id, at);
  }
  return true;
}

/** 足す備品。先頭の名前が「足し済み」の印。既存の 5 品目と合わせて 10 品目。 */
const EXTRA_SUPPLIES: readonly { name: string; unit: string; kind: 'lend' | 'consumable'; low: number; initial: number; note: string }[] = [
  { name: '試用 カラーコーン', unit: '本', kind: 'lend', low: 4, initial: 20, note: '合成データ。コーンバーと組で使う' },
  { name: '試用 ブルーシート', unit: '枚', kind: 'lend', low: 3, initial: 15, note: '合成データ' },
  { name: '試用 ゴミ袋 45L', unit: '枚', kind: 'consumable', low: 50, initial: 300, note: '合成データ。可燃・不燃で色を分ける' },
  { name: '試用 結束バンド', unit: '本', kind: 'consumable', low: 50, initial: 200, note: '合成データ' },
  { name: '試用 消毒用アルコール', unit: '本', kind: 'consumable', low: 3, initial: 12, note: '合成データ。模擬店の受付に 1 本ずつ' },
];

/**
 * 備品に足す：品目 5（既存と合わせて 10）、貸出 4（うち 1 件は 7 本返却・1 本紛失）、消耗品の使用 2。借り手は
 * EXTRA_BORROWERS（足していなければここで足す）と既存の団体。
 * 冪等：台帳の config に印（demo_extras_supplies）があるか、備品に「試用 カラーコーン」があれば（しまったものを含む）
 * 何も足さない。同じ名前の品目を誰かが先に作っていたら、その品目は作らずに飛ばす（起動を止めない）。
 * 既存の種（seedSupplyDemo）のあとに呼ぶこと：先に呼ぶと、既存の種は備品があるのを見て何も入れなくなる。
 */
export function addSupplyDemoExtras(rental: RentalStore, ctx: DemoExtrasContext): boolean {
  const supplies = new SupplyStore(rental);
  if (marked(rental, SUPPLIES_MARK) || rental.get('SELECT 1 AS hit FROM supply_items WHERE name=?', EXTRA_SUPPLIES[0]!.name)) return false;
  mark(rental, SUPPLIES_MARK, ctx.now);
  rental.addBorrowers([...EXTRA_BORROWERS]);
  const staff = actorOf(ctx.users, 'u-editor-a');
  const full = actorOf(ctx.users, FULL_USER_ID);
  for (const s of EXTRA_SUPPLIES) {
    if (rental.get('SELECT 1 AS hit FROM supply_items WHERE name=? AND archived_at IS NULL', s.name)) continue;
    supplies.createItem({ name: s.name, unit: s.unit, kind: s.kind, low_threshold: s.low, initial_on_hand: s.initial, note: s.note }, full);
  }
  /** 今の版（直前の操作で上がる）。既存の種の品目は名前で引き、見つからなければその行を飛ばす。 */
  const current = (name: string) => supplies.snapshot().items.find((i) => i.name === name) ?? null;
  const lend = (group: string, name: string, qty: number) => {
    const item = current(name);
    if (!item || item.kind !== 'lend' || item.on_hand < qty || item.attachments.length > 0) return;
    supplies.lend({ id: randomUUID(), group, lines: [{ item_id: item.id, qty, expected_version: item.version }] }, staff);
  };
  lend('試用 本部', '試用 カラーコーン', 8);
  const cones = current('試用 カラーコーン');
  if (cones && (cones.lent_by_group.find((g) => g.group === '試用 本部')?.lent ?? 0) >= 8) {
    supplies.giveBack({ id: randomUUID(), group: '試用 本部', lines: [{ item_id: cones.id, qty: 7, lost: 1, note: '1 本はひびが入っていたため廃棄。', expected_version: cones.version }] }, staff);
  }
  lend('試用 ステージ企画', '試用 延長コード 10m', 3);
  lend('試用 模擬店C（焼きそば）', '試用 小机', 4);
  lend('試用 展示企画（写真）', '試用 ブルーシート', 5);
  const bags = current('試用 ゴミ袋 45L');
  if (bags && bags.kind === 'consumable' && bags.on_hand >= 30) supplies.consume({ id: randomUUID(), item_id: bags.id, qty: 30, group: '試用 模擬店D（クレープ）', note: '前日の準備で使用', expected_version: bags.version }, staff);
  const alcohol = current('試用 消毒用アルコール');
  if (alcohol && alcohol.kind === 'consumable' && alcohol.on_hand >= 2) supplies.consume({ id: randomUUID(), item_id: alcohol.id, qty: 2, note: '受付の机に補充', expected_version: alcohol.version }, staff);
  return true;
}

/** 試験用：足す物品のコードと、足す備品の名前、貸出と返却の記録の数。 */
export const RENTAL_EXTRAS = {
  itemCodes: EXTRA_ITEMS.map((i) => i.code),
  supplyNames: EXTRA_SUPPLIES.map((s) => s.name),
  borrows: LOAN_STEPS.filter((s) => s.action === 'borrow').length,
  returns: LOAN_STEPS.filter((s) => s.action === 'return').length,
} as const;
