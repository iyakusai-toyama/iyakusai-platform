# 公開鍵暗号の一覧と、耐量子への移行（2026-12-31）

量子コンピューターで破られる公開鍵暗号（RSA・楕円曲線）を、どこで何のために使っているかの一覧です。共通鍵の暗号（AES-256-GCM）と HMAC は量子計算機にも十分な強さがあるので載せていません。

期限は NIST の [Cryptographic Algorithm Transitions](https://csrc.nist.gov/projects/crypto-transitions)（2026-12-30 更新）によります。

| いつから | 扱い |
|---|---|
| 今 | 384 ビット未満の曲線（P-256・Ed25519・X25519）は非推奨 |
| 2027 年末の後 | 同じ曲線は不可（済んだ署名の検証などを除く） |
| 2028 年末の後 | RSA と、P-384 以上の曲線は非推奨 |
| 2032 年末の後 | 量子に弱い公開鍵暗号は原則として不可（予定） |

移す先は署名が ML-DSA（FIPS 204）、鍵の交換が ML-KEM（FIPS 203）です。

## 一覧

| 場所 | 用途 | 方式 | 耐量子か | 残す理由・期限 |
|---|---|---|---|---|
| ほかのサイトのログイン（`app/src/server/oidc/`） | ID トークンの署名 | ML-DSA-87・ES384・ES256。使う鍵の種類で決まる | ML-DSA-87 の鍵にすれば、はい | 本番の鍵を替えるまでは ES256。**2027 年末まで**に替える（下の手順） |
| パスキー（`app/src/server/discord-auth/mfa/webauthn.ts`） | 2 段階認証の署名 | ML-DSA-87・-65・-44、ES384、RS256、ES256、EdDSA の順に頼む | 端末が対応すれば、はい | 多くの端末は ES256 しか作れない。端末の対応を待つ |
| AI の接続（`app/src/server/mcp/client-auth.ts`） | AI の名乗りの署名の検証 | ML-DSA-87・-65、ES384、PS256、RS256、ES256 | AI の側が対応すれば、はい | 方式は AI の側が選ぶ（ChatGPT は RS256） |
| プッシュ通知（`app/src/server/push/`） | 本文の暗号化と、サーバーの名乗りの署名 | P-256（ECDH・ES256） | いいえ | 規格（RFC 8291・8292）が P-256 だけを決めている。規格とブラウザが変わるまで替えられない。そのため件名は載せず、種類と番号だけを送る（2027-01-01）。件名は、端末がアプリから TLS で取る |
| Claude のトークンの受け口（`ops/claude-token/`・`app/src/server/ops/claude-token.ts`） | トークンを包む | RSA-3072（OAEP・SHA-256） | いいえ | **2028 年末まで**はそのまま使える。それまでに ML-KEM へ移す |
| Google の API（`app/src/server/google/service-account.ts`・`books/sheets.ts`） | サービスアカウントの署名 | RS256（RSA-2048。鍵は Google が作る） | いいえ | Google が決めている。Google の対応を待つ |
| 公開ホストの TLS（前段のプロキシ） | 鍵の交換 | X25519MLKEM768（2026-12-31 に実測） | はい | — |
| 公開ホストの証明書（前段のプロキシ） | サーバーの証明 | Caddy の既定は P-256 | いいえ | 公開の認証局に ML-DSA の証明書はまだ無い。P-384 にはできる（下） |
| アプリから外への TLS | 鍵の交換 | Node 26（同梱の OpenSSL 3.5）の既定が X25519MLKEM768 | 相手が対応すれば、はい | — |
| Bot・収集・ホストの道具の TLS（Python） | 鍵の交換と、Bot ホストの口の証明書 | その機械の OpenSSL による。3.5 より前（Debian bookworm は 3.0）は X25519 か P-256 | 3.5 以上なら、はい | OS を上げるときに移る（下） |

SSH の鍵を作る・種類を限る手順やコードは、このリポジトリにはありません。

## 本番で移すとき

### ID トークンの署名（ES256 → ML-DSA-87）

依頼する側（WebGenEngine）が ML-DSA-87 を検証できる版になってから、使う鍵を替えます。手順は [app/docs/oidc.md](../app/docs/oidc.md) の「鍵の入れ替え」です。依頼する側が ML-DSA-87 に対応できないあいだは、`--alg ES384` の鍵にすれば 2028 年末まで使えます。新しい鍵を足したあとでアプリを前の版に戻すときは、先にその鍵を外します（同じ文書）。

### パスキー

することはありません。登録済みのパスキーはそのまま使え、新しく登録するときに端末が作れるいちばん強い方式になります。端末が対応したら、登録し直すと移ります。

### 証明書の鍵を P-384 にする（提案。本番では試していない）

Caddy の設定はこのリポジトリに無いので、変えていません。全体の設定に次の 1 行を足すと、次に取る証明書から P-384 になります。手元の Caddy 2.11.2 で確かめたところ、新しく取る証明書は P-384 になり、保存済みの P-256 の証明書は次の更新までそのまま使われました。P-384 の証明書を読めない相手（古い機器など）が無いか、先に確かめます。

```caddyfile
{
    key_type p384
}
```

### Python の側の OpenSSL

| 場所 | 土台 | OpenSSL |
|---|---|---|
| `ops/catalog/Dockerfile`（資料の目録） | `python:3.12-slim`（今は Debian trixie） | 3.5 系。動かすときは外につながない |
| `app/deploy/minutes-worker/`（文字起こし） | `python:3.12-slim`（同じ） | 3.5 系 |
| `bot/`・`collectors/`・`ops/` のホストで動く道具 | その機械の Python | `python3 -c "import ssl; print(ssl.OPENSSL_VERSION)"` で確かめる。本番の版は確かめていない |

`app/deploy/unified/Dockerfile` は Debian bookworm（OpenSSL 3.0）ですが、アプリは Node に同梱の OpenSSL 3.5 を使うので、Debian の側は使いません。
