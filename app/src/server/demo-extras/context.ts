import type { User } from '../domain/types.js';

// デモの追加層（2026-12-16）: 全権限のペルソナ u-full と、各機能に足すそこそこの量の合成データ。
// demo モードの `SMM_DEMO_DATA` が basic でないとき（既定）だけ composeServer が入れる。層を切れば今までと同じデモになる。
// 既存の合成データ（SAMPLE_* と各 seed*）には手を付けず、ここから足す。足す関数はどれも、起動のたびに呼ばれても
// 2 回目からは何も足さない（印のデータの有無で決める）。日付は起動時刻 `now` からの相対（公開デモは毎日組み直す）。
// 人・団体・アドレスはすべて架空。アドレスは予約ドメイン（.example・.invalid）だけ。

/** 全権限のペルソナの ID。利用者の並びの最後に置く（「最初の管理者」を選ぶ既存の種の作成者を変えないため）。 */
export const FULL_USER_ID = 'u-full';

/**
 * 全権限のペルソナ。権限管理（canManageAccess）に加えて、合成の受信箱 3 つと公式LINE 3 件の編集、会計・物品・パスワード帳の
 * 管理、タスクの両委員会の管理を持つ。権限管理だけのデモ管理者（u-admin、メールは読めない。要件 R13）はそのまま残す。
 * roleLabel は部署としても読まれる（shared/mailbox.ts の departmentsOfLabel）ので、実在の部署名の形にする。
 */
export const FULL_USER: User = {
  id: FULL_USER_ID,
  displayName: '全権限デモ',
  roleLabel: '役員会',
  email: 'full@staff.invalid',
  canManageAccess: true,
};

/** メールの送信（mail-send.ts）のフォルダ。デモのデータのフォルダの下に置く。 */
export const DEMO_MAIL_DIR = 'demo-mail';

/** 議事録（minutes.ts）のフォルダ。デモのデータのフォルダの下に置く。 */
export const DEMO_MINUTES_DIR = 'demo-minutes';

/**
 * デモの議事録の録音を残す日数（本番の minutes.json の audioRetentionDays にあたる値）。設定 › 機能の設定 の最初の値で、
 * 画面からはこれより短くだけできる（feature-settings.ts）。
 */
export const DEMO_MINUTES_RETENTION_DAYS = 90;

/** 追加層の関数に渡すもの。 */
export interface DemoExtrasContext {
  /** この起動の時刻（ISO 8601）。追加のデータの日付はこれからの相対で作る。 */
  now: string;
  /** デモの利用者（u-full を最後に含む）。 */
  users: readonly User[];
}
