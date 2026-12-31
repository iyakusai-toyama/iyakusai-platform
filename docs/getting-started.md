# 試し方と試験

どの部品も、本物のアカウントや鍵なしで、合成データと試験で確かめられます。

## 1. 統合アプリを合成データで動かす

Node.js 22.12 以上と npm 10 が要ります。

```sh
cd app
npm ci
npm run build
npm start
```

<http://127.0.0.1:5178/> を開くと、デモの入口の画面が出ます（`DemoEntrance.tsx`、2026-12-28）。「すべての機能を見る」と「機能を選んで開く」は全権限デモで、「ほかの委員として見る」は選んだペルソナ（編集担当A・閲覧担当B など）で入ります。パスワードは要りません。機能の名前と並びは `navLayout.ts` のタブと同じで、説明の文は `demoEntrance.ts` にあります。タブやペルソナを足したら、そこにも 1 行足します。

`npm start` のデモ（`demo` モード）には、各機能の合成データと、全権限のペルソナ「全権限デモ」が入っています（`SMM_DEMO_DATA=full`、2026-12-16）。

- **全権限デモ**：権限の管理（デモ管理者と同じ）に加えて、合成の受信箱 3 つと公式LINE 3 件の編集・返信、タスクの両委員会の管理、会計の確定と証憑、物品の管理、パスワード帳の全グループの管理を持ちます。1 人ですべての画面と操作を試せます。メールの左の列の「権限とモック同期（デモ管理）」から権限の管理の画面を開きます。
- **デモ管理者**は今までどおり権限の管理だけで、メールは読めません（[`app/docs/requirements.md`](../app/docs/requirements.md) R13）。全権限デモは、デモの中だけの例外です。
- タスクと物品貸出も、環境変数なしで動きます。保存先は `SMM_DATA_FILE` の横の `demo-tasks.json` と `demo-rental/` です（ほかの場所にするときは `SMM_TASK_DATA_FILE`・`SMM_RENTAL_DATA_DIR`）。
  - タスク：合成の委員会 2 つとタスクが入った状態で始まります。ホームに期限超過と残数が出ます。運用では、タスクはこのプロセスではなく Bot ホストのタスク API に保存します（[architecture.md](architecture.md) §3）。
  - 物品貸出：<http://127.0.0.1:5178/rental/> で物品画面が開きます。
- Webサイトのタブは、合成の役割で出ます（全権限デモは管理者、編集担当A は編集者、編集担当C は書き手、デモ管理者は役割を付ける人）。「開く」は、デモでは WebGenEngine を開けないことを書いた説明のページです（`app/src/server/demo-extras/site-launchers.ts`）。
- 銀行の連携は、このプロセスの中の模擬の銀行につなぎます（実際の銀行には接続しません）。全権限デモで 設定 › 銀行の連携 の「銀行と接続する」を押し、模擬の銀行の画面で「許可する」を押すと接続済みになり、会計の銀行明細と入金確認の「明細を取り込む」で「銀行から（API）」を選べます。最初は未接続です。保存先は `SMM_DATA_FILE` の横の `demo-bank/` です（[`app/docs/bank.md`](../app/docs/bank.md) §9）。
- Bot タブは、同じプロセスの中の模擬の Bot が答えます（`app/src/server/demo-extras/bot.ts`）。AI と Discord には接続せず、答えは合成の定型文です。依頼は数秒で「完了」になり、依頼の履歴・リマインド・タスク候補（2026-12-19 からタスク › 候補。承認待ちの 2 件に RACI の案つき）が最初から入っています。タスクの下書きも試せます。使えるのは対応表にいる人（全権限デモ・編集担当A・編集担当C・委員D）で、状態は再起動で初めに戻ります。
- 日付は起動した日からの相対で作ります（期限切れ・今日・来週などがいつ開いてもそろう）。
- 追加のデータは、前から残っているデモのデータにも、まだ無い分だけ足します。最初の状態から見るときは `app/data/` を消してから起動します。
- `SMM_DEMO_DATA=basic` にすると、追加なしの今までのデモになります（ブラウザの試験はこちらで動きます）。

- メールの送信・下書き・承認（承認待ち・差し戻し）・予約送信・署名・送信箱は、模擬送信で動きます。送ったメールは外へは出ず、`SMM_DATA_FILE` の横の `demo-mail/` の送信箱に記録だけ残ります（受信箱のスレッドには加わりません）。全権限デモは 3 つの受信箱から送信でき、承認もします。編集担当C は請求窓口から送信でき、ほかの委員は承認を依頼する側です。合成の受信メールへの返信は作れません（新しいメールとして作成します）。「サンプルをリセット」で種の状態に戻ります（署名は残る）。
- Bot タブの議事録は、同じプロセスの中の模擬の処理役で動きます（`app/src/server/demo-extras/minutes.ts`）。AI と音声認識には接続せず、文字起こしと下書きは合成の定型文です（録音の中身は読みません）。録音ファイルを取り込むと、画面を開いている間に数秒で下書きになります（ブラウザでの録音もマイクを使えるようにしてありますが、2026-12-16 時点で実際に録音しての確認はしていません）。修正・確定・差し戻し（手直しは定型の印だけ）・聞き直す所への AI の案・確定後の訂正・決定事項の台帳への登録も試せます。最初から 6 件の会議（確定・訂正あり・下書き・失敗・録音の消去済み）が入っていて、最初から入っている会議の録音は無音です。使えるのは合成の現役委員（全権限デモ・編集担当A・閲覧担当B・編集担当C・委員D）で、デモ管理者には出ません。録音を残す日数は 設定 › 機能の設定 の値（最初は 90 日）で、確定からその日数を過ぎた録音は消えます。保存先は `SMM_DATA_FILE` の横の `demo-minutes/` で、外へは何も送りません。「サンプルをリセット」では戻りません（最初の状態は `app/data/` を消して起動）。

`demo` モードで動かないもの：WebGenEngine の編集画面（編集サーバーが要る）とほかのサイトのログイン（`discord` モードでだけ動く）。メールの送信系・Webサイトのタブ・機能の設定・銀行の連携・Bot タブ（議事録を含む）は、全データのデモでだけ模擬で動く（`basic` では出ない・使えない）。

合成データは `npm run reset-data` か、デモ管理者・全権限デモの「サンプルをリセット」で初めの状態に戻せます。戻るのはメール・公式LINE・タスクの関連付けで、ほかの機能（会計・物品・掲示板など）は `app/data/` を消すと最初の状態に戻ります。デモの変更は `app/data/` と `app/.tmp/` に保存します（どちらも Git の管理外）。

`demo` モードはループバック（`127.0.0.1`）でしか待ち受けません。ほかのアドレスを指定すると起動を断ります。ほかの認証モードは [`app/README.md`](../app/README.md) にあります。

## 2. 統合アプリの試験

```sh
cd app
npm run check        # lint・型検査・単体・API・ビルド・ブラウザの試験を順に。最初の失敗で止まる
```

個別に流すとき：

```sh
npm run lint
npm run typecheck
npm run test:unit
npm run test:api
npm run test:e2e     # 先に npm run build と npx playwright install chromium
```

ブラウザの試験は、ループバックの専用ポートで試験用のサーバーを起動し、データは `.tmp/` に置きます。外部へは通信しません。

## 3. IyakusaiBot の試験

Python 3.12 以上を使います。

```sh
cd bot
python -m venv .venv
. .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install -r src/requirements.txt

python -m unittest discover -s tests -p "test_*.py"
PYTHONPATH=src python -m unittest discover -s reference-tests -p "test_*.py"
python src/smoke_test.py         # Discord に接続しない、通しの確認
```

Windows では、参照試験のうち `fcntl` を使う 1 件が失敗します（Linux 専用の機能のため）。

Bot を Discord につないで動かす手順は [`bot/README.md`](../bot/README.md) にあります。

## 4. タスク API と LINE の転送の試験（Linux）

どちらも Linux 専用です（`fcntl` とファイルの権限を使う）。Windows では WSL で流せます。
配置ごとの値は `site.json` から読むので、試験の前に例を写します。試験は作業用の写しで流すと、元のフォルダを汚しません。

```sh
cp -r bot/gateway /tmp/gateway && cd /tmp/gateway
python3 -B -m unittest discover -p "test_*.py"

cp -r collectors/line-oa-relay /tmp/relay && cd /tmp/relay
cp site.example.json site.json && chmod 600 site.json
python3 -B -m unittest discover -p "test_*.py"
```

## 5. 物品の発行・読取ソフトの試験（Windows）

`app/clients/issuer/` は Windows で動くソフトです。試験は読取機がなくても流せます。

```powershell
cd app/clients/issuer
python -m pip install -r card/requirements.txt openpyxl reportlab pypdf
$env:PYTHONPATH = "$PWD\desktop;$PWD\card;$PWD\labels;$PWD"
cd desktop; python -m unittest discover -s . -p "test_*.py"
cd ..\card; python -m unittest discover -s . -p "test_*.py"
```

一時フォルダのパスが短い形式（8.3 形式。`~1` などを含むもの）だと、いくつかの試験が失敗します。`$env:TEMP` を長い形式のパスにしてから流してください。

## 6. 公開デモ（GitHub Pages）

統合アプリを、インストールなしにブラウザで触れる静的なページです（`app/scripts/pages-demo/`）。サーバーを置けないので、1 の合成データのサーバーから画面が読んだ応答を録っておき、ページの中で同じ応答を返します。

- ペルソナの切り替え、タブの移動、一覧・詳細の表示、一覧の絞り込みと検索ができます。
- 会計は、運用中のアプリと同じ単式の帳簿で、機能の切り替えを有効にした状態です。Google のスプレッドシートにつなぐ「控えの取り込み」だけは出ません（1 の手元のデモは、何も指定しなければ切り替え前の帳簿で始まります）。
- 録ってあるのは、絞り込みの選択肢を 1 つずつ選んだときの応答です。
  - 絞り込みの組み合わせは、条件ごとの結果の共通部分で近似します。
  - 検索は、一覧の項目に検索語が含まれるかで近似します。
  - どちらも本物と結果が違うことがあります。たとえばメールは、本物は 1 通ごとに条件を見ますが、近似はスレッド単位です。
- 保存・送信はできません。押すと「公開デモでは保存・送信はできません」と出て、データは変わりません。
- ファイルのダウンロードと、物品貸出の画面（`/rental`）も使えません。
- 表示は組み立てた日の合成データです。

手元で組み立てて確かめるとき：

```sh
cd app
npm ci
npx playwright install chromium
npm run build          # 録画に使うサーバーを作る
npm run build:pages    # dist/pages に書き出す（数分かかる）
node scripts/pages-demo/serve.mjs   # http://127.0.0.1:5207/iyakusai-platform/ で開く
```

- `build:pages` は、一時フォルダに合成データを作ってサーバーを起動し、ペルソナごとに画面を巡回して応答を録ります（`record.mjs`）。巡回で押すのは、絞り込みと、タブなどの表示を切り替えるボタン（`VIEW_BUTTONS`）だけで、保存・送信のボタンは押しません。一覧の行を開いたときの詳細と画像は、応答の中の ID とアドレスから読みます（`DETAIL_APIS`・`IMAGE_URL`）。
- ペルソナごとに別のサーバーを立て、3 人ずつ同時に録ります。一部だけ試すときは `node scripts/pages-demo/record.mjs --only u-full --max-visits 20` のように絞れます（`dist/pages` は変わりません）。
- 録ったものに合成データ以外が混じっていないかを最後に調べます（`screen.mjs`）。予約ドメイン（`.example` など）以外のメールアドレスや URL、プライベートの IP アドレス、個人のフォルダのパスがあれば失敗で終わります。
- 会計・Bot・設定の中の画面は、アプリの一覧（`booksSections.ts`・`botSections.ts`・`settingsSections.ts`）を読んで巡回するので、足しても `record.mjs` は変えません。それ以外の画面を足したときは、巡回の起点（`SEED_ROUTES`）と、応答の ID から開く画面（`ID_ROUTES`）を足します。表示を切り替えるボタンを新しい形で作ったときは `VIEW_BUTTONS` に足します。公開デモで「この表示のデータが入っていません」と出た要求は、ブラウザのコンソールで `window.__iyakusaiPagesDemo.misses` に残ります。

公開は `.github/workflows/pages-demo.yml` が行います。組み立てには 15〜20 分ほどかかるので、PR で組み立てと確認をするのは、組み立ての仕組み（`app/scripts/pages-demo/`・`app/vite.config.ts`・このワークフロー）を変えたときだけです。成果物は Actions のアーティファクトに置きます。画面だけを変えた PR は、マージしたあとの main の組み立てで確かめます（録画が薄い・合成データ以外が混じったときはそこで失敗し、公開中のデモは前のままです）。main への push・毎日 3 時・手動で動かしたときに、次の 2 つがそろっていれば GitHub Pages に出します。

1. リポジトリの Settings › Pages の Source が「GitHub Actions」
2. リポジトリ変数 `PAGES_DEMO_ENABLED` が `true`

公開をやめるときは、変数を消すか Pages を無効にします。

## 7. 既知の問題

- 統合アプリの `vitest` の既知の失敗は 0 件です（2026-12-04）。一覧 `app/tests/known-failures.json` は空のまま残し、CI は一覧に無い失敗が出たときに止まります（手元では `npx vitest run --reporter=json --outputFile=report.json` のあと `node scripts/check-test-baseline.mjs report.json`）。やむを得ず失敗を残すときだけ一覧に足し、直したら消してください。
  - 2026-11-03 から 12-04 まで載っていた 36 件は、合成データ版のメールを「現役委員は承認済みの共有受信箱をすべて読む」方針（[`app/docs/requirements.md`](../app/docs/requirements.md)・R02・R13）に変えたあと、試験が古い前提（受信箱ごとに閲覧を許す・委員であることの確認なし・`trusted-proxy` でもメールを読める）のままだったものと、Bot のデータソースの物品の項目の一覧が古かったものです。試験を今の方針に合わせて直しました。
- 統合アプリの `vitest` を全部まとめて流すと、負荷で時間切れになる試験がまれにあります。単独で流すと合格します。
- `npm run demo:integrated` と `npm run test:cross` は、以前に別リポジトリだったタスクサービスのチェックアウト（`SMM_TASK_SERVICE_DIR`）を前提にしていて、このリポジトリだけでは動きません。
