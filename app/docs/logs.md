# 過去の記録（ログ。2026-12-08）

過去の記録を読む 5 つの画面。上のタブ「事務」の行に、お知らせや印刷と並べて 1 つずつ置く（2026-12-28 から。2026-12-08〜12-28 は「ログ」1 つの中の小タブで、「ログ」は同じ日の途中まで Bot の右の自分のタブだった）。書き換えはできない。アドレスは変えていない。

## 中身

- **Bot の依頼**（既定。`#/logs`）：Bot への質問と文書の依頼と答え（全員分・新しい順）。Bot タブの「最近の依頼」と同じ `/api/assistant/jobs` を読む。押すと Bot タブのその依頼を開く。Bot が無効のサーバーや Bot に紐付いていない人には理由を出す（再試行は出さない）
- **Google Chat**（`#/logs/gchat`）：委員会が Discord に移る前の Google Chat のやりとり。見られる人と権限管理者にだけ出す
  - 上に全スペースの検索（語を空白で区切ると全部を含む発言。NFKC・大小を無視。新しい順に 200 件ずつ、「もっと見る」で続きを読む）。長い発言は初めの 160 字に「…」を付け、「全文を表示」で開く。結果を押すと、そのスペースのその発言の位置で開く（`?space=<ID>&at=<番号>`）
  - 左にスペースの一覧（幅 900px 以下は選択欄）、右に発言（古い順に 100 件ずつ。「前の 100 件」「続きの 100 件」）
  - 添付：画像と PDF はその場で開く（PDF は会計の証憑と同じ `PdfPreview`。画面の中に PDF を出せない端末は「新しいタブで開く」）、ほかは保存
- **システムの更新**（`#/logs/updates`、2026-12-12）：本番の基盤システムに入った変更（新しい順）。委員全員（臨時スタッフを除く）。詳しくは [update-log.md](update-log.md)
- **AI の使用量**（`#/logs/ai`、2027-01-01）：委員会の Bot や自動の処理が、生成 AI を何にどれだけ使ったか。見られる人と、Bot が無効のときの出し方は「Bot の依頼」と同じ。詳しくは [ai-usage.md](ai-usage.md)
- **Webサイトの閲覧数**（`#/logs/site`、2026-12-25）：公開している Webサイトの閲覧数・訪問者数・よく見られたページなど（Google アナリティクスから読む）。委員全員（臨時スタッフを除く）。`site-stats.json` が無いサーバーでは出さない。詳しくは [site-stats.md](site-stats.md)
- **ほかの記録**（ページの上のリンク。見られるものだけ）：決定の記録（`#/decisions`）・メールの送信箱（受信箱を開ける人）・ログインの記録（Discord ログインの権限設定者）。中身は今の場所のまま

## Google Chat を見られる人

- 管理者（マスター管理者・権限設定者＝`canManageAccess`）は常に見られ、見られる人を変えられる
- ほかに、管理者が選んだ部署と人。**初めは「役員会」**（委員長 2026-12-08「役員と管理者に一旦しておいて変更できるように」）
- 臨時スタッフ・Discord 未連携の人・無効の人は、何を選んでも見られない
- 見られない人には、meta 以外のすべての口（一覧・発言・検索・添付・見られる人の設定）で 404
- 選んだ内容は `archives-access.json`（データのフォルダ＝本番は受信箱のフォルダ `/data/mailbox`）。版番号で保存し、ほかの人が先に保存していたら 409。読めないファイルは一部を使わず、初めの設定（役員会）で動き、`archives-access.unreadable-<時刻>.json` として残し、画面に理由を出す。この機能の前の版に戻しても、このファイルは読まれないだけ

## データ

- 置き場：`<データのフォルダ>/archives/gchat/`（本番は `/data/mailbox/archives/gchat/`。家の側は受信箱のフォルダの下）
  - `raw/_spaces.json`・`raw/<スペース名>.jsonl`・`attachments/<スペース名>/…` だけを、ドライブの `_目録/gchat/` から写す。**`raw/_source/`（パスワードを伏せていない元の書き出し）と `raw/_members.json`（アドレス入り）は写さない**。写したら件数を照合する（2026-12-08 の取り込みは 18 スペース・1,644 件・添付 219）
  - jsonl は、ドライブの取り込みの道具（`_目録/gchat/tools/gchat_to_jsonl.py`）が作ったもの。時刻は JST、パスワード・会議の番号は伏せてある
- サーバーの起動のときに 1 回読む。写したあとはアプリの再起動が要る。無ければ「取り込み前」（管理者には案内、ほかの人には出さない）。読めなければ Google Chat だけを止める
- **ログ本体はアプリのバックアップ（`ops/backup`）に入れない**（約 430MB。正本はドライブの `_目録/gchat/`）。本番の家の写し（毎時の export）には入る。見られる人の `archives-access.json` はバックアップに入る（ほかの状態ファイルと同じく、JSON として読めないとバックアップが止まる）
- デモ（`SMM_AUTH_MODE=demo`）は合成のスペースと発言（`server/archives/seed.ts`）。本物のログ・スペース名・人名はリポジトリ・試験・公開デモに入れない

## API

| 口 | 答え |
|---|---|
| GET `/api/archives/meta` | `{imported, canRead, canManage, period}` |
| GET `/api/archives/gchat/spaces` | `{spaces:[{id,name,messages,first,last}]}` |
| GET `/api/archives/gchat/spaces/:id/messages?start=<番号>` または `?around=<番号>` | `{space, messages, before, after}`（100 件） |
| GET `/api/archives/gchat/search?q=<語>&skip=<読んだ件数>` | `{query, hits, more}`（新しい順・200 件ずつ） |
| GET `/api/archives/gchat/files/:id/:番号/:添付の番号` | ファイル。種類は中身の先頭のバイトで決める（画像・PDF は inline、ほかは保存）。`nosniff`・`sandbox` の CSP・`no-store` |
| GET・PUT `/api/archives/access` | 管理者だけ。`{departments, userIds, version, updatedAt, updatedByName, unreadable, members, saveable}`。PUT は `{departments, userIds, expectedVersion}` |

## 戻すとき

前の版のアプリに戻すだけでよい（画面と口が消える）。`archives/` と `archives-access.json` は残っても読まれない。
