# Bot の AI（Claude）の長期トークンを画面で入れ替える道具（ops/claude-token）

統合アプリの「設定 › 委員会の運営 › Bot の AI（Claude）」で、本番の Bot・タスク候補の抽出・議事録の要約が使う Claude の長期トークン（`claude setup-token` で作る）を入れ替えるための、ホスト側の道具です（2026-12-11・計画「AI の保守に頼らない基盤」v1 の 2-3）。アプリとは [docs/contracts/claude-token.md](../../docs/contracts/claude-token.md)（claude-token v1）のファイルだけでつながります。形は [ops/updater/](../updater/)（ボタンで更新する道具）にそろえています。

アプリは、貼られたトークンをこの道具の公開鍵で包んで `~/app/state/claude-token/request.json` に書きます。systemd の path ユニットがこの道具を起こし、道具は秘密鍵で開いて、今の設定を控えてから `~/.iyakusai/claude-bot/settings.json` の `env.CLAUDE_CODE_OAUTH_TOKEN` を替え、core の中で `claude -p` の試しの問い合わせをします。通らなければ前の設定へ戻します。結果は `status.json` に書き、アプリが画面と #システム課only に出します。

今までの道（主 PC の控えから `push_token.py` で ssh で流す）は、この道具を置いても置かなくてもそのまま使えます。

| ファイル | 中身 |
|---|---|
| `claude_token.py` | 道具の本体（Python 3 の標準ライブラリと openssl の CLI だけ）。`run`・`keygen [--rotate]`・`check [--verify]`・`undo`・`retire` |
| `systemd/iyakusai-claude-token.path` | `request.json` が現れたら `iyakusai-claude-token.service` を起こす |
| `systemd/iyakusai-claude-token.service` | `claude_token.py run`（oneshot）。`@TOOL_DIR@` は `install.sh` が道具の置き場で埋める |
| `systemd/iyakusai-claude-token.timer` | 1 時間ごとに同じ `run`（申告の時刻を進め、前の回の残りを片付ける） |
| `install.sh` | 道具とユニットを置く・外す（`--dry-run` あり） |
| `test_claude_token.py`・`fake_core.py` | 試験（Linux で流す）と、試験の偽の docker（core と claude の代わり） |

## 置き場所

| | 場所 |
|---|---|
| 道具 | ホストの道具の置き場の `claude_token.py`（`app-release.py`・`iyakusai_paths.py` と同じフォルダ。場所はリポジトリに書かず、置くときに `--tool-dir` で渡す） |
| ユニット | 本番の利用者の `~/.config/systemd/user/` |
| 秘密鍵 | `~/secrets/host/claude-token-intake.pem`（`0600`・フォルダ `0700`。RSA 3072 bit）。**どのコンテナにもマウントしない**。バックアップの外：失ったら `keygen --rotate` で作り直すだけ |
| 依頼・状態・申告 | `~/app/state/claude-token/`（コンテナの `/data/claude-token/`）。`host.json`（申告）・`request.json`（包んだ依頼。取り上げたらすぐ消える）・`status.json` |
| 記録 | `~/.iyakusai/claude-token/`：`history.jsonl`（1 回 1 行。トークンの長さと SHA-256 の先頭 8 桁だけ）・`previous.json`（**1 世代の控え。前のトークンを含む**・`0600`）・回の途中だけの `attempt.json`・届けられなかった状態の `pending-status.json`・`run.lock` |

## 置き方（委員長の承認のあと）

前提：`ops/vps` の道具（`app-release.py`・`iyakusai_paths.py`）が main の版で置いてあること。本番の利用者の lingering が有効であること。`~/.iyakusai/claude-bot/settings.json` に `ANTHROPIC_*` が無く、同じフォルダに `.credentials.json` が無いこと（あれば画面から入れ替えられない。`check` で見える）。

```sh
# main を取ったフォルダの ops/claude-token で。<道具の置き場> は ops/vps の道具を置いたフォルダ（絶対パス）
sudo sh install.sh tool --tool-dir <道具の置き場> --dry-run   # root：確かめと、何をするかだけ
sudo sh install.sh tool --tool-dir <道具の置き場>             # root：claude_token.py を置く（前の版は .bak-<日付>）
sh install.sh units --tool-dir <道具の置き場> --dry-run       # 本番の利用者：確かめと、何をするかだけ
sh install.sh units --tool-dir <道具の置き場>                 # 本番の利用者：ユニットを置き、鍵を作って申告を置き、path と timer を有効にする
```

`units` を流した時点で `host.json` ができ、アプリ（この機能のある版）の設定に「Bot の AI（Claude）」が出ます。アプリが先でも道具が先でも壊れません（取り決め §12）。

置いたあとに確かめること（どれも Bot の設定を変えない）：

1. `systemctl --user status iyakusai-claude-token.path iyakusai-claude-token.timer` が active。
2. `python3 <道具の置き場>/claude_token.py check --verify`：鍵の指紋・申告「受け付ける」・今のトークンの長さと指紋（画面の「今のトークン」と同じ）・試しの問い合わせ「通った（claude-opus-…）」。トークンの値は出ない。
3. 秘密鍵がどのコンテナにも見えないこと：`docker inspect iyakusai-app iyakusai-core --format '{{.Name}} {{range .Mounts}}{{.Source}} {{end}}'` の中に、`~/secrets/host` も、その上の `~/secrets` そのものも無い（`~/secrets/app` などの別の下のフォルダはよい）。あれば鍵を置き直す前に止めて相談する。
4. 画面で「Bot の AI（Claude）」を開き、受け付ける・今のトークンの指紋が 2 と同じ・道具の確かめた時刻が新しいこと。
5. 最初の本物の入れ替えは、`claude setup-token` で作った新しいトークンを画面で貼る。終わったら画面の「最後の結果」・#システム課only の知らせ・`~/.iyakusai/claude-token/history.jsonl` の最後の行を見る。

## 止め方・外し方

- 一時的に止める：`systemctl --user stop iyakusai-claude-token.path iyakusai-claude-token.timer`。申告（`host.json`）は残るので、画面は受け付け続けます（依頼は処理されずに残り、30 分たつと古い依頼として断られる）。画面からも消したいときは次の「外す」。
- 再開：`systemctl --user start iyakusai-claude-token.path iyakusai-claude-token.timer`（残っていた依頼を受け取る）。
- 外す：`sh install.sh uninstall --tool-dir <道具の置き場>`（`--dry-run` を先に）。path と timer を止め、`claude_token.py retire` で申告を消して待っている依頼を取り下げ（画面から機能が消える）、ユニットを外す。鍵・記録・`status.json`・道具の置き場の `claude_token.py` は残す（道具も外すなら root で消す）。

## 戻し方

- **入れ替えたトークンを前のものへ戻す**：`python3 <道具の置き場>/claude_token.py undo`。1 世代の控え（`previous.json`）と今の設定を入れ替え、試しの問い合わせの結果を出します（もう一度流すと戻る）。控えは最後に成功した入れ替えの前の設定だけです。画面から別のトークンを貼り直してもよい。今までの道（主 PC の `push_token.py`）も使えます。
- **道具を前の版へ戻す**：root で、道具の置き場の `claude_token.py.bak-<日付>` を `claude_token.py` に戻す（持ち主・モードは `install` が置いたときと同じ）。ユニットを置き直した場合は `~/.config/systemd/user/<ユニット>.bak-<日付>` を戻して `systemctl --user daemon-reload`。
- **鍵を作り直す**（漏れたかもしれない・失った）：`python3 <道具の置き場>/claude_token.py keygen --rotate`。前の鍵で包んで待っている依頼は「鍵が違う」で断られ、画面で貼り直します。

## 判定と安全の決まり（要点）

詳しくは [取り決め](../../docs/contracts/claude-token.md) の §6〜§10。

- 包み方は RSA-OAEP（OAEP も MGF1 も SHA-256）。RSA は 2028 年末の後に非推奨になるので、それまでに移す（[docs/post-quantum.md](../../docs/post-quantum.md)）。開くのは `openssl pkeyutl -decrypt`（暗号文は標準入力、平文は標準出力）。トークンはファイルに書かない（Bot の設定と控えのほかは）。
- `state/` に書く（消す・rename する）のは、反映の錠（`~/app/.iyakusai-app-deploy.lock`）を**待たずに**握れたときだけ。取れなければ錠を持たずに 5 秒おきに試し直す（依頼の取り上げと終わりの状態は最長 20 分。終わりの状態はそれでも届かなければ記録に残し、次の回が書く）。試しの問い合わせ（最長 4 分）の間は錠を握らない（`deploy-image.py` は錠を待たずに止まるため）。
- 断る（Bot の設定を変えない）：形が違う・30 分より古い・同じ ID・鍵の指紋が違う・開けない・長さと指紋が依頼と合わない・今と同じ・Bot の設定に `ANTHROPIC_*` がある・`.credentials.json` がある。
- 試しの問い合わせが通らない・止められた・思わぬ失敗：前の設定へ戻す。戻す前に、設定がまだ自分の書いた中身か SHA-256 で確かめ、違えば（Bot などが書いた）上書きしない。回が途中で終わった（電源断など）ときは、次の回が同じ確かめで戻す。
- 外のコマンド（openssl・docker・claude）の出力は、状態にも記録にも入れない（理由は決まった文から選ぶ）。道具の出力も、`sk-ant-` で始まる文字列を伏せてから出す。

## 試験

Linux で流します（`fcntl`・`pwd`・シグナルを使うため）。本物の openssl で鍵を作り、包み（`pkeyutl -encrypt`）、道具の本物の開き方で開きます。docker は `fake_core.py`（呼ばれた時点の `settings.json` のトークンの目印で答えを決める）。CI ではジョブ「収集・議事録の処理役」のステップ「Bot の AI の長期トークンを入れ替える道具」で流します。Node（アプリ）で包んで、この道具で開く往復は、アプリの `app/tests/unit/claude-token-openssl.test.ts`（CI では飛ばさない）。

```sh
cd ops/claude-token
python3 -B -m unittest test_claude_token -v
```

| 試験 | 確かめること |
|---|---|
| `SealTest` | 鍵（3072 bit・`0600`・フォルダ `0700`）と申告、指紋＝SPKI の DER の SHA-256、往復、MGF1 が SHA-1 のものは開けない、壊した暗号文、いちばん長いトークン、`keygen` は鍵を残し `--rotate` は作り直す |
| `ReplaceTest` | 入れ替え（ほかのキーはそのまま・`0600`・確かめは新しいトークンを書いたあとで錠を握らずに・1 世代の控え）。認証の誤り・時間切れ・core が無い・出力にトークンがある、で前のバイト列に戻す。確かめの最中に別の変更が入ったら上書きしない。設定が無かった家。止められたら戻す。途中で終わった回を次の回が戻す |
| `LeftoversTest` | 前の回が途中で落ちた残り：終わっていない状態を failed にする（錠が取れる時だけ）・取り上げたまま残った依頼を消す・書く前に落ちた回を「別の変更」と誤って言わない・答えにモデルの名前が無くても通す |
| `RefuseTest` | `ANTHROPIC_*`・`.credentials.json`・今と同じ・鍵が違う・鍵を作り直した・MGF1 が SHA-1・指紋が合わない・形が違う・古い・先の時刻・同じ ID・壊れた依頼・リンクやフォルダ、はどれも Bot の設定を変えずに断る |
| `LockTest` | 反映の錠が取れない間は `state/` に何も書かず依頼を残す・空けば受け取る・終わりの状態は待ち、待ちきれなければ記録に残して次の回が書く（その前に次の依頼が来たら、新しい依頼の状態が勝つ）・申告も見送る・回は 1 つずつ |
| `OtherCommandsTest` | `retire`（申告を消して依頼を取り下げる）・`undo`（入れ替えて戻す）・`check`（トークンを出さない）・鍵が無い・鍵の権限が緩い・フォルダがリンク |
| `FilesTest` | 反映の錠の名前が `deploy-image.py`・`rollback-image.py`・`app_update.py` と同じ、家のパスとトークンらしい文字列を書いていない、ユニットと `install.sh` の食い違い、`install.sh --dry-run` が何も変えない |

どの試験も、終わったあとに試験の家の全部のファイルと道具の出力を調べ、トークン（と SHA-256 の全桁）が Bot の設定と控えのほかに無いことを確かめます。
