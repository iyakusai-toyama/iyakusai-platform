import { jstDay, type ExternalDeadline } from '../../shared/watch.js';
import { newDeadlineId, type DeadlinesStore } from '../ops/watch-store.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層：設定 › 期限と見張り の「外の期限」（demo では空）。名前はすべて架空（「（合成）」付き）。
// 期限の日付は ctx.now の日本の日付からの相対で、知らせの段階（7 日以内・30 日以内・それより先・過ぎた）が混ざるようにする。
// WatchService は作ったときに自分の DeadlinesStore でファイルを一度だけ読むので、渡すのは `watch.deadlines`
// （別に new DeadlinesStore(dir) して書くと、画面は空のまま残り、次の保存で上書きされる）。

const DAY = 86_400_000;

/** 足す期限（日数は ctx.now の日からの相対）。 */
const DEADLINES: readonly { name: string; inDays: number; note: string }[] = [
  { name: '会場の使用許可の申請（合成）', inDays: -2, note: '合成データです。期限を過ぎた例。窓口に遅れの連絡をする。' },
  { name: 'メール配信サービスの年間契約（合成）', inDays: 5, note: '合成データです。更新するか、無料の枠に戻すかを決める。' },
  { name: '外部サイトの証明書（合成）', inDays: 12, note: '合成データです。自動更新が止まっていないか確かめる。' },
  { name: '委員会サイトのドメイン（合成）', inDays: 45, note: '合成データです。自動更新はオフ。会計課に支払いを頼む。' },
  { name: 'VPS の契約更新（合成）', inDays: 80, note: '合成データです。年払い。' },
  { name: 'デザインツールの団体プラン（合成）', inDays: 150, note: '' },
];

/**
 * 外の期限を 6 件入れる（過ぎた 1・7 日以内 1・30 日以内 1・それより先 3）。保存したのは u-full（3 日前）。
 * 冪等：一覧が一度でも保存されていれば（version > 0）、または読めないファイルがあれば、何もしない。
 * `deadlines` が null（保存先が無い）なら何もしない。
 */
export function addWatchDemoExtras(deadlines: DeadlinesStore | null, ctx: DemoExtrasContext): boolean {
  if (!deadlines) return false;
  const current = deadlines.current();
  if (current.version !== 0 || current.unreadable !== null) return false;
  const now = Date.parse(ctx.now);
  const items: ExternalDeadline[] = DEADLINES.map((d) => ({ id: newDeadlineId(), name: d.name, date: jstDay(now + d.inDays * DAY), note: d.note }));
  deadlines.replace(items, FULL_USER_ID, new Date(now - 3 * DAY).toISOString(), current.version);
  return true;
}
