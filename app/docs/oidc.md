# ほかのサイトのログイン（発行元・2026-12-12）

ほかのサイトが、このアプリの委員のアカウントでログインできるようにします。アプリは OpenID Connect の発行元（OpenID Provider）として動き、登録したサイト（クライアント）にだけ答えます。最初に使うのは、次の版の Web サイトの編集画面です。2026 年版のサイトの中継（[site-editor.md](../../docs/site-editor.md)）とは別のもので、そちらには触れません。

ほかのサイトに入るときは、パスワードと 2 段階認証（[mfa.md](mfa.md)）を 60 分以内に入れたことを求めます（委員長、2026-12-12）。

## 1. 決めたこと

| 項目 | 内容 |
|---|---|
| 方式 | 認可コード＋PKCE（S256 だけ）。クライアントの名乗りは `client_secret_basic`。ID トークンは ES256 で署名する。発見の文書と鍵（JWKS）を出す |
| 入れる人 | 委員のアカウントで、パスワードと 2 段目を 60 分以内に入れたこと（クライアントの `max_age` がそれより短ければ、そちら）。過ぎていれば、その場で入れ直してもらう。`prompt=login`・`max_age=0` は、その場で必ず入れ直す |
| 入れない人 | 臨時スタッフ。2 段階認証を登録していない委員。役割を求めるクライアントで、役割の無い委員。共用アカウントはもともとログインできない |
| 委員カード・メールのコードのセッション | パスワードを入れていない扱いなので、そのままでは通さない。同意の画面でパスワードと 2 段目を入れてもらう |
| `sub` | アプリの中の ID とクライアントの ID から、アプリだけが持つ鍵（`subject.key`）で作る 43 文字。クライアントごとに違う値になる。Discord の ID・学籍番号は出さない |
| 役割 | 次の版の Web サイトの役割（管理者・編集者・書き手）。権限設定者が 設定 › 権限 ›「Webサイト（次の版）」で付ける。2026 年版の `site-editor.json`（書ける人・公開できる人）にはつながない。クライアントの登録で、主張の名前（既定 `roles`）と値の名前（既定 `admin`・`editor`・`writer`）を決める |
| クライアントの登録 | マスター管理者が 設定 › 委員会の運営 ›「ほかのサイトのログイン」で登録する（ID・表示名・戻り先の URL・役割の出し方・受け付けるか）。戻り先は完全一致で、https だけ（http はこの PC の中の試験用に `localhost` と `127.0.0.1` だけ） |
| 秘密 | 署名の秘密鍵・`subject.key`・クライアントの秘密は、アプリの設定と状態の外（機械の秘密の置き場）に置き、アプリは読むだけ |

## 2. 流れ

1. 委員がサイトで「統合システムでログイン」を押す。サイトは `GET /oidc/authorize?…` へ送る。
2. アプリは `client_id` と `redirect_uri` を登録と照らす。合わなければ、サイトへは戻さず、アプリの画面（`/oidc/consent#error=…`）に出す。合えば要求を 10 分持ち、このブラウザに Cookie（`__Host-iy_oidc`）を置いて、同意の画面 `/oidc/consent#<要求の ID>` へ送る。要求の ID は URL の `#` の後ろに入れるので、サーバーのログに残らない。
3. 同意の画面は、どのサイトに入るか・ログインのあとにどのホストへ戻るか・役割を見せる。ログインしていなければログインの画面を出す。パスワードか 2 段目が 60 分より前なら、その場で入れてもらう（`/api/auth/reauth`・`/api/auth/mfa/verify`）。
4. 委員が［（サイト名）に進む］を押すと、アプリはもう一度確かめてから、1 回だけ使える認可コード（60 秒）を付けて戻り先へ送る（`code`・`state`・`iss`）。［ログインしないで戻る］なら `error=access_denied` で戻す。
5. サイトのサーバーは、`POST /oidc/token` でコードを ID トークンに替える。コードは 1 回だけで、同じ戻り先・PKCE の検証値・同じクライアントの秘密が要る。2 回使われたコードは断り、1 回目で出したアクセストークンも消す。

## 3. 道

| 道 | 内容 |
|---|---|
| `GET /.well-known/openid-configuration` | 発見の文書 |
| `GET /oidc/jwks` | 署名の公開鍵（`kid` つき。署名に使う鍵と、入れ替えのために公開だけしている鍵） |
| `GET /oidc/authorize` | 認可の要求。必須：`response_type=code`・`client_id`・`redirect_uri`・`scope`（`openid` を含む）・`state`・`nonce`・`code_challenge`・`code_challenge_method=S256`。任意：`max_age`・`prompt`（`none` は `login_required`、`login` はその場で入れ直し） |
| `POST /oidc/token` | `application/x-www-form-urlencoded`・`Authorization: Basic`（`client_id:client_secret` を RFC 6749 §2.3.1 のとおり URL エンコードしてから）。`grant_type=authorization_code`・`code`・`redirect_uri`・`code_verifier`。応答は `id_token`・`access_token`（300 秒・userinfo 専用）・`token_type: Bearer`・`expires_in`・`scope`。リフレッシュトークンは無い |
| `GET`・`POST /oidc/userinfo` | `Authorization: Bearer <access_token>` → `sub`・`name`・役割 |
| `GET /api/oidc/request/:id`・`POST …/approve`・`POST …/deny` | 同意の画面から（同じオリジン・`X-SMM-CSRF`・ログイン中・要求の Cookie） |
| `GET /api/oidc/clients`・`PUT /api/oidc/clients/:id`・`POST /api/oidc/clients/:id/delete` | マスター管理者：登録したサイト（ほかの人には 404） |
| `GET`・`PUT /api/oidc/site-roles` | 権限設定者：Web サイト（次の版）の役割 |

トークンと userinfo の `POST` は、クライアントのサーバーから Origin なしで届くので、ゲートの「サーバーどうしの道」に入れてある（それぞれ自分で確かめる）。発行元が無効（`SMM_OIDC_DIR` が無い）のときは、公開の道はすべて 404。

### ID トークン

- ヘッダー：`alg: ES256`・`typ: JWT`・`kid`。署名は JWS の形（r‖s の 64 バイト）。
- 中身：`iss`（アプリの公開オリジン）・`aud`（`client_id`）・`iat`・`exp`（`iat`＋300 秒）・`auth_time`（パスワードと 2 段目のうち古いほうの時刻）・`nonce`・`sub`・`name`（名簿の名前、無ければ学籍番号）・`amr`・役割。
- `amr`：`["pwd", <2 段目>, "mfa"]`。2 段目はパスキーが `hwk`（端末の外に出ない鍵）か `swk`（ほかの端末へ写される＝同期されるパスキー）、認証アプリと予備のコードが `otp`（RFC 8176）。
- 役割：`{ "<主張の名前>": ["<値>"] }`（1 つだけ）。役割を出さないクライアントには入れない。

## 4. 秘密の置き場（`SMM_OIDC_DIR`）

機械の秘密の置き場に、次の形でフォルダを作り、コンテナには読み取り専用でマウントして `SMM_OIDC_DIR` に指定する。どのファイルも所有者だけが読める権限（600）にする。

```
<SMM_OIDC_DIR>/
  signing/<kid>.pem          署名の秘密鍵（EC P-256・PKCS#8 の PEM）。ここにある鍵はすべて JWKS に出る
  signing/active             署名に使う鍵の kid（1 行）
  subject.key                sub を作る鍵（32 バイト以上の乱数）。替えない
  clients/<クライアントの ID>.secret   クライアントの秘密（base64url か 16 進、32 バイト以上）。クライアントに渡す値そのもの
```

作り方（アプリの `scripts/oidc-keys.mjs`。上書きはせず、秘密を画面に出さない）：

```sh
node scripts/oidc-keys.mjs init <フォルダ>                 # 署名の鍵（使う鍵にする）と subject.key
node scripts/oidc-keys.mjs client <フォルダ> <クライアントの ID>   # clients/<ID>.secret
```

- クライアントの秘密のファイルは、クライアント側の秘密の置き場へそのまま写す（中身を設定ファイルに書かない）。秘密は要求のたびに読むので、あとから足したクライアントに再起動は要らない。
- 署名の鍵と `subject.key` は起動のときに読む。使えない鍵があると起動しない。
- **`subject.key` は替えない。** 替えると、どのクライアントでも全員の `sub` が変わり、別人として扱われる。バックアップの外にあるので、失ったときも同じことになる（クライアント側でアカウントを結び直す）。

### 鍵の入れ替え

1. `node scripts/oidc-keys.mjs add-key <フォルダ>` で新しい鍵を足し、アプリを起動し直す（新しい鍵は JWKS に出るが、まだ署名には使わない）。
2. クライアントが新しい JWKS を取り込む時間を置く（少なくとも ID トークンの有効期限 5 分と、クライアントの JWKS のキャッシュの長さ。クライアントは知らない `kid` を見たら JWKS を取り直す作りにしておく）。
3. `node scripts/oidc-keys.mjs activate <フォルダ> <新しい kid>` のあと、アプリを起動し直す（ここから新しい鍵で署名する）。
4. さらに時間を置いてから、`node scripts/oidc-keys.mjs remove-key <フォルダ> <古い kid>` で古い鍵を外し、起動し直す。

鍵が漏れたときは、1〜3 を時間を置かずに続け、すぐ 4 まで進める（古い鍵で署名されたトークンは、その時点で通らなくなる）。

## 5. 保存とバックアップ

- 登録したサイト：`oidc-clients.json`。役割：`site-roles.json`。どちらもアカウントのファイルと同じフォルダに置き、アプリのバックアップが `accounts/` に写す。`accounts.json` の中には入れない。
- 読めないファイルは使わない（サイトも役割も無い扱い）。画面で保存し直すと、読めなかったファイルを別の名前で残して置き換える。
- 要求・認可コード・アクセストークンはメモリだけに持つ。アプリを起動し直すと消える（委員はログインし直す）。
- 秘密（`SMM_OIDC_DIR`）はバックアップに入らない。

## 6. 記録

ログインの記録に、ほかのサイトへ通したこと（`oidc_ok`）と、条件を満たさず断ったこと（`oidc_refused`）を足した。

## 7. 試験

- `tests/discord-auth/oidc-provider.test.ts`：発見の文書と鍵、ID トークンの中身と署名、クライアントごとの `sub`、登録していないクライアント・戻り先、戻り先へ返す誤り、役割と 2 段目と 60 分、`max_age`・`prompt=login`、メールのコードのセッション、コードの 1 回限り・PKCE・戻り先・クライアント・60 秒、`access_denied`、10 分
- `tests/discord-auth/oidc-http.test.ts`：HTTP の流れ全体（Cookie・ゲート・フォームの本文・Basic）、画面に出す誤り、発行元が無効のとき、マスター管理者と権限設定者の権限
- `tests/e2e/oidc.spec.ts`：同意の画面（API は試験が答える）

## 8. 反映のときに要るもの

- 機械の秘密の置き場に `SMM_OIDC_DIR` のフォルダを作る（§4）。コンテナに読み取り専用でマウントし、`SMM_OIDC_DIR` を設定する。
- マスター管理者がクライアントを登録し、権限設定者が役割を付ける。
- クライアントのサーバーから `https://<アプリの公開ホスト>/oidc/token` と `/oidc/jwks` に届くこと（同じホストのコンテナからなら、前段のプロキシを通る道を用意する）。
