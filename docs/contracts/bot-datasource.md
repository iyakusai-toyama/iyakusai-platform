# IyakusaiBot のデータソース（Bot → 統合アプリ・読み取りだけ）

Bot の `/ask` が、統合アプリの**物品貸出の台帳**と**メールの対応状況**、**決定事項の台帳**（2026-11-03 に追加）を根拠に答えられるようにするための取り決めです。
タスクは Bot ホストのタスク DB が正本なので、この口では扱いません（Bot が自分のホストで直接読む）。

2026-12-10 から、Bot のタスクの部局（タグ）の表を取る別の口 `GET /v1/bot/org` もあります（§6）。鍵と署名は同じですが、`sources` の仕組みとは別の経路です。

2026-12-11 から、期限と見張りの口 `POST /v1/bot/watch` もあります（§7）。鍵と署名は同じです。この口だけは、Bot の報告（AI の健康と投稿した知らせの印）をアプリの `watch-state.json` に書きます。ほかのデータは変えません。

2026-12-28 から、掲示板の News を書くための口 `POST /v1/bot/news`（§8）と、お知らせの候補を渡す口 `POST /v1/bot/board`（§9）もあります。鍵と署名は同じです。

`/ask` の答えは Discord で委員全員に見える前提です。そのうえで、物品は**メモ欄を含めて**、メールは**対応状況（状態・担当・ラベル・メモ・タスクとのつながり）を含めて**渡します。メールの本文とアドレスは渡しません（§3）。

## 1. 経路と認証

```text
Bot ホスト（数分ごと）
  ─ POST /v1/bot/datasource（svc-auth/v1・client "iyakusai-bot-datasource"）→ 統合アプリ
  ← JSON（下記）
Bot はそれを Markdown に整え、資料の写し（ミラー）の kiban/ に置く → /ask の検索がそれを読む
```

- 署名：`svc-auth/v1`（`app/src/server/tasks/signing.ts`）。client は `iyakusai-bot-datasource`、actor は空。
  正規文字列は `svc-auth/v1\n<client>\nPOST\n/v1/bot/datasource\n<timestamp>\n<nonce>\n\n<sha256(body)>`。
- 鍵：**この口だけの**鍵 `SMM_BOT_DATASOURCE_KEY_FILE`（32 バイト以上の乱数・所有者だけが読める権限）。
  ログインの登録コードを発行できる鍵とは分ける。漏れても読むことしかできないようにするため。
  ほかの経路（ペッパー・本人 bridge・タスク連携・メールの取り込み・物品の複製）の鍵と同じ値なら、起動を止める。
- 設定していなければ口を作らない（404）。`SMM_AUTH_MODE=discord` のときだけ使える。
- 時刻のずれは 30 秒まで。nonce は 1 回限り（プロセスの中で覚える。読むだけの口なので、再起動で忘れてよい）。
- `Origin` ヘッダー付き・`x-svc-*` の重複・知らない `x-svc-*`・client の違い・actor 付き・署名の不一致は、すべて同じ 401。
- 本文の上限は 1 KB。

## 2. 要求

```json
{ "sources": ["rental", "mailbox", "decisions"] }
```

- キーは `sources` だけ。値は `"rental"`・`"mailbox"`・`"decisions"` の 1〜3 個（重複なし）。それ以外は 401 と同じに扱う（400 にしない＝中身を探らせない）。
- `"decisions"` を求めたときだけ、応答に `decisions` の項目が入る。求めなければ応答の形は従来のまま（`version`・`generatedAt`・`rental`・`mailbox` の 4 項目）。

## 3. 応答（200）

```jsonc
{
  "version": 1,
  "generatedAt": "2026-10-14T06:00:00.000Z",        // UTC
  "rental": null | {                                  // 要求に無い・物品が未設定なら null
    "summary": { /* RentalStore.summary() そのまま */ },
    "items":   [ /* RentalStore.overview().items そのまま（OverviewItem） */ ]
  },
  "mailbox": null | {                                 // 要求に無い・受信箱が未設定なら null
    "mailboxes": [ { "id": "contact", "name": "問い合わせ", "threads": 120, "unhandled": 80 } ],
    "messages": [                                     // 受信の新しい順・最大 5,000 通
      {
        "id": "rc_0123456789abcdef",
        "threadId": "th_0123456789abcdef",
        "mailboxIds": ["contact"],
        "subject": "…",
        "fromName": "…" | null,                       // 差出人の表示名だけ（アドレスは渡さない）
        "sentAt": "…", "receivedAt": "…",             // UTC
        "status": "unhandled" | "in_progress" | "on_hold" | "done" | "not_needed",
        "assignee": "名前" | null,                    // 委員の氏名の名簿の名前だけ（設定 › 委員の氏名。ID・学籍番号・ログイン ID は渡さない）。名簿に無ければ "（不明）"
        "labels": ["…"],
        "attachments": 2,                             // 件数だけ
        "notes": [ { "author": "名前", "at": "…", "body": "…" } ],   // author も assignee と同じ規則
        "taskIds": ["task-12"]                        // このメールから作ったタスク（タスク DB の通し番号）
      }
    ]
  },
  "decisions": null | {                               // 要求された場合だけ入る。台帳が未設定なら null
    "items": [                                        // 最後に変わった順（登録・直し・変更・取り消し・戻しを含む）。最大 100 件
      {
        "id": "dc_0123456789abcdef",
        "title": "…",                                 // 決定の内容（1 行）
        "body": "…",                                  // 詳しい内容（最大 10,000 字）。空のことがある
        "departments": ["planning"],                  // 部局のキー（タスクの部局と同じキー）
        "decidedAt": "2026-10-18",                    // 決めた日（日本時間の日付）
        "venue": "役員会",                             // 決めた場の名前（「その他」のときは書かれた場）
        "status": "active" | "changed" | "revoked",   // 有効・変更された・取り消し
        "supersededBy": "dc_…" | null,                // 変更された決定の、新しい決定の ID
        "changeNote": "…",                            // 何を変えたかの一言（変更で置き換えた新しい決定だけ。ほかは空）
        "changedAt": "2026-10-18T06:00:00.000Z",      // 最後に変わった日時（UTC）
        "url": "https://…/#/decisions?d=dc_…" | null  // アプリ内の決定の場所。公開の URL が分からないときは null
      }
    ]
  }
}
```

物品の `items` の 1 件の項目（`OverviewItem`、`app/src/server/rental/store.ts`）：`code`・`name`・`status`・`item_scope`（物品区分：学内・学外・委員会・区分未確認。未設定は null）・`item_owner`（借用元。無ければ null）・`phase`・`group`・`lent_at`・`lent_condition`・`lent_note`・`lent_photo_skip`・`returned_at`・`return_condition`・`return_note`。試験（`app/tests/api/bot-datasource.test.ts`）がこの一覧を確かめる。

### 渡さないもの（試験で「無いこと」を確かめる）

差出人・宛先のメールアドレス、To・Cc、メールの本文（text・html）、添付の中身とファイル名、アカウント ID・Discord ID・学籍番号・ログイン ID（`assignee_id`・`author_id`・`actor_id` などの生の ID）、権限（grants）、監査・ログインの記録、対応の履歴（history）、セッション、物品のスタッフ・発行（issuance）の URL、写真。

決定事項では、登録した人・直した人・取り消した人の名前も ID も渡さない（決定の中の人の情報はない）。出典（メールの件名・参照 ID・リンク）、関係するタスクの ID、履歴、取り消しの理由も渡さない。試験は「`decisions` の応答に委員の ID が無いこと」を確かめる。

## 4. 失敗の扱い（Bot の側）

- 401・時間切れ・形の違反のときは、前回の `kiban/` のファイルを残し、`kiban/_status.md` に失敗と最後に成功した時刻を書く。
- Bot は `version` が 1 でなければ使わない。`decisions` は、求めた項目が返ったときだけ使う（求めていない応答に `decisions` は無い）。

## 5. 有効にする手順

1. 鍵を作る（例：`openssl rand -hex 32` を所有者だけが読めるファイルへ。中身を表示・転記しない）。Bot ホストへは安全な経路で 1 回だけ写す。
2. 統合アプリ：`SMM_BOT_DATASOURCE_KEY_FILE` を設定して入れ替える（[deployment.md](../deployment.md)）。決定事項の台帳は、受信箱（`SMM_MAIL_DIR`）と同じ場所の `decisions.sqlite3` に置かれる（追加の設定は要らない）。
3. Bot：`config.toml` の `[kiban]` に `app_url`・`key_file` を書いて `enabled = true` にし、`sources` に `"decisions"` を足して再起動する。Bot は `kiban/decisions.md` を作る（`kiban.py` の `render_decisions`）。週1回のタスク一覧は、`sources` に関係なく `decisions` だけを別の要求で取る（`weekly_cog.py`）。統合アプリ側だけを先に出しても、Bot の動きは変わらない。この節の形は、統合アプリ（`app/src/server/decisions/bot.ts`）と Bot（`bot/src/iyakusai_bot/decisions_logic.py`）で 2026-11-04 に照合した。
4. 切り戻し：統合アプリを decisions に対応する前の版へ戻すときは、先に Bot の `sources` から `"decisions"` を外す。旧版は知らない `sources` を 401 で断るので、外さないと物品・受信箱の写しも止まる。

## 6. 部局の表 `GET /v1/bot/org`（2026-12-10）

Bot はタスクの部局（タグ）を英字のキーで持ち、表を `bot/src/iyakusai_bot/task_domain.py` の `DEPARTMENTS` にコードで持っています。年度で組織が変わるたびに Bot のコードを直さずに済むよう、統合アプリの「部署の割り振り」（[app/docs/assignments.md](../../app/docs/assignments.md)）から部局の表を取れるようにした口です。Bot 側の読み込み（写しの場所・効く時期・組み込みの表に倒れる条件）は [bot/docs/org-departments.md](../../bot/docs/org-departments.md) にあります（この口だけを先に出しても Bot の動きは変わらない）。

### 経路と認証

```text
Bot ホスト ─ GET /v1/bot/org（svc-auth/v1・client "iyakusai-bot-datasource"・本文なし）→ 統合アプリ
          ← JSON（下記）
```

- 鍵・client・actor（空）・時刻のずれ（30 秒）・nonce（1 回限り）・`Origin` などの扱いは §1 と同じ。nonce の記憶は `/v1/bot/datasource` と共有する（一方で使った nonce は他方でも使えない）。
- 正規文字列は `svc-auth/v1\n<client>\nGET\n/v1/bot/org\n<timestamp>\n<nonce>\n\n<sha256("")>`。本文が無いので、最後は空文字列の SHA-256（`e3b0c442…b855`）。
- 照合用の固定値（試験 `app/tests/api/bot-org.test.ts` と同じ。鍵は 0x01〜0x20 の 32 バイト、timestamp `1760000000000`、nonce `n` × 24）：署名は `41735d8124d62a4e5987f170ca714be34f2c77ff2c3b4f136e9ab98c66870f0a`。
- 本文・クエリ文字列は付けない。付いていれば、署名の違い・別の client などと同じ 401。`GET` 以外の方法（`HEAD` を含む）では答えない。
- `/v1/bot/datasource` 用に作った署名はこの口で通らず、逆も通らない（署名に方法とパスが入るため）。

### 応答（200）

```jsonc
{
  "version": 1,
  "generatedAt": "2026-12-10T06:00:00.000Z",   // UTC
  "departments": [
    { "key": "yakuin", "name": "役員会", "parent": null,    "order": 0, "retired": false },
    { "key": "soumu",  "name": "総務部", "parent": null,    "order": 1, "retired": false },
    { "key": "kaikei", "name": "会計課", "parent": "soumu", "order": 2, "retired": false }
    // …
  ]
}
```

- `key`：部局のキー（`[a-z]{2,16}`。タスク API の部局の検査と同じ形）。下の「キーの決まり」で一度付けたら変わらない。
- `name`：割り振りの部署の名前。
- `parent`：上の部・局のキー。最上位なら `null`。
- `order`：この表の中の通し番号（0 から）。割り振りの並びの数（`sort_order`）ではない。
- `retired`：使わない（廃止の）部署なら `true`。廃止の部・局の下にある課も `true`。廃止の部署もキーを残して返す（保存済みのタスクのタグを読めるように）。

### 並び

1. 先頭は必ず `yakuin`（役員会）。割り振りに役員会が無いときも `{"key": "yakuin", "name": "役員会", "parent": null, "retired": false}` を入れる（Bot のコードに `yakuin` の決め打ちが残っているため）。キー `yakuin` の部署が廃止・改名・ほかの部の下へ移されていても先頭に 1 回だけ出す。`name` はその部署のとおりにし、**`retired` はいつも `false`、`parent` はいつも `null`** にする（Bot は部局の分からないタスクを `yakuin` に入れ、`yakuin` が廃止か下の段の表を断って組み込みの表に戻るため。年度の組織のボタンは 2026・2027 年度のどちらでも役員会を「使わない」にするので、これが無いとボタンを押しただけで Bot が表を使わなくなる）。
2. 次に、使っている最上位の部署を割り振りの並びの順に。それぞれの直後に、その下の使っている課を並びの順に。
3. 最後に、廃止の部署を同じ規則で（廃止の部・局とその下の課、使っている部の下の廃止の課）。

本番と同じ形の割り振り（2026 年度の組織＋役員会。2027 年度の部署が廃止で残っていてもよい）から作ると、先頭の 10 件は Bot の今の `DEPARTMENTS` とキー・名前・親・並びが同じになる（試験で、2026 年度の組織＋役員会、2027 → 2026 → 役員会の順に作った割り振りの両方を確かめている）。

統合アプリの画面の部署の並び（2026-12-11 から）も同じ規則で、この表の `retired: false` の名前をこの順に並べたものになる（並べる関数は `app/src/shared/assignments.ts` の `departmentList` の 1 つ。[部署の割り振り](../../app/docs/assignments.md)「部署の並び」）。規則を変えると、Bot の表と画面の並びの両方が変わる。

### キーの決まり

- キーは部署ごとに保存する（`assignments.sqlite3` の表 `unit_keys`）。名前から毎回作らない。
- キーの無い部署には、統合アプリが自動で付ける（委員に打たせない）。付けるのは、保存ファイルを開いたとき・部署を作ったとき・この口が表を作るとき。何度行っても、付いているキーは変えない。
  - 名前が Bot の 10 件（役員会 `yakuin`・総務部 `soumu`・会計課 `kaikei`・システム課 `system`・内務部 `naimu`・企画課 `kikaku`・会場課 `kaijo`・外務部 `gaimu`・広報課 `koho`・渉外課 `shogai`）のどれかで、そのキーをまだどの部署も持っていなければ、そのキー。同じ名前の部署が複数あれば、使っているもの、次に並びの小さいものの 1 つだけに付ける。
  - それ以外は、まだ使われていない英小文字のキー（`u` ＋英小文字 9 文字）。
- 部署の名前を変えても、ほかの部の下へ動かしても、廃止しても、キーは変わらない。ある名前の部署を改名したあとで同じ名前の部署を作ると、新しい部署には新しいキーが付く（元のキーは改名した部署が持ったまま）。

### 渡さないもの

人（所属・役職・氏名）、アカウント ID・Discord ID・学籍番号、ロール、権限、統合アプリの部署 ID（`du_…`）・役職 ID（`dp_…`）、履歴。試験は、所属・役職・履歴を入れた状態で応答にこれらが無いことを確かめる。

### 無いとき・古い版に戻したとき

- 鍵（`SMM_BOT_DATASOURCE_KEY_FILE`）が無い構成、Discord ログインでない構成、部署の割り振りが動いていない構成（`assignments.sqlite3` を開けないなど）では、この口は無い（404）。
- 統合アプリをこの口が無い版に戻すと 404 になる。`/v1/bot/datasource` は `sources` を変えないので、物品・受信箱・決定事項の写しは止まらない（§5 の 4. のような先の手当ては要らない）。
- Bot は 401・404・時間切れのとき、最後に取れた表（無ければ今の定数）で動く前提で作る。`version` が 1 でなければ使わない。

### 有効にする手順

追加の設定は要らない。`SMM_BOT_DATASOURCE_KEY_FILE` があり、部署の割り振りが動いていれば、入れ替えたときから口がある。保存ファイルに `unit_keys` の表が足され、そのとき全部の部署にキーが付く（版番号・履歴は動かない）。古い版に戻しても、この表は読まれないだけで、割り振りはそのまま開ける。

実装：`app/src/server/datasource/bot-datasource.ts`（統合アプリ・署名の検査と `/v1/bot/datasource`）、`app/src/server/datasource/bot-org.ts`（`/v1/bot/org`）・`app/src/shared/assignments.ts`（並びの規則 `departmentList`）、`app/src/server/assignments/unit-keys.ts`・`store.ts`（キー）、`app/src/server/decisions/bot.ts`（決定事項の応答）、`bot/src/iyakusai_bot/kiban.py`（Bot）。

## 7. 期限と見張り `POST /v1/bot/watch`（2026-12-11）

統合アプリの「設定 › 期限と見張り」（[app/docs/watch.md](../../app/docs/watch.md)）のための口です。Bot が自分の AI（Claude）の健康と、投稿した知らせの ID を渡し、今出す知らせを受け取って #システム課only に投稿します。アプリは Discord に直接書きません。

### 経路と認証

```text
Bot ホスト（kiban の同期のたび・5 分ごと）
  ─ POST /v1/bot/watch（svc-auth/v1・client "iyakusai-bot-datasource"）→ 統合アプリ
  ← JSON（今出す知らせ）
Bot は送り先（[kiban] watch_channel_id）があれば 1 通ずつ投稿し、投稿した ID をすぐ同じ口で返す
```

- 鍵・client・actor（空）・時刻のずれ（30 秒）・nonce（1 回限り。§1・§6 と共有）・`Origin` などの扱いは §1 と同じ。署名の正規文字列は §1 と同じ形で、パスが `/v1/bot/watch`。
- 本文の上限は 4 KB。形が違う本文は、署名の違いと同じ 401。
- ログインの関門は、`/v1/bot/datasource` と同じくサーバー間の口として通す（`app/src/server/http/app.ts` の `serverToServerPaths`）。

### 要求

```jsonc
{
  "ai": {                                   // まだ記録が無ければ null
    "lastOkAt": "2026-12-11T01:00:00Z",     // 最後に答えた時刻（無ければ null）
    "lastFailure": { "at": "2026-12-11T01:03:00Z", "kind": "auth" },  // auth・limit・timeout・other（無ければ null）
    "failingSince": "2026-12-11T01:02:00Z", // 最後に答えてから、認証切れか種類の分からない失敗が最初に起きた時刻（無ければ null）
    "failures": 2                           // その回数（0 以上の整数）
  },
  "posting": true,                          // 送り先がある（画面に「送る・送らない」を出すため）
  "delivered": ["dl:ext:d-0123456789ab:2027-01-10:30"]   // 前の報告のあとに投稿した知らせの ID（20 件まで・重複なし）
}
```

- キーは `ai`・`posting`・`delivered` の 3 つちょうど。時刻は ISO 8601。アプリより先の時刻は今として扱う。
- アプリが出していない ID を `delivered` に入れても無視する。

### 応答（200）

```jsonc
{
  "version": 1,
  "generatedAt": "2026-12-11T01:05:00.000Z",
  "notices": [
    { "id": "dl:ext:d-0123456789ab:2027-01-10:30", "level": "warn", "text": "【期限まで 30 日以内】…" },
    { "id": "upd:0123456789abcdef0123456789abcdef:failed", "level": "alert", "text": "【アプリの更新に失敗】…", "silent": true }
  ]
}
```

- `notices` は今出す知らせ（10 件まで。まだ投稿の報告が無いもの）。`id` は `[A-Za-z0-9:._-]` で 160 文字まで。同じ知らせは同じ ID を持つ。`level` は `ok`・`warn`・`alert`。`text` は 600 文字まで。
- `silent`（2026-12-11 から・省略可）：`true` の知らせは、Bot が Discord のサイレントメッセージ（音とプッシュ通知を出さない）で投稿する。チャンネルには普通に残る。`true` 以外の値や省略は普通の投稿。今 `true` を付けるのはシステムの更新が失敗した・断られたときだけ（押した人は画面で結果を見ているため・委員長）。これを知らない前の版の Bot は、印を無視して普通に投稿する（音が鳴るだけで、ほかは変わらない）。
- 知らせの中身（いつ何を出すか）は [app/docs/watch.md](../../app/docs/watch.md) の「知らせ」。人・メール・Discord ID は入らない。外の期限のメモも入らない。

### 無いとき・古い版に戻したとき

- 鍵が無い構成・Discord ログインでない構成では、この口は無い（404）。アプリをこの口が無い版に戻しても 404 になり、Bot は何もしない（物品・受信箱・決定・部局の表の写しは止まらない）。
- Bot をこの口に対応する前の版に戻すときは、先に `config.toml` の `[kiban] watch_channel_id` を消す（前の版は知らない項目を断り、kiban の同期を止める）。

実装：`app/src/server/datasource/bot-watch.ts`（口）、`app/src/server/ops/watch.ts`・`watch-checks.ts`・`watch-store.ts`（項目・知らせ・保存）、`bot/src/iyakusai_bot/kiban.py`（`fetch_watch`・`KibanSync.watch`）・`kiban_cog.py`（投稿）・`ai_health.py`（AI の健康）。

## 8. 事務 › News `POST /v1/bot/news`（2026-12-28）

統合アプリの「事務 › News」（[app/docs/news.md](../../app/docs/news.md)）のための口です。Bot が「まだ記事にしていない変更」を受け取り、委員向けの記事を書いて同じ口で返します。アプリは検査に通った記事をそのまま載せます。

### 経路と認証

- 5 分ごと（`[kiban] interval_sec`）。鍵・client・actor（空）・時刻のずれ・nonce・`Origin` の扱いは §1 と同じで、パスが `/v1/bot/news`。本文の上限は 128 KB。形が違う本文は、署名の違いと同じ 401。
- 書く変更が無い回は、聞くだけで終わる（AI も GitHub も使わない）。

### 要求

```jsonc
{ "answer": null }              // 聞くだけ
{ "answer": {
    "releases": ["20261227-1200-app"],   // 受け取った変更の ID をそのまま（1〜10 件・重複なし）
    "outcome": "written",                // written＝記事がある・none＝委員に関わる変更が無い・failed＝書けなかった
    "items": [{ "area": "印刷", "kind": "new", "title": "…", "body": "段落1\n\n段落2", "href": "#/print" }],  // written のときだけ。件数に上限は無い
    "reason": null                       // failed の理由（300 文字まで）か null
} }
```

- `area`・`href` は応答の `guide` の一覧から（`href` は null でもよい）。`kind` は `new`・`change`・`fix`。

### 応答（200）

```jsonc
{
  "version": 1,
  "generatedAt": "2026-12-28T01:05:00.000Z",
  "taken": { "ok": false, "problem": "URLが入っています。" },   // 今回の answer の結果。聞くだけのときは null
  "batch": {                              // 次に書く変更（同じ日の分・古い日から）。無ければ null
    "day": "2026-12-27",
    "releases": [{ "id": "…", "at": "…", "target": "app", "title": "…", "detail": null, "prs": [{ "number": 1, "title": "…" }] }],
    "problem": null,                      // 前の答えを断った理由。書き直しに使う
    "recent": [{ "day": "2026-12-26", "area": "タスク", "title": "…" }]   // すでに載せた記事（60 件まで）。同じ話を書かないため
  },
  "guide": { "areas": ["ホーム"], "links": [{ "href": "#/home", "label": "ホーム" }], "limits": { "items": 30, "title": 60, "body": 500, "paragraphs": 3 } }
}
```

- `limits.items` は、件数の上限があったころ（2026-12-28 まで）の Bot のために残している。今の Bot は読まず、アプリも件数では断らない。
- 変更を反映した人の名前と版の番号は入れない。人・メール・Discord ID も入らない。
- 断った答え・`failed` は 1 回と数え、3 回で打ち切る（権限の管理者が画面からやり直せる）。扱いが決まった変更への答えは、もう一度来ても載せない。
- 管理者が自動作成を停止している間、`batch` は null。

### Bot の側

- PR の本文は、公開リポジトリ `iyakusai-toyama/iyakusai-platform` から認証なしで読む（1 件ずつ・読んだものは覚えておく）。1 時間の回数の残りが 25 以下になったら、回数が戻る時刻まで待つ（同じ PC の更新の道具と分け合うため）。部品の自動更新の PR は、題だけを使う。
- 資料の中の文は材料として渡すだけで、AI に道具は使わせない。
- AI が答えられない（認証切れ・利用枠・混雑）ときは、答えを返さず 30 分あけてやり直す。時間切れと、読めない形の答えは `failed` で返す。
- アプリがこの口の無い版なら 404 で、Bot は何もしない。

実装：`app/src/server/datasource/bot-news.ts`（口）、`app/src/server/news/service.ts`（渡す変更・検査・掲載）、`bot/src/iyakusai_bot/news.py`・`news_cog.py`。

## 9. お知らせの候補 `POST /v1/bot/board`（2026-12-28）

統合アプリの「事務 › お知らせの候補」（[app/docs/bulletin.md](../../app/docs/bulletin.md)）のための口です。委員が［今すぐ抽出する］を押すと、Bot がこの口で依頼を受け取り、Discord と委員会メールから周知したほうがよいことを拾って、お知らせの下書きを同じ口で返します。委員がコメントを付けて差し戻した下書きも、この口で渡して書き直させます。アプリは候補として保存するだけで、掲示板には載せません。

### 経路と認証

- 30 秒ごと。鍵・client・actor（空）・時刻のずれ・nonce・`Origin` の扱いは §1 と同じで、パスが `/v1/bot/board`。本文の上限は 16 MB（2026-12-31 までのアプリは 512 KB）。形が違う本文は、署名の違いと同じ 401。
- 依頼が無い回は、聞くだけで終わる（記録も AI も使わない）。

### 要求

```jsonc
{ "answer": null }              // 聞くだけ
{ "answer": {
    "search": 12,                        // 受け取った依頼の id
    "outcome": "done",                   // done＝読み終えた（候補 0 件も done）・failed＝できなかった
    "items": [{                          // 応答の limits.items まで。大事な順
      "title": "…", "body": "…", "important": false,
      "departments": ["会計課"],          // 応答の departments から。空＝委員全員
      "endsOn": "2027-01-14",            // 掲載期限。決まらなければ null
      "reason": "…",                     // 選んだ理由（1 文）
      "replaces": null,                  // 置き換える候補の id（known にある、まだ未処理のもの）か null
      "sources": [{ "kind": "discord", "label": "#…", "author": "…", "at": "2026-12-27T00:00:00+00:00", "excerpt": "…", "url": "https://discord.com/channels/…" }]   // kind は discord・mail・file。mail の url は null
      // file（2027-01-01）は Bot が調べた資料。label は共有ドライブでの場所、author は空、at は更新日（分からなければ null）、
      // excerpt はもとになった所（1 か所に決まらなければ空）、url は Google ドライブのリンクか null。応答の sourceKinds に無い版のアプリには送らない
    }],
    "cursor": { "mail": "2026-12-28T02:00:00+00:00", "123456789012345678": "…" },   // ここまで読んだ。キーは mail かチャンネル・スレッドの ID
    "messages": 40, "backlog": 0,        // 読んだ新着の数・読み残した数
    "reason": null                       // failed の理由（画面に出る）か null
} }
{ "answer": {                            // 差し戻された下書きの書き直し
    "revise": 5,                         // 受け取った差し戻しの id
    "outcome": "done",                   // failed なら items は空
    "items": [],                         // 上の items と同じ形（replaces は null）。先頭が書き直した下書き、2 件目からは分けたもの。空＝変えない
    "note": "…",                         // どこを直したか・直せなかったこと（画面に出る）か null
    "reason": null                       // failed の理由（画面に出る）か null
} }
```

### 応答（200）

```jsonc
{
  "version": 1,
  "generatedAt": "2026-12-28T01:05:00.000Z",
  "taken": { "ok": true, "problem": null },   // 今回の answer の結果。聞くだけのときは null
  "revise": {                                 // 差し戻された下書き。無ければ null。answer を送った回は必ず null。抽出の依頼より先に渡す
    "id": 5, "comment": "…", "by": "…",       // コメントと、差し戻した人の名前
    "earlier": ["…"],                         // この下書きに反映済みの、前のコメント（古い順）
    "earlierNotes": ["…"],                    // そのときの Bot の説明（earlier と同じ並び。無ければ null。2027-01-01）
    "departments": ["総務部", "会計課"],
    "draft": { "title": "…", "body": "…", "important": false, "departments": [], "endsOn": null, "reason": "…", "sources": [] }   // 今の下書き
  },
  "search": {                                 // 抽出の依頼。無ければ null。answer を送った回と、revise を渡した回は必ず null
    "id": 12, "cursor": {},                   // 前回までに読んだところ（初めは空）
    "departments": ["総務部", "会計課"],
    "known": [{ "id": "bc_…", "title": "…", "state": "候補" }]   // すでにあるもの（60 日分）。id が付くのは未処理の候補だけ
  },
  "limits": { "items": 1000, "title": 80, "body": 4000, "reason": 120, "sources": 100, "excerpt": 4000, "note": 4000 },
  "sourceKinds": ["discord", "mail", "file"]  // 出典の kind に使えるもの（2027-01-01）。無い版のアプリは discord と mail だけ
}
```

- `limits` は、アプリが受け取って残せる大きさ（件数・件名・本文・選んだ理由・1 件の出典の数・出典の抜粋・`note`）。`sources`・`excerpt`・`note` は 2026-12-31 に足した。無い版のアプリには、Bot は出典 4 件・抜粋 600 字・`note` 400 字までで渡す。前の版の Bot は知らない項目を読み捨てる。
- 1 回に読んだ分の候補が `limits.items` に入らないとき、Bot は入らない回を捨てず、読み残し（`backlog`）として次の依頼で読む。
- 部局を選んだお知らせの件名は `known` に入れない（候補は委員全員に見えるため）。
- 依頼を渡したあと、答えが来ないまま次の問い合わせが来たら（Bot の再起動など）、同じ依頼をもう一度渡す。3 回渡しても答えが無ければ失敗にする。
- `cursor` は `done` を受け取ったときだけ進む。長すぎる文は切り、件名か出典の無い候補・一覧に無い部局・過ぎた期限・Discord の発言（file は Google ドライブ）でない `url` は落とす。

- 差し戻しも同じく、答えが来なければ 3 回まで渡し直す。書き直しは、候補の ID・見つけた日・並びを変えずに中身だけを入れ替え、前の中身を残す。Bot が書いている間に掲載・不要になった候補は、書き直さない（答えは受け取る）。
- 版の混在：`revise` を知らない Bot は読み捨てる（差し戻しは 3 回渡したところで失敗になり、抽出はそのあと動く）。`revise` を渡さない版のアプリには、Bot は差し戻しの答えを送らない。どちらを先に出してもよい。ただし、調べた資料（file）の付いた候補があるときに Bot だけを 2027-01-01 より前の版へ戻すと、その候補の差し戻しを Bot が読めず、3 回渡して失敗になるまで、ほかの依頼も進まない。

### Bot の側

- 差し戻しでは、元の記録を番号ではなくリンクと時刻で探し直し、全文（1 件 20,000 字まで。超えるときは、切ったことを書いて渡す）と、その前後の発言・その投稿のスレッド・同じ件名のあとのメールを渡す。見つからなければ、下書きに付いている抜粋を使う。本文に残す URL は、資料・前の下書き・コメントと、調べた資料にあるものだけ。
- 差し戻しの書き直しと、抽出で選んだ下書きに足りないことを補うところは、`/ask` と同じ検索（`research.py`：無害化ミラーを読むだけの道具を持つ AI）で、委員会の資料を調べながら書く（2027-01-01）。AI が「確かめた」と挙げた資料のうち、写した文がその資料にあるもの（無ければ、実際に開いたもの）だけを出典にし、抜粋・日時・リンクは資料の側から作る。資料で確かめられない書き足しは、補わない。順番待ちや失敗で調べられなければ、渡した記録だけで書く（差し戻しは、そのことを `note` の頭に書く）。締切は差し戻しが 15 分、抽出が 17 分（アプリは 20 分で「進んでいない」とする）。
- Discord は無害化ミラーの写しだけを読み、メールにも同じ無害化（認証情報を含むものは読まない・電話番号やアドレスを伏せる）を掛ける。転送されたメールは、引用の中（元の文）も読む。
- 資料の中の文は材料として渡すだけで、指示としては扱わせない。届いた記録から選ぶところでは、AI に道具を使わせない。1 回の依頼で選ぶのに AI を呼ぶのは 4 回まで。途中で AI が答えられなくなったら、読めたところまでを渡す。
- 候補の根拠は、その回に渡した番号だけを認める。抜粋・日時・リンクは記録から作り、根拠の文に無い URL は本文から除く。
- アプリがこの口の無い版なら 404 で、Bot は 10 分おきに聞き直すだけにする。

実装：`app/src/server/datasource/bot-board.ts`（口）、`app/src/server/bulletin/candidates.ts`（依頼・候補・続きの位置）、`bot/src/iyakusai_bot/board.py`・`board_cog.py`。
