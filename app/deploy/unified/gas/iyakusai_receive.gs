/**
 * 医薬祭 委員会アプリ 受信・送信の知らせを受け取る  iyakusai_receive.gs  (Google Apps Script)
 * ------------------------------------------------------------------------------
 * アプリがメールや公式LINE を受信・送信したときに、この GAS に知らせる。
 * 何をするかは、いちばん上の onIyakusaiEvent に書く（下の例は、シートに 1 行ずつ書き足す）。
 *
 * 設置
 *   1. Google スプレッドシートの「拡張機能 › Apps Script」に、このファイルを貼り付ける。
 *   2. prepareSheet を 1 回実行する（書き足すシートを用意し、どのスプレッドシートかを覚える）。
 *   3. 「デプロイ › 新しいデプロイ › ウェブアプリ」を選び、
 *      「次のユーザーとして実行」を「自分」、「アクセスできるユーザー」を「全員」にしてデプロイする。
 *      （「全員」でも、下のキーで署名を確かめるので、アプリ以外からの知らせは受け取らない）
 *   4. 出てきた URL（/exec で終わる）を、アプリの「設定 › 外部との連携 › GAS に知らせる」に貼り付けて作成する。
 *   5. 出てきたキーを、Apps Script の「プロジェクトの設定 › スクリプト プロパティ」に
 *      IYAKUSAI_EVENT_KEY という名前で保存する。コードやシートには書かない。
 *      スクリプト プロパティのキーは、このスプレッドシートを編集できる人も見られる（コードも直せる）。
 *      編集できる人を、知らせの中身を見てよい人だけにする。
 *   6. アプリの［試しに知らせる］を押す。
 * コードを直したあとは「デプロイ › デプロイを管理 › 編集 › バージョン：新バージョン」でデプロイし直す（URL は変わらない）。
 */

/**
 * 知らせが届くたびに呼ばれる。event の中身：
 *   kind  mail.received 受信したメール・mail.sent 送信したメール・line.received／line.sent 公式LINE
 *   at    受信・送信した時刻（ISO 8601）    url  アプリで開くアドレス（無いときは null）    id  知らせの番号
 *   mail  { mailboxes, from: { name, address }, to: [...], cc: [...], subject, threadId, body, attachments }
 *   line  { account, name, conversationId, type, body }
 * body（本文）と attachments（添付の名前）は、アプリで「本文も」を選んだときだけ入る。
 * ここでエラーになると、アプリはあとで同じ知らせを送り直す。
 * 注意：ここから sendMail で返事を送ると、その送信がまた mail.sent として届く。返事は mail.received のときだけにする。
 */
function onIyakusaiEvent(event) {
  // ウェブアプリとして動くときは「いま開いているスプレッドシート」が無いので、prepareSheet で覚えた ID で開く。
  const id = PropertiesService.getScriptProperties().getProperty('IYAKUSAI_SHEET_ID');
  if (!id) throw new Error('書き足すシートが用意されていません。Apps Script で prepareSheet を 1 回実行してください。');
  const sheet = noticeSheet_(SpreadsheetApp.openById(id));
  const kinds = { 'mail.received': 'メール受信', 'mail.sent': 'メール送信', 'line.received': 'LINE 受信', 'line.sent': 'LINE 送信' };
  const mail = event.mail;
  const partner = !mail ? event.line.name : event.kind === 'mail.sent' ? mail.to.map(personText_).join('、') : personText_(mail.from);
  const body = (mail || event.line).body || '';
  sheet.appendRow([new Date(event.at), kinds[event.kind], cellText_(partner), cellText_(mail ? mail.subject : ''), cellText_(body), event.url || '']);
}

/** 最初に 1 回だけ実行する：書き足すシートを用意し、このスプレッドシートの ID をスクリプト プロパティに保存する。 */
function prepareSheet() {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  if (!book) throw new Error('スプレッドシートの「拡張機能 › Apps Script」から開いたスクリプトで実行してください。');
  PropertiesService.getScriptProperties().setProperty('IYAKUSAI_SHEET_ID', book.getId());
  noticeSheet_(book);
  Logger.log('「%s」のシート「アプリからの知らせ」に書き足します。', book.getName());
}

function noticeSheet_(book) {
  const sheet = book.getSheetByName('アプリからの知らせ') || book.insertSheet('アプリからの知らせ');
  if (sheet.getLastRow() === 0) sheet.appendRow(['日時', '種類', '相手', '件名', '本文', 'アプリで開く']);
  return sheet;
}

function personText_(person) {
  return person.name ? person.name + ' <' + person.address + '>' : person.address;
}

/** 外から来た文を、数式・数値・日付ではなく文字として書く（先頭の ' はセルに出ない）。1 つのセルに入るのは 5 万文字まで。 */
function cellText_(value) {
  const text = value.length > 49000 ? value.slice(0, 49000) + '…（続きはアプリで）' : value;
  return text && "'" + text;
}

// ============ ここから下は変えない ============

/** 受け取ったことを覚えておく時間（秒）。返事が届かずにもう一度来た知らせを、2 回処理しない。 */
const IYAKUSAI_SEEN_SECONDS = 21600;
/** 署名の時刻とのずれを許す長さ（ミリ秒）。 */
const IYAKUSAI_CLOCK_MS = 600000;

function doPost(e) {
  let answer;
  try {
    answer = receiveIyakusai_(e);
  } catch (err) {
    answer = { ok: false, error: String((err && err.message) || err).slice(0, 200) };
  }
  return ContentService.createTextOutput(JSON.stringify(answer)).setMimeType(ContentService.MimeType.JSON);
}

function receiveIyakusai_(e) {
  const key = PropertiesService.getScriptProperties().getProperty('IYAKUSAI_EVENT_KEY');
  if (!key) return { ok: false, code: 'key' };
  let sent;
  try {
    sent = JSON.parse(e.postData.contents);
  } catch (err) {
    return { ok: false, code: 'signature' };
  }
  if (!sameIyakusai_(signIyakusai_(sent.time + '.' + sent.event, key), String(sent.signature))) return { ok: false, code: 'signature' };
  if (!(Math.abs(Date.now() - Number(sent.time)) < IYAKUSAI_CLOCK_MS)) return { ok: false, code: 'time' };
  const event = JSON.parse(sent.event);
  // キーを持っていることを、アプリに示す。アプリは、それを確かめてから中身を知らせる。
  if (event.kind === 'test') return { ok: true, proof: signIyakusai_('ok.' + sent.time, key) };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return { ok: false, code: 'busy' };
  try {
    const seen = CacheService.getScriptCache();
    if (seen.get(event.id)) return { ok: true };
    onIyakusaiEvent(event);
    seen.put(event.id, '1', IYAKUSAI_SEEN_SECONDS);
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

function signIyakusai_(text, key) {
  return Utilities.computeHmacSha256Signature(text, key.trim())
    .map(function (b) {
      return ('0' + (b & 255).toString(16)).slice(-2);
    })
    .join('');
}

/** 途中で違っても、最後まで比べる。 */
function sameIyakusai_(a, b) {
  let different = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return different === 0;
}
