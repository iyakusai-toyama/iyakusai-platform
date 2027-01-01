import type { AccessManagerRole } from '../../shared/api';
import type { AccountingPermission } from '../../shared/payments';
import type { SettingsSection } from './SettingsView';

/**
 * What each part of the settings is for (2026-12-04), opened with the ? beside its name in the list. Written from what
 * the part does (its panel and its server), in the words of its panel's own introduction. A part without an entry has
 * no ?; a new part adds its line here. Partial on purpose: a part added to SETTINGS_SECTIONS without a line here still
 * builds.
 */
const PART_HELP: Partial<Record<SettingsSection, string>> = {
  account: '自分の名前・所属・ログインID を確認し、学籍番号・パスワード・ログイン用メールを変更します。すべての端末からログアウトすることもできます。',
  mfa: 'パスワードに加えて、パスキー（指紋・顔・PIN）か認証アプリの 6 桁で本人を確かめるようにします。登録すると新しいブラウザでのログインで求められ、Web サイトの編集画面に入るときは必須です。パスキーも認証アプリも使えないときは、ログイン用メールに届くコードで確かめられます。パスキーは、会計・連絡先・メール・パスワード帳を開くときの本人確認にも、パスワードの代わりに使えます。',
  mcp: '自分の AI（Claude など）を統合システムに接続して、自分の権限の範囲でメールを読む・下書きを作る・タスクを読む・作成することを任せます。AI はメールを送信できません。接続の一覧から、いつでも取り消せます。',
  card: '委員カードでログインできるように、このブラウザを登録します。カードをなくしたときは、ここで停止します。',
  theme: 'アプリの色を選びます。若葉・ライト・ダークのほか、まぶしさを抑えたライト（やわらか）・生成り・ダーク（やわらか）があります。この端末のこのブラウザだけに保存されます。',
  notifications: 'メールの承認依頼・公式LINE の新着・掲示板のお知らせを、この端末に通知します。通知に本文は表示されません。',
  signature: 'メールと公式LINE の本文の最後に入る署名を設定します。メールの署名は何通りか用意できます。',
  availability: '自分の Google カレンダーの「予定あり」の時間だけを、タスクの担当を選ぶ欄とカレンダーに表示します。予定の題名や場所は表示されません。',
  connect: '委員会の Google Apps Script（GAS）から、メールと公式LINE の送信を依頼できるようにします。連携ごとに送信元と、すぐに送信するか人が確認してから送信するかを決め、GAS に貼り付けるキーとコードを受け取ります。',
  managers: 'この設定画面で権限（メール・公式LINE・会計・物品など）を付与できる人を決めます。変更できるのはマスター管理者だけです。',
  mail: '受信箱ごとに、内部メモを書ける「編集」と、メールを送信できる「送信」を部局か委員に付与します。送信前の承認（校閲・承認必須）もここで設定します。',
  line: '公式LINE で、内部メモを書ける「編集」と、アプリから送信できる「送信」を、部局か委員に付与します。読むことは委員全員（臨時スタッフを除く）ができます。',
  accounting: '会計の「会計を見る」「請求と入金の確定」「証憑を入れる」を、部局か委員に付与します。',
  rental: '物品貸出で、誰が貸出・返却をし、誰が発行・台帳の変更をするかを決めます。全員を物品管理者にする設定もあります。',
  siteroles: 'Webサイトの編集画面（WebGenEngine）に、統合システムのアカウントで入れる人と役割（管理者・編集者・書き手）を決めます。役割のある委員には「Webサイト」タブが出ます。',
  features: 'しばらく使わない機能（今は物品貸出）を停止したり、再開したりします。停止しても記録と権限は消えません。',
  featureconfig: '公式LINE の月の送信の上限とグループへの送信、議事録の録音を残す日数、権限管理者だけに表示するメールの送信元を変更します。保存するとすぐ反映されます。スケジュールの共有の接続確認もここで行います。',
  assignments: '部・局・課と役職の一覧と、委員の所属と役職を決めます。変更できるのはマスター管理者だけです。',
  roles: 'Discord のロールごとに、このアプリでの部署を決めます。部局に付与した権限もこの対応で決まり、変更できるのはマスター管理者だけです。',
  names: '委員ごとに、アプリの画面と Bot に表示する氏名を決めます。開けるのはマスター管理者だけです。',
  registration: '新しい委員の一括登録を受け付ける期間、利用登録させない共用の Discord アカウント、臨時スタッフのアカウントの番号帯を決めます。開けるのはマスター管理者だけです。',
  dayof: '医薬祭の当日の期間と、本部からの連絡を投稿できる人（当日の発信者）を決めます。期間中はホームのいちばん上に「当日」の欄が出ます。',
  loginmail: '委員ごとに、ログインに使えるメールアドレスを登録します。登録した人は、Discord や Bot が止まっていても、そのアドレスでログインできます。',
  mfaadmin: '2段階認証の手段をすべて無くした委員の 2段階認証を、本人からの依頼であることを確かめてから解除します。本人のログイン用メールに知らせが届きます。権限設定者・マスター管理者の分はマスター管理者だけが解除できます。',
  oidc: '統合システムのアカウントでログインできるサイト（Webサイトの編集画面の WebGenEngine など）を登録します。戻り先の URL と、役割の渡し方を決めます。委員会のサイトには、同意の画面を出さない設定と、「Webサイト」タブの開くボタンと「サイトを見る」ボタンの URL も入れられます。開けるのはマスター管理者だけです。',
  login: '委員ごとの最後のログイン・最後のアクセスと失敗の回数、ログイン・登録の記録を見ます。身に覚えのないログインや、ログインできない人の原因を確認するところです。',
  screens: 'いまアプリを開いている委員の画面を、入力の途中も含めて見ます。操作の説明をしながら同じ画面を見たいときや、困っている人の画面を確かめたいときに使います。見るだけで、代わりに操作はできません。見られている人の画面にはそのことが出て、だれがだれの画面を見たかはログインの記録に残ります。開けるのはマスター管理者だけです。',
  system: 'アプリが動いているサーバーの CPU・メモリ・ディスクの空きなどを見ます。アプリが遅い・止まるときの手がかりになります。',
  watch: 'Bot の AI・内部の証明書・メールの取り込み・バックアップなど、止まっても気づきにくいもの、任意の機能（公式LINE・議事録など）が設定の誤りで停止していないか、ドメインや契約の期限を 1 か所で確認します。ドメインや契約の期限（外の期限）は、ここで登録します。',
  update: '統合アプリを、GitHub の main にある新しい版に更新します。今の版・入る変更・物品画面への影響を確認してから、パスワードを入力して依頼します。開けるのはマスター管理者だけです。',
  claude: 'Bot・タスク候補の抽出・議事録の要約が使う Claude の長期トークンを入れ替えます。貼り付けたトークンは画面に表示されず、試しの問い合わせで確認できなければ前の設定に戻ります。',
  bank: '委員会の口座（GMOあおぞらネット銀行）の残高と入出金明細を、会計に取り込むための接続です。照会だけで、振込などはできません。',
  rollover: '役員が替わるときに、年に一度使います。団体の台帳と毎年の予定を次の年度へ引き継ぎ、残っているタスク・権限・引き継ぎの資料を確認します。',
  directory: '試用の構成にだけある画面です。会員資格を解除する・利用を停止するなどを模擬して、ログインへの影響を確認します。',
};

/** The synthetic composition's 受信箱の権限 (AdminPanel) is another screen under the same key as the committee's メールの権限. */
const INBOX_ACCESS_HELP = '試用の構成の画面です。受信箱ごとに、誰が閲覧・編集できるかを決めます。';

export function partHelp(key: SettingsSection, o: { committeeMail: boolean }): string | undefined {
  if (key === 'mail' && !o.committeeMail) return INBOX_ACCESS_HELP;
  return PART_HELP[key];
}

/** The ticks of the mail and official LINE grants (MailAccessPanel), by its kinds. */
export const MAIL_TERM_TEXT: Partial<Record<'edit' | 'send' | 'review' | 'approval', string>> = {
  edit: '内部メモを追加し、対応期限・回答期限を付けられます。メールを読む・ラベルを付ける・担当者や対応状況を変更することは、委員全員ができます。',
  send: 'その受信箱のアドレスを差出人にして、アプリからメールを送信できます。対応期限・回答期限も付けられます。',
  review: '承認待ちのメールを、承認して送信（日時の指定もできます）・編集・差し戻しできます（自分が書いたメールは除く）。校閲者がいる受信箱では、送信権限の無い委員も承認を依頼できます。',
  approval: '送信権限があっても、その人がこの受信箱から送信するメールは、必ず校閲者の承認を待ちます（1 年生など）。',
};

/** The official LINE has no approval: 校閲・承認必須 are never shown for it. */
export const LINE_TERM_TEXT: Partial<Record<'edit' | 'send' | 'review' | 'approval', string>> = {
  edit: '内部メモを追加できます。読む・ラベルを付ける・担当者や対応状況を変更することは、委員全員（臨時スタッフを除く）ができます。',
  send: 'アプリから公式LINE でメッセージを送信できます。',
};

/** The 部局 mark beside a tick: the same text as its tooltip, which a phone never shows. */
export const VIA_DEPARTMENT_NOTE = '「部局」の印は部局に付与した権限で、その部局の委員全員（あとから入った人も）が持ちます。解除は「部局ごと」の欄で行います。';

/**
 * The ticks and choices of the other grants, by the key the panel names them with (the panel keeps the names, so a
 * name changes in one place). A key without a text is left out of the list of meanings.
 */
export const ACCOUNTING_TERM_TEXT: Partial<Record<AccountingPermission, string>> = {
  'accounting.view': '請求・入金の一覧を見て、CSV で書き出せます。',
  'accounting.confirm': '請求を作成する・明細を取り込む・入金を確定することができます。確定できる人は、見ることと証憑を入れることもできます。',
  'accounting.filebox': '会計の「証憑」に、領収書・請求書の写真や PDF をアップロードできます。「会計を見る」が無い人は、自分がアップロードした証憑だけを閲覧できます。「請求と入金の確定」がある人は、これが無くても入れられます。',
};

/**
 * rental.loan, rental.issue and rental.admin on the server, as the panel combines them into one choice (rental/routes.ts:
 * loans and returns and the supplies need rental.loan; the issuer, the planned borrowers and the card history need
 * rental.issue; the ledger reset and taking over an unfinished issue need an administrator).
 */
export const RENTAL_ROLE_TEXT: Partial<Record<'none' | 'loan' | 'issue' | 'operator' | 'admin', string>> = {
  none: '物品の画面を使いません（タブも出ません）。',
  loan: '団体への物品の貸出と返却、消耗品の貸出と回収をします。',
  issue: '発行の画面で物品を台帳に登録してラベル（QR・カード）を作成することと、貸出予定（どの物品をどの団体に貸すか）の登録、物品の削除（元に戻せます）をします。',
  operator: '上の 2 つの両方です。',
  admin: '上の 2 つに加えて、物品台帳のリセットと、途中で止まった発行の引継ぎができます。',
};

/** What either of rental.loan and rental.issue allows (the READ routes of rental/routes.ts). */
export const RENTAL_COMMON_NOTE = '貸出・返却と発行・台帳変更のどちらか一方があれば、物品と団体を見ること、団体の登録、物品の情報の修正はできます。';

export const MANAGER_ROLE_TEXT: Partial<Record<AccessManagerRole, string>> = {
  none: '権限を付与することはできません（ふつうの委員）。',
  setter: 'この設定画面で、メール・公式LINE・会計・物品などの権限を付与できます。',
  master: '権限設定者を兼ね、権限設定者とマスター管理者も選べます。権限設定者とマスター管理者のログイン用メールも変更できます。',
};

/** [name, meaning] for TermsHelp, in the order of the panel's own list, leaving out what has no text. */
export function termsOf<K extends string>(names: readonly (readonly [K, string])[], text: Partial<Record<K, string>>): [string, string][] {
  return names.flatMap(([key, name]) => (text[key] ? [[name, text[key]] as [string, string]] : []));
}
