import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { isSignInMail } from '../../src/server/mailbox/restricted.js';

// The collector for the shared Drive, which every member reads, leaves out of sign-in mail what the app shows to access
// administrators only (2027-01-01). Synthetic mail; the script runs as written.

const script = readFileSync(new URL('../../../gas/mail/collect_mail.gs', import.meta.url), 'utf8');
const source = readFileSync(new URL('../../src/server/mailbox/restricted.ts', import.meta.url), 'utf8');

function collector() {
  const context = createContext({
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
    Utilities: { formatDate: () => '2027-01-01' },
  });
  runInContext(script, context);
  return context as unknown as {
    toJsonl_: (m: unknown, thread: string, labels: string[]) => string;
    saveAttachments_: (threads: unknown[], folder: unknown, existing: unknown, ledger: string[], counts: unknown) => number;
    signInMail_: (subject: string, text: string) => boolean;
  };
}

const message = (subject: string, body: string, headers: Record<string, string> = {}) => ({
  getId: () => 'synthetic-1',
  getDate: () => new Date('2027-01-01T03:00:00Z'),
  getFrom: () => 'Service <no-reply@service.example>',
  getTo: () => 'member@committee.example',
  getCc: () => '',
  getSubject: () => subject,
  getHeader: (name: string) => headers[name] ?? '',
  getRawContent: () => '',
  getPlainBody: () => body,
  getAttachments: () => [{ getName: () => 'guide.pdf', getSize: () => 20_000, copyBlob: () => ({ setName: () => 'blob' }) }],
});

const MAILS: [string, string][] = [
  ['482913 is your verification code', 'Enter it to continue.'],
  ['[adm] ログインコードは482913です', '10 分以内に入力してください。'],
  ['アカウントのパスワード再設定手続きのご案内', 'https://service.example/reset?token=synthetic'],
  ['普段と異なる環境からログインが行われました', '心当たりが無いときはご連絡ください。'],
  ['お手続きの続き', '確認コード：482913'],
  ['出展のご相談', '見積書をお送りします。整理番号は 482913 です。'],
  ['医薬祭の打ち合わせ', '1 月 5 日 18 時からでお願いします。'],
];

describe('sign-in mail in the files every member reads', () => {
  it.each(MAILS)('is told apart as in the app: %s', (subject, body) => {
    const hidden = isSignInMail(subject, 'no-reply@service.example', body, []);
    const gas = collector();
    expect(gas.signInMail_(subject, body)).toBe(hidden);
    const line = gas.toJsonl_(message(subject, body), 'synthetic-thread', []);
    const ledger: string[] = [];
    gas.saveAttachments_([{ getMessages: () => [message(subject, body)] }], { createFile: () => {}, getFilesByName: () => ({ hasNext: () => false }) }, null, ledger, { saved: 0, skipped: 0, tooBig: 0 });
    expect(ledger).toHaveLength(1);
    if (hidden) {
      expect(JSON.parse(line)).toMatchObject({ id: 'synthetic-1', from: 'Service <no-reply@service.example>', subject: '(認証メールのため、件名は保存していません)', body: expect.stringContaining('本文は保存していません'), attachments: ['guide.pdf'] });
      for (const text of [line, ledger[0]!]) for (const secret of [subject, body, '482913', 'token=']) expect(text).not.toContain(secret);
    } else {
      expect(JSON.parse(line)).toMatchObject({ subject, body });
      expect(ledger[0]).toContain(subject);
    }
  });

  it('is left out too when only the app’s own mark tells', () => {
    const line = collector().toJsonl_(message('合成の件名 482913', '482913', { 'X-Iyakusai-Login-Code': '1' }), 'synthetic-thread', []);
    expect(line).not.toContain('482913');
    expect(JSON.parse(line).body).toContain('統合システムのログインコード');
  });

  it('has the same words in both places', () => {
    const words = (text: string, from: string) => text.slice(text.indexOf(from)).split("].join('|')")[0]!.split('\n').map((l) => l.trim()).filter((l) => l.startsWith("'"));
    expect(words(script, 'SIGN_IN_SUBJECT_RE')).toEqual(words(source, 'const SUBJECT'));
    expect(/SIGN_IN_CODE_RE = (\/.*\/i);/.exec(script)![1]).toBe(/const CODE = (\/.*\/i);/.exec(source)![1]);
  });
});
