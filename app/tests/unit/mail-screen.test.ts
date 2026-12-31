import { describe, expect, it } from 'vitest';
import { botReplyRequest } from '../../src/shared/mailHandoff.js';
import type { ReceiptView } from '../../src/shared/api.js';
import { ASSISTANT_LIMITS } from '../../src/shared/assistant.js';
import { departmentsOfLabel } from '../../src/shared/mailbox.js';
import { MAIL_LIMITS } from '../../src/shared/mailDraft.js';
import { composeMailReviewRequest, MAIL_REVIEW_MARK, splitForReview } from '../../src/shared/mailReview.js';
import { repeatedWords, screenMail, sensitiveInfo, type ScreenInput } from '../../src/shared/mailScreen.js';

// Checks before sending, the Bot's proofreading request and the mailbox → Bot handoff (2026-10-26). Synthetic text only.

const NOW = new Date('2026-10-26T03:00:00Z');
const SIGNATURE = '--\n合成 医学薬学祭実行委員会\n協賛（sponsorship@committee.example）\n合成 太郎';
const base: ScreenInput = {
  subject: '協賛のお願い',
  body: `株式会社サンプル 御中\n\nいつもお世話になっております。協賛のお願いでご連絡いたしました。\n\n${SIGNATURE}`,
  to: [{ name: '株式会社サンプル', address: 'contact@partner.example' }],
  cc: [],
  fromAddress: 'sponsorship@committee.example',
  fromName: '合成 医学薬学祭実行委員会',
  attachments: 0,
  now: NOW,
};
const texts = (i: Partial<ScreenInput>) => screenMail({ ...base, ...i }).map((f) => `${f.level}:${f.text}`);

describe('checks before sending', () => {
  it('finds nothing in a complete mail', () => {
    expect(texts({})).toEqual([]);
  });

  it('says when the signature or the addressee line is missing, or the body is empty', () => {
    expect(texts({ body: '株式会社サンプル 御中\n\nいつもお世話になっております。協賛のお願いです。' })).toEqual(['warning:署名が見当たりません（「合成 医学薬学祭実行委員会」の名前が本文にありません）。']);
    expect(texts({ body: `いつもお世話になっております。協賛のお願いです。\n\n${SIGNATURE}` })).toEqual(['warning:本文の冒頭に宛名（「〇〇様」「〇〇御中」など）が見当たりません。']);
    expect(texts({ body: `\n\n${SIGNATURE}` })).toEqual(['warning:本文の冒頭に宛名（「〇〇様」「〇〇御中」など）が見当たりません。', 'warning:本文がほとんど書かれていません。']);
  });

  it('tells half-written 【 】 from labels with a value, and finds ○○', () => {
    const body = `株式会社サンプル【担当者名】様\n\n【日時】10月30日 13時から\n【場所】○○会議室\n【 】までにご返信ください。\n\n${SIGNATURE}\n【氏名】`;
    expect(texts({ body })).toEqual(['warning:書きかけの箇所が残っているようです：【担当者名】、○○、【 】、【氏名】']);
  });

  it('says when 添付 is written without a file, and when a file is not mentioned', () => {
    expect(texts({ body: base.body.replace('ご連絡いたしました。', '資料を添付いたします。') })).toEqual(['warning:本文に「添付」とありますが、ファイルが付いていません。']);
    expect(texts({ attachments: 1 })).toEqual(['info:添付ファイルがありますが、本文では触れていません。']);
  });

  it('checks the weekday of written dates in the nearest year, and impossible days', () => {
    const body = (s: string) => base.body.replace('ご連絡いたしました。', s);
    // 2026-10-27 is a Tuesday. Without a year, 1/5 and 2/30 written in late October 2026 mean 2027 (the nearer).
    expect(texts({ body: body('10月27日（火）にお伺いします。') })).toEqual([]);
    expect(texts({ body: body('10月27日（月）にお伺いします。') })).toEqual(['warning:「10月27日(月)」の曜日が違います（2026年10月27日は火曜日）。']);
    expect(texts({ body: body('1/5（月）までに。') })).toEqual(['warning:「1/5(月)」の曜日が違います（2027年1月5日は火曜日）。']);
    expect(texts({ body: body('2025年10月27日（月曜日）の件') })).toEqual([]);
    expect(texts({ body: body('２月３０日（月）に') })).toEqual(['warning:「2月30日(月)」の日はありません（2027年2月は28日まで）。']);
    expect(texts({ subject: '11月3日(水)の打合せ' })).toEqual(['warning:「11月3日(水)」の曜日が違います（2026年11月3日は火曜日）。']);
  });

  it('ignores the quoted mail and says when the From address is a recipient', () => {
    expect(texts({ body: `${base.body}\n\n> 10月27日（月）に伺います【氏名】` })).toEqual([]);
    expect(texts({ cc: [{ name: null, address: 'SPONSORSHIP@committee.example' }] })).toEqual(['warning:宛先か CC に、差出人と同じアドレスがあります。', `warning:${CC_NOTE(1)}`]);
  });
});

const CC_NOTE = (n: number) => `CC のアドレス ${n} 件は、受け取った人どうしでお互いに見えます。知られたくない相手は BCC に移してください。`;

describe('CC in the checks', () => {
  it('asks about any address in CC, since every recipient sees it, and says nothing without CC', () => {
    expect(texts({ cc: [] })).toEqual([]);
    expect(texts({ cc: [{ name: '取引先 上長', address: 'boss@partner.example' }] })).toEqual([`warning:${CC_NOTE(1)}`]);
    expect(texts({ cc: [{ name: null, address: 'a@partner.example' }, { name: null, address: 'b@other.example' }, { name: null, address: 'c@committee.example' }] })).toEqual([`warning:${CC_NOTE(3)}`]);
  });
});

describe('the reply-to address in the checks', () => {
  it('says when answers would go outside the committee', () => {
    expect(texts({ replyTo: { name: null, address: 'contact@committee.example' } })).toEqual([]);
    expect(texts({ replyTo: { name: '個人', address: 'someone@partner.example' } })).toEqual(['warning:返信先（someone@partner.example）が委員会の外のアドレスです。相手の返信は委員会の受信箱に入りません。']);
  });
});

describe('things a committee mail should not carry', () => {
  it('finds a mobile number, an account number, a password and a student number, also in the signature', () => {
    expect(sensitiveInfo('ご連絡は 090-1234-5678 まで')).toEqual(['携帯電話の番号（090-1234-5678）']);
    expect(sensitiveInfo('TEL：08012345678')).toEqual(['携帯電話の番号（08012345678）']);
    expect(sensitiveInfo('振込先：合成銀行 本店 普通 1234567')).toEqual(['口座番号（普通 1234567）']);
    expect(sensitiveInfo('仮のパスワード：abc123 でログインしてください')).toEqual(['パスワード（パスワード：abc123）']);
    expect(sensitiveInfo('学籍番号 12345678 の者です')).toEqual(['学籍番号（学籍番号 12345678）']);
    const body = `株式会社サンプル 御中\n\nいつもお世話になっております。協賛のお願いでご連絡いたしました。\n\n${SIGNATURE}\nTEL：070-1111-2222`;
    expect(texts({ body })).toContain('warning:メールに書いてよいか確認してください：携帯電話の番号（070-1111-2222）');
  });

  it('leaves amounts, dates, landline-like and quoted numbers alone', () => {
    expect(sensitiveInfo('協賛金 100,000円を 2026-10-31 までに。代表 076-123-4567')).toEqual([]);
    expect(sensitiveInfo('普通に 10 口でお願いします')).toEqual([]);
    expect(texts({ body: `${base.body}\n\n> 相手の携帯 090-1234-5678` })).toEqual([]);
  });
});

describe('words written twice in a row', () => {
  it('finds a phrase pasted twice, with or without 、 between', () => {
    expect(repeatedWords('本件につきましては、ご丁寧にご対応いただき、ご丁寧にご対応いただき、誠にありがとうございました。')).toBe('ご丁寧にご対応いただき');
    expect(repeatedWords('よろしくお願いいたします。よろしくお願いいたします。')).toBe('よろしくお願いいたします。');
    expect(texts({ body: `株式会社サンプル 御中\n\nいつもお世話になっております。協賛のお願いのお願いでご連絡いたしました。ご連絡いたしました。\n\n${SIGNATURE}` })).toContain(
      'warning:同じ言葉が続けて 2 回あります：「ご連絡いたしました。」',
    );
  });

  it('leaves ordinary text, short repeats and rules alone', () => {
    expect(repeatedWords('いろいろとますますありがとうございます。')).toBeNull();
    expect(repeatedWords('・テント 3 張\n・長机 20 台\n・テント 3 張')).toBeNull();
    expect(repeatedWords('ーーー ーーー ーーー ーーー')).toBeNull();
    expect(repeatedWords('ーーーーーーーーーーーー')).toBeNull();
    expect(repeatedWords('2026年10月27日、2026年10月28日')).toBeNull();
    expect(texts({})).toEqual([]);
  });
});

describe('the Bot proofreading request', () => {
  it('carries the names, subject and own text but no signature and no addresses, within the doc limit', () => {
    const { content, cut } = composeMailReviewRequest({ subject: '協賛のお願い', toNames: ['株式会社サンプル', '（名前なし）'], body: base.body, fromName: base.fromName });
    expect(cut).toBe(false);
    expect(content.split('\n')[0]).toBe(MAIL_REVIEW_MARK); // the Bot tells the review by this line
    expect(content).toContain('【宛先】株式会社サンプル\n');
    expect(content).toContain('【件名】協賛のお願い');
    expect(content).toContain('いつもお世話になっております。');
    expect(content).toContain('好みの言い換えや、情報を足す案は要りません');
    expect(content).not.toContain('sponsorship@');
    expect(content).not.toContain('合成 太郎');
    expect(content.endsWith('協賛のお願いでご連絡いたしました。')).toBe(true);
    expect(content.length).toBeLessThanOrEqual(ASSISTANT_LIMITS.docContentMax);
  });

  it('leaves out 【宛先】 when no recipient has a name', () => {
    const { content } = composeMailReviewRequest({ subject: '件名', toNames: ['（名前なし）'], body: '本文です。', fromName: base.fromName });
    expect(content).not.toContain('【宛先】');
    expect(content).toContain('【件名】件名\n【本文】\n本文です。');
  });

  it('sends the quoted mail as reference, without the quote line and the addresses', () => {
    const body = [
      '取引先 様', '', '承知いたしました。', '', 'ーーー ーーー ーーー ーーー ーーー ーーー ーーー ーーー', '送信者', '合成 太郎', 'ーーー ーーー ーーー ーーー ーーー ーーー ーーー ーーー', '',
      '2026/12/04 10:35 取引先 <sender@partner.example>:', '> 書類は秘書に預けてください。', '> 連絡先 sender@partner.example', '>', `> ${'い'.repeat(800)}`,
    ].join('\n');
    const { content, cut } = composeMailReviewRequest({ subject: 'Re: 書類', toNames: ['取引先'], body, fromName: base.fromName });
    expect(cut).toBe(false);
    expect(content).toContain('【本文】\n取引先 様\n\n承知いたしました。\n【返信元のメール(参考)】\n書類は秘書に預けてください。\n連絡先 （メールアドレス）');
    expect(content).not.toContain('2026/12/04 10:35');
    expect(content).not.toContain('@partner.example');
    expect(content).not.toContain('送信者');
    expect(content.endsWith('い'.repeat(800))).toBe(true);
  });

  it('says so when the quoted mail is too long to go whole, also when the text leaves it hardly any room', () => {
    const quoted = `> ${'い'.repeat(ASSISTANT_LIMITS.docContentMax)}`;
    for (const own of ['承知いたしました。', 'あ'.repeat(ASSISTANT_LIMITS.docContentMax - 600)]) {
      const { content, cut } = composeMailReviewRequest({ subject: 'Re: 書類', toNames: [], body: `${own}\n\n${quoted}`, fromName: base.fromName });
      expect(cut).toBe(true);
      expect(content).toContain(`【本文】\n${own}\n【返信元のメール(参考)】\n`);
      expect(content.endsWith('い\n（長いので、ここから後は省きました）')).toBe(true);
      expect(content.length).toBeLessThanOrEqual(ASSISTANT_LIMITS.docContentMax);
    }
  });

  it('leaves out the earlier mail the quoted message carries under itself', () => {
    const body = ['承知いたしました。', '', '> 書類は秘書に預けてください。', '>', '> -----Original Message-----', '> From: 委員会', '> 返信が遅くなり申し訳ございません。'].join('\n');
    const { content } = composeMailReviewRequest({ subject: 'Re: 書類', toNames: [], body, fromName: base.fromName });
    expect(content).toContain('【返信元のメール(参考)】\n書類は秘書に預けてください。');
    expect(content).not.toContain('Original Message');
    expect(content).not.toContain('申し訳ございません');
  });

  it('splits the own text from the signature and the quote', () => {
    expect(splitForReview('本文\n--\n署名\n\n> 引用')).toEqual({ own: '本文', quoted: '引用' });
    expect(splitForReview('本文\n-----Original Message-----\nFrom: 相手\n本文の続きではない')).toEqual({ own: '本文', quoted: '' });
    expect(splitForReview('本文だけ')).toEqual({ own: '本文だけ', quoted: '' });
  });

  it('sends a long body whole, and cuts and says so only past the doc limit', () => {
    const long = composeMailReviewRequest({ subject: '件名', toNames: [], body: 'あ'.repeat(5000), fromName: base.fromName });
    expect(long.cut).toBe(false);
    expect(long.content.endsWith('あ'.repeat(5000))).toBe(true);
    const { content, cut } = composeMailReviewRequest({ subject: '件名', toNames: [], body: 'あ'.repeat(ASSISTANT_LIMITS.docContentMax), fromName: base.fromName });
    expect(cut).toBe(true);
    expect(content.length).toBeLessThanOrEqual(ASSISTANT_LIMITS.docContentMax);
    expect(content.endsWith('（長いので、ここから後は省きました）')).toBe(true);
  });
});

describe('departments of a person', () => {
  it('reads the department names the Discord login joins with ・, and none from 委員', () => {
    expect(departmentsOfLabel('企画部・渉外課')).toEqual(['企画部', '渉外課']);
    expect(departmentsOfLabel('総務部')).toEqual(['総務部']);
    expect(departmentsOfLabel('委員')).toEqual([]);
    expect(departmentsOfLabel(' 企画部 ・ 企画部 ')).toEqual(['企画部']);
  });
});

describe('mailbox → Bot', () => {
  const receipt = (text: string, name: string | null = '取引先 担当'): ReceiptView =>
    ({
      receiptId: 'rc_0000000000000001', threadId: 'th_0000000000000001', subject: 'お問い合わせ', from: { name, address: 'sender@partner.example' }, text,
    }) as unknown as ReceiptView;

  it('passes the sender as 相手 and the text without quoted lines, cut to the Bot limit', () => {
    expect(botReplyRequest(receipt('ご質問です。\n\n> 以前のメール\n> 引用'))).toEqual({ receiptId: 'rc_0000000000000001', threadId: 'th_0000000000000001', subject: 'お問い合わせ', to: '取引先 担当 様', received: 'ご質問です。', cut: false });
    // No name: 相手 is left empty (an address is never given to the Bot; a reply may ask with 相手 empty, 2026-12-07).
    expect(botReplyRequest(receipt('ご質問です。', null)).to).toBe('');
    const long = botReplyRequest(receipt('あ'.repeat(MAIL_LIMITS.receivedMax + 10)));
    expect(long.cut).toBe(true);
    expect(long.received).toHaveLength(MAIL_LIMITS.receivedMax);
  });
});
