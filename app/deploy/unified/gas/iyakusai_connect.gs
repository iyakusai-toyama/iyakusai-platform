/**
 * 医薬祭 委員会アプリ 送信の依頼  iyakusai_connect.gs  (Google Apps Script)
 * ------------------------------------------------------------------------------
 * GAS（フォームの受付など）から、委員会アプリにメールと公式LINE の送信を頼む。
 * 送るのはアプリなので、このスクリプトに Gmail や LINE の権限は要らない。
 *
 *   sendMail({ to: 'a@partner.example', subject: '件名', body: '本文' });
 *   sendLine({ name: '合成 太郎', body: '本文' });
 *
 * 設置
 *   1. アプリの「設定 › 外部との連携」で連携を作成し、出てきたキーをコピーする。
 *   2. Apps Script の「プロジェクトの設定 › スクリプト プロパティ」に、次の名前でキーを保存する。
 *      メール：IYAKUSAI_MAIL_KEY  ／  公式LINE：IYAKUSAI_LINE_KEY
 *      コードやシートには書かない（スクリプトやシートを見られる人が、委員会の名前で送信できてしまう）。
 *      スクリプト プロパティのキーは、このスクリプトを編集できる人も見られる。シートから開いたスクリプトなら、
 *      シートを編集できる人全員。編集できる人を、キーを知ってよい人だけにする。
 *   3. このファイルを Apps Script に貼り付け、checkConnection を 1 回実行する（何も送信しない）。
 *
 * どう送信されるか（すぐに送信するか、人が確認してから送信するか）は、アプリの連携の設定で決まる。
 * 送信できなかったものはアプリの「連携からの送信待ち」に残る。このスクリプトから送り直さなくてよい。
 */

// ============================ 設定 ============================
// アプリのアドレス。「設定 › 外部との連携」からコピーしたコードには、もう入っている。
const IYAKUSAI_APP = 'https://app.example.org';
// ==============================================================

const IYAKUSAI_KEYS = { mail: 'IYAKUSAI_MAIL_KEY', line: 'IYAKUSAI_LINE_KEY' };
/** つながらないときに待つ時間（ミリ秒）。同じ依頼番号でもう一度頼むので、二重には送信されない。 */
const IYAKUSAI_WAITS_MS = [2000, 5000, 15000, 30000];

/**
 * メールの送信を頼む。
 *   to       宛先。文字列か、文字列の配列（1 通を全員に送る。1 人ずつ送るときは、人数分呼ぶ）
 *   subject  件名
 *   body     本文（書いたとおりに送信する。署名は付かない）
 *   requestId（任意）依頼番号。同じ番号でもう一度頼んでも 1 回しか送信しない
 * このほか（cc・添付など）は指定できない。
 * 返り値の status：sending 送信中・sent 送信済み・waiting アプリで確認待ち・approval 承認待ち・
 *                unknown 送信できたか不明・discarded アプリで破棄
 */
function sendMail(message) {
  return askIyakusai_('mail', message, ['requestId', 'to', 'subject', 'body']);
}

/**
 * 公式LINE の送信を頼む。name は、アプリの公式LINE に出ている会話の名前・LINE の名前・ラベルのどれか。
 * 1 人に決まらないときは送信せず、アプリの「連携からの送信待ち」で相手を選べる。
 */
function sendLine(message) {
  return askIyakusai_('line', message, ['requestId', 'name', 'body']);
}

/** 接続の確認だけ（何も送信しない）：キーが保存されていて、アプリに通じるか。 */
function checkConnection() {
  Object.keys(IYAKUSAI_KEYS).forEach(function (kind) {
    const key = iyakusaiKey_(kind);
    if (!key) {
      Logger.log('%s：キー（%s）は保存されていません。使わないなら、このままで構いません。', kind, IYAKUSAI_KEYS[kind]);
      return;
    }
    const res = fetchIyakusai_(kind, key, null);
    const answer = readIyakusai_(res);
    Logger.log('%s：%s', kind, res.getResponseCode() === 200 ? '使えます（連携「' + answer.name + '」、送信元「' + answer.from + '」、' + (answer.mode === 'automatic' ? '自動で送信' : '人が確認して送信') + '）。' : '使えません。' + (answer.message || 'アプリに通じませんでした（応答 ' + res.getResponseCode() + '）。アドレスを確認してください。'));
  });
}

/**
 * 例：フォームに回答した人へ、受付のメールを送る。
 * フォームの回答のシートで「拡張機能 › Apps Script」を開いてこのファイルを貼り付け、
 * トリガーの追加で「sendFormReceipt」「スプレッドシートから」「フォーム送信時」を選ぶ。
 * 'メールアドレス'・'団体名' は、自分のフォームの質問の名前に変える。
 *
 * フォームには誰でも、他人のアドレスと好きな文を書ける。委員会の名前で関係ない人に送らされないように、
 * 1 件の回答で送る相手は 1 人だけにし、回答の文は名前のほかはメールに入れない。回答の控えを送りたいときは、
 * 連携を「人が確認して送信」にする。
 */
function sendFormReceipt(e) {
  const answer = function (question) {
    return ((e.namedValues[question] || [''])[0] || '').trim();
  };
  const to = answer('メールアドレス');
  if (!to) return;
  // 「a@partner.example, b@partner.example」のような回答では送らない（実行の記録に残る）。
  if (!/^[^\s@,;、，；<>"]+@[^\s@,;、，；<>"]+$/.test(to)) throw new Error(e.range.getRow() + ' 行目の回答は、メールアドレスを 1 人分として読めないため、受付のメールを頼んでいません。');
  const group = answer('団体名').replace(/\s+/g, ' ');
  sendMail({
    // 同じ回答でトリガーが 2 回動いても、1 通しか送信しない。
    requestId: 'form ' + e.range.getSheet().getSheetId() + ' ' + e.range.getRow() + ' ' + e.values[0],
    to: to,
    subject: '【受付】お申し込みを受け付けました',
    // リンクの入った名前は載せない。
    body: (group && !/https?:|www\./i.test(group) ? group + ' 様\n\n' : '') + 'お申し込みを受け付けました。\n内容を確認のうえ、担当者からご連絡します。\n\n富山大学 医学薬学祭実行委員会',
  });
}

// ---------------------------------------------------------------- ここから下は変えなくてよい

function iyakusaiKey_(kind) {
  return (PropertiesService.getScriptProperties().getProperty(IYAKUSAI_KEYS[kind]) || '').trim();
}

/** request が null なら、キーの確認だけ。 */
function fetchIyakusai_(kind, key, request) {
  const options = { method: request ? 'post' : 'get', headers: { Authorization: 'Bearer ' + key }, muteHttpExceptions: true, followRedirects: false };
  if (request) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(request);
  }
  return UrlFetchApp.fetch(IYAKUSAI_APP + '/v1/connect/' + kind, options);
}

/** アプリの手前のサーバーが答えたときは、JSON ではない。 */
function readIyakusai_(res) {
  try {
    return JSON.parse(res.getContentText()) || {};
  } catch (err) {
    return {};
  }
}

function askIyakusai_(kind, message, fields) {
  const extra = Object.keys(message).filter(function (field) { return fields.indexOf(field) < 0; });
  if (extra.length > 0) throw new Error('指定できない項目があります：' + extra.join('、') + '。指定できるのは ' + fields.join('・') + ' です。');
  const request = Object.assign({}, message);
  const key = iyakusaiKey_(kind);
  if (!key) throw new Error('スクリプト プロパティに ' + IYAKUSAI_KEYS[kind] + ' がありません。アプリの「設定 › 外部との連携」で発行したキーを保存してください。');
  request.requestId = String(request.requestId || Utilities.getUuid());
  let trouble = '';
  for (let i = 0; ; i++) {
    let res = null;
    try {
      res = fetchIyakusai_(kind, key, request);
    } catch (err) {
      trouble = String((err && err.message) || err);
    }
    if (res) {
      const code = res.getResponseCode();
      const answer = readIyakusai_(res);
      if (code === 202) return answer;
      // どの項目が誤りかは details に入っている。
      const details = Array.isArray(answer.details) ? answer.details.map(function (d) { return d.message; }) : [];
      trouble = [answer.message || '応答 ' + code].concat(details).join(' ');
      // 混んでいる・止まっているときだけ、もう一度頼む。断られたものは、頼み直しても同じになる。
      if (code !== 408 && code !== 429 && code < 500) break;
    }
    if (i >= IYAKUSAI_WAITS_MS.length) break;
    Utilities.sleep(IYAKUSAI_WAITS_MS[i]);
  }
  // 実行の記録に残り、トリガーの失敗の知らせも届く。
  throw new Error('アプリに送信を頼めませんでした：' + trouble);
}
