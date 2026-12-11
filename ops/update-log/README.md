# システムの更新の記録を置く道具（2026-12-12）

ログ › システムの更新（[app/docs/update-log.md](../../app/docs/update-log.md)）に出す記録 `update-log.json` を、本番のアプリのデータのフォルダに置く・足す道具です。アプリは読むだけで、ファイルが変わったら次に開いたときに読み直します（再起動は要りません）。

画面のボタン（設定 › システムの更新）でのアプリの更新は、アプリが自分で記録します（`update-runs.json`）。**この道具で足すのは、それ以外の本番の変更**です：Bot の差し替え、Web サイトの編集サーバーの更新、反映のキットでのアプリの入れ替え、サーバーの設定の変更など。

## 置き場所

| もの | 場所 |
|---|---|
| 道具 | 本番では反映の道具（`ops/vps/` の `app-release.py`・`iyakusai_paths.py`）と同じフォルダ。リポジトリでは `ops/vps/iyakusai_paths.py` を探して使う |
| 記録 | アプリの `state/mailbox/update-log.json`（コンテナの `/data/mailbox/update-log.json`）。アプリのバックアップに入る |
| 控え | 書き換える前の記録を `~/.iyakusai/backups/update-log-<時刻>.json` に写す |

## 使い方（本番の利用者で流す）

```sh
python3 update_log.py check update-log.json      # 形を確かめるだけ（何も書かない）
python3 update_log.py install update-log.json    # 確かめてから、記録をまるごと置き換える
python3 update_log.py add entry.json             # 1 件（オブジェクト）か複数（配列）を足す。同じ id は置き換える
python3 update_log.py show                       # 件数・最初と最後
```

- 形が違えば何も書かずに終わります（終了コード 1・最初の問題を表示）。アプリと同じ決まりで確かめます。
- 書くのは反映の錠（アプリの compose のフォルダの `.iyakusai-app-deploy.lock`）を握っている間だけです。アプリの入れ替えの最中なら最長 15 分待ち、取れなければ何も書かずに止まります。
- 書き方は同じフォルダの一時ファイル → fsync → rename（0600）。記録がリンクになっていれば読み書きしません。

## 1 件の例（反映のキットで Bot を差し替えたとき）

```json
{
  "id": "bot-20270109-1030",
  "at": "2027-01-09T10:30:00+09:00",
  "target": "bot",
  "title": "（合成の例）Bot の検索に議事録を足す",
  "prs": [{ "number": 9004, "title": "（合成の例）Bot: 議事録を検索源に足す" }]
}
```

キーの意味と決まりは [app/docs/update-log.md](../../app/docs/update-log.md) の「記録の形」。**書かないもの**：IP アドレス、ホスト名、家のパス、鍵・トークン・パスワードの話、戻しのコマンド（見られるのは委員全員です）。

## 試験

```sh
python3 -B -m unittest test_update_log -v
```

書く試験（錠・0600・控え・リンク）は POSIX だけで流れます（CI は Linux）。
