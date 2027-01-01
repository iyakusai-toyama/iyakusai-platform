# 統合アプリ（委員会アプリ）

医薬祭の実行委員会が使う Web アプリです。ホーム・タスク・物品貸出・メール・連絡先・Bot・設定を 1 つの画面にまとめています。
全体の中での位置づけは [リポジトリ直下の README](../README.md) と [全体の構成](../docs/architecture.md) を見てください。

## できること

- **ホーム**：いま対応が必要な数（期限超過のタスク、未対応のメール、返却待ちの物品、承認待ちのタスク候補）だけを出す。
- **タスク**：Discord の `/todo` と同じタスクを、委員会ごとに一覧・詳細・作成・更新する。複数の部局、親子、副担当、承認・相談・報告（RACI、[docs/task-raci.md](docs/task-raci.md)）、部局ごとの木と関係図と RACI 表。タスクはこのアプリには保存せず、Bot ホストのタスク API を署名付きで呼ぶ。
- **物品貸出**：NFC カードや QR を読んで、団体への貸出・返却・随時の点検を記録する。写真を撮って残す。通信が切れても端末に残し、つながったら送る。記録は Google ドライブへも複製できる。カードの発行と PC の読取機のためのソフトは `clients/`。
- **メール**：委員会のメール（Google Workspace のグループ）と LINE 公式アカウントの会話を 1 つの一覧で読み、担当・状態・ラベル・メモを付ける。権限を持つ人は委員会のアドレスで送信・返信できる。メールからタスクを作れる（[委員会メールの扱い](../docs/mail.md)）。
- **連絡先**：委員会の連絡先の検索と管理。
- **Bot**：IyakusaiBot の質問・文書の起草・リマインド・タスク候補の承認（[取り決め](../docs/contracts/bot-front.md)）。
- **設定**：画面の色（若葉・ライト・ダークと、まぶしさを抑えたライト（やわらか）・生成り・ダーク（やわらか））、パスワード、受信箱ごとの権限、ログインの記録。

画面の決まりは [画面設計の方針](../docs/ui-guidelines.md) にあります。

## 試す

Node.js 22.12 以上と npm 10 が要ります。

```sh
npm ci
npm run build
npm start
```

<http://127.0.0.1:5178/> を開くと、デモの入口の画面が出ます（パスワードは要りません）。
すべての機能を 1 人で試すときは「すべての機能を見る」か、機能の名前を押します（全権限デモで入ります）。タスクと物品貸出も合成データ入りで動きます（[試し方と試験](../docs/getting-started.md) §1）。
インストールなしでブラウザから触れる、保存のできない公開デモ（GitHub Pages）の作り方も同じ文書の §6 にあります。

## 認証のモード

`SMM_AUTH_MODE` で選びます。それ以外の値では起動しません。

| モード | 用途 |
|---|---|
| `demo`（既定） | 合成データ。ペルソナを選ぶだけのモック認証。ループバックでしか待ち受けない |
| `account-mock` | 合成データ。メールアドレスと、模擬の DM で届くコードによるログインを試す。ループバック専用 |
| `trusted-proxy` | 前段のリバースプロキシが認証し、決まったソケットから `X-Mail-User` ヘッダーで利用者を伝える。データは合成のもの。メールは読めない（下） |
| `account` | メールアドレスとパスワード。本人の確認と DM を外部の仕組み（本人 bridge）に頼る |
| `discord` | 運用のモード。Discord の `/register` で登録し、学籍番号とパスワードでログインする（[全体の構成](../docs/architecture.md) §5） |

運用（`discord`）の環境変数・設定ファイル・鍵は [配置](../docs/deployment.md) にあります。

### `demo` と `trusted-proxy` の設定

| 環境変数 | 既定値 | 説明 |
| --- | --- | --- |
| `SMM_HOST` | `127.0.0.1` | `demo` ではループバック（`127.0.0.1`・`::1`・`localhost`）以外を断る |
| `SMM_PORT` | `5178` | 待ち受けのポート |
| `SMM_DATA_FILE` | `data/demo-state.json` | デモの変更を保存する JSON（Git の管理外）。1 プロセス用 |
| `SMM_LINE_MODE` | `demo`：`mock`、`trusted-proxy`：`off` | LINE の模擬。`off` か `mock` だけ |
| `SMM_LINE_DATA_FILE` | `demo`：`SMM_DATA_FILE` と同じ場所の `*.line.json` | LINE の模擬の JSON。`trusted-proxy` で `mock` にするときは必須 |
| `SMM_DEMO_DATA` | `npm start`・`npm run reset-data`：`full` | `demo` だけ。`full` は全権限のペルソナ（全権限デモ）と各機能の追加の合成データを入れ、タスクと物品貸出もデータのフォルダの横（`demo-tasks.json`・`demo-rental/`）で動かす。`basic` は追加なしの今までのデモ（ブラウザの試験はこちら）。ほかのモードでは指定できない |
| `SMM_DEMO_LIVE_VIEW` | なし | `demo` だけ。`on` で 設定 › みんなの画面 を出す（手元とブラウザの試験で試すとき。[docs/live-view.md](docs/live-view.md)） |
| `SMM_TASK_DATA_FILE` | `demo` の `full`：`SMM_DATA_FILE` と同じ場所の `demo-tasks.json`。ほかはなし | 同じプロセスにタスクを置いて試す（合成データ） |
| `SMM_RENTAL_DATA_DIR` | `demo` の `full`：`SMM_DATA_FILE` と同じ場所の `demo-rental/`。ほかはなし | 物品の台帳と写真の保存先。設定すると物品貸出を使える（空にすると使わない） |

`trusted-proxy` では、次がそろっていないと起動しません（不備があればデータを作らず・上書きせずに終わる）。

| 環境変数 | 説明 |
| --- | --- |
| `SMM_PUBLIC_ORIGIN` | 正規形の `https://` のオリジン（末尾のスラッシュ・パス・クエリなし） |
| `SMM_TRUSTED_PROXY_ADDRESSES` | 信頼するプロキシのソケットの IP（カンマ区切り、完全一致）。範囲・ワイルドカード・ホスト名は不可 |
| `SMM_USER_MAP_FILE` | 利用者の対応表の JSON（形は `deploy/user-map.example.json`） |

- 利用者は、許可したプロキシのソケットから届いた 1 つの `X-Mail-User` ヘッダーだけで決める。Cookie や転送系のヘッダーは使わない。
- 変更の要求には、公開のオリジンと完全に一致する `Origin` が要る。ペルソナの選択・リセット・障害のシミュレーションは API ごと無い（404）。
- メールは読めない。プロキシが伝える利用者には現役委員であることの確認が付かないため、一覧は 403、受信の直接取得と変更は 404 になる（[要件](docs/requirements.md) の H-R05）。

`deploy/` の `*.example*` は、`trusted-proxy` と `account` のモードの配置の例です（動作は確かめていません）。運用のコンテナは `deploy/unified/Dockerfile` から作ります。

## 開発と試験

```sh
npm run check       # 下の 6 つを順に。最初の失敗で止まる
npm run lint        # ESLint
npm run typecheck   # サーバー・画面・試験の型検査
npm run test:unit   # 単体の試験（Vitest）
npm run test:api    # API の試験（Vitest と Fastify の inject）
npm run build       # 画面（Vite）とサーバー（tsc）のビルド
npm run test:e2e    # ブラウザの試験（Playwright の Chromium。ビルドしてから）
```

- Playwright のブラウザが無いときは `npx playwright install chromium`（本体の Chromium と headless shell の 2 つが入る）。印刷の試験（`tests/e2e/print.spec.ts`）は PDF ビューアのある本体で流す。`executablePath` で headless shell だけを指すと、この試験は必ず落ちる。
- ブラウザの試験は、Playwright のワーカー（既定 4。`E2E_WORKERS` で変える）ごとに、ループバックの空いているポートで試験用のサーバーと合成のプロキシを起動し（`tests/e2e/servers.ts`。2026-12-11 までは決め打ちのポート 5179〜5183 で 1 組）、データは `.tmp/e2e-w<番号>/`（Git の管理外）に置く。spec のファイルはワーカーに分かれて並行に流れ、1 つのファイルの中は順に流れる。別の作業ツリーで同時に流してもポートはぶつからない。外部へは通信しない。
- 開発のときは `npm run dev:server` と `npm run dev:client`（<http://127.0.0.1:5173/>）を別々に起動できる。開発用のプロキシは既定のポート `5178` の API に転送するので、`SMM_PORT` を変えない。
- サーバーは、`Host` がループバックの名前と待ち受けのポートの組である要求だけを受け付ける（DNS リバインディングの対策）。運用のモードでは `SMM_PUBLIC_ORIGIN` の `Host` だけ。
- 既知の失敗がある（[試し方と試験](../docs/getting-started.md) §7）。

## 文書

- [要件（合成データ版）](docs/requirements.md)・[設計（合成データ版）](docs/architecture.md)：受信箱・認証・LINE の模擬の初期の設計
- [共通入口とアカウント認証](docs/unified-integration.md)・[グループの所属と Bot の DM によるログイン](docs/group-discord-auth.md)・[Bot の認証の取り決め](docs/bot-auth-contract.md)
- [LINE 連携](docs/line-integration.md)・[LINE の返信の取り決め](docs/line-reply-contract.md)
- [タスクサービスの API](docs/task-service/integration-api.md) とその設計（`docs/task-service/`）
- 物品貸出：`docs/unified/rental-workflow.md` など
- 決定事項の台帳：[docs/decisions.md](docs/decisions.md)（決めたことの登録・変更・取り消し、Bot の読み取り）
- 当日の画面：[docs/dayof.md](docs/dayof.md)（当日の欄の期間・本部からの連絡・その場で決めたこと・臨時スタッフに見せる範囲）
- 掲示板：[docs/bulletin.md](docs/bulletin.md)（委員へのお知らせ・表示対象の部局・掲載期間・ホームの新着・Bot が拾うお知らせの候補）
- 事務 › News：[docs/news.md](docs/news.md)（基盤システムの変更を Bot が委員向けに書いて載せる）
- パスワード帳：[docs/vault.md](docs/vault.md)（委員会のアカウントの ID とパスワード。区分ごとに部局と人で見られる人を決める・パスワードの入れ直し・記録・紙の控え）
- 会計・連絡先を開くときの本人確認：[docs/confirm.md](docs/confirm.md)（12 時間ごとにパスワードかパスキー。メールの画面とパスワード帳もパスキーで開ける）
- みんなの画面：[docs/live-view.md](docs/live-view.md)（マスター管理者が、いまアプリを開いている委員の画面を見る。秘密が出る所は映さない・本人の画面に見られていると出す・見たことを記録する）
- 印刷：[docs/print.md](docs/print.md)（長いPDFを小分けに印刷・大判ポスターの分割（GATCHAN を `/gatchan/`）・封筒の宛名印刷（封筒印刷ツールを `/envelope/`）。どちらもログインした委員に配る。PDF と宛名はブラウザの中だけで扱う）
- 白パス：[docs/pass-uses.md](docs/pass-uses.md)（特別駐車券の申請用紙・使用の報告・使用報告書。使用を委員が報告し、月末に大学の用紙へ読み込んで印刷する）
- ロールと部署：[docs/department-roles.md](docs/department-roles.md)（Discord のロールをどの部署として扱うか。マスター管理者が画面で決める・保存前に部署が変わる委員を出す・前の版に戻すときの注意）。部署の割り振り（アプリの中の名簿）は [docs/assignments.md](docs/assignments.md)
- 委員の氏名：[docs/member-names.md](docs/member-names.md)（アプリと Bot に出す委員の氏名。マスター管理者が画面で入れる・名前のない委員から入れる・前の版に戻すときの注意）
- 登録と臨時スタッフ：[docs/auth-settings.md](docs/auth-settings.md)（一括登録の受付・共用アカウント・臨時スタッフの番号帯をマスター管理者が画面で決める・権限設定者の救済のコマンド・前の版に戻すときの注意）
- 年度の切り替え：[docs/rollover.md](docs/rollover.md)（団体と毎年の予定を次の年度へ写す・未完了のタスク・権限の棚卸し・引き継ぎの資料）
- サーバーの状態：[docs/system-status.md](docs/system-status.md)（委員全員。設定の項目と PC のヘッダー。CPU・メモリ・ディスク・負荷・稼働時間と、注意の目安）
- 期限と見張り：[docs/watch.md](docs/watch.md)（権限管理者。Bot の AI・内部の証明書・メールの取り込み・バックアップ・銀行・公式LINE と外の期限。期限の 30・7 日前と当日、AI が答えられないときに Bot が Discord へ知らせる）
- システムの更新：[docs/app-update.md](docs/app-update.md)（マスター管理者。今の版・main の先頭・入る変更を見て、パスワードを入れ直して［この版に更新］。アプリは依頼のファイルを書くだけで、入れ替えはサーバーの道具がする。結果は Bot が Discord へ知らせる）
- 2026-11-04 の新機能を本番に出すとき：[docs/rollout-20261104.md](docs/rollout-20261104.md)（新しい保存ファイル・設定・Bot の突き合わせ・入れ替えと切り戻しの順番）
