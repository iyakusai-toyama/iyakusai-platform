# 本番ホストの反映の道具（ops/vps）

委員会の本番ホストで、統合アプリ（`iyakusai-app`）の版を main のコミットから作ったイメージへ入れ替える道具です。ホストでは、本番の利用者（アプリの compose のフォルダの持ち主）で流します。手順の考え方は [docs/deployment.md](../../docs/deployment.md) §7 と同じで、それを毎回同じ確かめで流せるようにしたものです。

| ファイル | 中身 |
|---|---|
| `app-release.py` | 反映の包み。`build`（`src.tar.gz` の SHA-256 を照らす → 展開 → `docker build` → イメージのラベルのコミットを照らす）、`check`（読むだけ：本番の版が想定どおりか・議事録の処理中や録音の送信途中が 0 か）、`deploy`（`check` と同じ確かめ → 道具をキットへ写す → `deploy-image.py`）。終了コードは 0 済み、2 本番の版が違う、3 議事録が処理中か送信途中、4 前提の不足 |
| `deploy-image.py` | 入れ替えの本体。ロック、照合済みのバックアップ、止めている間に `state/` の全データを比べての切り替え、healthy の確かめ。どこかで外れたら自動で前の版へ戻す。結果はキットの `deployment-result.json`（戻したときは `rollback.json`） |
| `rollback-image.py` | `deploy-image.py` が書いた `plan.json` を読み、直前の版へアプリだけ戻す（データは戻さない） |
| `iyakusai_paths.py` | 家の中のフォルダの形から置き場所（`IY_*`）を決める。形がそろわない・途中まで・流している人が家の持ち主でない、のときは止まる |
| `test_ops.py` | 試験（Linux で流す） |
| `fake_docker.py` | 試験用の偽の docker。`test_ops.py` と、画面のボタンで更新する道具の試験（[ops/updater/](../updater/)）が使う |

## 正本と置き場所

- 2026-12-11 から、このフォルダが正本です。直すときは main への PR にし、CI のジョブ「収集・議事録の処理役」のステップ「反映の道具」が通ってからマージします。
- ホストの道具の置き場（root が持ち、本番の利用者だけが読めるフォルダ）へ置くのは、委員長の承認を得てからです。道具は画面のボタンや道具自身では入れ替えません。置き方は下の「ホストの道具を入れ替えるとき」。
- 委員会の共有ドライブにある写しは、2026-11-30 にホストの版と SHA-256 でそろえたときの記録です。ここへ入れたあとは更新しません。
- `app-release.py` は、キットへ写す `deploy-image.py`・`rollback-image.py` の SHA-256 を `TOOLS` に固定し、違えば写さずに止まります（知らないうちに書き換わった道具で本番を入れ替えないための歯止め）。道具を直したら同じ PR で `TOOLS` も直します。直し忘れは試験 `test_pinned_hashes_match_the_tools` が止めます。
- ハッシュが変わらないよう、`ops/.gitattributes` で改行を LF に固定しています。

## 使い方

キット＝反映ごとのフォルダ（例 `~/<名前>-app-<日付>/`）に、main を `git archive` した `src.tar.gz` を入れておきます。

```sh
cd ~/<名前>-app-<日付>
python3 <道具の置き場>/app-release.py build  --kit . --commit <40 桁> --tag iyakusai-app:<名前>-<日付>-<12 桁> --src-sha256 <src.tar.gz の SHA-256>
python3 <道具の置き場>/app-release.py check  --expect <今の本番の版>
python3 <道具の置き場>/app-release.py deploy --kit . --commit <40 桁> --tag iyakusai-app:<名前>-<日付>-<12 桁> --expect <今の本番の版>
# 戻すとき
python3 ~/<名前>-app-<日付>/rollback-image.py
```

## 2026-12-11 に変えたこと

このフォルダを入れた最初のコミットの `app-release.py`・`deploy-image.py`・`rollback-image.py` は、ホストの版（2026-11-30 にそろえたもの）とバイト単位で同じです。その次のコミットで次を変えました。`rollback-image.py` は変えていません。

| | 前（ホストの 11/30 の版） | 今 |
|---|---|---|
| 受信箱（`mail.sqlite3`）に足される表 | `message_due`・`reply_targets` だけ許す。表が増える版のたびに道具と `TOOLS` を直していた | 名前を問わず許し、`deployment-result.json` の `mailTablesAdded` に名前を残す。既存の表が消えない・`meta` の `schema` が同じ・前からある権限の表の件数が同じ、は前と同じ |
| `config/` の比べ | 全ファイル。Bot の公式LINE の中継が毎分書く `line-threads/threads.json` に当たり、1 回目の入れ替えが毎回自動で戻っていた | 中継が書く `line-threads/threads.json` と同じフォルダの一時ファイル（`.threads.json.<pid>.tmp`）だけを外す。ほかは前と同じく 1 つでも変われば戻す |
| 動いているのが候補のイメージか | `/app/dist` に `server/http/content-disposition.js`（2026-11-05 の版の新しいファイル）があるか | 作り直したコンテナと、healthy になったあとのコンテナのイメージ ID が、ラベルのコミットを確かめた候補のイメージ ID と同じか |
| `iyakusai_paths.py` | 引っ越しの前の配置（old）も判定 | 片付け済みなので外した。配置 new の判定と出力は同じ |

### 前の版と判断を比べた場合

`test_ops.py` の `DeployImageTest` が、偽の docker と偽のアプリのフォルダで次の場合を流します。「前の版」の列は、環境変数 `OPS_OLD_DEPLOY_IMAGE` に前の `deploy-image.py` を渡したときに、同じ試験で確かめます。deployed＝切り替えた、rolled_back＝切り替えのあとで自動で前の版に戻した、stopped＝アプリを止める前に止まった（何も変わらない）。

| 場合 | 前の版 | 今 |
|---|---|---|
| 表も config も変わらない | deployed | deployed |
| `message_due` が足される | deployed | deployed |
| `reply_targets` が足される | deployed | deployed |
| 知らない名前の表が足される | rolled_back | deployed（名前を記録） |
| 件数を見る権限の表が新しく足される | rolled_back | deployed（名前を記録） |
| 既存の表が消える | rolled_back | rolled_back |
| `meta` の `schema` が変わる | rolled_back | rolled_back |
| 権限の件数が変わる | rolled_back | rolled_back |
| 送信（`outgoing`）の件数だけ変わる | deployed | deployed |
| 中継が入れ替えの間に `threads.json` を書き直す | rolled_back | deployed |
| 中継が docker のたびに `threads.json` を書き直す | stopped | deployed |
| 中継の一時ファイルが残っている | rolled_back | deployed |
| ほかの config が変わる | rolled_back | rolled_back |
| `line-threads/` のほかのファイルが増える | rolled_back | rolled_back |
| 止めている間に `state/` が変わる | rolled_back | rolled_back |
| 作り直したコンテナが別のイメージで動く | deployed | rolled_back |
| 新しい版に `content-disposition.js` が無い | rolled_back | deployed |
| イメージのラベルのコミットが違う | stopped | stopped |

表が増えない・config が変わらない場合を含め、変えた 3 点に当たらない場合は前の版と同じ判断です。

## 試験

Linux で流します（`pwd`・`fcntl` を使うため）。docker は偽物で、本物のホストには触りません。

```sh
cd ops/vps
python3 -B -m unittest test_ops -v
# 前の版とも比べる（前の版＝このフォルダを入れた最初のコミットの deploy-image.py）
first=$(git log --diff-filter=A --format=%h -- deploy-image.py | tail -1)
git show "$first:ops/vps/deploy-image.py" > /tmp/old-deploy-image.py
OPS_OLD_DEPLOY_IMAGE=/tmp/old-deploy-image.py python3 -B -m unittest test_ops -v
```

## 入れていないもの

- 再起動のあとの確かめのスクリプト：ホストの防火壁の規則・ホスト名・サービスの一覧を読む点検用なので、公開しません（[PROVENANCE.md](../../PROVENANCE.md) の「公開していないもの」）。ホストに置いてあるものをそのまま使います。配置の名前 `new` はこのスクリプトが見ているので変えていません。
- Bot の処理の状態を見て再起動する包み：Bot のコンテナの中の構成を書いているので、入れるかは決めていません。

## ホストの道具を入れ替えるとき（承認が要る）

1. ホストの今の道具の SHA-256 を、このフォルダを入れた最初のコミットの版（`app-release.py` `fa847951…`・`deploy-image.py` `9ffa89ba…`・`rollback-image.py` `f2a45c1b…`）と比べます。違えば、ホストの側だけで直されています。入れ替えずに、その差をまずこのフォルダへ PR で取り込みます。
2. 入れ替える 4 本（`app-release.py`・`deploy-image.py`・`rollback-image.py`・`iyakusai_paths.py`）を、ホストの道具の置き場で `<名前>.bak-<日付>` に控えてから、main の版を置きます。置き場のほかのファイル（上の「入れていないもの」）には触りません。試験の 2 本は置かなくてかまいません。
3. 置いた 4 本の SHA-256 が main と同じか、`python3 iyakusai_paths.py` が配置 new を出すか、`python3 app-release.py check --expect <今の本番の版>`（読むだけ）が通るかを確かめます。
4. 次の反映は、新しいキット（空のフォルダ）から始めます。前の道具が写っているキットは、新しい `TOOLS` と合わないので `deploy` が止まります（「キットの deploy-image.py が固定の道具と違う」）。
5. 道具を戻すときは、控えた `.bak-<日付>` を元の名前に戻します。`rollback-image.py` は変えていないので、前の道具で作ったキットの戻しもそのまま使えます。
