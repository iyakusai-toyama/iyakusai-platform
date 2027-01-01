import { describe, expect, it } from 'vitest';
import type { ReceiptView } from '../../src/shared/api.js';
import type { MailSendOptions } from '../../src/shared/mailbox.js';
import { addressesIn, domainsIn, NO_SENDER } from '../../src/shared/mailAddress.js';
import { replyDraft, savedReplyNotice } from '../../src/client/components/mailDrafts.js';

// Where a reply goes (2026-11-27). A reply to mail a Google Group passed on ("'名前' via システム課" <system@…>) once went
// back to the committee's own group and never reached the sender. Synthetic addresses only.

const GROUP = 'system@committee.example';
const OWN = 'adm@committee.example';
const AUTHOR = { name: '取引先 担当', address: 'person@partner.example' };
const DESK = { name: null, address: 'desk@partner.example' };

const options: MailSendOptions = {
  enabled: true,
  from: [
    { mailboxId: 'system', name: 'システム課', address: GROUP },
    { mailboxId: 'adm', name: '大学窓口', address: OWN },
  ],
  fromName: '合成実行委員会',
  bcc: 'archive@committee.example',
  maxAttachmentBytes: 1024,
  maxRecipients: 50,
  senderName: '合成 太郎',
};

function receipt(over: Partial<ReceiptView>): ReceiptView {
  return {
    receiptId: 'rc_0000000000000001',
    threadId: 'th_0000000000000001',
    mailbox: { id: 'system', name: 'システム課', address: GROUP },
    mailboxes: [{ id: 'system', name: 'システム課', address: GROUP }],
    access: 'read',
    receivedAt: '2026-11-19T00:47:29.000Z',
    subject: '[IT] RE: お問い合わせの件',
    from: { name: "'取引先 担当' via システム課", address: GROUP },
    to: [{ name: null, address: GROUP }],
    cc: [DESK],
    text: '本文',
    hasHtml: false,
    sanitizedHtml: null,
    blockedRemoteResources: 0,
    attachments: [],
    triage: { version: 1, status: 'unhandled', labels: [], assignee: null },
    notes: [],
    history: [],
    ...over,
  } as ReceiptView;
}

describe('replyDraft', () => {
  it('answers mail a group passed on to its author (Reply-To), never to the group', () => {
    const via = receipt({ viaGroup: true, replyTo: [AUTHOR], originalFrom: AUTHOR });
    const reply = replyDraft(options, via, 'reply');
    expect(reply.to).toBe('取引先 担当 <person@partner.example>');
    expect(reply.cc).toBe('');
    expect(reply.viaGroupAddress).toBe(GROUP);
    expect(reply.notice).toBeUndefined();
    // To all: the other people it went to stay in CC; the group (this person's own From) does not.
    expect(replyDraft(options, via, 'replyAll')).toMatchObject({ to: '取引先 担当 <person@partner.example>', cc: 'desk@partner.example' });
  });

  it('does not take group mail for the committee own mail when the person writes from that group', () => {
    // Written to the group and someone else: the author is the answer, the other person stays in CC for all.
    const via = receipt({ viaGroup: true, replyTo: [AUTHOR], originalFrom: AUTHOR, to: [{ name: null, address: GROUP }, DESK], cc: [] });
    expect(replyDraft(options, via, 'reply')).toMatchObject({ to: '取引先 担当 <person@partner.example>', cc: '' });
    expect(replyDraft(options, via, 'replyAll')).toMatchObject({ to: '取引先 担当 <person@partner.example>', cc: 'desk@partner.example' });
    // Without the headers: To stays empty with the notice, not the other person.
    expect(replyDraft(options, { ...via, replyTo: undefined, originalFrom: undefined }, 'reply')).toMatchObject({ to: '', notice: expect.stringContaining(GROUP) });
  });

  it('uses X-Original-From when Reply-To names only the group', () => {
    const via = receipt({ viaGroup: true, replyTo: [{ name: 'システム課', address: GROUP }], originalFrom: AUTHOR });
    expect(replyDraft(options, via, 'reply').to).toBe('取引先 担当 <person@partner.example>');
  });

  it('leaves To empty with a notice when the author of group mail is not known (mail stored before 2026-11-27)', () => {
    const reply = replyDraft(options, receipt({ viaGroup: true }), 'replyAll');
    expect(reply.to).toBe('');
    expect(reply.cc).toBe('desk@partner.example');
    expect(reply.notice).toContain(GROUP);
    expect(reply.viaGroupAddress).toBe(GROUP);
  });

  it('answers other mail at Reply-To when it names someone else, otherwise at From', () => {
    const direct = receipt({ from: AUTHOR, to: [{ name: null, address: GROUP }], cc: [], viaGroup: false });
    expect(replyDraft(options, direct, 'reply')).toMatchObject({ to: '取引先 担当 <person@partner.example>' });
    expect(replyDraft(options, { ...direct, replyTo: [DESK] }, 'reply').to).toBe('desk@partner.example');
    // A Reply-To of the committee's own address is not where an answer to someone else's mail goes.
    expect(replyDraft(options, { ...direct, replyTo: [{ name: null, address: OWN }] }, 'reply').to).toBe('取引先 担当 <person@partner.example>');
  });

  it('answers the committee own mail to whom it was sent', () => {
    const own = receipt({ from: { name: '合成実行委員会', address: GROUP }, to: [AUTHOR], cc: [], viaGroup: false });
    expect(replyDraft(options, own, 'reply').to).toBe('取引先 担当 <person@partner.example>');
  });

  it('writes from the mailbox the message was addressed to, not the first one it is in', () => {
    // The group forwards into the other mailbox, so the message is in both; mailbox order puts the other one first.
    const both = [
      { id: 'adm', name: '大学窓口', address: OWN },
      { id: 'system', name: 'システム課', address: GROUP },
    ];
    const admFirst: MailSendOptions = { ...options, from: [options.from[1]!, options.from[0]!] };
    const via = receipt({ viaGroup: true, replyTo: [AUTHOR], mailboxes: both });
    expect(replyDraft(admFirst, via, 'reply').mailboxId).toBe('system');
    const direct = receipt({ from: AUTHOR, to: [{ name: null, address: GROUP }], cc: [], viaGroup: false, mailboxes: both });
    expect(replyDraft(admFirst, direct, 'reply').mailboxId).toBe('system');
    // Addressed to neither: the first mailbox it is in, as before.
    expect(replyDraft(admFirst, { ...direct, to: [DESK] }, 'reply').mailboxId).toBe('adm');
  });
});

// An address that could not be read (2027-01-01, src/shared/mailAddress.ts): never put in a field by the app.
describe('replyDraft for mail with an address that could not be read', () => {
  const WRITTEN = `system@other.example <${AUTHOR.address}>`;
  const unreadFrom = receipt({ from: { name: WRITTEN, address: '' }, to: [{ name: null, address: GROUP }], cc: [], viaGroup: false });

  it('leaves To empty, says so, and offers the addresses written in the sender', () => {
    const reply = replyDraft(options, unreadFrom, 'reply');
    expect(reply.to).toBe('');
    expect(reply.notice).toBe('元のメールの差出人のアドレスを読み取れませんでした。次の表記を確認して、宛先に相手のアドレスを入力してください。');
    expect(reply.unread).toEqual([{ label: '差出人', written: WRITTEN, addresses: ['system@other.example', AUTHOR.address], field: 'to' }]);
    expect(reply.mailboxId).toBe('system');
    // The quote names the sender as written, without empty brackets.
    expect(reply.quote).toContain(`${WRITTEN}:\n`);
  });

  it('answers at a Reply-To that was read, and asks to check it', () => {
    const reply = replyDraft(options, { ...unreadFrom, replyTo: [DESK] }, 'reply');
    expect(reply.to).toBe('desk@partner.example');
    expect(reply.notice).toBe('元のメールの差出人に、読み取れなかったアドレスがあります。宛先には、そのメールの返信先のアドレスが入っています。相手のアドレスか確認してください。');
    expect(reply.unread).toHaveLength(1);
  });

  it('says when it answers at From because Reply-To could not be read', () => {
    const reply = replyDraft(options, receipt({ from: AUTHOR, to: [{ name: null, address: GROUP }], cc: [], viaGroup: false, replyTo: [{ name: 'Help@Shop <help@partner.example>', address: '' }] }), 'reply');
    expect(reply.to).toBe('取引先 担当 <person@partner.example>');
    expect(reply.notice).toBe('元のメールの返信先に、読み取れなかったアドレスがあります。宛先には、そのメールの差出人のアドレスが入っています。相手のアドレスか確認してください。');
    expect(reply.unread).toEqual([{ label: '返信先', written: 'Help@Shop <help@partner.example>', addresses: ['help@partner.example'], field: 'to' }]);
  });

  it('gives the author of group mail as written, once for Reply-To and X-Original-From', () => {
    const entry = { name: 'Tanaka@Sales <person@partner.example>', address: '' };
    const reply = replyDraft(options, receipt({ viaGroup: true, replyTo: [entry], originalFrom: entry }), 'reply');
    expect(reply.to).toBe('');
    expect(reply.notice).toContain(`グループ（${GROUP}）経由で、差出人のアドレスを読み取れませんでした。`);
    expect(reply.unread).toEqual([{ label: '返信先', written: entry.name, addresses: [AUTHOR.address], field: 'to' }]);
  });

  it('names who is missing from CC in a reply to all, and never offers the addresses the person writes from', () => {
    const list = [{ name: `Desk@Festival <${GROUP}>`, address: '' }, { name: 'Boss@Shop <boss@partner.example>', address: '' }];
    const mail = receipt({ from: AUTHOR, to: list, cc: [DESK], viaGroup: false });
    expect(replyDraft(options, mail, 'reply').unread).toBeUndefined();
    expect(replyDraft(options, mail, 'reply').notice).toBeUndefined();
    const all = replyDraft(options, mail, 'replyAll');
    expect(all.cc).toBe('desk@partner.example');
    expect(all.notice).toBe('元のメールの宛先か CC に、アドレスを読み取れなかった人がいます。CC に入れるときは、次の表記から入力してください。');
    expect(all.unread).toEqual([
      { label: '宛先', written: list[0]!.name, addresses: [], field: 'cc' },
      { label: '宛先', written: list[1]!.name, addresses: ['boss@partner.example'], field: 'cc' },
    ]);
  });

  it('names what could not be read of group mail whose Reply-To could', () => {
    const entry = { name: 'Tanaka@Sales <person@partner.example>', address: '' };
    const reply = replyDraft(options, receipt({ viaGroup: true, replyTo: [DESK], originalFrom: entry }), 'reply');
    expect(reply.to).toBe('desk@partner.example');
    expect(reply.notice).toBe('元のメールの書き換え前の差出人に、読み取れなかったアドレスがあります。宛先には、そのメールの返信先のアドレスが入っています。相手のアドレスか確認してください。');
  });

  it("never puts the committee's own address in To for its own mail to someone who could not be read", () => {
    const sent = receipt({ from: { name: '実行委員会', address: GROUP }, to: [{ name: '.taro@partner.example', address: '' }], cc: [], viaGroup: false, replyTo: [DESK] });
    for (const mode of ['reply', 'replyAll'] as const) {
      const reply = replyDraft(options, sent, mode);
      expect(reply.to).toBe('');
      expect(reply.notice).toBe('元のメールの宛先のアドレスを読み取れませんでした。次の表記を確認して、宛先に相手のアドレスを入力してください。');
      expect(reply.unread).toEqual([{ label: '宛先', written: '.taro@partner.example', addresses: ['.taro@partner.example'], field: 'to' }]);
    }
  });

  it('says it again when a saved reply is opened, whatever its To is by then', () => {
    const asked = replyDraft(options, { ...unreadFrom, replyTo: [DESK] }, 'reply');
    expect(savedReplyNotice(asked, 'desk@partner.example')).toBe(asked.notice);
    const empty = replyDraft(options, unreadFrom, 'reply');
    expect(savedReplyNotice(empty, '')).toBe(empty.notice);
    for (const again of [asked, empty]) expect(savedReplyNotice(again, 'someone@else.example')).toBe('元のメールに、読み取れなかったアドレスがあります。次の表記を見て、宛先が相手のアドレスになっているか確認してください。');
  });

  it('leaves To empty for mail that says nothing of its sender', () => {
    const reply = replyDraft(options, { ...unreadFrom, from: { name: NO_SENDER, address: '' } }, 'reply');
    expect(reply.to).toBe('');
    expect(reply.notice).toBe('元のメールの差出人のアドレスが分かりません。宛先に相手のアドレスを入力してください。');
    expect(reply.unread).toBeUndefined();
  });

  it('finds the addresses in an entry as written', () => {
    expect(addressesIn('A@Partner.example <a@partner.example>')).toEqual(['a@partner.example']);
    expect(addressesIn("'a@partner.example' via Group, .b@partner.example.")).toEqual(['a@partner.example', '.b@partner.example']);
    expect(addressesIn('田中@営業部（a@partner.example）')).toEqual(['a@partner.example']);
    expect(addressesIn('田中')).toEqual([]);
    // Full-width signs, and marks that do not show.
    expect(addressesIn('社長＜ｂｏｓｓ＠partner.example＞\u200b')).toEqual(['boss@partner.example']);
    expect(domainsIn('info@shop.example（notice@Bank.example）, a@mail.bank.example..\u200bx')).toEqual(['shop.example', 'bank.example', 'mail.bank.example']);
  });

  it('takes no longer for an entry made to be slow', () => {
    const slow = `x@y @${'.'.repeat(300_000)}a '${"'".repeat(300_000)}a <a@partner.example>`;
    const start = performance.now();
    expect(addressesIn(slow)).toEqual(['a@partner.example']);
    expect(domainsIn(slow)).toContain('partner.example');
    // It took minutes with a pattern for the end of each word.
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
