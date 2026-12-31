import { describe, expect, it } from 'vitest';
import type { ReceiptView } from '../../src/shared/api.js';
import type { MailSendOptions } from '../../src/shared/mailbox.js';
import { composeMailReviewRequest, splitForReview } from '../../src/shared/mailReview.js';
import { screenMail } from '../../src/shared/mailScreen.js';
import { cleanSignatureText, legacyMailSignature, locateSignature, mailSignature, markSignature, signaturePresetsBody, STANDARD_SIGNATURE_ID, type SignatureParts } from '../../src/shared/signature.js';
import { currentSignature, newDraft, replyDraft, signature, signatureChoices, signatureTexts, switchSignature, withBotDraft, withDueSentence, withoutSignature } from '../../src/client/components/mailDrafts.js';

// The person's own mail signatures (2026-12-07): written freely, several to choose from. Synthetic names only.

const PARTS: SignatureParts = { organization: '合成 医学薬学祭実行委員会', name: '合成 太郎', title: '企画課', address: '', contactEmail: '', personalEmail: '' };
const STANDARD = mailSignature(PARTS);
/** No rule of its own, as one may write it. */
const SHORT = '合成 医学薬学祭実行委員会\n企画課 合成 太郎';
const LONG = '――――\n合成 医学薬学祭実行委員会 企画課\n合成 太郎\nhttps://committee.example/';

const options = (defaultId: string | null = null): MailSendOptions => ({
  enabled: true,
  from: [{ mailboxId: 'adm', name: '大学窓口', address: 'adm@committee.example' }],
  fromName: '合成 医学薬学祭実行委員会',
  bcc: null,
  maxAttachmentBytes: 1024,
  maxRecipients: 50,
  senderName: '合成 太郎',
  signature: PARTS,
  signaturePresets: {
    presets: [
      { id: 'short000000000001', name: '短い', text: SHORT },
      { id: 'long0000000000001', name: '長い', text: LONG },
    ],
    defaultId,
  },
});

const receipt = {
  receiptId: 'rc_0000000000000001',
  threadId: 'th_0000000000000001',
  mailbox: { id: 'adm', name: '大学窓口', address: 'adm@committee.example' },
  mailboxes: [{ id: 'adm', name: '大学窓口', address: 'adm@committee.example' }],
  access: 'read',
  receivedAt: '2026-12-01T00:00:00.000Z',
  subject: 'ご相談',
  from: { name: '取引先 担当', address: 'person@partner.example' },
  to: [{ name: null, address: 'adm@committee.example' }],
  cc: [],
  text: 'ご相談です。\n合成 太郎 様',
  hasHtml: false,
  sanitizedHtml: null,
  blockedRemoteResources: 0,
  attachments: [],
  triage: { version: 1, status: 'unhandled', labels: [], assignee: null },
  notes: [],
  history: [],
} as unknown as ReceiptView;

describe('what is kept of a signature one writes', () => {
  it('is the text without blank lines above it and spaces after it, line breaks as \\n', () => {
    expect(cleanSignatureText('\r\n \n合成 太郎\r\n企画課\t \n\n')).toBe('合成 太郎\n企画課');
    expect(cleanSignatureText('-- \n合成 太郎')).toBe('-- \n合成 太郎');
  });

  it('takes as many as are written with a name each, and the one to start with among them', () => {
    const one = { id: 'abcdefgh12345678', name: '短い', text: SHORT };
    expect(signaturePresetsBody.safeParse({ presets: [one], defaultId: one.id }).success).toBe(true);
    expect(signaturePresetsBody.safeParse({ presets: [], defaultId: null }).success).toBe(true);
    expect(signaturePresetsBody.safeParse({ presets: [one], defaultId: 'zzzzzzzz00000000' }).success).toBe(false);
    expect(signaturePresetsBody.safeParse({ presets: [{ ...one, id: STANDARD_SIGNATURE_ID }], defaultId: null }).success).toBe(false);
    expect(signaturePresetsBody.safeParse({ presets: [{ ...one, text: '\n  \n' }], defaultId: null }).success).toBe(false);
    const many = Array.from({ length: 40 }, (_, i) => ({ id: `abcdefgh1234${String(i).padStart(4, '0')}`, name: 'あ'.repeat(100), text: 'a\n'.repeat(1_000) }));
    expect(signaturePresetsBody.safeParse({ presets: many, defaultId: many[39]!.id }).success).toBe(true);
    expect(signaturePresetsBody.safeParse({ presets: [{ ...one, text: 'a'.repeat(10_001) }], defaultId: null }).success).toBe(false);
    expect(signaturePresetsBody.safeParse({ presets: [{ ...one, name: 'あ'.repeat(101) }], defaultId: null }).success).toBe(false);
  });
});

describe('finding the signature in a body', () => {
  it('finds the longest one, at the start of a line, and not in the quoted mail', () => {
    const body = `お世話になっております。\n\n${LONG}\n\n2026/12/01 9:00 取引先:\n> ${SHORT.split('\n')[0]}\n> 本文`;
    expect(locateSignature(body, [SHORT, LONG])).toEqual({ text: LONG, at: body.indexOf(LONG) });
    // Not when it was changed.
    expect(locateSignature(body.replace('合成 太郎\n', '合成 花子\n'), [LONG])).toBeNull();
    // Not in the middle of a line.
    expect(locateSignature(`前の文。${SHORT}`, [SHORT])).toBeNull();
  });

  it('puts "--" above one without a rule, so the checks read only the text above it', () => {
    expect(markSignature(`本文\n\n${SHORT}\n`, [SHORT])).toBe(`本文\n\n--\n${SHORT}\n`);
    // The standard one starts with its rule already.
    expect(markSignature(`本文\n\n${STANDARD}\n`, [STANDARD])).toBe(`本文\n\n${STANDARD}\n`);
    expect(markSignature(`本文\n\n${SHORT}\n`)).toBe(`本文\n\n${SHORT}\n`);
  });

  it('keeps such a signature from the Bot\'s proofreading, and the checks see how little was written above it', () => {
    const body = `取引先 様\n\nよろしく\n\n${SHORT}\n`;
    expect(splitForReview(body, [SHORT]).own).toBe('取引先 様\n\nよろしく');
    const request = composeMailReviewRequest({ subject: 'ご相談', toNames: ['取引先 担当'], body, fromName: '合成 医学薬学祭実行委員会', signatures: [SHORT] });
    expect(request.content).not.toContain('企画課 合成 太郎');
    const screen = (signatures?: string[]) =>
      screenMail({ subject: 'ご相談', body, to: [{ name: null, address: 'person@partner.example' }], cc: [], fromAddress: 'adm@committee.example', fromName: '合成 医学薬学祭実行委員会', attachments: 0, signatures }).map((f) => f.text);
    expect(screen([SHORT])).toContain('本文がほとんど書かれていません。');
    // The committee's name is in it: no "署名が見当たりません".
    expect(screen([SHORT]).some((t) => t.startsWith('署名が見当たりません'))).toBe(false);
  });
});

describe('the mail form with signatures of one\'s own', () => {
  it('starts new mail and replies with the one chosen in the settings, else the standard one', () => {
    expect(signature(options(), 'adm')).toBe(STANDARD);
    expect(signature(options('short000000000001'), 'adm')).toBe(SHORT);
    expect(newDraft(options('short000000000001'), 'adm').body).toBe(`\n\n${SHORT}\n`);
    expect(replyDraft(options('long0000000000001'), receipt, 'reply').body.startsWith(`\n\n${LONG}\n\n`)).toBe(true);
    expect(signatureChoices(options(), 'adm').map((c) => c.name)).toEqual(['委員会の標準', '短い', '長い']);
  });

  it('switches the signature in place, or puts it above the quote when the one in the body was changed', () => {
    const o = options();
    const draft = replyDraft(o, receipt, 'reply');
    const typed = `取引先 様\n\nありがとうございます。${draft.body}`;
    expect(currentSignature(o, 'adm', typed)?.id).toBe(STANDARD_SIGNATURE_ID);
    const switched = switchSignature(typed, currentSignature(o, 'adm', typed), SHORT, draft.quote);
    expect(switched).toBe(`取引先 様\n\nありがとうございます。\n\n${SHORT}\n\n${draft.quote}`);
    expect(currentSignature(o, 'adm', switched)?.id).toBe('short000000000001');
    // Changed by hand: the new one goes above the quoted mail, the changed one stays.
    const edited = switched.replace('企画課 合成 太郎', '合成 太郎');
    expect(currentSignature(o, 'adm', edited)).toBeNull();
    expect(switchSignature(edited, null, LONG, draft.quote)).toBe(`${edited.slice(0, edited.indexOf(draft.quote!)).trimEnd()}\n\n${LONG}\n\n${draft.quote}`);
    // New mail without a quote: after the text.
    expect(switchSignature('本文', null, SHORT)).toBe(`本文\n\n${SHORT}\n`);
    // A reply whose quote the form does not know (a returned mail opened again): above its heading and "> " lines.
    const returned = `取引先 様\n\n本文\n\n2026/12/01 9:00 取引先 <person@partner.example>:\n> ご相談です。`;
    expect(switchSignature(returned, null, SHORT)).toBe(`取引先 様\n\n本文\n\n${SHORT}\n\n2026/12/01 9:00 取引先 <person@partner.example>:\n> ご相談です。`);
  });

  it('puts the reply deadline above the signature in the body, also one switched to', () => {
    const o = options();
    const draft = replyDraft(o, receipt, 'reply');
    const body = switchSignature(`本文${draft.body}`, currentSignature(o, 'adm', `本文${draft.body}`), SHORT, draft.quote);
    const due = withDueSentence(o, 'adm', body, '12月10日（木）までにご返信ください。');
    expect(due.indexOf('12月10日')).toBeLessThan(due.indexOf(SHORT));
    expect(due.indexOf(SHORT)).toBeLessThan(due.indexOf(draft.quote!));
  });

  it('gives a Bot draft the signature the form has, and a form where only the signature was switched is still empty', () => {
    const bot = { subject: 'ご相談', body: '取引先 様\n\nありがとうございます。' };
    expect(withBotDraft(options(), { mailboxId: 'adm', subject: '' }, bot, SHORT).body).toBe(`取引先 様\n\nありがとうございます。\n\n${SHORT}\n`);
    const start = newDraft(options(), 'adm').body;
    const switched = switchSignature(start, currentSignature(options(), 'adm', start), LONG);
    const texts = signatureChoices(options(), 'adm').map((c) => c.text);
    expect(withoutSignature(switched, texts).trim()).toBe(withoutSignature(start, texts).trim());
  });
});

describe('a draft saved before 2026-12-18, with the standard signature\'s earlier shape ("送信者")', () => {
  const LEGACY = legacyMailSignature(PARTS);

  it('is the earlier shape: "送信者" and an empty line under the first rule, the rest as now', () => {
    expect(STANDARD).not.toContain('送信者');
    expect(LEGACY).toBe(STANDARD.replace('\n', '\n送信者\n\n'));
  });

  it('is found as the standard one: switched whole, the deadline above it, and kept from the checks', () => {
    const o = options();
    const draft = replyDraft(o, receipt, 'reply');
    const saved = `取引先 様\n\nありがとうございます。${draft.body.replace(STANDARD, LEGACY)}`;
    expect(currentSignature(o, 'adm', saved)).toMatchObject({ id: STANDARD_SIGNATURE_ID, text: LEGACY });
    // Switching to the standard one puts its current shape in place of the earlier one.
    const switched = switchSignature(saved, currentSignature(o, 'adm', saved), STANDARD, draft.quote);
    expect(switched).toBe(`取引先 様\n\nありがとうございます。\n\n${STANDARD}\n\n${draft.quote}`);
    const due = withDueSentence(o, 'adm', saved, '12月10日（木）までにご返信ください。');
    expect(due.indexOf('12月10日')).toBeLessThan(due.indexOf(LEGACY));
    expect(signatureTexts(o, 'adm')).toContain(LEGACY);
    expect(withoutSignature(saved, signatureTexts(o, 'adm'))).not.toContain('送信者');
  });
});
