import { describe, expect, it } from 'vitest';
import type { ReceiptView } from '../../src/shared/api.js';
import type { MailSendOptions } from '../../src/shared/mailbox.js';
import { addresseeName, botReplyRequest } from '../../src/shared/mailHandoff.js';
import { withoutQuotedHistory } from '../../src/shared/quotedHistory.js';
import { replyDraft, withBotDraft } from '../../src/client/components/mailDrafts.js';

// A reply written in the compose window and the Bot's draft for it (2026-12-07): the Bot is given the message without
// the earlier mail under it, 相手 is the author's name as a 宛名, and a reply keeps its own subject. Synthetic mail only;
// the shapes of the headers are the ones found in the committee's mail (Outlook, Gmail in English and Japanese, Apple Mail).

const box = { id: 'desk', name: '一般窓口', address: 'desk@committee.example' };
const options: MailSendOptions = {
  enabled: true,
  from: [{ mailboxId: 'desk', name: '一般窓口', address: box.address }],
  fromName: '合成実行委員会',
  bcc: 'archive@committee.example',
  maxAttachmentBytes: 1024,
  maxRecipients: 50,
  senderName: '合成 太郎',
};

function receipt(text: string, changes: Partial<ReceiptView> = {}): ReceiptView {
  return {
    receiptId: 'rc_0000000000000001',
    threadId: 'th_0000000000000001',
    mailbox: box,
    mailboxes: [box],
    access: 'read',
    receivedAt: '2026-11-19T00:47:29.000Z',
    subject: '書類の受け渡しについて',
    from: { name: '取引先 担当', address: 'person@partner.example' },
    to: [{ name: null, address: box.address }],
    cc: [],
    text,
    hasHtml: false,
    sanitizedHtml: null,
    blockedRemoteResources: 0,
    attachments: [],
    triage: { version: 1, status: 'unhandled', assignee: null, labels: [] },
    notes: [],
    history: [],
    ...changes,
  } as ReceiptView;
}

const OWN = '書類は秘書に預けていただけますか。\n16時までなら毎日おります。\n\n取引先 担当';
const EARLIER = '先日はご返信が遅くなり、大変失礼いたしました。\n書類をお持ちしたく存じます。';

describe('withoutQuotedHistory', () => {
  it.each([
    ['Outlook', `-----Original Message-----\nFrom: 合成実行委員会 <desk@committee.example>\nSent: Friday, December 4, 2026 2:01 AM\nSubject: 書類\n\n${EARLIER}`],
    ['Outlook, spaced', `----- Original Message -----\nFrom: desk@committee.example\n\n${EARLIER}`],
    ['Outlook without the separator', `From: 合成実行委員会 <desk@committee.example>\nSent: Friday, December 4, 2026 2:01 AM\nTo: person@partner.example\n\n${EARLIER}`],
    ['Outlook on the web', `________________________________\n差出人: 合成実行委員会 <desk@committee.example>\n送信日時: 2026年12月4日 2:01\n\n${EARLIER}`],
    ['Gmail in English', `On 2026/11/28 17:58, 合成実行委員会 wrote:\n\n> ${EARLIER}`],
    ['Gmail in English, wrapped', `On Sat, Nov 28, 2026 at 5:58 PM 合成実行委員会 <desk@committee.example>\nwrote:\n\n> ${EARLIER}`],
    ['Gmail in Japanese', `2026年11月28日(土) 17:58 合成実行委員会 <desk@committee.example>:\n\n> ${EARLIER}`],
    ['Apple Mail', `2026/11/28 17:58、合成実行委員会 <desk@committee.example>のメール:\n\n> ${EARLIER}`],
    ['a forward under the text', `---------- Forwarded message ---------\nFrom: 誰か <someone@partner.example>\n\n${EARLIER}`],
  ])('cuts the earlier mail under a header (%s)', (_shape, history) => {
    expect(withoutQuotedHistory(`${OWN}\n\n${history}\n`)).toBe(OWN);
  });

  it('keeps a message without such a header, and lines that only look alike', () => {
    const plain = `${OWN}\n\n2026年12月1日の予定:\n・10時 打ち合わせ\nFrom: の欄は空けておいてください。`;
    expect(withoutQuotedHistory(plain)).toBe(plain);
  });

  it('keeps a message that is nothing but the earlier mail (a forward without words, or an answer written under it)', () => {
    const forward = `---------- Forwarded message ---------\nFrom: 誰か <someone@partner.example>\n\n${EARLIER}`;
    expect(withoutQuotedHistory(forward)).toBe(forward);
  });
});

describe('the Bot is given the message answered, without the earlier mail', () => {
  it('drops the committee’s earlier mail under an Outlook header (2026-12-03: the Bot apologised again for it)', () => {
    const request = botReplyRequest(receipt(`${OWN}\n\n-----Original Message-----\nFrom: 合成実行委員会 <desk@committee.example>\nSent: Friday, December 4, 2026 2:01 AM\n\n${EARLIER}`));
    expect(request.received).toBe(OWN);
    expect(request.cut).toBe(false);
  });

  it('drops quoted lines marked with a full-width mark too', () => {
    const marked = EARLIER.split('\n').map((l) => `＞ ${l}`).join('\n');
    expect(botReplyRequest(receipt(`${OWN}\n${marked}`)).received).toBe(OWN);
  });
});

describe('相手 is the author as a 宛名', () => {
  it('adds 様 unless the name already has an honorific, and never gives an address', () => {
    expect(addresseeName('取引先 担当')).toBe('取引先 担当 様');
    expect(addresseeName('合成 花子先生')).toBe('合成 花子先生');
    expect(addresseeName('学務課 御中')).toBe('学務課 御中');
    expect(addresseeName('person@partner.example')).toBe('');
    expect(addresseeName(null)).toBe('');
  });

  it('takes the author out of the name Google Groups give ("\'名前\' via 一般窓口")', () => {
    expect(addresseeName("'取引先 担当' via 一般窓口")).toBe('取引先 担当 様');
    const via = receipt(OWN, { viaGroup: true, from: { name: "'取引先 担当' via 一般窓口", address: box.address }, originalFrom: { name: '取引先 担当（営業部）', address: 'person@partner.example' } });
    expect(botReplyRequest(via).to).toBe('取引先 担当（営業部） 様');
    expect(botReplyRequest({ ...via, originalFrom: null }).to).toBe('取引先 担当 様');
  });
});

describe('a reply keeps its own subject when the Bot draft is put in', () => {
  it('keeps "Re: " and the subject answered, and puts the body above the quote', () => {
    const reply = replyDraft(options, receipt(OWN), 'reply');
    const put = withBotDraft(options, reply, { subject: '書類の持参について', body: '取引先 担当 様\n\n承知いたしました。' });
    expect(put.subject).toBe('Re: 書類の受け渡しについて');
    expect(put.body.startsWith('取引先 担当 様\n\n承知いたしました。')).toBe(true);
    expect(put.body).toContain('> 書類は秘書に預けていただけますか。');
  });

  it('keeps it for a reply opened from a draft whose message could not be read again (no quote)', () => {
    const put = withBotDraft(options, { mailboxId: 'desk', subject: 'Re: 書類の受け渡しについて', replyToReceiptId: 'rc_0000000000000001' }, { subject: '別の件名', body: '本文' });
    expect(put.subject).toBe('Re: 書類の受け渡しについて');
  });

  it('new mail takes the Bot’s subject as before', () => {
    expect(withBotDraft(options, { mailboxId: 'desk', subject: '' }, { subject: '書類の持参について', body: '本文' }).subject).toBe('書類の持参について');
  });
});
