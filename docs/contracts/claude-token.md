# Bot の AI（Claude）の長期トークンを画面で入れ替える取り決め（claude-token v1）

本番の Bot・タスク候補の抽出・議事録の要約は、同じ Claude の設定（本番の利用者の `~/.iyakusai/claude-bot/settings.json` の `env.CLAUDE_CODE_OAUTH_TOKEN`。`claude setup-token` で作る長期トークン）で動きます。その入れ替えを、統合アプリの「設定 › 委員会の運営 › Bot の AI（Claude）」でできるようにするための取り決めです（2026-12-11・計画「AI の保守に頼らない基盤」v1 の 2-3）。アプリ（画面とサーバー）とホストの道具（[ops/claude-token/](../../ops/claude-token/)）は、この文書に書いたファイルだけでつながります。
形は [app-update.md](app-update.md)（画面のボタンで更新する道具）にそろえています。節の番号はソースのコメントから参照しているので、変えないでください。ここに書く ID・値・指紋はすべて例です。

決まっていること（2026-12-11・入れ替えられる人は 2026-12-12 に委員長が決めた）：入れ替えられるのは**権限管理者**（臨時スタッフを除く。アプリの定数 `CLAUDE_TOKEN_EDITORS` 1 つでマスター管理者だけに絞れる。§11）。押す前に**ログインのパスワードを入れ直す**。結果は **#システム課only** に知らせる。確かめに失敗したら**前の設定へ自動で戻す**。

## 1. 全体の形

```text
[権限管理者] 設定 › Bot の AI（Claude）：新しい長期トークンを貼る → パスワード →［入れ替える］
        │ アプリはトークンをホストの公開鍵で包み（§6）、依頼のファイルを書くだけ。平文は書かない・残さない
        ▼
~/app/state/claude-token/request.json        （コンテナの /data/claude-token/request.json）
        │ systemd の path ユニット（PathExists）が気づく
        ▼
ホストの道具 claude_token.py run              （本番の利用者・ホストの道具の置き場）
   取り上げる（rename）→ 秘密鍵で開く → 形を確かめる → 今の設定を控える（1 世代）
   → settings.json に書く（0600・原子的に置き換え）→ core の中で claude -p の試しの問い合わせ
   → 通れば done ／ 通らなければ前の設定へ戻して failed
        │ 進み具合と結果
        ▼
~/app/state/claude-token/status.json         アプリの画面が読む。終われば #システム課only へ（アプリ → Bot）
~/app/state/claude-token/host.json           申告：受け付けるか・公開鍵・鍵の指紋・今のトークンの長さと指紋（§3）
```

- アプリのコンテナには新しい権限を足さない（compose は変えない）。依頼と結果は、今もマウントしている `state/` の下のフォルダ 1 つでやり取りする。
- **平文のトークンは `state/` に置かない**。`state/` は毎時のバックアップに入るため。依頼にはホストの公開鍵で包んだもの（暗号文）だけを書き、ホストは取り上げたらすぐに消す。秘密鍵（§6）はバックアップの外。
- Bot・タスク候補の抽出・議事録の要約は、claude CLI を呼ぶたびに設定を読むので、再起動は要らない。
- 置き方・止め方・戻し方は [ops/claude-token/README.md](../../ops/claude-token/README.md)。今までの道（主 PC の控えから `push_token.py` で ssh で流す）はそのまま使える。

## 2. 置き場とファイルの書き方

| | ホスト | コンテナ |
|---|---|---|
| 依頼・状態・申告 | `~/app/state/claude-token/` | `/data/claude-token/` |
| 秘密鍵（ホストだけ） | `~/secrets/host/claude-token-intake.pem` | なし（マウントしない） |
| 記録（ホストだけ） | `~/.iyakusai/claude-token/` | なし |

- フォルダは `0700`、ファイルは `0600`（コンテナの利用者とホストの本番の利用者は同じ UID）。`claude-token/` を作るのはホストの道具だけ（アプリは作らない。無ければ「この機能は無い」）。
- 書き方はどれも、**同じフォルダの一時ファイルに書いてから rename**。一時ファイルの名前は `.` で始める。読む側は `.` で始まる名前を読まない。
- どれも UTF-8 の JSON。`version` は 1。時刻は ISO 8601（ホストは `2026-12-11T10:00:00Z` の形で書く）。

| ファイル | 書く | 読む |
|---|---|---|
| `host.json` | ホストだけ（外すときはホストが消す） | アプリ |
| `request.json` | アプリだけ（取り消しではアプリが消す。§13） | ホスト（自分だけの名前へ rename して取り上げ、読んだらすぐ消す） |
| `status.json` | ホストだけ | アプリ |

## 3. `host.json`（申告。ホストだけが書く）

```json
{
  "version": 1,
  "accepting": true,
  "reason": "",
  "publicKey": "-----BEGIN PUBLIC KEY-----\n（例）\n-----END PUBLIC KEY-----\n",
  "keyFingerprint": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "keyCreatedAt": "2026-12-11T10:00:00Z",
  "maxTokenLength": 300,
  "current": { "length": 108, "sha256": "0123abcd" },
  "checkedAt": "2026-12-11T10:00:00Z",
  "cancellable": true
}
```

| キー | 意味 |
|---|---|
| `accepting` | 今、依頼を受け付けるか。`false` のとき `reason` に日本語 1 文（Bot の設定に `ANTHROPIC_*` がある・別のログイン `.credentials.json` がある・設定を読めない・鍵を読めない） |
| `publicKey` | 包むための公開鍵（PEM の SPKI。RSA 3072 bit）。`accepting` が `false` で鍵を読めないときは空の文字列 |
| `keyFingerprint` | 公開鍵の指紋：**SPKI の DER の SHA-256 の 16 進（小文字 64 桁）**。アプリは `publicKey` から計算し直して照らす（違えば読めないものとして扱う） |
| `keyCreatedAt` | 鍵を作った時刻（鍵のファイルの更新時刻） |
| `maxTokenLength` | 受け付けるトークンの最大の長さ（文字）。RSA-OAEP-SHA256 で包める大きさ（3072 bit で 318 バイト）より小さい |
| `current` | 今 Bot の設定に入っているトークンの長さと SHA-256 の先頭 8 桁（無ければ `null`）。画面の「今のトークン」 |
| `checkedAt` | ホストの道具がこの申告を書いた時刻（1 時間ごとと、各回のあと）。古ければ画面が「道具が止まっているかもしれない」と出す |
| `cancellable` | この道具は依頼を rename で取り上げる＝アプリは、まだ取り上げていない依頼を取り消してよい（§13） |

- **`host.json` が無いか読めない（形が違う・指紋が合わない・鍵が 3072 bit より短い）ときは、アプリはこの機能を画面に出さず、書き込みの API も 409 で断る。** アプリだけ先に出しても、道具を入れるまで何も起きない。
- 書くとき：`keygen`（置くとき・鍵を作り直したとき）、毎時の timer と各回のあと（`run`）。中身が同じでも `checkedAt` を進める。反映の錠（§8）が待たずに取れないときは書かずに見送る（次の回に書く）。
- 外すとき（`install.sh uninstall` の `retire`）はホストが消す。消すと画面からこの機能が消える。

## 4. `request.json`（アプリだけが書く）

```json
{
  "version": 1,
  "id": "0123456789abcdef0123456789abcdef",
  "kind": "replace",
  "keyFingerprint": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "sealed": "（base64。§6 で包んだトークン）",
  "token": { "length": 108, "sha256": "0123abcd" },
  "requestedAt": "2026-12-11T10:00:00.000Z",
  "requestedBy": { "userId": "discord-0001", "name": "表示名" }
}
```

| キー | 形 |
|---|---|
| `id` | 32 桁の 16 進（小文字）。依頼ごとに新しく作る（同じ ID はホストが断る） |
| `kind` | `replace` だけ（v1）。ほかは断る |
| `keyFingerprint` | 包むのに使った公開鍵の指紋（`host.json` の `keyFingerprint`）。ホストの今の鍵と違えば断る（鍵を作り直した直後など） |
| `sealed` | 包んだトークンの base64（1024 文字まで） |
| `token` | 包む前のトークンの長さと SHA-256 の先頭 8 桁。ホストは開いたものと照らす（違えば断る）。状態・記録・知らせには、この 2 つだけを写す |
| `requestedAt` | ISO 8601 の時刻（64 文字まで）。**ホストは 30 分より古い依頼（と 5 分より先の時刻）を当てずに断る**（止まっていた道具が、誰も見ていない時に古い依頼を当てないため） |
| `requestedBy.userId` | 押した人の ID（1〜200 文字）。ホストは記録に写すだけ |
| `requestedBy.name` | 押した人の表示名（200 文字まで）。ホストは状態と記録に写すだけ |

- 大きさは 16 KiB まで。知らないキーは、ホストは使わない（無視する）。
- **アプリが書いてよいのは、`host.json` が読めて `accepting` が `true`、`request.json` が無く、`status.json` が無いか phase が終わっている（`done`・`failed`・`refused`）ときだけ**。1 分に 1 回まで。
- 押せるのは §11 の人だけ。押す前にパスワードを入れ直してもらう（画面の決まり。ホストは押した人を確かめない）。

## 5. `status.json`（ホストだけが書く）

```json
{
  "version": 1,
  "requestId": "0123456789abcdef0123456789abcdef",
  "phase": "done",
  "message": "新しい長期トークンに入れ替え、試しの問い合わせで確認しました（答えたモデル：claude-opus-5）。",
  "token": { "length": 108, "sha256": "0123abcd" },
  "model": "claude-opus-5",
  "requestedBy": { "userId": "discord-0001", "name": "表示名" },
  "startedAt": "2026-12-11T10:00:05Z",
  "updatedAt": "2026-12-11T10:00:40Z",
  "finishedAt": "2026-12-11T10:00:40Z"
}
```

| phase | 意味 | 終わり |
|---|---|---|
| `accepted` | 受け取った。開いて形を確かめ、設定に書いている | |
| `verifying` | 新しいトークンを設定に書いた。core の中で試しの問い合わせをしている（最長 4 分） | |
| `done` | 入れ替えて、試しの問い合わせが通った | 終わり |
| `failed` | 入れ替えられなかった。`message` が「前の設定に戻した」「設定は変わっていない」「戻せなかった（すぐに担当者が確認する）」のどれかを言う | 終わり |
| `refused` | 依頼を断った（形が違う・古い・鍵が違う・開けない・今と同じ・Bot の設定に `ANTHROPIC_*` か `.credentials.json` がある）。Bot の設定は変わっていない | 終わり |

- `message` は利用者に見せてよい日本語の 1〜2 文。**外のコマンド（openssl・docker・claude）の出力は入れない**（決まった文から選ぶ）。
- `token` は依頼の `token` の写し（形が違えば `null`）。`model` は試しの問い合わせに答えたモデルの名前（`done` のときだけ。ほかは `null`）。
- `requestId` は依頼の `id`。形が違って `id` も読めないときは `null`（phase は `refused`）。`finishedAt` は終わりの phase のときだけ時刻、ほかは `null`。
- 途中の phase（`accepted`・`verifying`）は、反映の錠が待たずに取れたときだけ書く（取れなければ飛ばす）。終わりの phase は必ず届ける：錠が取れなければ間を置いて試し直し（最長 20 分）、それでも取れなければ記録（§10 の `pending-status.json`）に残し、**次の回（path か毎時の timer）が最初に書く**。その前に次の依頼を受け取ったら、残した状態は捨てる（新しい依頼の状態を古いもので上書きしない。結果は `history.jsonl` にある）。
- ホストの再起動などで回が途中で終わったときは、次の回が `failed` にする（§7 の 0）。書いたあとなら前の設定へ戻して「前の設定に戻しました」、書く前なら「Bot の設定は変わっていません」。終わっていない phase が残り続けて、画面が「進んでいます」で塞がることはない。

## 6. 包み方（アプリ）と開き方（ホスト）

- 鍵：RSA 3072 bit。ホストの道具の `keygen` が `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072` で作り、`~/secrets/host/claude-token-intake.pem`（`0600`。フォルダ `0700`）に置く。`~/secrets/host/` はどのコンテナにもマウントしない。バックアップの外なので、失ったら作り直すだけ（`keygen --rotate`。包んだまま待っている依頼は「鍵が違う」で断られ、画面で貼り直す）。
- 包む（アプリ・Node）：`crypto.publicEncrypt({ key: <host.json の publicKey>, padding: RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, <トークンの UTF-8>)` → base64。**OAEP のハッシュと MGF1 のハッシュはどちらも SHA-256**（Node は `oaepHash` を MGF1 にも使う）。ラベルは空。
- 開く（ホスト・OpenSSL の CLI）：`openssl pkeyutl -decrypt -inkey <鍵> -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256`（暗号文は標準入力、平文は標準出力。どちらもファイルにしない）。
- MGF1 のハッシュの取り違え（SHA-1 のまま）が定番の落とし穴。Node で包んで本物の openssl で開く往復を CI で流す（`app/tests/unit/claude-token-openssl.test.ts`）。対照として `rsa_mgf1_md:sha1` では開けないことも試す（`ops/claude-token/test_claude_token.py`）。
- トークンの形（両側で同じ）：前後の空白を落としたあと、**40〜`maxTokenLength`（300）文字の、空白と制御文字の無い ASCII**。`claude setup-token` が出す `sk-ant-oat` で始まる文字列を想定するが、形はそれに縛らない（将来の形を画面で断らないため。違うものは試しの問い合わせで落ちて戻る）。

## 7. ホストの処理の流れ（`run`）

0. 実行の錠（§8）を待たずに握る（握れなければ、動いている回に任せて終わる）。**前の回の残り**を片付ける：`attempt.json`（§10）が残っていれば、前の回が書いたあと確かめの前に終わった。設定がまだその回の書いたもの（SHA-256 で照らす）なら控えに戻し、その依頼を `failed` にする。`pending-status.json` があれば `status.json` に書く。どちらも無いのに `status.json` が終わっていない（`accepted`・`verifying`）なら、反映の錠を待たずに握れたときに `failed` にする（`accepted`：控えを書く前に落ちた＝設定は変わっていない。`verifying`：控えを片付けたあと状態を書く前に落ちた＝担当者が `check` で確認）。取り上げたまま残った `.request.json.taken-*` も消す。
1. `request.json` を取り上げる：反映の錠を**待たずに**握れたときだけ（握れなければ 5 秒おきに試し直す。最長 20 分。取れなければ依頼を残したまま終わり、次に起こされたときに受け取る）。握った間に `request.json` を自分だけの名前 `.request.json.taken-<乱数>` へ rename → 読む → **すぐに消す**（暗号文も state/ に残さない）→ `status.json` を `accepted`（形が違えば `refused`）。
2. 確かめる：形（§4）・30 分より古くない・同じ `id` を前に受け取っていない・鍵の指紋が今の鍵と同じ → 開く（§6）→ 形（§6）・長さと SHA-256 の先頭 8 桁が依頼と同じ → 設定が読める・`env` に `ANTHROPIC_*` が無い・`.credentials.json` が無い・今と同じトークンでない。どれかが外れたら `refused`（設定は変えない）。
3. 控える：今の `settings.json` の中身（無ければ「無かった」）と、これから書く中身の SHA-256 を `attempt.json` に書く（`0600`）。
4. 書く：`settings.json` の `env.CLAUDE_CODE_OAUTH_TOKEN` だけを替え（ほかのキーはそのまま）、同じフォルダの一時ファイル（`0600`）→ rename で置き換える。`status.json` を `verifying`。
5. 確かめる：`docker exec -i iyakusai-core claude -p --model opus --output-format json …`（道具を使わせない設定）に合成の短い文を渡す。240 秒で時間切れ。終了コード 0・JSON・`is_error` が偽・答えがある、のすべてで通る。答えたモデルの名前（`modelUsage`）は取れたら `model` に写すだけ（CLI の出力の形が少し変わっても確かめを落とさない）。
6. 通った：`attempt.json` を `previous.json`（1 世代の控え）へ移し、`done`。通らなかった・止められた・思わぬ失敗：**前の設定へ戻す**。戻す前に、設定がまだ自分の書いた中身か確かめ、違えば（Bot など別の変更が入った）上書きせずに `failed`（「担当者が確認して」）。書く前の中身のままなら（書く前に落ちた）、何もせずに `failed`（「Bot の設定は変わっていません」）。戻したら `attempt.json` を消し、`failed`（「前の設定に戻しました」）。
7. 1 件ごとに `history.jsonl` に 1 行。`request.json` が残っていれば 1 から（最大 10 件）。最後に `host.json` を書き直す。

## 8. 錠

- **反映の錠**：アプリの compose のフォルダの `.iyakusai-app-deploy.lock`（flock。`deploy-image.py`・`rollback-image.py`・`app_update.py` と同じ）。`deploy-image.py` はアプリを止めている間の `state/` 全体を前後で比べ、変わっていれば自動で前の版へ戻す。また `deploy-image.py` は錠を待たない（取れなければ止まる）。
- この道具は、`state/claude-token/` に書く（消す・rename する）たびに、反映の錠を**待たずに**握り（`LOCK_NB`）、書き終えたらすぐ離す。取れなければ書かずに見送る（§5・§7 の 1）。**確かめの問い合わせ（最長 4 分）の間は握らない**。
- `settings.json`（`~/.iyakusai/claude-bot/`）は `state/` の外なので、反映の錠とは関係なく書く。
- **実行の錠**：記録のフォルダの `run.lock`。`run`・`undo`・`retire` が待たずに握る。

## 9. 依頼を信じない（ホストの決まり）

- 依頼の文字列はパスやコマンドに使わない。暗号文は base64 として確かめてから、標準入力で openssl に渡す。名前と userId は状態と記録に写すだけ（行を崩す文字は空白にする）。
- `state/claude-token/` はフォルダの fd を通して扱い、リンクをたどらない。`claude-token` がリンクなら止まる。`request.json` がリンク・ファイルでないもの・16 KiB より大きいものは中を読まずに `refused` にして消す（消せないものは名前を変えてよける）。
- 一度受け取った `id` は断る。

## 10. 記録（コンテナから書けない場所・`~/.iyakusai/claude-token/`）

| 名前 | 中身 |
|---|---|
| `history.jsonl` | 1 回 1 行：依頼の ID・人・時刻・トークンの長さと SHA-256 の先頭 8 桁・最後の phase と message・答えたモデル。**暗号文もトークンも書かない** |
| `previous.json` | 1 世代の控え：最後に入れ替えに成功する前の `settings.json` の中身（**前のトークンを含む**・`0600`）。次に成功したら上書き（古いトークンをためない）。手で戻すときに使う（`undo`） |
| `attempt.json` | 回の途中だけある：書く前の `settings.json` の中身と、書いた中身の SHA-256。終われば消える（成功なら `previous.json` へ） |
| `pending-status.json` | 届けられなかった終わりの状態（§5）。次の回が書いたら消える |
| `run.lock` | 実行の錠 |

- `~/.iyakusai/` は毎時のバックアップに入る。トークンが入るのは `previous.json` と `attempt.json` だけで、これは今の `settings.json` そのものがバックアップに入っているのと同じ扱い。
- 道具の出力（systemd の journal）にもトークンを出さない。出してよいのは長さと SHA-256 の先頭 8 桁まで。念のため `sk-ant-` で始まる文字列は出す前に伏せる。

## 11. アプリの側がすること

- **入れ替えられる人**：アプリの定数 `CLAUDE_TOKEN_EDITORS`（`app/src/shared/claude-token.ts`）。`access`＝権限管理者（臨時スタッフを除く。既定・2026-12-12 委員長）、`master`＝マスター管理者だけ。画面を開ける人も同じ。ほかの人には API が 404 を返し、設定の一覧に出ない。Discord のログインのときだけ（パスワードの入れ直しがあるため）。
- 設定 › 委員会の運営 › Bot の AI（Claude）：`host.json` の受け付けるか（理由）・今のトークンの長さと指紋・道具の確かめた時刻、`status.json` の最後の結果（いつ・誰が・どうなったか）を見せる。
- 入れ替え：トークンの欄（`type=password`・`autocomplete=off`）に貼る →［次へ］（長さだけを見せる）→ ログインのパスワードを入れ直す（`POST /api/auth/reauth`。トークンの欄とは別のフォーム）→ サーバーは形を確かめ、`host.json` の公開鍵で包み、`request.json` を書く。**貼ったものは画面にも応答にも返さない**。
- `status.json` の `requestId` が自分の依頼の `id` になり、終わりの phase になるまで、5 秒ごとに読み直す。
- **結果の知らせ**：`status.json` が終わりの phase になったら、アプリが #システム課only へ 1 回知らせる（システムの更新と同じ道：アプリが知らせを作り、Bot が投稿する。知らせの ID に `requestId` を入れて二度出さない）。ホストの道具は Discord に書かない。
- **アプリはトークンをどこにも残さない**：応答・ログ・検証エラーの文・`state/`・知らせのどれにも、長さと SHA-256 の先頭 8 桁より多くは出さない。本文の形の誤りは決まった文で断り、入力を返さない。ホストの `message` も、念のため `sk-ant-` で始まる文字列を伏せて見せる。

## 12. 版と互換

- この文書は claude-token v1。ファイルの `version` は上げない。あとから足すものは、知らない側が無視するキーと、`host.json` の `true` のキーで申告する働きにする（app-update §12 と同じ考え方）。
- 組み合わせ：

| アプリ | ホストの道具 | どうなるか |
|---|---|---|
| この機能の無い版 | 置いた | 道具は `host.json` を書くが、誰も読まない。依頼は来ない。主 PC からの今までの道（`push_token.py`）はそのまま使える |
| この機能のある版 | 置いていない（`host.json` が無い） | 画面に出ない。API は 409。今までの道で入れ替える |
| この機能のある版 | 置いた | 使える |
| この機能のある版 | 外した（`retire` が `host.json` を消した） | 画面から消える。待っていた依頼は `retire` が取り下げる（記録に残す） |

## 13. 依頼の取り消し

- 押した人の画面には、ホストがまだ取り上げていない依頼（`request.json` があるもの）に［依頼を取り消す］を出す。取り消しは、アプリが `request.json` を消す 1 回の操作。ホストの取り上げも rename の 1 回の操作なので、どちらか一方だけが成功する（app-update §14 と同じ）。
- 消すのは、`host.json` が読めて `cancellable` が `true`、`request.json` の `id` が画面で見せた依頼の `id` と同じ、`status.json` が無いか終わっている、のすべてを満たすときだけ。パスワードの入れ直しは求めない（Bot の設定を変えない操作のため）。取り消した依頼はホストに届かないので、記録にも Discord にも残らない。
