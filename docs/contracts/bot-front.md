# 統合アプリの「Bot」タブと IyakusaiBot の取り決め

統合アプリの「Bot」タブから、IyakusaiBot の質問（`/ask`）・文書の起草（`/doc`）・リマインド・タスク候補の承認を使うための取り決めです。タスク画面の起票支援（概略からタスクの分け方と担当の案を作る、§9）も同じ仕組みを使います。
節の番号はソースのコメントから参照しているので、変えないでください。ここに書く ID や値はすべて例です。

## 1. 全体の形

```text
ブラウザ ─> 統合アプリ  /api/assistant/*          ← §4（ブラウザ向け）
              │ 署名付き（svc-auth/v1・client "web-gateway"・actor "discord-<ID>"）
              ▼
Bot ホストのタスク API に同居する Bot の連携口  /api/integration/v1/assistant/*   ← §3
              │ 読む：リマインドの写し・タスク候補の台帳・ジョブ表
              │ 書く：ジョブ表だけ（受け付け）
              ▼
ジョブ表（SQLite、WAL）
              ▲ 2 秒ごとに受け取る
IyakusaiBot の Assistant Cog（Bot のプロセスの中）
   ask       → Discord の /ask と同じ処理をそのまま実行（同じ劣化の段階・同時実行の枠・使用量の記帳）
   doc       → Discord の /doc と同じ処理をそのまま実行
   remind    → リマインドの保存（書くのは Bot だけ）。通知は Discord のリマインドと同じく Bot が出す
   screening → Discord のタスク候補のボタンと同じ処理を呼ぶ。Discord の候補の投稿も同じく書き換わる
   taskdraft → /doc と同じ AI で、概略からタスクの分け方と担当の案を作る（§9）。Discord には投稿しない
   → 結果をジョブ表に書き戻す。ask・doc は共有用のチャンネル（設定 share_channel_id）にも投稿する
     （post_to_discord = false のときは投稿せず、history_dir があれば共有ドライブへ書き出す。§2）
```

- **書くのは 1 か所**：リマインド・候補の台帳・タスク DB を書くのは Bot のプロセスだけ。連携口はジョブを受け付けて、結果を読むだけ。
- **連携口は遅い記憶装置に触れない**：リマインドの保存先がネットワーク上のドライブにある構成では、ドライブが止まると同じプロセスのタスク API まで止まる。そこで、リマインドの一覧と件数は、Bot がジョブ表の `reminder_snapshot` に書き出した写し（30 秒ごとと、変更の直後）から返す。候補の台帳（ローカルの SQLite）は読み取り専用（`mode=ro`）で読む。
- **連携口がタスク API を巻き込まない**：待つルート（§3-3 の「最大 8 秒待つ」）は同時に 4 本まで（超えたら待たずに 202）。進み具合の問い合わせ（2〜3 秒ごと）での委員の確認はキャッシュから返し、Discord を呼ばない（キャッシュが切れたときだけ 1 回）。
- Discord との同期は「Bot が実行して Discord に出す」ことで成り立たせる。アプリだけに残るものは作らない（ask・doc は共有用のチャンネル、リマインドは Discord の通知、候補は元の投稿の書き換え）。
  - 例外（2026-11-21）：`[assistant] post_to_discord = false` のとき、ask・doc・image は共有用のチャンネルに出さない。結果はアプリの「最近の依頼」（委員全員分・§3-3）に残り、`history_dir` を設定すれば Bot が共有ドライブ（`_目録/Bot履歴/`）へ月ごとに書き出す（`history_export.py`）。タスク候補の `post_to_discord = false`（2026-11-20）と同じ考え方。リマインドの通知と、アプリからの個人あての知らせ（DM が届かない人へのメンション）は、届けることが目的なので変えない。
- Bot が止まっていると、ジョブは `queued` のまま。アプリは「Bot が応答していません」と出す（§3-3 の `bot` 欄）。
- 画像の作成（`image`）は型に残しているが、いまの Bot は使えない（`features.image=false` を返し、`image_enabled = true` では起動しない）。
- 「似た質問」は、アプリから出した質問だけが対象（Discord の `/ask` の履歴は含まない。§7）。

## 2. 設定（Bot ホストの `config.toml`、0600）

```toml
[assistant]
enabled = true
store_path = "/home/<user>/.iyakusai/assistant/assistant.sqlite3"   # 絶対パス。ローカルのディスク
files_dir = "/home/<user>/.iyakusai/assistant/files"                # 生成した文書。ローカルのディスク
share_channel_id = 1000000000000000001        # アプリから出した ask・doc を投稿するチャンネル
reminder_channel_ids = [1000000000000000001, 1000000000000000002]   # アプリのリマインドの通知先の候補（先頭が既定）
poll_sec = 2
image_enabled = false
post_to_discord = true                         # false: ask・doc・image を share_channel_id に投稿しない（2026-11-21）
history_dir = "/home/<user>/iyakusai/<ドライブ>/_目録/Bot履歴"   # 省略可。ask・doc・image の履歴の書き出し先
```

- `post_to_discord`：既定は `true`（今までどおり投稿する）。真偽値でない値は起動で止める。`false` でも `share_channel_id` は必須（依頼者のメンバー情報と権限を、このチャンネルで確かめるため。見えなければ今までどおり `UNAVAILABLE`）。`false` のとき、`/assistant/meta` の `shareChannel` は `null`（アプリは「#… にも投稿されます」を出さない）、ジョブの `discordUrl` も `null`。画像の SVG はどこにも残らない（PNG だけがジョブ表に残る）。
- `history_dir`：Bot が 10 分ごとに、完了・失敗した ask・doc・image を `YYYY-MM.md`（人が読む）・`YYYY-MM.jsonl`（1 行 1 依頼）・`files/<ジョブ>/`（生成物の写し）に書き出す。新しく終わった依頼がある月だけを作り直す。taskdraft（本人だけが読む）・remind・screening・取り消しは入れない。依頼者は表示名だけ（Discord の ID は書かない）。親フォルダが無いか空のとき（ドライブのマウントが外れて、空のマウント先だけが残ったとき）は書かない。カーソルはジョブ表の隣（`<store_path>.history-export.json`）。手で流すときは `python -m iyakusai_bot.history_export --store … --files … --out … [--full]`。置き場は Bot の既定の検索範囲（ミラーの `PLAIN_GLOBS`・`MSG_GLOBS`、`DEFAULT_DIGEST_ROOTS`、意味検索の `DIGEST_ROOTS`）に入らないので、`[knowledge] digest_roots` に足さない限り、Bot が自分の過去の答えを資料として読むことはない（#bottest の収集分は今も読む）。裏を返すと、投稿しない設定にしたあとのアプリ発の質問と答えは、Bot の検索には載らない。前の回の書き出しが終わらないうち（ドライブが固まったとき）は、周期ごとに warning を 1 行残して飛ばす。

- 1 人が同時に頼める件数に上限は無い（2026-12-31 まで `max_active_per_user` で 3 件。書いてあっても読み捨てる）。同時に動くのは ask・doc・taskdraft が 2 本、image が `[image] max_concurrent` 本で、残りは受けた順に待つ。
- `[assistant] enabled = false` か節が無ければ、Cog を読み込まない（従来どおりの Bot）。連携口は 404 を返す。
- タスク API の設定（JSON）に `assistant_enabled: true` を足すと、連携口が有効になる（無ければ 404）。
- 統合アプリの側は `SMM_ASSISTANT_MODE=on`（タスク API の URL と鍵を共用する）。

## 3. Bot ホストの連携口（タスク API に同居）

共通：タスク API と同じ TLS・署名・接続元の制限・Host の照合。actor が委員であることを確かめる（タスクの集計と同じ確かめ方。10 分のキャッシュを使い、要求ごとに Discord を何度も呼ばない）。委員でなければ 403 `FORBIDDEN`。
エラーの形はタスク API と同じ `{"error":{"code","message"}}`。`message` は利用者に見せてよい日本語。

### 3-1. 型

```ts
type JobKind = 'ask' | 'doc' | 'image' | 'remind' | 'screening' | 'taskdraft';
type JobState = 'queued' | 'running' | 'done' | 'failed' | 'canceled';

interface Job {
  id: string;                 // "j_" + 20 文字（[a-z0-9]）
  kind: JobKind;
  op: string | null;          // remind: create/done/delete、screening: ok/ng/done/undo/return、ほかは null
  state: JobState;
  actor: { id: string; name: string };     // id は "discord-<ID>"、name は表示名
  input: Record<string, unknown>;          // 受け付けた入力（§3-4 の形）
  progress: { phase: string; text: string } | null;   // 実行中だけ。text は Discord の進み具合の表示と同じ文
  result: JobResult | null;   // done のときだけ
  error: { code: string; message: string } | null;   // failed のときだけ
  discordUrl: string | null;  // 共有用のチャンネルなどに出した最初のメッセージ（ask・doc）
  createdAt: string; startedAt: string | null; finishedAt: string | null;   // ISO 8601（+09:00）
}

interface JobResult {
  text: string;               // 本文（Discord の Markdown。-# の小さい行を含む）
  files: { name: string; mime: string; size: number; url: string }[];   // url は §3-3 の files の相対パス
  reminder?: Reminder;        // remind
  message?: string;           // remind・screening の結果の一文
  taskNumber?: number | null; // screening の ok
  draft?: TaskDraft;          // taskdraft（§9-3）
}
```

### 3-2. 一覧と入力の決まり

| 項目 | 値 |
|---|---|
| ask の model | `auto`（既定）・`sonnet`・`opus` |
| ask の effort | `auto`（既定）・`low`・`medium`・`high`・`xhigh` |
| ask の format | `null`（本文）・`docx`・`md`・`txt` |
| doc の docType | `request`（依頼文（対外））・`notice`（お知らせ）・`report`（報告書）・`minutes`（議事録のたたき台）・`mail`（メールの文面）・`free`（自由） |
| doc の model | `auto`・`sonnet`・`opus` |
| image の aspect | `1:1`（既定）・`16:9`・`9:16`・`4:3`・`3:4` |
| remind の repeat | `none`・`daily`・`weekly`・`monthly` |

使えるモデルは `GET /assistant/meta` の `models` で決まります。そこに無いモデルは 400 `MODEL_UNAVAILABLE`。

### 3-3. ルート

| メソッド・パス | 内容 |
|---|---|
| GET `/assistant/meta` | `{ features:{ask,doc,image,remind,screening:boolean}, models:[{id,label,ask:boolean,doc:boolean}], docTypes:[{id,label}], reminderChannels:[{id,name}], shareChannel:{id,name}\|null, isAdmin:boolean, bot:{alive:boolean, lastSeenAt:string\|null} }`。`bot.alive` は Cog の生存の記録（30 秒以内） |
| GET `/assistant/summary` | ホーム用。`{ pendingCandidates:number, reminders:{overdue:number, today:number, upcoming7d:number} }`。`pendingCandidates` は承認待ち（posted）の候補の件数、`reminders` は自分が登録者か対象の未完了 |
| POST `/assistant/jobs` | `{clientOperationId, kind:'ask'\|'doc'\|'image'\|'taskdraft', input}` → 202 `{job}`。同じ actor・同じ clientOperationId なら同じジョブを返す |
| GET `/assistant/jobs/<id>` | `{job}`。ask・doc は委員なら誰でも読める（共有用のチャンネルに出ているため）。remind・screening・taskdraft は本人だけ |
| GET `/assistant/jobs?kind=ask&mine=1&limit=20&before=<id>` | `{jobs:[Job], next:string\|null}`。新しい順。`mine` を省くと全員の ask・doc |
| GET `/assistant/similar?q=<質問>` | `q` は 1000 字まで（長い質問は、アプリが頭の 1000 字だけを渡す）。`{jobs:[{job, score}]}`。完了した ask から、文字の 2-gram の類似度 0.35 以上の上位 5 件 |
| POST `/assistant/jobs/<id>/cancel` | 本人の `queued` だけ取り消せる。`{job}` |
| GET `/assistant/files/<jobId>/<name>` | 生成物の本体（`Content-Type` と `Content-Disposition: attachment`）。最大 20 MB |
| GET `/assistant/members` | `{members:[{id:"discord-<ID>", name}]}`。リマインドの対象を選ぶため（委員だけ） |
| GET `/assistant/reminders?scope=mine\|all` | `{reminders:[Reminder], snapshotAt:string\|null}`。`mine` は自分が登録者か対象のもの。未完了だけ、期限の早い順。**Bot が書き出した写し（`reminder_snapshot`）から返す**。写しが 3 分より古ければ、`snapshotAt` で古さを示す（アプリは「◯分前の情報」と出す） |
| POST `/assistant/reminders` | `{clientOperationId, text, due, targetId?, repeat?, channelId?}` → ジョブを作り、最大 8 秒待つ。終われば 200 `{job}`（`job.result.reminder`）、終わらなければ 202 `{job}` |
| POST `/assistant/reminders/<id>/done` | `{clientOperationId}`。同上 |
| POST `/assistant/reminders/<id>/delete` | `{clientOperationId}`。同上 |
| POST `/assistant/notices` | 個人あての知らせ（2026-11-11）。`{clientOperationId, targetIds:["discord-<ID>", …], text}` → Bot が `text` を各対象に DM で送る。対象は 1〜200 人（旧版は 30 人）で、委員でない人は外して残りに送る（全員が委員でなければ 400）。アプリは旧版にも届くよう 30 人ずつに分けて呼ぶ（`clientOperationId` は組ごとに別。2 組目からは後ろに `:2`・`:3` …が付く）。`text` は 1〜1900 字（旧版は 500 字、改行可）。ジョブは `remind` の `op:"notice"`（リマインドは作らない）。最大 8 秒待つ（同上）。Bot が知らせを扱えない版なら 400 `FEATURE_UNAVAILABLE` |
| GET `/assistant/candidates?state=open\|recent` | `{candidates:[Candidate], screening:ScreeningStatus\|null}`。open は承認待ち（posted）と、自動で起票したもの（created・auto）のうち差し戻せるもの。2026-12-12 から、自動で起票したもののうちタスクがもう完了しているものは open に出さない（差し戻す・誤起票として閉じるを押してもタスクは変わらず、候補の記録だけが事実と違ってしまうため。タスクの状態を読めない・タスクが見つからないときは出す）。`/assistant/summary` の `pendingCandidates` は、このうち承認待ち（posted）だけの件数（2026-12-24。それまでは open の件数で、自動で起票したものがタスクの完了まで残り続けた）。recent は直近 7 日のすべての状態。`screening` は抽出の今の状態と前回の結果（2026-12-07・§11）。古い Bot・台帳のその部分を読めないときは null |
| POST `/assistant/candidates/<id>/<action>` | action は `ok`・`ng`・`done`・`undo`・`return`。`{clientOperationId, comment?}`（return は comment が必須・10000 字まで。Discord の入力欄は 4000 字まで）。最大 8 秒待つ（同上）。`done`（2026-12-12）は承認待ちの候補を「完了済み」として閉じる。台帳では `ng` と同じ閉じ方（posted → rejected・判定 ng）で、判定の記録の related に目印 `done` を付けるだけ（状態と判定の種類は増やさない）。判定記録.tsv と抽出の AI に渡す一覧では「完了済み」と出る。権限は `ng` と同じ種類。Discord のボタンには無い |
| POST `/assistant/screening/run` | タスク候補の抽出を手で始める（2026-12-07・§11）。`{clientOperationId, roster?}`（`roster` は RACI の案の名簿・2026-12-19・§12。`screeningRaci` の Bot だけ。ほかは 400）。ジョブは `screening` の `op:"run"`（input は `{}`。名簿を添えたときは `{roster}`）。最大 8 秒待つ（同上）。手で始められない Bot なら 400 `FEATURE_UNAVAILABLE` |
| POST `/assistant/ai-model` | AI のモデルの切り替え（2026-11-21・§10）。`{clientOperationId, model}` → 200 `{change:{id, state:'done', model, previous}}`、Bot がまだなら 202 `{change:{id, state:'pending', model}}`。役員だけ |

```ts
interface Reminder {
  id: number; text: string; due: string;   // ISO（+09:00）
  repeat: 'none' | 'daily' | 'weekly' | 'monthly';
  creator: { id: string; name: string }; target: { id: string; name: string };
  channel: { id: string; name: string } | null;
  canComplete: boolean; canDelete: boolean;   // いつも true。完了・削除は委員なら誰でもできる（2026-12-31）。前の版のアプリが読むので残している
}

interface Candidate {
  id: number; state: string; decision: string | null;   // 台帳の値（posted / created / rejected / returned / revised / undone …）
  title: string; description: string; deadline: string | null;
  departments: string[];                 // 部局のタグ
  assigneeName: string | null;
  sources: { label: string; excerpt: string }[];   // 個人情報は台帳と同じく伏せ字のまま
  taskNumber: number | null;
  discordUrl: string | null;             // 候補の投稿
  createdAt: string;
  actions: ('ok' | 'ng' | 'done' | 'undo' | 'return')[];   // いまの状態で押せるもの。done のほかは Discord のボタンと同じ。done は Bot のソースが目印を知っている版だけが出す
  closedAs?: 'done' | null;              // 閉じ方（2026-12-12）。rejected のうち「完了済みとして閉じる」で閉じたものだけ 'done'。古い Bot は欄ごと無い
}
```

### 3-4. ジョブの入力

```ts
// ask
{ question: string /* 1..10000 */, model?: string, effort?: string, tone?: string /* ..1000 */, format?: string | null }
// doc
{ docType: string, content: string /* 1..50000 */, format: 'docx' | 'md' | 'txt', useSources: boolean, model?: string }
// image
{ prompt: string /* 1..10000 */, aspect?: string }
// remind（POST /assistant/reminders が作る）
{ text: string /* 1..1500（Discord の 1 通に収まる大きさ） */, due: string /* Discord の /remind と同じ書き方か ISO */, targetId?: string, repeat?: string, channelId?: string }
```

文字数・選択肢の外は 400 `VALIDATION`。前後の空白は削る。制御文字は、改行とタブ以外を削る。文字数は、普段は当たらない大きさにしてある（2026-12-31。それまでは質問・画像 1000 字、内容 2000 字、リマインド 500 字など）。要求の本文は 1 MB まで（前の版の連携口は 64 KB）。上限を上げただけなので、前の版のアプリの要求はそのまま受ける。新しいアプリが前の版の連携口に長い入力を送ると 400・413 になるので、Bot と連携口を先に出す。

個人あての知らせ（`POST /assistant/notices`）の決まり：

- 呼ぶのは統合アプリのサーバーだけです（ブラウザからの口は作らない）。actor は、その知らせのもとになった操作をした人。
- いまの使い道は、メールの送信前の承認と予約送信（依頼が来た → 校閲者、承認されて送られた・予約された・差し戻された・校閲者が予約を変えた → 書いた人、予約が送れなかった → 書いた人と承認した人。`app/docs/mail-approval.md`）。
- `text` はアプリが作り、メールのアドレス・件名・本文・差し戻しの理由・申し送りの中身は入れません。DM を受け取らない設定の人には、Bot が知らせ用のチャンネル（`[notify]` の `app_notice`。無ければ共有用のチャンネル）でその人だけにメンションして同じ文を出すためです。
- 1 人にも届かなければジョブは失敗（`UNAVAILABLE`）。アプリは結果を待たず、失敗しても元の操作は変えません。
- 同じ知らせを 2 度送らないよう、`clientOperationId` は「依頼の ID・知らせの種類・依頼の版」から作ります。
- Bot は、知らせを扱えることを能力の写しの `notice: true` で示します。連携口はそれが無い Bot にはジョブを積みません。

## 4. 統合アプリのブラウザ向け API

ログインした委員だけ。actor はタスクと同じく、ログインを確かめた Discord アカウント（`discord-<ID>`）。Bot ホストの連携口が無効・未設定なら 404 `ASSISTANT_DISABLED`、つながらなければ 503 `ASSISTANT_UNAVAILABLE`。

| ブラウザ → アプリ | アプリ → Bot ホスト |
|---|---|
| GET `/api/assistant/meta` | GET `/assistant/meta` |
| GET `/api/assistant/summary` | GET `/assistant/summary` |
| POST `/api/assistant/jobs` | POST `/assistant/jobs`（clientOperationId に `ui-` を付ける） |
| POST `/api/assistant/taskdraft` | POST `/assistant/jobs`（kind は taskdraft。名簿と未完了のタスクをアプリが足す。§9-2） |
| GET `/api/assistant/jobs/:id` | GET `/assistant/jobs/<id>` |
| GET `/api/assistant/jobs` | GET `/assistant/jobs` |
| GET `/api/assistant/similar` | GET `/assistant/similar` |
| POST `/api/assistant/jobs/:id/cancel` | POST `/assistant/jobs/<id>/cancel` |
| GET `/api/assistant/files/:id/:name` | GET `/assistant/files/<id>/<name>`（そのまま流す。`Content-Type` は png・jpeg・webp・docx・md・txt だけ通す） |
| GET `/api/assistant/members` | GET `/assistant/members` |
| GET `/api/assistant/usage` | GET `/assistant/usage`（期間で区切って集計して返す。§13） |
| GET・POST `/api/assistant/reminders…` | 同じ名前 |
| GET・POST `/api/assistant/candidates…` | 同じ名前 |
| POST `/api/assistant/ai-model` | POST `/assistant/ai-model`（clientOperationId に `ui-` を付ける。§10） |

- ファイルの `url` は、アプリが `/api/assistant/files/<id>/<name>` に書き換えて返す。
- 時間切れ：通常は 8 秒、リマインドと候補の POST は 12 秒（Bot ホストの側が 8 秒待つため）。

## 5. 画面（アプリ）

- 機能タブの「Bot」。物品画面（`app/src/rental-web/index.html`）のタブも同じにする（[ui-guidelines.md](../ui-guidelines.md) §2・§8）。物品画面を変えたら、物品のブラウザの試験も流し直す（Service Worker のキャッシュの名前は、2026-12-11 からビルドが物品画面のファイルの中身から付ける＝手で変えない）。
- Bot の中は、質問・文書・メール・リマインド（タスク候補は 2026-12-19 にタスクのタブへ移した＝下の「タスク候補」）。使えないもの（meta の features が false）は理由を表示する（タブは隠さない）。
- 質問：入力すると先に「似た質問」（§3-3 の similar）を出し、過去の回答を開ける。送ると進み具合（2〜3 秒ごとに取得）→ 回答・出典・Discord へのリンク。下に「最近の質問（全員）」。
- 文書：種類・内容・形式・資料の参照・モデル → 結果の本文とダウンロード。メールは、文書の種類 `mail` を使う。
- メール（2026-12-03 から）：草案は「メール」の送信欄で頼む（新しいメールは「＋ Bot に草案を頼む」、返信はスレッドの「Bot に返信の草案を頼む」）。相手・要件・本人の名前（返信なら引用を除いた届いた本文）を、`/mail` と同じ文書の種類 `mail` のジョブで送り、できた草案は「件名と本文に入れる」で送信欄に入る（委員会の署名と引用を付け、「元に戻す」で戻せる）。Bot タブの「メール」は草案の記録（全員）と、記録から新しいメールを作る入口。メールから送れない人には、今までの入力欄（コピーして各自のアドレスで送る）を残す。
- リマインド：自分の一覧（期限超過は赤・今日は黄）、追加（期限・内容・対象・繰り返し・通知先）、完了・削除。
- タスク候補（2026-12-19 から「タスク › 候補」・`#/tasks/candidates`。それまでは Bot タブの中。旧アドレス `#/bot/candidates` は新しい場所を開く）：タスクの一覧の上の切り替え「タスク／候補」で開く。候補の横に承認待ちの数（ホームと同じ `GET /api/assistant/summary`）。Bot の状態（無効・権限なし・応答なし・デモ）は候補の画面にも出す。承認待ちの一覧（部局・期限・担当の候補・根拠の抜粋）→［起票する］［不要］［完了済みとして閉じる］［コメントして差し戻す］。［完了済みとして閉じる］（2026-12-12）は、もう済んでいる仕事の候補を、タスクを作らずに閉じる。「直近7日の全状態」では「不要として閉じた」と分けて「完了済みとして閉じた」と出す。ボタンは Bot が返す actions のうち、この版が知っているものだけを出す（知らない操作にはボタンを出さない）。自動で起票したものには［差し戻す］［誤起票として閉じる］。見出しの右に［今すぐ抽出する］、その下に前回の抽出の結果と続きの数（2026-12-07・§11）。表示は「未起票のもの（承認待ち）」（既定・2026-12-19 から。それまでは次の「承認待ち・自動起票のもの」）「承認待ち・自動起票のもの」「直近7日の全状態」。未起票はアプリが open の一覧から承認待ち（posted）だけを残す（連携口に新しい条件は足さない・2026-12-07）。
- ホームの「Bot」のカード：承認待ちの候補の数と、自分のリマインド（超過・今日）。0 件なら色を付けない。候補の数を押すと「タスク › 候補」を開く。
- アプリから出したものには、Discord で何が起きるかを書く（例「回答は共有用のチャンネルにも投稿されます」「通知は Discord の #◯◯ に届きます」）。

## 6. Bot の側の約束（担当をまたぐ部分）

- ask と doc は、Discord の `/ask`・`/doc` と同じ関数を呼ぶ。プロンプトの組み立て・資料の検索・使用量の記帳を、アプリ用に別に作らない。
- 生成物は `files_dir/<ジョブの id>/` に書き、連携口に見せる分だけ登録する。資料のフォルダには置かない。
- 失敗したジョブは `failed` にして、利用者に見せてよい日本語を `error.message` に入れる。

## 7. 残していること

- Discord の `/ask` の履歴を「似た質問」に含めること（Bot の `/ask` の回答を記録する口が要る）。
- ジョブと生成物の自動の削除（当面は手で整理する。生成物は 1 件数 MB 以内）。

## 8. 試験

- Bot ホストの側：ジョブ表（受け付け・取り合い・やり直し・冪等）、連携口（署名・委員の確認・各ルートの入力の検査・ファイル）、Cog（偽の Discord で ask・doc・remind・screening が Discord に投稿し、結果を書き戻す）。試験は `bot/tests/` と `bot/gateway/`。
- アプリの側：署名付きの呼び出し（合成の Bot ホスト）、入力の検査、権限、ファイルの中継、画面（Playwright：質問 → 進み具合 → 回答、リマインドの追加・完了、候補の承認、375px で横のスクロールがないこと）。試験は `app/tests/api/assistant.test.ts` と `app/tests/e2e/`。

## 9. タスクの起票支援（taskdraft・2026-11-09）

委員がタスク画面で「やりたいことの概略」を書くと、Bot がタスクの分け方と担当の案を出し、委員が確かめて直してから起票する。

### 9-1. 流れ

1. タスク画面の「＋ 新しいタスク」→「Bot に下書きを頼む」（どちらの作り方かはブラウザに覚える）。親タスクの「＋ 子タスクを追加」からも使え、そのときは子タスクだけを案にする。
2. ブラウザ → アプリ POST `/api/assistant/taskdraft` `{clientOperationId, overview, deadline?, tags?, parentId?, useSources?}`。
3. アプリは、頼んだ本人としてタスク API から委員の一覧（`members`）と全部局のタスク（`/tasks/all`、無い構成では最初の部局の一覧）を読み、名簿と未完了のタスクを組み立てて、ジョブ `taskdraft` を作る（§9-2）。閲覧だけの委員（viewer）は 403（タスクを登録できる人だけ）。
4. Bot は ask・doc と同じ枠（2 本）で実行する。`useSources` なら委員会の資料を探し（60 秒まで。失敗しても続ける）、/doc と同じ AI に指示文を渡して JSON を受け、コードで確かめて `result.draft` に書く（§9-3）。使用量は `assistant.taskdraft` で記帳する。Discord には投稿しない。
5. ブラウザは 2.5 秒ごとにジョブを読み、下書きを表に出す。委員は題・担当・副担当・期限・部局・内容を直し、起票しないものを外して「選んだ N 件を起票する」。アプリの既存のタスク作成（POST `/api/tasks/workspaces/<部局>/tasks`）で、親タスク→子タスク（`parentId`）の順に 1 件ずつ作る。行ごとに操作 ID を持つので、途中で失敗しても残りだけをやり直せ、同じ内容の再送で二重にならない。

### 9-2. ジョブの入力（アプリのサーバーが組み立てる）

```ts
{
  overview: string;            // 1..20000（改行可）
  deadline: string | null;     // 全体の期限の目安（YYYY-MM-DD）
  tags: string[];              // 部局のヒント（キー）。親タスクの下に作るときは、指定が無ければ親の部局
  parent: { id: string; title: string } | null;   // 既存の親の下に作るとき（新しい親は提案しない）
  useSources: boolean;
  roster: {                    // 担当の案に使ってよい人（0..1000）。在籍中で、閲覧だけでない委員
    id: string;                // タスク API のユーザー ID（discord-<ID>）
    name: string;              // ..100
    departments: string[];     // 所属（Discord のロール × ロールと部署の対応表を部局キーにしたもの。対応表は設定 › ロールと部署、保存前は discord-auth.json の departmentRoleIds）
    lead: number; helper: number; overdue: number;   // 未完了の主担当・副担当・期限超過の件数
    history: string[];         // 担当したことのあるタスクの部局キー（完了も含む）
  }[];
  openTasks: { title: string; tags: string[]; assigneeId: string | null; deadline: string | null }[];   // 0..1000。重ねて作らないため。title は ..300
}
```

- 連携口（`assistant_logic.taskdraft_input`）でも同じ規則で確かめる。名簿の外の担当は `openTasks` でも `null` にして送る。本文は連携口の上限（1 MB）に収める。
- 指示文には ID を出さず、名簿の人を P1・P2… の番号で示す。AI の答えの番号を名簿で ID に戻す（名簿の外の番号・名前は使わない）。

### 9-3. 結果（`result.draft`）

```ts
interface TaskDraft {
  parent: TaskDraftItem | null;   // 2 件以上に分けたときの新しい親。既存の親の下・1 件だけのときは null
  items: TaskDraftItem[];         // 1 件以上
  notes: string;                  // Bot からの前提の一言
  questions: string[];            // 決めておくこと
  parentTask: { id: string; title: string } | null;
  sources: { label: string; excerpt: string }[];   // 参考にした資料。Bot が自分で調べたときは、開いた資料の名前だけ（excerpt は空。2027-01-01）
  model?: string;
}
interface TaskDraftItem {
  title: string; tags: string[]; deadline: string | null;   // 期限は今日〜約 5 年先だけ（外れたら null）
  purpose: string; deliverable: string; completionCriteria: string; openQuestions: string;
  assigneeId: string | null; assigneeName: string | null;
  assigneeBy: 'ai' | 'rule' | null;   // AI が選んだ／AI が選ばず規則で選んだ／案なし
  assigneeFacts: string;              // コードが数えた事実「企画課｜主担当 2・副担当 1・期限超過 1」
  reason: string;
  helperIds: string[]; helperNames: string[];   // 副担当の案（主担当と別の人）
  alternatives: { id: string; name: string; facts: string }[];   // ほかの候補（..3）
}
```

- 規則（`taskdraft_logic.rank_people`）：タスクの部局に所属する人（3）→ 部と課の関係（内務部の人と企画課のタスクなど、2）→ その部局の担当をしたことがある（1）の順。同じ近さなら持ち（主担当＋副担当、この下書きで割り当てた分を足す）の少ない順、期限超過の少ない順。同じ部の別の課（会計課とシステム課など）は近いとみなさない。近い人がいなければ担当の案は出さない。規則で選ぶときは、近い人がほかにいれば 1 人に 3 件以上まとめない。
- 電話番号・メールアドレス・口座番号は伏せ字にする（タスク候補と同じ）。
- 版の混在（2026-12-31）：前の版のアプリは、`items` が 10 件・`tags` が 5 つ・`questions` が 10 件を超える下書きや、2000 字を超える欄を「知らない形」として出さない。Bot を先に出してからアプリを出すまでの間だけのこと。
- アプリのサーバーは `taskdraft` のジョブにだけ `draft` を通し、形が違えば落とす（`browserDraft`）。画面は担当の案を、いまの委員の一覧にいる人のときだけ選んだ状態にする。

### 9-4. 機能の有無と古い版

- meta の `features.taskdraft`（Bot に /doc の AI があるとき true）。無い・false なら、画面に作り方の切り替えを出さない。古い Bot は taskdraft を受け付けない（400 `FEATURE_UNAVAILABLE`）。
- ジョブ表の `kind` の CHECK に taskdraft を足した。古い表は開いたときに作り直す（同じ列の表に写して入れ替える。`schema_version` は 1 のまま）。古い Bot・連携口もこの表を開けて今までどおり動くので、切り戻しでジョブ表を戻す必要はない。
- 権限：`assistant.taskdraft` は「書く（write）」（タスクの作成と同じ）。起票そのものはタスク API の権限で決まる。

### 9-5. 試験

- Bot：`bot/tests/test_taskdraft.py`（担当の順位、指示文に ID を出さないこと、出力の検証、ジョブ表の作り直し、Cog の実行と失敗）、`bot/tests/test_assistant_gateway.py` の `TaskDraftTests`（受け付け・入力の検査・本人だけが読めること）。
- アプリ：`app/tests/api/assistant-taskdraft.test.ts`（名簿と未完了のタスクの組み立て、閲覧だけの委員の拒否、draft の形の検査）、`app/tests/e2e/task-draft.spec.ts`（入力→待ち→確認・修正→親子の順に起票、既存の親の下、失敗、機能が無いとき、375px）。

## 10. AI のモデル：既定の切り替えと、その回だけの選択（2026-11-21・22）

- **既定**：モデルを選ばない質問・文書と、定期スクリーニング・議事録の要約が使う AI のモデル（OpenCode Go のモデル）。役員が Discord の `/model` と、Bot タブの AI の行の「既定を替える」から切り替える（10-1〜10-4）。
- **その回だけ**：誰でも、`/ask`・`/doc`・`/mail` の `モデル:` と、Bot タブの質問・文書・メールの「詳細」の「モデル」で、その回だけ別の Go のモデルを選べる（10-5）。

### 10-1. 流れと役割

- 切り替えるのは Bot 専用の Claude の設定（`CLAUDE_CONFIG_DIR/settings.json`）の env のうち、モデルの読み替え 4 つ（`ANTHROPIC_DEFAULT_OPUS_MODEL`・`…_SONNET_MODEL`・`…_HAIKU_MODEL`・`CLAUDE_CODE_SUBAGENT_MODEL`）だけ。接続先とキーには触らない。3 つとも呼び出しのたびにこのファイルを読むので、再起動は要らない。処理中の議事録は途中から替わる。
- **設定を書くのは Bot だけ**（`ai_model.switch`。同じフォルダの一時ファイル → `os.replace`、0600、キー入りの控えは作らない）。連携口は依頼をジョブ表の meta `ai_model_request` に書き、Bot が 2 秒ごとの見回りで当てて、結果を `ai_model_result` に書く。連携口は最大 8 秒待つ（待てる本数はジョブと共有）。
- 選べるモデルは Bot の `go_quota.MODEL_LABELS`（11/20〜21 の試験で 5/5 だったもの）。Bot が `ai_status` の写しに `choices` として書き、連携口は meta の `ai.choices` で渡す。古い Bot は書かない → アプリは切り替えを出さない。OpenCode Go 経由でキーがあるときだけ切り替えられる。
- 記録：`ai_status` の `lastChange`（`{model, previous, at, byName}`。Discord の ID はアプリに渡さない）、meta `ai_model_history`（直近 20 件。誰・いつ・どこから）、Bot のログ、監査ログ（切り替えは `model.set`・`assistant.aimodel` で kind は admin。引数なしの `/model` で見るだけなら `model` で read）。

### 10-2. 権限

- 役員＝Discord の「サーバー管理」の権限がある人（所有者・管理者を含む。`/remind` の役員と同じ。meta の `isAdmin`）。連携口のタスクの役員（`officer_role_ids` のロールも含む）より狭い。連携口が確かめ、Bot も当てる前にメンバーを引いて確かめ直す。権限の表（`[permissions]`）で admin を絞っていれば、それも通す必要がある。
- これは AI が置いた既定。委員長が別の範囲（権限管理者だけ等）を望めば変える。

### 10-3. 断り

| コード | 状態 | いつ |
|---|---|---|
| `FORBIDDEN` | 403 | 役員でない（連携口か Bot） |
| `VALIDATION` | 400 | 選べないモデル、形の違う clientOperationId（`[A-Za-z0-9_-]{1,80}`） |
| `FEATURE_UNAVAILABLE` | 400 | 古い Bot（choices が無い）、OpenCode Go を使っていない |
| `BOT_OFFLINE` | 409 | Bot の生存の記録が 30 秒より古い |
| `BUSY` | 409 | ほかの人の依頼が、まだ当てられていない（2 分以内） |
| `EXPIRED`・`NOT_GO`・`INTERNAL` など | 409 | Bot が当てなかった（依頼から 2 分を過ぎた、設定が Go でない、設定を書けなかった） |

- 同じ clientOperationId をもう一度送ると、当てた結果をそのまま返す（2 回は当てない）。

### 10-4. 試験

- Bot：`bot/tests/test_ai_model.py`（4 つだけ替える・ほかの設定とキーは残す・0600・一時ファイルを残さない・選べないモデル・Go でないとき・依頼の形と期限・履歴）、`test_assistant_cog.py` の `ModelRequestTests`（役員だけ・Bot が確かめ直す・2 回は当てない・監査）、`test_usage_model.py`（`/model`）、`test_ai_routing_display.py`（再起動せずに表示が替わる）、`test_assistant_gateway.py` の `AiModelTests`。
- アプリ：`app/tests/api/assistant.test.ts`（`ui-` を付けて渡す・200 と 202・入力の検査）、`app/tests/unit/ai-status.test.ts`（最後の切り替えの文）、`app/tests/e2e/bot.spec.ts`（役員が切り替えて元に戻す・役員でない人には出ない・断りの表示と 375px）。

### 10-5. その回だけ選ぶ（2026-11-22）

- OpenCode Go 経由のとき、meta の `models` は「既定（いまのモデル名）」（id は `auto`）と、Bot が写しに書いた `choices` の Go のモデル。opus・sonnet は Go ではどちらも既定に読み替わるので出さない（古いアプリが送ってきたら受け付け、既定で答える）。Go でない・古い Bot なら従来の auto・sonnet・opus。
- 連携口は ask・doc の `model` を、従来の値に加えて `choices` のモデルで確かめる（`assistant_logic.ask_input`・`doc_input` の `extra_models`）。アプリのサーバーは形（`AI_MODEL_ID`）だけを見る。
- Bot は選ばれたモデル ID をそのまま `claude -p --model` に渡す（資料を探す段も同じ）。答えたモデルは今までどおり回答の下の model: に出る。
- Discord の `モデル:` の選択肢は起動時に決まる（コマンドの登録のため）：Go なら「既定(役員が決めたモデル)」と Go のモデル。
- モデルによって Go の枠の減り方が違う（月の枠の API 換算額がモデルごとに違う）。
- 試験：`bot/tests/test_ai_model.py` の `RequestChoicesTest`、`test_assistant_gateway.py` の `AiModelTests`（meta の models・Go のモデルで頼める・一覧に無いモデルは 400）、`app/tests/api/assistant.test.ts`。

## 11. タスク候補の抽出を手で始める（2026-12-07）

委員長「自動タスク起票のトリガーを自動ではなく手動に」。それまでの定時（0・9・18 時のタイマー）をやめ、アプリの Bot タブ「タスク候補」（2026-12-19 から「タスク › 候補」）の［今すぐ抽出する］で始める。抽出の中身（新着を読む → AI で候補を拾う → 確度の高いものは自動で起票・ほかは承認待ち）は変えない。

### 11-1. 流れ

```text
アプリ［今すぐ抽出する］→ POST /api/assistant/screening/run → 連携口 POST /assistant/screening/run
  → ジョブ screening・op=run → Bot（assistant_cog._do_screening_run → TaskScreening.request_run）
     抽出中・依頼済みなら断る（REJECTED）。受け付けたら run.request に 1 行足し、台帳の meta.run_request に {at, byName}
  → ホストの path ユニット（iyakusai-task-screening-run.path）が run.request の変化で
     iyakusai-task-screening.service（screening_run。前と同じ）を起動
  → 抽出の記録（台帳の runs）と、次の回に回った新着の数（meta.backlog）
アプリは一覧を読むたびに screening（今の状態）を受け取り、依頼済み・抽出中のあいだは 10 秒ごとに一覧を読み直す
```

- 依頼のファイル（`run.request`）には時刻と `manual` だけを書く（名前は書かない）。誰が押したかは台帳の meta に残る。
- 抽出が差し戻しの後続処理（followup）とぶつかったときは、ロックが空くのを 5 分まで待つ。それでも空かなければ runs に `skipped`（見送り）を残す（前は黙って終わっていた）。

### 11-2. 状態（`ScreeningStatus`・規則は `screening_store.run_status` の 1 か所）

```ts
interface ScreeningStatus {
  canRun: boolean;            // features.screening かつ Bot の能力の写しの screeningRun
  state: 'idle' | 'requested' | 'running' | 'stalled';
  requestedAt: string | null; // UTC の ISO
  requestedBy: string | null; // 押した人の表示名（40 字まで）
  lastRun: { startedAt: string; finishedAt: string | null;
             status: 'ok' | 'error' | 'skipped' | 'running' | 'abandoned';
             messages: number; candidates: number; auto: number; review: number } | null;
  backlog: number;            // 1 回の上限（文字数）で次の回に回った新着の数
  acceptsRoster?: boolean;    // canRun かつ能力の写しの screeningRaci（2026-12-19・§12）。無ければ名簿を送らない
}
```

- requested：依頼が最新の抽出の記録より新しく、15 分以内。stalled：15 分を過ぎても始まらない（押し直せる）。
- running：最新の記録が running で 30 分以内。30 分を超えた running は abandoned（途中で止まった）として idle に戻す。
- runs の note（失敗の中身など）はアプリに出さない。アプリのサーバーは形を確かめ、知らない値なら null（欄を出さない）。

### 11-3. 設定と反映の順

- Bot：`[task_screening] manual_run = true`（真偽値だけ。文字列などは「使えない」に倒し、候補の操作は止めない）。依頼のファイルは既定で台帳と同じフォルダの `run.request`（`run_trigger_path` で変えられる）。
- ホスト：`iyakusai-task-screening-run.path`（`PathChanged=%h/.iyakusai/task-screening/state/run.request` → `Unit=iyakusai-task-screening.service`）を置いて有効にし、定時の `iyakusai-task-screening.timer` を止める。差し戻しの `-followup.path` は残す。
- 順：ホストの path ユニット → Bot（core の bot と task-api）→ アプリ。path ユニットより先に `manual_run = true` にすると、依頼は書けても始まらない（アプリには stalled と出る）。アプリが先でも、Bot が `screening` を返すまで欄は出ない。

### 11-4. AI が決めたこと（委員長の決定ではない）

- 押せるのは委員（Bot タブを使える人）なら誰でも。抽出は新着だけを読むので、続けて押しても同じものを二度は読まない。抽出中・依頼済みのあいだは押せない。
- 1 回で読むのは今までと同じ上限まで。残りがあれば「まだ読んでいない新着が N 件あります。もう一度押すと続きを読みます」と出す（自動で続けて回さない＝AI の使用量を押した人が決める）。

### 11-5. 試験

- Bot：`bot/tests/test_screening_manual_run.py`（状態の規則・見送りの記録・続きの数。抽出の部分は fcntl のため Linux だけ）、`test_assistant_cog.py` の `ScreeningTests`（依頼の書き込み・名前を書かない・二重の依頼と抽出中を断る・委員でない人・能力の写し・`manual_run` の読み方）、`test_assistant_gateway.py` の `ScreeningRunTests`。
- アプリ：`app/tests/api/assistant.test.ts`（知らない形は null・`ui-` を付けて渡す・ほかの項目は 400・Bot に結び付いていない人は 403）、`app/tests/e2e/bot.spec.ts`（押す → 抽出中 → 新しい候補が出る・依頼済み・始まらない・古い Bot・手で始められない Bot）。

## 12. タスク候補の RACI の案（2026-12-19）

委員長「出力時に RACI も各委員の特性や状況、やり取りを基に推測できるようにしましょう」。委員長の決定（選択肢から）：

- 案は**画面で確かめて入れる**。候補に案と根拠を出し、［起票する］の前に外したい人を外せる。残りが起票と同時にタスクに入る（承認・相談・報告に入った人には、タスクの今の作りで Bot から DM が届く）。**自動起票には付けない**。
- R（主担当）の推測は**案として出す**。原文で担当が明示されているときは R の案を出さない。自動起票の条件（原文で明示された担当）は変えない。

2026-12-27 委員長「もうちょっと詳しく RACI 候補を挙げるように」→ 第 2 版（§12-7）。第 1 版の案は、承認が部局だけ・報告が役員会だけで、人の名前がほとんど出なかった。

### 12-1. 流れ

```text
アプリ［今すぐ抽出する］（一覧の screening.acceptsRoster が true のとき withRoster）
  → アプリのサーバーが名簿を作る（起票支援と同じ buildRoster ＋ raciHistory：承認・相談・報告に入ったタスクの部局。押した人としてタスク API から読む）
  → 連携口 POST /assistant/screening/run {clientOperationId, roster} → ジョブ screening・op=run の input.roster
  → Bot（TaskScreening.request_run）が台帳の横に run.roster.json を置く（渡されなければ前の名簿を消す）→ run.request
  → screening_run が名簿（6 時間より古ければ使わない）と、直近 30 日の Discord の発言の場所を数えて指示文に足す
  → AI が各候補に "raci"（人は P 番号、部局はキー、根拠は決まった印）を付ける → コードが照合（screening_raci.parse_raci）
  → 承認待ちの候補だけ、台帳の別表 candidate_raci に残す
アプリの一覧 → 連携口が承認待ちの候補に raci を付ける（capabilities.screeningRaci の Bot だけ）
［起票する］→ {clientOperationId, raci:{skip:[外した項目の鍵]}} → Bot が台帳の案から外したものを除き、tasks.create に assignee と raci を渡す
```

### 12-2. 形

```ts
interface CandidateRaciEntry {
  key: string;                   // "R:user:discord-…" / "A:dept:kaikei"（画面と Bot が同じ項目を指す）
  kind: 'user' | 'dept';
  id: string;                    // タスクの利用者（discord-…）か部局のキー
  name: string;
  facts: string | null;          // 人のとき、案を作った時点の事実（所属・主担当・副担当・期限超過）
  basis: ('comment' | 'post' | 'named' | 'talk' | 'task' | 'history' | 'raci' | 'dept' | 'active' | 'scope')[];
  details?: string[];            // 根拠の中身（2026-12-27・コードが確かめた事実の短い文。3 つまで）
}
interface CandidateRaci {
  responsible: CandidateRaciEntry | null;   // R（主担当になる）
  helpers?: CandidateRaciEntry[];           // 副担当（R補・2026-12-28・§12-8）
  accountable: CandidateRaciEntry[];        // A（1 つまで）
  consulted: CandidateRaciEntry[];          // C
  informed: CandidateRaciEntry[];           // I
  alternatives?: {                          // ほかの候補（2026-12-27・画面ではチェックを付けない）
    responsible: CandidateRaciEntry[];
    accountable: CandidateRaciEntry[];
    consulted: CandidateRaciEntry[];
    informed: CandidateRaciEntry[];
    helpers?: CandidateRaciEntry[];         // 2026-12-28
  };
  missed?: { role: 'R' | 'H' | 'A' | 'C' | 'I'; name: string; why: 'many' | 'none' }[];   // 当てはめられなかった差し戻しの指定（2026-12-28）
}
```

- 能力の写しに `screeningRaci: true`（抽出を手で始められる Bot と同じ条件）。連携口はこれが無い Bot には、名簿も案の選択も受けず、案も出さない。
- 候補の行（`Candidate`）に `raci?: CandidateRaci`（承認待ちだけ）。
- 根拠の印：dept＝所属がその部局（部と課の関係を含む）／history＝その部局のタスクの担当歴／raci＝その部局で承認・相談・報告に入った歴／talk＝根拠の資料で発言した（部局のときは、その部局の人が発言した）／named＝根拠の原文に名前がある／active＝直近 30 日にその部局の部屋で 3 回以上発言／scope＝（部局のとき）その部局の担当範囲（候補の部局・その部・その課、または役員会）。
- 2026-12-27 に足した印：post＝役職（その部局・その部・その課の長。部局を持たない委員長などは、役員会の仕事か部をまたぐ仕事のときだけ）／task＝似たタスクに主担当・副担当・承認・相談・報告で入っていた（AI がタスクの番号を書き、コードがその人が入っていることと、部局かタイトルが近いことを確かめる）。
- AI に人物評の文は書かせない。コードが印を事実と照らし、AI の選んだ印が 1 つも裏の取れない人は案から外す。残った人には、コードが確かめた印を（AI が書かなかったものも）全部付ける。名簿の外の番号・知らない印は捨てる。
- 同じ人・部局は 1 つの役にだけ。R の人と原文で明示された担当は、A・C・I に入れない。
- 承認（A）が 1 つなのはタスクの決まり。ほかの役と「ほかの候補」に数の上限は無い（2026-12-31。それまでは副担当 5・相談 3・報告 5、ほかの候補 2〜3）。前の版のアプリは、1 つの役が 10 を超える案（「ほかの候補」と `missed` は 5）を「知らない形」として出さない。
- アプリのサーバーは形を確かめ、知らない形なら `raci` を出さない（半分だけ出さない）。知らない印はその印だけ外す。

### 12-3. 起票のとき

- `raci` を送るのは案のある候補の［起票する］だけ（ほかの操作に付けると 400）。送るのは外した項目の鍵（`skip`）と、「ほかの候補」から選んだ項目の鍵（`pick`。選んだときだけ付く）で、案に無い人を足す道は無い。
- 主担当と承認は 1 つ、同じ人・部局は 1 つの役。画面は、1 つを選ぶと同じ役のほかの人と、同じ人のほかの役のチェックを外す（チェックの付いたものがそのまま入る）。Bot も同じ決まりで受ける（`pick` の主担当・承認を先に取る）。
- Bot は台帳の案から外したものを除き、サーバーにいない人を除いて、主担当（原文で明示された担当がいないときだけ）と承認・相談・報告をタスクの作成と一緒に入れる。答えの文に「RACI の案から入れたもの」と、チェックしたままサーバーにいないため入れなかった人を書く。人の確認（Discord への問い合わせ）は、候補を起票中に変える前に済ませる。
- Discord のボタン・`raci` を送らない古いアプリの［起票する］では、今までどおり何も足さない（案を人が見ていないため）。

### 12-4. 保存と戻し方

- 案は候補台帳の別の表 `candidate_raci(candidate_id, raci, created_at)`（抽出が最初に書くときに作る）。候補の表・CHECK・形式の版は変えない。古い Bot・受け口はこの表を知らなくても動き、戻しても表が残るだけ。
- 名簿のファイルは台帳と同じフォルダの `run.roster.json`（0600）。名前と数えた事実だけで、秘密は入らない。抽出のジョブの input にも同じ名簿が残り、押した人のジョブとして画面に返る（起票支援のジョブと同じ扱い。持ち件数と期限超過は、タスクの概要の「担当者別の未完了」で委員全員が見られる事実と同じ）。
- 反映の順：Bot（core の bot と task-api を同じソースで）→ アプリ。アプリだけ先に出すと、一覧に `acceptsRoster` が無いので名簿を送らず、案も出ない（今までどおり）。Bot だけ先に出すと、案は作られるが画面に出ず、起票でも入らない。

### 12-5. AI が決めたこと（委員長の決定ではない）

- 「よく発言」の基準（直近 30 日に 3 回）、名簿を使う期限（押してから 6 時間）、根拠の印の種類と画面の言葉。
- 部局を R に置かない（R はタスクの主担当で、人だけ）。
- 名簿を取れなかったとき（タスク API が答えない等）は、案なしで抽出を始める（画面には出さない）。
- 初回の全タスク棚卸しの候補には案を付けない。差し戻しの修正版には、2026-12-27 から付ける（§12-7）。
- 抽出の依頼の番号（clientOperationId）は今までどおり。通信の失敗のあと押し直したとき、その間に名簿（持ち件数など）が変わっていると「同じ依頼番号で別の内容」（409）になる。番号はそこで捨てるので、もう一度押せば通る。
- 起票の操作 ID（`scr-ok-<候補>`）は今までどおり固定。起票は済んだのに候補の台帳だけ戻ったまれな場合に、別の選び方で押し直すと、タスクの重複を作らずに「操作 ID の内容が違う」で断る（同じ選び方なら前の結果を返す）。
- 実際の AI（Sonnet）に合成データで 1 回通した（2026-12-19）：明示の担当がある候補は R を出さず、A に部局・I に根拠で発言した人を入れ、部局に付けた発言の印（talk）を落としていたので、部局の talk を足した。本番の資料での出方は未確認。

### 12-6. 試験（第 1 版）

- Bot：`bot/tests/test_screening_raci.py`（照合・選び方・名簿のファイル・発言の数え方・指示文）、`bot/tests/test_assistant_gateway.py` の `CandidateRaciTests`、`bot/reference-tests/test_screening_raci_cog.py`（起票で入る・外したものは入らない・選択が無ければ何も足さない・名簿を置く／消す。fcntl のため Linux だけ）。
- アプリ：`app/tests/api/assistant.test.ts`（知らない形・知らない印・ok だけ）、`app/tests/api/assistant-taskdraft.test.ts`（名簿と raciHistory）、`app/tests/e2e/bot.spec.ts`（外したものを送る・withRoster）。

### 12-7. 第 2 版：人の名前・役職・似たタスク・ほかの候補（2026-12-27）

- **材料を足した。** ①役職：アプリの「部署の割り振り」から、名簿に `posts: [{name, department}]`（department は部局のキー。委員長などは null）を足す。使っていない役職と、タスク API の知らない部局の役職は送らない。②すでにあるタスクに入っている人：抽出がタスクの DB を読み取り専用で開き、主担当・副担当・承認・相談・報告を、指示文の「すでにあるタスク」に P 番号で添える（`T12 [会計課] …（タスク・完了・主担当 P3・承認 P1）`）。名簿の外の人は出さない。
- **案と「ほかの候補」を分けた。** 主担当・承認は合う順の 1 人目が案、2 人目からがほかの候補。相談・報告は、AI が「入れたほうがよい」（`sure`）とし、仕事に結び付いた根拠（post・named・talk と、task のうち主担当・副担当だったもの。部局なら担当範囲・発言）のある人だけが案で、所属・歴・最近の発言だけの人はほかの候補に回す（相談・報告に入った人には DM が届くため、弱い根拠の人は人が選んだときだけ入れる）。
- **根拠の中身を出す。** 印の言葉（「所属」「担当歴」）の代わりに、`details` の「会計課長」「似たタスク #12「…」の主担当」「根拠で発言（#会計課 12/24 19:20）」「担当したタスク 会計課 5」を画面に出す。文はコードが事実から作る。`details` の無い前の案は、今までどおり印の言葉で出す。
- **すでにあるタスクの承認・相談・報告は弱い手がかりとして扱う。** 本番の値の多くは 2026-12-14 に AI がまとめて割り振ったもので、これを強い根拠にすると、AI の割り振りを AI がなぞって強める。画面には根拠として出すが、それだけの人は相談・報告の案に入れず「ほかの候補」に置く。
- 原文の「山田さん」のような姓だけの名前も、名簿の中で 1 人に決まり、敬称か役職が続くときは「根拠に名前」とみなす。
- **差し戻しの修正版にも案を付ける。** 名簿が新しければ（6 時間以内）作り直し、無ければ元の候補の案を引き継ぐ（部局が替わったら引き継がない。修正で担当が明示されたら主担当の案を外す）。台帳の根拠（sources）に発言者の ID（`author_id`）を足し、作り直すときに誰の発言かを確かめる。
- **版の混在。** 一覧の `screening.acceptsPosts` が true のときだけ、アプリは `withPosts` を付けて名簿に役職を足す（前の連携口は知らない項目の名簿を断るため）。能力の写しの `screeningRaciPick: true` の Bot のときだけ、連携口は `alternatives` を出し、`pick` を受ける。前のアプリは `details`・`alternatives` を読み捨て、今までどおり動く。台帳の案の形は `v: 2`（R・A・C・I は前と同じで `alt`・`details` が増えただけ）なので、Bot を前の版に戻しても読める。
- **確かめ方と結果（本番の写しを手元で・2026-12-27）。** 主担当が原文の名指しか人の操作で決まったタスク 28 件から名前を伏せ、主担当の案が実際の人と一致した数を比べた：第 1 版 4 件、第 2 版 15 件（ほかの候補まで含めて 21 件）、いつも一番多い人を答えた場合 9 件。各版 1 回ずつの測定。承認・相談・報告は、本番の値のほとんどが AI の一括の割り振りで正解に使えないため、当たっているかは測っていない（人が起票のときに直した記録が溜まれば測れる）。
- AI が決めたこと（委員長の決定ではない）：根拠の中身を 3 つまで出すこと、相談・報告で案と「ほかの候補」を分ける基準、差し戻しの修正版への引き継ぎ方。
- 試験：`bot/tests/test_screening_raci.py`（役職・似たタスク・ほかの候補・引き継ぎ・入れ替え）、`bot/reference-tests/test_screening_raci_cog.py` の `RaciOnScreening`（抽出と差し戻しの修正を通す）、`bot/tests/test_assistant_gateway.py`、`app/tests/api/assistant-taskdraft.test.ts`（役職）、`app/tests/e2e/bot.spec.ts`（入れ替え・スマホの幅）。

### 12-8. 差し戻しで役を直す・副担当（2026-12-28）

委員長「RACI関係での差戻がほとんど機能していないような気がします」。第 2 版までは、コメントに「主担当は◯◯さんで副担当は△△さんで」と書いても次のとおり効かなかった。

1. 候補に副担当の欄が無く、説明文に書かれるだけだった（「R補として◯◯も」で主担当が入れ替わった例もある）。
2. 差し戻しは抽出の何時間もあとに押されるため、名簿（6 時間）が切れ、RACI の書き方が AI に渡らなかった。
3. 名簿があっても、コメントで名前が挙がったことを根拠に数えず、所属などの裏付けの無い人は捨てていた。
4. 元の案を AI に見せていないので、「◯◯も」「◯◯の代わりに」を読み取れなかった。

直したこと：

- **役 H（副担当・R補）。** 鍵は `H:user:discord-…`。原文に副担当として名前のある人か、差し戻しで挙がった人だけで、推測では入れない。起票でタスクの副担当（`helpers`）に入る。主担当がいなくても入る（2026-12-31 まではタスクの決まりで入らなかった）。
- **根拠の印 `comment`（差し戻しで指定）。** コメントに名前（姓・名・呼び名）・役職・部局のある相手は、ほかの裏付けが無くても受ける。「自分」「私」は差し戻した人。確かめるのはコードで、AI が書いただけの相手（コメントに無い人）は受けない。
- **直すのはコメントが触れた役だけ。** AI は `raci.touched` に触れた役を並べ、その役に残る相手を全部書く。触れていない役は、コードが元の案のまま残す。コメントで役の決まった人は、触れていない役からは外す（同じ人は 1 つの役）。元の案が無いか、部局が替わって使えないときだけ、触れていない役も作り直す。
- **主担当の読み違いを戻す。** 副担当・承認などに入れた人を、`touched` に R が無いまま主担当にもした答えは、主担当を元に戻す。
- **当てはめられなかった指定を黙って捨てない。** 同じ姓の委員が 2 人以上いるときは決めずに全員を「ほかの候補」に置き、`missed`（`why: many`）に残す。コメントに部局の名前があって 1 人に決まるときは入れる。当てはまる委員がいないときは `why: none`。画面はどちらも文で出す。
- **名簿。** 差し戻しに添えられた名簿 → 前の抽出の名簿（60 日まで。古くなる持ち件数は使わない）→ Discord の呼び名の表（コメントで挙がった人だけ）の順に使う。サーバーにいるかは今までどおり起票のときに確かめる。

受け渡し：

- 能力の写しに `screeningRaciReturn: true`。連携口はこれがある Bot のときだけ、案に `helpers`・`alternatives.helpers`・`missed` を付け、一覧に `screening.acceptsReturnRoster: true` を出し、`POST /assistant/candidates/<id>/return` で `roster`（§12-1 と同じ形）を受ける。ほかの操作に付けると 400。
- アプリは `acceptsReturnRoster` のとき、`return` の body に `withRoster`（と `withPosts`）を付け、アプリのサーバーが名簿を作って渡す。名簿を作れないときは名簿なしで差し戻す。
- 候補の行に `assigneeKnown: boolean`（担当候補の名前から委員を 1 人に決められたか）。false のとき、起票しても主担当は未割当。
- 版の混在：Bot を先に出す。前のアプリは `helpers`・`missed` を読み捨てるので、副担当は画面に出ないまま［起票する］で入る（差し戻しで人が指定したもの。答えの文には「副担当 ◯◯」と出る）。前の Bot に新しいアプリを合わせても、名簿を付けず今までどおり動く。台帳の形は `v: 2` のまま `H`・`missed` が増えただけなので、Bot を前の版に戻しても読める（副担当は入らない）。

AI が決めたこと（委員長の決定ではない）：前の抽出の名簿を使う期間（60 日）、区切りの無い氏名は頭の 2 文字を姓とみなすこと、当てはめられなかったときに元の案を残すこと。

試験：`bot/tests/test_screening_raci.py`（`HelperTests`・`ReviseTests`・`ReturnRosterTests`）、`bot/reference-tests/test_screening_raci_cog.py`（翌日の差し戻し・名簿の無い差し戻し・副担当の起票）、`bot/tests/test_assistant_gateway.py`、`app/tests/api/assistant.test.ts`・`assistant-taskdraft.test.ts`、`app/tests/e2e/bot.spec.ts`。

## 13. AI の使用量（2027-01-01）

統合アプリの「事務 › AI の使用量」（画面の説明は [ai-usage.md](../../app/docs/ai-usage.md)）に、AI を何にどれだけ使ったかを渡す。

### 13-1. 記録（1 回呼ぶごとに 1 行の JSONL）

```json
{"ts": "2027-01-01T02:10:31+09:00", "command": "catalog.summary", "model": "…", "in": 812, "cache_w": 0, "cache_r": 5210, "out": 640, "cost_usd": 0.0081, "dur_ms": 9120}
```

| 処理 | 書き先 | 書き先の設定 | `command` |
|---|---|---|---|
| Bot | `data_dir` の `ai_usage.jsonl`（前からある。`user` も入る） | — | `/ask`・`/ask-agent`・`/doc`・`/mail`・`/image`・`assistant.taskdraft`・`board`・`news` |
| タスク候補の抽出（`screening_run`） | `screening.jsonl` | 設定の JSON の `claude.usage_file` | `screening` |
| 議事録の処理役 | `minutes.jsonl` | 環境変数 `AI_USAGE_FILE` | `minutes`・`minutes.suggest` |
| 目録の更新 | `catalog.jsonl` | 設定の JSON の `summaries.usage_file`（`digests`・`areas` にも効く） | `catalog.summary`・`catalog.digest`・`catalog.area` |

- Bot のほかの 3 つは、Bot の `[paths] ai_usage_dir`（既定 `~/.iyakusai/ai-usage`）の中にこの名前で置く。設定が無ければ記録しない。
- 値は Claude Code の答え（`--output-format json`）の `usage`・`total_cost_usd`・`duration_ms`。答えが失敗でも、使った分があれば記録する。利用者の名前・質問・資料の名前は書かない。
- 書けなくても、もとの処理は止めない（警告だけ残す）。

**契約の 1 週間の枠**（`week.json`・2027-01-01）：4 つの処理は、AI の答えに付いてくる枠の知らせ（Claude Code に `--verbose` を足すと出る `rate_limit_event` の `unifiedWindows.seven_day`）を、`ai_usage_dir` の `week.json` に控える。1 つのファイルをどれもが上書きし、最後の値だけが残る。Bot のほかは、上の書き先の設定があるときだけ。この値のための問い合わせはしない。

```json
{"at": "2027-01-01T15:48:09+09:00", "used": 0.01, "resetsAt": "2027-01-08T01:00:00+09:00"}
```

### 13-2. 受け渡し

Bot が 5 分ごとに、直近 90 日（日本の日付・今日を含む）をまとめてジョブ表の meta `ai_usage` に写す（`usage_log.usage_snapshot`）。共有ドライブが外れて読めないときは前の写しを残す。連携口の GET `/assistant/usage`（委員なら誰でも）は、形を確かめて渡す。

```ts
interface UsageAnswer {
  usage: {
    updatedAt: string;                         // 写した時刻（ISO）
    usdJpy: number;                            // [ai] usd_jpy
    sources: Record<'bot' | 'screening' | 'minutes' | 'catalog', string | null>;  // 最初の記録の日。null は記録なし
    week: { at: string; used: number; resetsAt: string } | null;  // 1 週間の枠。used は使った割合（0〜1）。まだ AI を呼んでいなければ null
    rows: { date: string; use: string; model: string; calls: number; tokensIn: number; tokensOut: number; usd: number }[];
  } | null;                                    // まだ写しが無い
}
```

- `tokensIn` は、キャッシュに書いた分・読んだ分も入れた合計。
- `week` が無い（前の Bot）・null のとき、アプリは「今週の残り」を出さない。
- 版の混在：前の Bot（404）・写しの無い Bot は、アプリが「まだ届いていません」と出す。前のアプリはこの口を呼ばない。出す順はどちらが先でもよい。

試験：`bot/tests/test_usage_snapshot.py`、`bot/tests/test_assistant_gateway.py` の `UsageTests`、`app/deploy/minutes-worker/test_minutes_worker.py` の `UsageRecord`、`ops/catalog/` の各試験、`app/tests/unit/ai-usage.test.ts`、`app/tests/api/assistant.test.ts`、`app/tests/e2e/logs.spec.ts`。
