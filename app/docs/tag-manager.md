# アクセス解析（Google タグ マネージャー）

- 状態: 実装（2026-12-11）。本番では未使用（`tag-manager.json` を置くまで何も変わらない）
- 委員長の決定（2026-12-11）
  - 全画面に入れる。CSP で許すのは Google の計測（GTM と GA4）に要るものだけ
  - コンテナに入れるのは Google アナリティクス 4（GA4）だけ
- 実装
  - 設定: `src/server/tag-manager/config.ts`（`tag-manager.json`）、`src/server/mailbox/config.ts`（任意の機能の 1 つとして読む）、`src/shared/feature-config.ts`（設定 › 期限と見張り）
  - 配るファイルと CSP: `src/server/tag-manager/routes.ts`（`/tag-manager.js`・`withTagManager`）、`src/server/http/app.ts`（共通の画面の CSP）、`src/server/rental/routes.ts`（物品貸出・数の物品の画面の CSP）
  - 画面: `src/client/index.html`、`src/rental-web/index.html`・`supplies.html`
  - 公開デモ: `scripts/pages-demo/build.mjs` が読み込みの行を外す。開発用のサーバー: `vite.config.ts` が `/tag-manager.js` を API サーバーへ回す
  - 試験: `tests/unit/tag-manager.test.ts`、`tests/api/tag-manager-http.test.ts`、`tests/api/feature-status-startup.test.ts`、`tests/unit/feature-config-status.test.ts`

## 1. 設定

`mailbox.json` と同じフォルダに置く。無ければ無効（今までと 1 バイトも同じ CSP）。

```json
{ "version": 1, "containerId": "GTM-XXXXXXX" }
```

- `containerId` は `GTM-` と大文字の英字か数字（4〜20 文字）。GA4 の測定 ID（`G-`）や小文字は断る。値はスクリプトに書くので、この形のものしか通さない
- 読めないとき（JSON でない・知らない項目・形が違う）は、アクセス解析だけを無効にして起動し、理由を設定 › 期限と見張り に出す（ほかの任意の機能と同じ）
- 変えたら再起動する（起動のときに 1 回だけ読む）

## 2. 画面が読むもの

画面の `<head>` は `/tag-manager.js` を `async` で読む（共通の画面は `vite-ignore` を付けて、ビルドがそのまま残す）。サーバーが `tag-manager.json` から書く:

```js
// Google Tag Manager, from tag-manager.json (written by the app's server; do not edit).
(function () {
  if (location.search || location.pathname === '/card' || location.pathname === '/bank/callback') return;
  window.dataLayer = window.dataLayer || [];
  window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
  window.gtag('js', new Date());
  var script = document.createElement('script');
  script.async = true;
  script.src = 'https://www.googletagmanager.com/gtm.js?id=GTM-XXXXXXX';
  document.head.appendChild(script);
})();
```

- Google の 2026 年 10 月の設置コード（`gtm.js` を `async` で読み、`dataLayer` に `gtag('js', new Date())` を積む。noscript は要らない）と同じ働き。ページの中にインラインのスクリプトを書かない（CSP の `script-src 'self'` のまま）ため、1 つのファイルにした
- 無効のときは 1 行のコメントだけを返す（画面は変わらずに読む。`no-cache` と ETag なので、次に開いたときに変わる）
- 読み込まないページ: アドレスに一時的な資格情報が乗るページ（ログインカード `/card`、銀行からの戻り `/bank/callback`）と、クエリの付いたアドレス。どちらも画面がアドレスから消す前に Google に送られうるため。アプリの画面はクエリを使わない（道は `#` の後ろ）
- 入れる画面: 共通の画面（ログイン・登録の画面を含む）、物品貸出（`/rental`・`/i/<コード>`）、数の物品（`/rental/supplies`）。入れない画面: 返却チェックシートの印刷（`/rental/print`）、同梱の道具（GATCHAN・封筒）、Webサイトの編集の画面（WebGenEngine の画面の中継）、メールの本文などの枠の中

## 3. CSP

`tag-manager.json` があるときだけ、読み込む画面の CSP に足す（`withTagManager`）。Google の「CSP の下で GA4 を使う」の一覧（developers.google.com/tag-platform/security/guides/csp）から、Google シグナルと広告の機能のホストを除いたもの:

| 指示 | 足すもの |
|---|---|
| `script-src` | `https://www.googletagmanager.com` |
| `connect-src` | `https://www.googletagmanager.com` `https://*.google-analytics.com` `https://*.analytics.google.com` `https://www.google.com` |
| `img-src` | `https://www.googletagmanager.com` `https://*.google-analytics.com` |

- ワイルドカードは地域ごとの送信先（`region1.google-analytics.com` など）のため
- `connect-src` の `https://www.google.com`（2026-12-12 に足した）: 委員会のコンテナの GA4 は、ページビューをまず `https://www.google.com/g/collect` へ送る。止めると `www.google-analytics.com` へ送り直すので数は届くが、開くたびに CSP の違反が出て、予備の道に頼ることになる（§5 の本物のコンテナでの確認）
- 足さないもの（GA4 だけの決定のため）: `'unsafe-inline'`（コンテナのカスタム HTML タグ）、`'unsafe-eval'`（カスタム JavaScript 変数）、ほかの `*.google.com`・`*.g.doubleclick.net`・`pagead2.googlesyndication.com`・`frame-src`（Google シグナル・広告）、GTM のプレビュー モードのホスト（`tagmanager.google.com`・`ssl.gstatic.com` など）。コンテナに GA4 以外を入れる・Google シグナルを有効にするときは、CSP を足す変更が要る（入れないと、その送信がブラウザで止まり、コンソールに CSP の違反が出る）
- `default-src` は変えない。足す先の指示が CSP に無いときは起動で止まる（`default-src` に足すと、頼んだ以上を許すため）

## 4. 気をつけること

- GTM の管理画面でコンテナを公開できる人は、ログイン中の委員の画面で Google のスクリプトを動かせる（メール・パスワード帳・会計と同じ画面）。CSP がインラインと eval を止めるので、カスタム HTML タグは動かないが、Google のテンプレートのタグは動く。コンテナの「公開」の権限は絞る
- `www.googletagmanager.com` を `script-src` に入れたので、もしアプリに HTML を差し込める穴があれば、別のコンテナを読ませる足場になりうる（CSP を緩めることの代価）
- 閲覧者の同意を取る窓（クッキーバナー）は無い

## 5. 確かめたこと（2026-12-11・手元）

- 試験: `tests/unit/tag-manager.test.ts`（13 件）、`tests/api/tag-manager-http.test.ts`（4 件）、起動の試験 1 件（`tag-manager.json` → 起動 → `/tag-manager.js` と CSP まで）、機能の一覧の試験の更新
- ビルド: `vite build` の警告なし。ビルド後の `index.html` に `<script src="/tag-manager.js" async >`（`vite-ignore` は外れる）
- ブラウザ（Playwright の Chromium、headless。Google のホストへの要求は手元で返し、外へは出さない。偽の `gtm.js` が `gtag/js` を読み、`region1.google-analytics.com` へ fetch、`www.google-analytics.com` へ画像を送る）
  - `/`・`/login`・`/rental`・`/rental/supplies`: `gtm.js?id=…` が 1 回要求され、その時点で `dataLayer` に `js` があり、続く `gtag/js`・fetch・画像も通り、CSP の違反は 0（下の 1 件を除く）
  - `/card#…`: 読み込まない（外への要求 0）。`/?q=1`: 読み込まない
  - `/bank/callback?code=…&state=…`: その画面では読み込まず、画面が `/#/settings/bank` へ移ってから読み込んだ（外への要求にコードは無い）
  - `script-src eval` の違反が 1 件出るが、`tag-manager.json` が無いときも同じ所で出る（今までからあるもの。GTM とは関係ない）

### 5.1 本物のコンテナで（2026-12-12・手元）

委員会のコンテナ（アプリの分。中身は GA4 だけ）の本物の `gtm.js` を Google から読み、GA4 の送信先への要求はすべて手元で記録して止めた（Google Analytics には何も届いていない）。デモの合成データ、Chromium（headless）。

- 送ろうとしたのは、アプリを開いたときのページビュー 1 回だけ。URL（`dl`）は `#` より前だけ（`http://127.0.0.1/`）、画面の名前（`dt`）はタブの名前（「メール｜医薬祭 委員会アプリ」）
- そのあと `#/decisions?new=1&title=…&label=…`（件名と出典に目印の文字列）・`#/contacts?section=organizations`・`#/books` へ移っても、新しい送信は無く、目印の文字列はどこにも出なかった。**`#` より後ろ（画面の道・決裁の件名など）は送られない**。画面ごとの数は GA4 に出ない（出すには GTM の設定を変える。そのときは `#` より後ろが送られうるので、ここを確かめ直す）
- 最初の送信は `https://www.google.com/g/collect` へで、`connect-src` に無かったため止まり、`www.google-analytics.com` へ送り直した → `connect-src` に `https://www.google.com` を足した（§3）
- 読んだスクリプトは `gtm.js?id=…` の 1 本だけ（GA4 の本体はコンテナの中にある）

## 6. 確かめていないこと

- GA4 のレポートに数が出るか（送信は止めたので）、GTM のプレビュー モード
- Chromium 以外のブラウザ、スマートフォンの実機、ホーム画面に追加したアプリ
- 本番（`tag-manager.json` はまだ置いていない）
