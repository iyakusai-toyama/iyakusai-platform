# 画面のボタンで統合アプリを更新する道具（ops/updater）

統合アプリの「設定 › システムの更新」のボタンで、本番の統合アプリを main の新しい版へ更新するための、ホスト側の道具です（2026-12-11・計画「AI の保守に頼らない基盤」v1 の第 4 段。あとから［今すぐ確かめる］・依頼の取り消し・キットの片付けを足した）。アプリとは [docs/contracts/app-update.md](../../docs/contracts/app-update.md)（app-update v1）のファイルだけでつながります。

アプリが `~/app/state/updates/request.json` を書くと、systemd の path ユニットがこの道具を起こします。道具は依頼の commit を自分で GitHub と照らし（main の先頭か・CI が通ったか・今の版より新しいか）、議事録の処理が終わるのを待ってから、今の反映の道具 [ops/vps/](../vps/) の `app-release.py build`・`deploy` で入れ替えます。入れ替えで外れたときは `deploy-image.py` が自動で前の版へ戻します。戻すボタンは v1 にはありません。

| ファイル | 中身 |
|---|---|
| `app_update.py` | 道具の本体（Python 3 の標準ライブラリだけ）。`run`＝依頼を処理する、`refresh`＝新しい版の一覧（`available.json`）を書き、古いキットを片付ける、`prune [--dry-run]`＝古いキットの片付けだけ（`--dry-run` は消すもの・残すものと理由を出すだけ） |
| `systemd/iyakusai-app-update.path` | `request.json` が現れたら `iyakusai-app-update.service` を起こす |
| `systemd/iyakusai-app-update.service` | `app_update.py run`（oneshot）。`ExecStart` の `@TOOL_DIR@` は `install.sh` が道具の置き場で埋める |
| `systemd/iyakusai-app-update-refresh.timer`・`.service` | 1 時間ごとに `app_update.py refresh` |
| `systemd/iyakusai-app-update-refresh.path` | 画面の［今すぐ確かめる］が `state/updates/refresh.json` を置いたら、同じ `refresh` を起こす（取り決め §13・2026-12-11） |
| `install.sh` | 道具とユニットを置く・外す（`--dry-run` あり） |
| `test_app_update.py` | 試験（Linux で流す） |

## 置き場所

| | 場所 |
|---|---|
| 道具 | ホストの道具の置き場の `app_update.py`（`app-release.py`・`iyakusai_paths.py` と同じフォルダ。root が持ち、本番の利用者だけが読める。場所はリポジトリに書かず、置くときに `--tool-dir` で渡す） |
| ユニット | 本番の利用者の `~/.config/systemd/user/` |
| 依頼・状態・一覧 | `~/app/state/updates/`（コンテナの `/data/updates/`） |
| 記録 | `~/.iyakusai/app-updates/`（`history.jsonl`・`runs/<回>/`・`repo.git`＝GitHub の bare clone・`run.lock`・`pruned.jsonl`＝片付けたキットの記録） |
| キット | `~/app-updates/<日付>-<SHA 12 桁>/`（`src.tar.gz` と `app-release.py` の成果物。手で戻すときは `python3 <キット>/rollback-image.py`）。古いものは `refresh` が片付ける（下の「キットの片付け」） |

家の中の場所は `ops/vps/iyakusai_paths.py`（配置 new）が決めます。GitHub には HTTPS で出ます（`git fetch` と、未認証の Actions の API を 1 回あたり 1 回。1 時間に 10 回より少ない）。

## 置き方（承認のあと）

前提：`ops/vps` の道具（`app-release.py`・`deploy-image.py`・`rollback-image.py`・`iyakusai_paths.py`）が main の版で置いてあること（[ops/vps/README.md](../vps/README.md) の「ホストの道具を入れ替えるとき」）。本番の利用者の lingering が有効であること。

```sh
# main を取ったフォルダの ops/updater で。<道具の置き場> は ops/vps の道具を置いたフォルダ（絶対パス）
sudo sh install.sh tool --tool-dir <道具の置き場> --dry-run   # root：確かめと、何をするかだけ
sudo sh install.sh tool --tool-dir <道具の置き場>             # root：app_update.py を置く（前の版は .bak-<日付>）
sh install.sh units --tool-dir <道具の置き場> --dry-run       # 本番の利用者：確かめと、何をするかだけ
sh install.sh units --tool-dir <道具の置き場>                 # 本番の利用者：ユニットを置いて path と timer を有効にし、最初の一覧を書く
```

置いたあとに確かめること：

1. `systemctl --user status iyakusai-app-update.path iyakusai-app-update-refresh.path iyakusai-app-update-refresh.timer` が active。
2. `~/app/state/updates/available.json` ができ、`current` が今の本番の版、`main.commit` が GitHub の main の先頭。
3. 依頼の道（path → 道具 → 状態 → 記録）を、本番を変えずに確かめる：今と同じ版を頼む依頼を手で置くと、`refused`（同じ）になるだけで本番は変わらない（画面では同じ版のボタンは押せない）。入れ替えの途中でないときに、本番の利用者で：

   ```sh
   python3 - <<'PY'
   import datetime, json, os, pathlib, secrets
   d = pathlib.Path.home() / 'app/state/updates'
   cur = json.loads((d / 'available.json').read_text())['current']['commit']
   req = {'version': 1, 'id': secrets.token_hex(16), 'kind': 'update', 'commit': cur,
          'requestedAt': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
          'requestedBy': {'userId': 'install-check', 'name': '置いたときの確かめ'}}
   t = d / '.request.json.tmp'
   t.write_text(json.dumps(req))
   t.chmod(0o600)
   os.replace(t, d / 'request.json')
   PY
   ```

   数秒で `request.json` が消え、`status.json` が `refused`（「今の版が main の先頭と同じです」か、main が進んでいれば「先頭ではありません」）になり、`~/.iyakusai/app-updates/history.jsonl` に 1 行残る。
4. 次の本物の更新をボタンで。終わったら `history.jsonl` とキットの `deployment-result.json` を見る。

## 道具を入れ直すとき（新しい版の道具を本番に置く）

ボタンで出るのはアプリだけで、この道具は自分では入れ替わらない。main の新しい道具（例：2026-12-11 の取り消し・キットの片付け）を本番で使うには、承認のあとで入れ直す。アプリと道具はどちらを先に出しても壊れない（[取り決め](../../docs/contracts/app-update.md) §12 の組み合わせ）。

1. 入れ替えの途中でないこと（`status.json` の phase が終わっていて、`request.json` が無い）と、`systemctl --user is-active iyakusai-app-update.service` が `inactive` を確かめる。
2. main を取ったフォルダの `ops/updater` で、上の「置き方」と同じ 4 行を流す（どれも `--dry-run` を先に）。`tool` は前の版を `app_update.py.bak-<日付>` に控える。`units` は、変わったユニットだけを置き直し（前のものは `.bak-<日付>`）、最後に一覧を書き直す（`refresh` を 1 回起こす）。ユニットが前と同じなら置き直さない。
3. 確かめ：
   - `~/app/state/updates/available.json` に、その道具が申告するキーが出る（2026-12-11 の版：`"refreshRequests": true`・`"cancellable": true`）。
   - `python3 <道具の置き場>/app_update.py prune --dry-run` で、残すキット（今の版のキット・その戻し先・直近 3 個・1 日以内に触ったもの）と消すキットを見る。今の版のキットが「残す」になっていること。
   - 「置き方」の確かめの 3（今と同じ版の依頼を手で置く）で、`request.json` が消え、`status.json` が `refused` になり、`history.jsonl` に 1 行増える（取り上げが rename になっても、見える結果は前と同じ）。置き場に `.request.json.taken-*` が残っていないこと。
4. 戻す（道具を前の版へ）：
   - root で、道具の置き場の `app_update.py.bak-<日付>` を `app_update.py` に戻す（持ち主・モードは `install` が置いたときと同じ）。控えの名前は日付だけなので、同じ日に 2 回以上入れ直すと、控えは直前の版で上書きされている。それより前の版に戻すときは、リポジトリのその版のコミットの `ops/updater/`（`app_update.py` とユニット）から `install.sh tool`・`units` で置き直す（`units` はユニットの控えも同じ決まり）。
   - 本番の利用者で、`units` が置き直したユニットがあれば `~/.config/systemd/user/<ユニット>.bak-<日付>` を戻し、前の版に無かったユニット（例：`iyakusai-app-update-refresh.path`）は `systemctl --user disable --now <ユニット>` で止めて消し、`systemctl --user daemon-reload`。
   - **すぐに** `systemctl --user start iyakusai-app-update-refresh.service` で一覧を書き直す。前の版の道具は `cancellable` などを書かないので、画面から取り消しなどが消える。書き直すまで（最長 1 時間）は、画面が前の版の道具に取り消しを出しうる（取り決め §14 の終わりの落ち方がまれに起きうる）。

## 止め方・戻し方

- 止める（一時的に）：`systemctl --user stop iyakusai-app-update.path iyakusai-app-update-refresh.path iyakusai-app-update-refresh.timer`。動いている回（`iyakusai-app-update.service`）は止めない。待っている間なら止めてもよい（`failed`「取りやめました」になり、本番は変わらない）。入れ替えの途中に止めても、道具は入れ替えを最後まで流してから終わる（ユニットの `KillMode=mixed`・`TimeoutStopSec=20min`）。
- 再開：`systemctl --user start iyakusai-app-update.path iyakusai-app-update-refresh.path iyakusai-app-update-refresh.timer`。
- 外す：`sh install.sh uninstall`（回が動いていれば止まる）。path と timer を止めてユニットを消す。記録・キット・`state/updates/`・道具の置き場の `app_update.py` は残す（道具も外すなら root で消す）。画面には最後の一覧と状態が残る。
- 道具を前の版に戻す：上の「道具を入れ直すとき」の 4。
- 更新した版を戻す：v1 にボタンはない。キットの `rollback-image.py`（`ops/vps/README.md`）。

## 判定と安全の決まり（要点）

詳しくは [取り決め](../../docs/contracts/app-update.md) の §6〜§9。

- 出すのは、自分で取った `origin/main` の先頭で、その commit の `.github/workflows/ci.yml` の main への push の実行が completed・success で、今の版より新しいものだけ。依頼の commit が先頭と違えば断る。ジョブ名は見ない。
- 依頼の文字列はパスやコマンドに使わない。`state/updates/` はフォルダの fd を通して扱い、リンクをたどらない。
- `state/` に書くのは反映の錠（`~/app/.iyakusai-app-deploy.lock`）を握っている間だけ。`app-release.py deploy` を流している間は何も書かない。`refresh` は錠が取れなければ見送る。
- 確認の依頼（`refresh.json`・取り決め §13）は、反映の錠を握ってから消す（最長 15 分待つ。取れなければ残す）。中身は信じない。直前の確認から 60 秒たっていなければ GitHub に問い合わせない。
- 議事録の処理中・録音の送信途中は、反映の錠を握らずに 10 分ごとに見直す（最長 6 時間）。作る前と作ったあとに確かめる。
- 依頼は、`request.json` を自分だけの名前（`.request.json.taken-<乱数>`）へ rename して取り上げてから読む（2026-12-11 から）。画面の取り消し（アプリが `request.json` を消す）と、どちらか一方だけが成功する（取り決め §14）。`available.json` の `cancellable: true` で、アプリにそれを知らせる。

## キットの片付け

`refresh`（1 時間ごとと、［今すぐ確かめる］）の最後に、`~/app-updates/` の古いキットを片付ける（取り決め §15）。手で流すときは `python3 <道具の置き場>/app_update.py prune --dry-run`（見るだけ）と `prune`（片付ける）。

- 対象：この道具がキットに付ける名前の形（`<日付 8 桁>-<SHA 12 桁>` か、その末尾に `-<番号>`）の、この利用者の実フォルダだけ。リンク・ファイル・ほかの名前のもの（手で作ったキットは家のほかの場所にある）は触らない。
- 残すもの：
  1. いま動いている版のキット（`plan.json` の `tag` か、名前から決まるタグ `iyakusai-app:auto-<日付>-<SHA 12 桁>` が今の版と同じ）。戻すときの `rollback-image.py` と `.env.before` がある。
  2. そのキットの `plan.json` の `baseline`（戻し先）の版のキット（戻したあと、さらに戻せるように）。
  3. 新しく触った順に直近 3 個（1・2 も数に入る。ふつうは今の版・戻し先・その前の 1 個。今の版を手で出していて、この置き場にキットが無いときは、戻し先の候補になる）。
  4. 1 日以内に触ったもの。
- 何も消さないとき：今の版を読めない・`~/app-updates` がリンクなど・反映の錠が待たずに取れない（入れ替えか、キットの `rollback-image.py` を手で流している途中）・更新の回が動いている（`prune` のとき。`refresh` は回が動いていれば最初から見送る）。片付けで失敗しても、一覧の書き込みの結果は変えない。
- 消したものは `~/.iyakusai/app-updates/pruned.jsonl` に 1 行ずつ残す（名前・タグ・大きさ・最後に触った時刻・その時の今の版）。docker のイメージ・アプリの控え（`~/app/backups/`）・記録（`history.jsonl`・`runs/`）には触らない。

## 試験

Linux で流します（`fcntl`・`pwd`・シグナルを使うため）。本物の git で小さいリポジトリを作り、偽の GitHub API（ローカルの HTTP）を立て、docker は [ops/vps/fake_docker.py](../vps/fake_docker.py) です。`app-release.py`・`deploy-image.py` は本物を流すので、止めている間の `state/` の比べも本物です。CI ではジョブ「収集・議事録の処理役」のステップ「ボタンで更新する道具」で流します。

```sh
cd ops/updater
python3 -B -m unittest test_app_update -v
```

| 試験 | 確かめること |
|---|---|
| `JudgeTest` | main の先頭でない・CI が実行中／失敗／ほかの workflow だけ／見つからない／API が 500・今と同じ／古い・今の版が main の流れにない／分からない・依頼の形の誤り（15 通り）・リンクやフォルダの依頼・同じ ID・`updates` がリンク、はどれも本番を変えずに断る（止まる） |
| `UpdateTest` | 受け取り → 作る → 入れ替え → done。止めている間の `status.json` は deploying のままで、その間の `refresh` は見送る。待つ（反映の錠を握らない）・6 時間で諦める・待つ間に main が進む・入れ替えで外れて自動で戻る・作れない・止められる（待つ間／入れ替えの途中）・動いている間に書かれた依頼を続けて処理する |
| `CancelTest` | 取り消し：アプリが先に消せば道具は何も受け取らない（前の回の取り上げの名前も拾わない）・道具が先に取り上げればアプリは消せず、依頼は最後まで進む（同じプロセスで、取り上げと読む間に差し込む） |
| `PruneTest` | キットの片付け：今の版・戻し先・同じ commit の 2 つ目・直近 3 個・1 日以内を残し、古いものだけ消して記録する。キットの形でない名前・ファイル・リンク（先もたどらない）は触らない。`--dry-run` は消さない。錠が取れない・回が動いている・今の版が読めない・置き場がリンク、なら何も消さない。ボタンの更新で作ったキット（本物の `plan.json`）を今の版として残す |
| `RefreshRequestTest` | 確認の依頼：受け取って消し一覧を書く（`refreshRequests`）・直前に確かめたばかりなら GitHub に問い合わせない・入れ替えの途中は残す・回が動いていれば回に任せる・リンクやフォルダもたどらずに片付け、名前は行を崩さずに写す |
| `ManualDeployTest` | 手で流す反映の途中に `refresh` が動いても書かない。対照として、止めている間に `state/updates/` へ書くと `deploy-image.py` が前の版に戻す |
| `RefreshTest` | 一覧の中身（PR 番号と題・物品画面と Service Worker の変更・CI・`cancellable`）、錠が取れないときの見送り、GitHub に届かないとき、途中で終わった回を閉じる |
| `FilesTest` | 反映の錠の名前が `deploy-image.py` と同じ、家のパスを書いていない、ユニットと `install.sh` の食い違い、`install.sh --dry-run` が何も変えない |
