// What makes a write of the single-entry book stop, and the answer each feature's API gives for it (409 conflict or
// 422 validation, with the same Japanese text everywhere). Input errors of the format are BooksValidationError (422).

export type LedgerRefusal =
  | 'conflict'
  | 'voided'
  | 'not_voided'
  | 'not_owner'
  | 'linked'
  | 'item_bound'
  | 'source_taken'
  | 'owner_taken'
  | 'item_settled'
  | 'line_linked'
  | 'tx_linked'
  | 'line_duplicate'
  | 'not_linked'
  | 'ledger_inactive'
  | 'ledger_has_new'
  | 'switched'
  | 'closed_period'
  | 'account_unknown'
  | 'account_inactive'
  | 'account_not_money'
  | 'category_kind'
  | 'reclass_kinds'
  | 'held_accrual'
  | 'held_item'
  | 'year_change'
  | 'item_overpaid'
  | 'item_direction'
  | 'kind_not_supported'
  | 'before_opening'
  | 'line_amount'
  | 'line_direction'
  | 'too_many'
  // the switch (P1, switch.ts)
  | 'plan_changed'
  | 'switch_blocked'
  | 'conversion_check'
  | 'not_switched';

export class LedgerRefused extends Error {
  constructor(readonly reason: LedgerRefusal) {
    super(reason);
  }
}

export const LEDGER_REFUSALS: Record<LedgerRefusal, { code: 'conflict' | 'validation'; message: string }> = {
  conflict: { code: 'conflict', message: 'ほかの人が先に変更しました。再読み込みしてから、もう一度操作してください。' },
  voided: { code: 'conflict', message: 'この取引（項目）は取り消されています。再読み込みしてください。' },
  not_voided: { code: 'conflict', message: 'この取引は取り消されていません。再読み込みしてください。' },
  not_owner: { code: 'conflict', message: 'この取引は、作った画面（立替精算・入金確認・現金・明細など）で修正します。' },
  linked: { code: 'conflict', message: '明細の行と結び付いています。先に明細との結び付けを解除してください。' },
  item_bound: { code: 'conflict', message: '立替・請求などの返金・入金で作った取引です。金額や発生日を修正するときは、取り消してからもう一度返金・入金してください。' },
  source_taken: { code: 'conflict', message: '同じ元の記録から作った取引が、もう帳簿にあります。再読み込みしてください。' },
  owner_taken: { code: 'conflict', message: '同じ記録の項目が、もう一覧にあります。再読み込みしてください。' },
  item_settled: { code: 'conflict', message: 'この項目には返金・入金の取引があります。先にその取引を取り消してください。' },
  line_linked: { code: 'conflict', message: 'この明細の行は、もう取引と結び付いています。再読み込みしてください。' },
  tx_linked: { code: 'conflict', message: 'この取引は、もうほかの明細の行と結び付いています。' },
  line_duplicate: { code: 'conflict', message: '同じ銀行の行が、ほかの取り込み（入金確認か明細）でもう結び付いています。二重に記帳しないよう、そちらを確認してください。' },
  not_linked: { code: 'conflict', message: 'この明細の行は結び付いていません。再読み込みしてください。' },
  ledger_inactive: { code: 'conflict', message: '帳簿はまだ単式に切り替わっていません。今の帳簿に記帳してください。' },
  ledger_has_new: { code: 'conflict', message: '切り替えのあとに単式の帳簿へ登録した記録があるので、前の帳簿に戻せません。' },
  switched: { code: 'conflict', message: '帳簿は単式に切り替わりました。前の帳簿（仕訳）は読むだけです。' },
  closed_period: { code: 'conflict', message: '締めた期間の取引・項目は変えられません。締めの日を確認してください。' },
  account_unknown: { code: 'validation', message: '口座か科目が見つかりません。科目の設定を再読み込みしてください。' },
  account_inactive: { code: 'validation', message: '無効の口座・科目は選べません。科目の設定で有効に戻してください。' },
  account_not_money: { code: 'validation', message: '口座には「口座（現金・預金）」の印がある科目を選んでください。' },
  category_kind: { code: 'validation', message: '科目には、収入か支出の科目（または預り金・仮受金・仮払金）を選んでください。' },
  reclass_kinds: { code: 'validation', message: '付け替えは、収入どうし・支出どうしの科目のあいだと、預り金・仮受金と収入の科目のあいだ、仮払金と支出の科目のあいだだけです。' },
  held_accrual: { code: 'validation', message: '預り金・仮受金・仮払金の取引は、発生日を日付と同じにしてください。' },
  held_item: { code: 'validation', message: '立替・請求などの返金・入金の取引は、預り金・仮受金・仮払金の科目にできません。' },
  year_change: { code: 'validation', message: '発生日の年度は変更できません。取り消して入力し直してください。' },
  item_overpaid: { code: 'validation', message: '一覧の項目の残りより多くは返金・入金できません（項目の金額を、返金・入金した合計より小さくもできません）。' },
  item_direction: { code: 'validation', message: '未収は収入、未払は支出の取引で減らします。' },
  kind_not_supported: { code: 'validation', message: '仮払・預りはまだ登録できません。' },
  before_opening: { code: 'validation', message: 'その口座の期首（起点）の日より前の取引です。日付か期首の日を確認してください。' },
  line_amount: { code: 'validation', message: '結び付ける取引の金額の合計が、明細の行の金額と合いません。' },
  line_direction: { code: 'validation', message: '明細の行と取引の、口座か入金・出金の向きが合いません。' },
  too_many: { code: 'validation', message: `一度に扱える数を超えています。分けてください。` },
  plan_changed: { code: 'conflict', message: 'プレビューのあとに帳簿か決めた内容が変わりました。プレビューを再読み込みしてから、もう一度切り替えてください。' },
  switch_blocked: { code: 'conflict', message: '切り替えを止めているものが残っています。プレビューの「切り替えを止めているもの」を先に片付けてください。' },
  conversion_check: { code: 'conflict', message: '変換したあとの確認（口座ごとの日ごとの残高・件数）が合わなかったので、切り替えをやめて元に戻しました。' },
  not_switched: { code: 'conflict', message: '帳簿はまだ単式に切り替わっていません。' },
};
