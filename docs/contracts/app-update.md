# 統合アプリの更新ボタンとホストの更新の道具の取り決め（app-update v1）

統合アプリの画面のボタンで、本番の統合アプリを main の新しい版へ更新するための取り決めです。アプリ（画面とサーバー）とホストの更新の道具（[ops/updater/](../../ops/updater/)）は、この文書に書いたファイルだけでつながります。
節の番号はソースのコメントから参照しているので、変えないでください。ここに書く ID や値はすべて例です。

決まっていること（2026-12-11）：押せるのは**マスター管理者だけ**。新しい版は**本番のサーバーで作る**。**ボタンだけ**で出す（決まった時刻に自動では出さない）。結果は **#システム課only** に知らせる（§11）。**戻すボタンは v1 では作らない**（入れ替えで外れたときの自動の戻しは、今の反映の道具 `deploy-image.py` がする）。

あとから足したこと（2026-12-11）：一覧の**確認の依頼**（§13）、ホストがまだ取り上げていない依頼の**取り消し**（§14）、ホストの中の**キットの片付け**（§15）。ファイルの `version` は 1 のまま、ホストの道具に何ができるかの見分け方は §12。

## 1. 全体の形

```text
[マスター管理者] 設定 › システムの更新：今の版・新しい版・入る変更を見る →［この版に更新］
        │ アプリは依頼のファイルを書くだけ（docker にも git にも触らない）
        ▼
~/app/state/updates/request.json        （コンテナの /data/updates/request.json）
        │ systemd の path ユニット（PathExists）が気づく
        ▼
ホストの更新の道具 app_update.py run    （本番の利用者・ホストの道具の置き場）
   受け取る → 判定（main の先頭か・CI・今より新しいか）→ 議事録の処理が終わるのを待つ
   → git archive → app-release.py build → app-release.py deploy（deploy-image.py：控え・停止中の照合・healthy・外れたら自動で戻す）
        │ 進み具合と結果
        ▼
~/app/state/updates/status.json         アプリの画面が読む
~/app/state/updates/available.json      アプリの画面が読む（1 時間ごとと、各回のあと）
```

- アプリのコンテナには新しい権限を足さない。依頼と結果は、今もコンテナにマウントしている `state/` の下のフォルダ 1 つでやり取りする（compose は変えない）。
- アプリが乗っ取られた場合にできるのは「main の先頭で、CI が通り、今より新しい版への更新を頼む」ことだけ。依頼の中身は信じず、ホストが自分で GitHub から確かめる（§6・§9）。
- ホストの道具そのものはボタンでは入れ替えない（自分で自分を書き換えない）。置き方は [ops/updater/README.md](../../ops/updater/README.md)。

## 2. 置き場とファイルの書き方

| | ホスト | コンテナ |
|---|---|---|
| 依頼・状態・一覧 | `~/app/state/updates/` | `/data/updates/` |

- フォルダは `0700`、ファイルは `0600`（コンテナの利用者とホストの本番の利用者は同じ UID）。無ければ、先に書く側が作る。
- 書き方はどれも、**同じフォルダの一時ファイルに書いてから rename**（読む側が書きかけを読まない）。一時ファイルの名前は `.` で始める（例 `.status.json.<pid>.<乱数>.tmp`）。読む側は `.` で始まる名前を読まない。
- 3 つのファイルは、どれも UTF-8 の JSON。`version` は 1。時刻は ISO 8601（ホストは `2026-12-11T10:00:00Z` の形で書く）。

| ファイル | 書く | 読む |
|---|---|---|
| `request.json` | アプリだけ（取り消しではアプリが消す。§14） | ホスト（受け取ると state/ から消す。`cancellable` の道具は、自分だけの名前へ rename して取り上げてから読む） |
| `status.json` | ホストだけ | アプリ |
| `available.json` | ホストだけ | アプリ |
| `refresh.json`（§13・2026-12-11） | アプリだけ | ホスト（受け取ると state/ から消す） |

## 3. `request.json`（アプリだけが書く）

```json
{
  "version": 1,
  "id": "0123456789abcdef0123456789abcdef",
  "kind": "update",
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "requestedAt": "2026-12-11T10:00:00.000Z",
  "requestedBy": { "userId": "discord-0001", "name": "表示名" }
}
```

| キー | 形 |
|---|---|
| `id` | 32 桁の 16 進（小文字）。依頼ごとに新しく作る（同じ ID はホストが断る） |
| `kind` | `update` だけ（v1）。ほかは断る |
| `commit` | 40 桁の 16 進（小文字）。**画面で見せた `available.json` の `main.commit`** をそのまま入れる |
| `requestedAt` | ISO 8601 の時刻（64 文字まで） |
| `requestedBy.userId` | 押した人の ID（1〜200 文字）。ホストは記録に写すだけ |
| `requestedBy.name` | 押した人の表示名（200 文字まで）。ホストは状態と記録に写すだけ |

- 大きさは 16 KiB まで。知らないキーは、ホストは使わない（無視する）。
- **アプリが書いてよいのは、`request.json` が無く、`status.json` が無いか phase が終わっている（`done`・`failed`・`refused`）ときだけ**。終わっていない（`accepted`・`waiting`・`building`・`deploying`）あいだは書かない。
- 押せるのはマスター管理者だけ。押す前にパスワードを入れ直してもらう（画面の決まり。ホストは押した人を確かめない）。
- ホストがまだ取り上げていない `request.json` を、アプリが消して取り消すことがある（§14）。

## 4. `status.json`（ホストだけが書く）

```json
{
  "version": 1,
  "requestId": "0123456789abcdef0123456789abcdef",
  "phase": "waiting",
  "message": "議事録の処理中か録音の送信途中です。終わるのを待っています（10 分ごとに確かめ、最長 6 時間）。",
  "from": { "tag": "iyakusai-app:<今の版>", "commit": "<40 桁>" },
  "to": { "tag": "iyakusai-app:auto-20261211-0123456789ab", "commit": "<40 桁>" },
  "requestedBy": { "userId": "discord-0001", "name": "表示名" },
  "startedAt": "2026-12-11T10:00:05Z",
  "updatedAt": "2026-12-11T10:00:09Z",
  "finishedAt": null
}
```

| phase | 意味 | 終わり |
|---|---|---|
| `accepted` | 受け取った。判定している | |
| `waiting` | 議事録の処理中か録音の送信途中なので待っている（10 分ごとに見直す。最長 6 時間） | |
| `building` | 新しい版（イメージ）を作っている。アプリはこの間も使える | |
| `deploying` | 入れ替えている。アプリが 1〜2 分止まる | |
| `done` | 更新した | 終わり |
| `failed` | 更新できなかった（作れない・待ちきれない・入れ替えで外れて自動で戻った・止められた など）。`message` が理由と「本番が変わったか」を言う | 終わり |
| `refused` | 判定で断った（main の先頭でない・CI が通っていない・今より新しくない・依頼の形が違う）。本番は変わっていない | 終わり |

```text
accepted ─┬─> refused
          ├─> waiting ⇄ （building の前後と、入れ替えの直前に処理が始まったとき）
          ├─> building ─> deploying ─┬─> done
          │                          └─> failed（自動で戻した・止まった）
          └─> failed
```

- `message` は利用者に見せてよい日本語の 1〜2 文。画面はそのまま出してよい。
- `requestId` は依頼の `id`。依頼の形が違って `id` も読めないときは `null`（phase は `refused`）。
- `from` は受け取ったときの本番の版。読めないときは `tag`・`commit` が空の文字列。`to` は判定を通るまで `null`。
- `requestedBy` は依頼の写し（形が違うときは読めた分だけ・読めなければ空の文字列）。
- `finishedAt` は終わりの phase のときだけ時刻、ほかは `null`。
- ホストの再起動などで回が途中で終わったときは、次の回（または 1 時間ごとの一覧の更新）が `failed`（「前の回が途中で終わりました」）にする。終わっていない phase が残り続けて、ボタンが押せなくなることはない。

## 5. `available.json`（ホストだけが書く）

```json
{
  "version": 1,
  "checkedAt": "2026-12-11T10:00:00Z",
  "current": { "tag": "iyakusai-app:<今の版>", "commit": "<40 桁>" },
  "main": { "commit": "<40 桁>", "committedAt": "2026-12-11T18:59:00+09:00", "ci": "success" },
  "updatable": true,
  "reason": "",
  "changes": [
    { "commit": "<40 桁>", "pr": 229, "title": "PR の題" },
    { "commit": "<40 桁>", "pr": null, "title": "PR でないコミットの件名" }
  ],
  "rentalChanged": false,
  "swChanged": true,
  "refreshRequests": true,
  "cancellable": true
}
```

| キー | 意味 |
|---|---|
| `current` | 動いているコンテナのタグと、ラベル `org.opencontainers.image.revision`。読めないときは空の文字列 |
| `main` | ホストが git で取った `origin/main` の先頭と、そのコミットの時刻、CI の結果（§6） |
| `main.ci` | `success`・`pending`（実行中・待ち）・`failure`（success 以外で終わった）・`unknown`（実行が見つからない・GitHub に届かない） |
| `updatable` | 今ボタンを押せば更新できる見込みか。`false` のとき `reason` に日本語 1 文 |
| `changes` | 今の版から main の先頭までの、main の first-parent のコミット（**新しい順・最大 200 件**）。GitHub のマージのコミットは PR 番号と PR の題、`題 (#123)` の形の件名は番号と題、ほかは `pr: null` と件名 |
| `rentalChanged` | `app/src/rental-web/` が変わる（物品画面。貸出・返却の日を避ける注意に使う） |
| `swChanged` | `app/src/pwa/sw.js` か `app/src/server/pwa/` が変わる（端末に古い画面が残りうる注意に使う） |
| `refreshRequests` | この道具が確認の依頼（`refresh.json`・§13）を受け取る。`true` のときだけ、画面は［今すぐ確かめる］を出す（2026-12-11 に足した。無い一覧は `false` と読む） |
| `cancellable` | この道具が依頼を rename で取り上げる（§7・§14）＝アプリは、まだ取り上げられていない依頼を取り消してよい。`true` のときだけ、画面は［依頼を取り消す］を出す（2026-12-11 に足した。無い一覧は `false` と読む） |

- 書くとき：1 時間ごと（timer）、各回のあと、待っている間は見直すたび。入れ替えの途中（§8 の錠が取れない）は書かずに見送る。
- GitHub に届かないときは、前に取った main で書き、`updatable: false`・`reason` に「GitHub から main を取れませんでした」。一度も取れていない家では書かない（ファイルが無い）。
- `updatable` は見込みで、押したあとホストがもう一度確かめる（その間に main が進めば `refused`）。

## 6. ホストの判定（出してよい版）

ホストは依頼の中身を信じず、次をすべて自分で確かめる。1 つでも外れたら `refused`（本番は変わらない）。

1. **main の先頭であること**：ホストが `git fetch` で取った `origin/main` の先頭と、依頼の `commit` が同じ。違えば「新しい変更が入ったので画面を読み直して」。
2. **CI が通っていること**：GitHub の Actions の API（`GET /repos/<repo>/actions/runs?head_sha=<commit>&event=push&branch=main`、未認証）で、その commit の `.github/workflows/ci.yml` の実行（workflow のファイルのパスで特定。**ジョブ名は見ない**）のうち、いちばん新しいものが `completed`・`success`。実行中・待ちは「まだ終わっていません」、ほかの結論は「通っていない」、見つからない・届かないは「読めませんでした」。
3. **今の版より新しいこと**：今の版のコミットが、main の先頭の祖先で、同じでない。同じ・main の先頭のほうが古い・今の版が main の流れにない（別の枝から入れた版）・今の版のコミットが分からない、はどれも断る。

待っているあいだ（§7）に main が進んだら、そこで `refused`（「待っている間に main に新しい変更が入りました」）。作る直前にもう一度 main を取り、先頭が変わっていれば作らずに `refused`。

## 7. ホストの処理の流れ

1. `request.json` を受け取る（§8 の反映の錠を握って：`request.json` を自分だけの名前 `.request.json.taken-<乱数>` へ rename して取り上げる（`cancellable` の道具。無ければ何もしない）→ 取り上げたものを読み、ホストの記録へ写す → `status.json` を `accepted`（形が違えば `refused`）→ 取り上げたものを消す（消せないフォルダなどは、その名前のまま残す）。それより前の道具は rename せず、読んでから `request.json` を消していた（§14）。
2. §6 の判定。
3. 議事録の処理中・録音の送信途中を、`app-release.py check` と同じ確かめで見る。あれば `waiting` にして、**反映の錠を握らずに** 10 分ごとに見直す。6 時間で `failed`。
4. `git archive` で main の先頭の `src.tar.gz` を作り、キット（`~/app-updates/<日付>-<SHA 12 桁>/`）に置く → `building` → `app-release.py build`（タグは `iyakusai-app:auto-<日付>-<SHA 12 桁>`）。作れなければ `failed`。
5. もう一度 3 の確かめ（作っている間に処理が始まっていないか。メモリが少ないため）。
6. `deploying` → `app-release.py deploy --expect <今の版>`。
7. 結果：終わって新しい版で動いていれば `done`。入れ替えのあとの確かめで外れて自動で戻ったら `failed`（「自動で前の版に戻りました」）。入れ替えの前に止まった・ほかの反映が先に入っていた、も `failed`（「本番は変わっていません」）。戻ったかを確かめられなければ `failed`（「すぐに担当者が確かめてください」）。入れ替えの直前に議事録の処理が始まって戻されたときは、3 からやり直す（3 回まで）。
8. `available.json` を書き直す。
9. `request.json` が残っていれば（path ユニットは動いている間の変化を溜めない）、続けて 1 から。

## 8. 錠と「止めている間に書かない」

- **反映の錠**：アプリの compose のフォルダの `.iyakusai-app-deploy.lock`（flock）。`deploy-image.py`・`rollback-image.py` が入れ替えの間ずっと握る。`deploy-image.py` はアプリを止めている間の `state/` 全体を前後で比べ、変わっていれば自動で前の版へ戻す。
- ホストの更新の道具は、`state/` に書く（消す）たびに反映の錠を短く握る。**`app-release.py deploy` を流している間（`deploying` を書いてから、戻ってきて結果を書くまで）は何も書かない**。
- **実行の錠**：ホストの記録のフォルダの `run.lock`。`run` が回の間ずっと握る（待っている間も）。
- `refresh`（1 時間ごと）は、実行の錠が待たずに取れないとき（回が動いている）と、反映の錠が待たずに取れないとき（入れ替えの途中）は、書かずに見送る。
- 手で流す反映（AI が `app-release.py deploy`）と重なったとき：道具が一覧を書く一瞬に `deploy-image.py` が始まると、`deploy-image.py` は錠が取れずに何も変えずに止まる。流し直せばよい。

## 9. 依頼を信じない（ホストの決まり）

- 依頼の文字列はパスやコマンドに使わない。`commit` は `^[0-9a-f]{40}$` と「自分で取った main の先頭と同じ」を確かめたあと、**git が返した値**を使う。`id` は `^[0-9a-f]{32}$`。名前と userId は記録と状態に写すだけ。
- `state/updates/` はフォルダの fd を通して扱い、リンクをたどらない（コンテナは `state/` の中を書けるので、`updates` や `request.json` を家のほかの場所へのリンクに替えられる）。`updates` がリンクなら止まる。`request.json` がリンク・ファイルでないもの・16 KiB より大きいものは中を読まずに `refused` にして消す（消せないフォルダは名前を変えてよける）。
- 一度受け取った `id` は断る。

## 10. 記録（コンテナから書けない場所）

| 場所 | 中身 |
|---|---|
| `~/.iyakusai/app-updates/history.jsonl` | 1 回 1 行：依頼の写し・判定（`accepted`/`refused`）・最後の phase と message・`from`・`to`・タグ・キット・時刻。途中で終わった回を閉じたときも 1 行（`stale`） |
| `~/.iyakusai/app-updates/runs/<時刻>-<乱数>/` | 回ごと：受け取った `request.json` の写し・`log.txt`（状態の移り変わり）・`release-check.log`・`release-build.log`・`release-deploy.log`（`app-release.py` の出力）・`result.json` |
| `~/.iyakusai/app-updates/repo.git` | GitHub の bare clone（`git fetch` だけ） |
| `~/app-updates/<日付>-<SHA 12 桁>/` | キット。`src.tar.gz`・`commit.txt`・`build.log`・`plan.json`・`deployment-result.json`（戻したときは `rollback.json`）。手で戻すときは `python3 <キット>/rollback-image.py`。古いものは片付ける（§15） |
| `~/.iyakusai/app-updates/pruned.jsonl` | 片付けたキット 1 つ 1 行：名前・タグ・大きさ・最後に触った時刻・その時の今の版（§15） |

## 11. アプリの側がすること

- 設定 › システムの更新（マスター管理者だけ）：`available.json` の今の版・main の先頭・CI・入る変更（`changes`）を見せる。`updatable` が `false` なら `reason` を出してボタンを押せなくする。`checkedAt` が古ければ（例 2 時間より前）その旨を出す。
- `rentalChanged` なら「貸出・返却の日を避けてください」、`swChanged` なら「端末に古い画面が残ることがあります（開き直してもらう）」を、押す前に出す。
- 押したら §3 の決まりで `request.json` を書き、`status.json` の `requestId` が自分の `id` になるまで「受け付け待ち」と出す。phase と `message` を見せ、終わりの phase まで数秒ごとに読み直す。`deploying` の間はアプリが止まるので、画面は読み直しに失敗してもよい（戻ってきたら続きを読む）。
- 待っている依頼（`request.json`）があり、§14 の条件を満たすときは［依頼を取り消す］を出す。満たさないときはボタンを出さず、15 分以上待っている依頼にだけ理由を出す（動いている道具は、どの依頼も数秒で取り上げるため）。
- **結果の知らせ**：`status.json` が `failed`・`refused` になったら、アプリが #システム課only へ 1 回知らせる（2026-12-28 から `done` は知らせない。事務 › News に載る）（「期限と見張り」の知らせと同じ道：アプリが知らせを作り、Bot が投稿する。知らせの ID に `requestId` を入れて二度出さない）。ホストの道具は Discord に書かない（鍵を増やさない）。2026-12-11 から、この知らせは音を鳴らさない（`silent: true`・[bot-datasource.md](bot-datasource.md) §7）。
- 決定の記録（誰がいつ何を頼み、どうなったか）は、ホストの `history.jsonl` が正本。アプリが自分の記録を持つ場合も、ホストの記録とは別物として扱う。

## 12. 版

- この文書は app-update v1。**ファイルの `version` は上げない**（`request.json`・`status.json`・`available.json`・`refresh.json` のどれも 1）。あとから足すものは、知らない側が無視するキーと、そのキーで申告する働きにする（下の表）。
  - `version` を上げると、古い側がファイルを読めなくなる。古いアプリは `version` が 1 でない `available.json`・`status.json` を「読めない」としてボタンを出さず、`status.json` が読めないと依頼もできない。アプリを前の版へ戻したあとにも起きるので、上げない。`status.json` の phase の種類も、同じ理由で増やさない。
  - 古いアプリは `available.json` の知らないキーを読まず、古いホストは `request.json` の知らないキーを使わない。
- **見分け方**：ホストの道具に何ができるかは、`available.json` の `true` のキーで見分ける（キーが無い＝その働きより前の道具）。アプリは、キーが `true` のときだけその働きを画面に出し、サーバーでも同じ判定で断る。ホストはアプリの版を見分けない（アプリの版に頼らない作りにする）。

| 足した日 | 働き | 申告のキー | 節 |
|---|---|---|---|
| 2026-12-11 | 確認の依頼（画面の［今すぐ確かめる］） | `refreshRequests` | §13 |
| 2026-12-11 | 依頼の取り消し（ホストの取り上げを rename にした） | `cancellable` | §14 |
| 2026-12-11 | キットの片付け（ホストの中だけ。アプリから見える違いは無い） | なし | §15 |

- **組み合わせ**：ボタンで出るのはアプリだけで、ホストの道具の入れ替えは別の承認（`install.sh`）。だから次のどれも起きる。取り消しについて：

| アプリ | ホストの道具 | 取り消し |
|---|---|---|
| 取り消しのある版 | 最初の道具（`refreshRequests` も `cancellable` も書かない） | 画面に出さず、サーバーも断る（`request.json` は残る）。更新は今までどおり |
| 取り消しのある版 | 確認の依頼の道具（`refreshRequests` だけ） | 同上（この道具も、読んでから消す） |
| 取り消しのある版 | 取り消しの道具（`cancellable`） | 使える（§14） |
| 取り消しの無い版 | 取り消しの道具 | 古いアプリは `cancellable` を無視し、取り消しを出さない。取り上げが rename になっても、古いアプリから見た違いは、取り上げてから `accepted` を書くまでの一瞬に `request.json` も新しい `status.json` も無いことだけで、その間は §11 の「受け付け待ち」と出す |

- ホストの道具を `cancellable` を書かない版へ戻したときは、すぐに一覧（refresh）を 1 回書き直して `cancellable` を消す。書き直すまでの最長 1 時間はアプリが取り消しを出し、§14 の終わりに書いた落ち方がまれに起きうる。
- ファイルの形を変えるときは、両方の側を同じ PR か、古い版も読める形で出す。
- まだ作らないもの：戻すボタン（`kind: "rollback"`。「この版はボタンで戻せるか」を機械が読める形にする草案は [app-update-rollback-draft.md](app-update-rollback-draft.md)）、Bot（core）・WGE の更新。

## 13. 確認の依頼 `refresh.json`（画面の［今すぐ確かめる］・2026-12-11）

新しい版の一覧は 1 時間ごとに書き直すので、マージした直後は最大 1 時間ほど「入る変更」に出ない。画面の［今すぐ確かめる］は、次の 1 時間を待たずに確かめ直すことを頼む。本番は何も変わらない（一覧を書き直すだけ）。

```json
{ "version": 1, "requestedAt": "2026-12-11T10:00:00.000Z", "requestedBy": { "userId": "discord-0001", "name": "表示名" } }
```

- **アプリだけが書く**。書き方は §2 と同じ（同じフォルダの一時ファイル → rename、`0600`）。押せるのはマスター管理者だけ。パスワードの入れ直しは求めない（本番が変わらないため）。アプリは、`available.json` の `refreshRequests` が `true` で、`refresh.json` が無く、更新の依頼（`request.json`）も進行中の回も無いときだけ書く。直前の確認（`checkedAt`）から 1 分たつまでは書かない（この節の下のとおり、ホストがその間は GitHub に問い合わせないため。2026-12-31 までは、押した回数も 1 分に 1 回までだった）。
- **ホストは中身を信じない**。あることだけを使う（名前は記録の 1 行に写すだけで、行を崩す文字は空白にする）。リンク・フォルダでもたどらずに消す（消せないフォルダは名前を変えてよける）。
- ホストの systemd の path ユニット `iyakusai-app-update-refresh.path`（`PathExists`）が、1 時間ごとの timer と同じ `iyakusai-app-update-refresh.service`（`app_update.py refresh`）を起こす。
- `refresh` は、`refresh.json` があれば**反映の錠を握ってから**消す（入れ替えの最中の `state/` を変えない。錠は最長 15 分待ち、取れなければ残して次に起こされたときに受け取る）。そのあと、直前の確認から 60 秒たっていなければ GitHub に問い合わせずに終わる。たっていれば今までの `refresh` と同じ（更新の回が動いていれば見送る＝回の最後に書き直される）。
- アプリは、押したあと `checkedAt` が変わるまで（最長 3 分）10 秒ごとに読み直す。

## 14. 依頼の取り消し（2026-12-11）

- マスター管理者は、ホストがまだ取り上げていない依頼（`request.json` があるもの）を、画面の［依頼を取り消す］で取り消せる。ホストが取り上げたあと（`accepted` 以降：受け付け・待つ・作る・入れ替え）は、画面からは取り消さない（止め方は [ops/updater/README.md](../../ops/updater/README.md)）。
- 取り消しは、アプリが `request.json` を消す 1 回の操作（unlink）。`cancellable` を書くホストは、取り上げを「`request.json` を自分だけの名前へ rename する 1 回の操作」でする（§7）。同じ名前に対する 2 つの操作なので、どちらか一方だけが成功する。
  - アプリが先：ホストは何も見つけず、`status.json` も記録も変えない。
  - ホストが先：アプリの消す操作は「見つからない」で失敗し、画面は「すでに受け付けたため、取り消せませんでした」と出す。その依頼はふつうに進む。
- アプリが消すのは、次をすべて満たすときだけ。サーバーはファイルを読んでから消すまで間を置かない（`request.json` を書くのはアプリだけなので、消すものは読んだものと同じか、ホストが取り上げて無いかのどちらか）。
  1. `available.json` が読めて、`cancellable` が `true`。
  2. `request.json` が読めて、その `id` が、画面で見せた依頼の `id` と同じ。
  3. `status.json` が無いか、読めて終わっている（`done`・`failed`・`refused`）。終わっていない間は、アプリは `updates/` に何も書かない（§8）。
- `available.json` の古さは見ない（ホストの道具が止まって依頼が残ったときこそ取り消したい）。パスワードの入れ直しは求めない（本番の版を変えない操作のため）。押せるのはマスター管理者だけ。
- 取り消した依頼はホストに届かないので、ホストの `history.jsonl` に残らず、Discord にも知らせない。
- 取り消したあとは、［今すぐ確かめる］（§13）と［この版に更新］を、ほかの条件どおりに押せる。
- **`cancellable` を書かない道具に取り消しを出さない理由**：その道具は「`request.json` を読む → `status.json` を `accepted` → `request.json` を消す」の順で、読んだあとにアプリが消すと、消す所で道具が落ちる。依頼は進まないが、`status.json` が `accepted` のまま次の回か 1 時間ごとの refresh まで残り（その間ボタンを押せない）、そのあと「前の回が途中で終わりました」の `failed` になって、Discord に失敗の知らせが出る。

## 15. キットの片付け（ホストの中だけ・2026-12-11）

キット（§10）は更新のたびに 1 つ増える（`src.tar.gz` と展開した `build-src/`、アプリの `.env` の控え `.env.before` を含む）。ホストの道具は、要るものを残して古いものを消す。アプリとのファイルは何も変わらない。

- いつ：`refresh` の最後（1 時間ごとと、確認の依頼のとき）。手で `app_update.py prune`（`--dry-run` は見るだけ）。
- 錠：実行の錠（§8）を握っている間だけ（`refresh` は握れなければ最初から見送る。`prune` も待たない）。さらに反映の錠を待たずに握れたときだけ消す（入れ替えの途中か、キットの `rollback-image.py` を手で流している途中は見送る。`rollback-image.py` は反映の錠が取れなければ何も変えずに止まるので、握っている一瞬に重なっても流し直せばよい）。
- 対象：`~/app-updates/` の直下の、`<日付 8 桁>-<SHA 12 桁>`（末尾に `-<番号>` があってもよい）の名前の、この利用者の実フォルダだけ。`~/app-updates` 自体がリンクなら何もしない。リンクはたどらない（消すのもフォルダの fd を通す）。
- 残す（どれか 1 つに当たれば残す）：
  1. 今の版のキット：`plan.json` の `tag`、または名前から決まるタグ `iyakusai-app:auto-<日付>-<SHA 12 桁>` が、動いているコンテナのタグと同じ。
  2. 戻し先の版のキット：1 のキットの `plan.json` の `baseline` と、タグが同じ。
  3. 新しく触った順（フォルダの更新時刻）に直近 3 個（1・2 も数に入る。ふつうは今の版・戻し先・その前の 1 個）。
  4. 1 日以内に触ったもの。
- 今の版のタグを読めないときは何も消さない（1 を見分けられないため）。
- 消したら `pruned.jsonl`（§10）に 1 行。docker のイメージ・アプリの控え・`history.jsonl`・`runs/` は消さない。
- 片付けで失敗しても、`refresh` の結果（一覧の書き込み）は変えない。
