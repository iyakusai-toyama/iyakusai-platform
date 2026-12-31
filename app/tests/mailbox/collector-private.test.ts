import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const script = readFileSync(new URL('../../../gas/mail/collect_mail.gs', import.meta.url), 'utf8');
const privateId = '<p.mjptby34.123456789012345678901234@committee.example>';
const fixture = {
  date: new Date('2026-12-31T12:00:00Z'),
  body: '合成データの本文',
  filename: 'synthetic-attachment.pdf',
};

function message(headers: Record<string, string | undefined>, from: string, raw = '') {
  return {
    getId: () => 'synthetic-1',
    getDate: () => fixture.date,
    getFrom: () => from,
    getTo: () => 'member@committee.example',
    getCc: () => '',
    getSubject: () => '合成の件名',
    getHeader: (name: string) => headers[name] ?? '',
    getRawContent: vi.fn(() => raw),
    getPlainBody: vi.fn(() => fixture.body),
    getAttachments: vi.fn(() => [{ getName: () => fixture.filename }]),
  };
}

function collector() {
  const context = createContext({
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
  });
  runInContext(script, context);
  return {
    json: (m: ReturnType<typeof message>) => JSON.parse(context.toJsonl_(m, 'synthetic-thread', [])) as { body: string; subject: string; attachments: string[] },
    attach: (m: ReturnType<typeof message>, createFile: () => void) =>
      context.saveAttachments_([{ getMessages: () => [m] }], { createFile }, null, [], { saved: 0, skipped: 0, tooBig: 0 }) as number,
  };
}

describe('shared Drive mail collector', () => {
  it.each([
    { headers: { 'Message-ID': privateId }, from: 'sender@committee.example', raw: '' },
    { headers: { 'In-Reply-To': privateId }, from: 'Mail Delivery System <mailer-daemon@partner.example>', raw: '' },
    { headers: { 'Content-Type': 'multipart/report; report-type=delivery-status' }, from: 'relay@partner.example', raw: `Message-ID: ${privateId}\r\n\r\n${fixture.body}` },
  ])('records only metadata for copies and delivery notices in both collection paths', ({ headers, from, raw }) => {
    const m = message(headers, from, raw);
    const gas = collector();
    expect(gas.json(m)).toMatchObject({ subject: '合成の件名', body: expect.stringContaining('個人情報送信モード'), attachments: [] });
    const createFile = vi.fn();
    expect(gas.attach(m, createFile)).toBe(fixture.date.getTime() / 1000);
    expect(m.getPlainBody).not.toHaveBeenCalled();
    expect(m.getAttachments).not.toHaveBeenCalled();
    expect(createFile).not.toHaveBeenCalled();
  });

  it('keeps an ordinary reply even when it references a private Message-ID', () => {
    const m = message({ 'In-Reply-To': privateId, 'Content-Type': 'text/plain' }, 'sender@partner.example');
    expect(collector().json(m)).toMatchObject({ body: fixture.body, attachments: [fixture.filename] });
    expect(m.getRawContent).not.toHaveBeenCalled();
  });
});
