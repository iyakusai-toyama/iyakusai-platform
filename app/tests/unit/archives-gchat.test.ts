import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ARCHIVES_ACCESS_FILE, ArchivesAccessStore, effectiveArchivesAccess } from '../../src/server/archives/access.js';
import { GchatArchive, sniffArchiveFile } from '../../src/server/archives/gchat.js';

// Reading the imported chat logs (the layout the drive's import tool writes) and the readers' file. Synthetic only.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-archives-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const line = (over: Record<string, unknown>) =>
  JSON.stringify({ id: 'x', ts: '2026-01-10T19:00:00+09:00', author: '委員A', kind: 'message', content: '本文', thread: 't', reply: false, message_id: 'S/t/m', ...over });

function lay(lines: string[], spaces: unknown[] = [{ space_id: 'SPACE1', name: '合成スペース', jsonl: 'gchat/raw/合成スペース.jsonl' }]) {
  mkdirSync(path.join(dir, 'raw'), { recursive: true });
  mkdirSync(path.join(dir, 'attachments', '合成スペース'), { recursive: true });
  writeFileSync(path.join(dir, '_spaces.json'), JSON.stringify({ spaces }));
  writeFileSync(path.join(dir, 'raw', '合成スペース.jsonl'), `${lines.join('\n')}\n`);
}

describe('GchatArchive.open', () => {
  it('is null before the import', () => {
    expect(GchatArchive.open(dir)).toBeNull();
  });

  it('reads the lines in order, skips what is not a message, and keeps attachments inside the folder only', () => {
    writeFileSync(path.join(dir, 'outside.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    lay([
      line({ message_id: 'S/a/1', content: 'ＡＢＣ の会議' }),
      '{ not json',
      line({ message_id: 'S/a/2', kind: 'unknown' }),
      line({ message_id: 'S/a/3', kind: 'file', content: '[添付] a.png', attachments: [{ name: 'a.png', path: 'gchat/attachments/合成スペース/File-a.png' }, { name: 'gone.pdf', path: 'gchat/attachments/合成スペース/File-gone.pdf' }, { name: 'up.png', path: 'gchat/attachments/../outside.png' }] }),
    ]);
    writeFileSync(path.join(dir, 'attachments', '合成スペース', 'File-a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const archive = GchatArchive.open(dir)!;
    expect(archive.spaces()).toEqual([{ id: 'SPACE1', name: '合成スペース', messages: 2, first: '2026-01-10T19:00:00+09:00', last: '2026-01-10T19:00:00+09:00' }]);
    const [first, second] = archive.messages('SPACE1', 1, 10);
    expect(first!.seq).toBe(1);
    expect(second!.attachments.map((a) => a.kind)).toEqual(['image', null, null]);
    expect(archive.file('SPACE1', 2, 0)?.data.length).toBe(8);
    expect(archive.file('SPACE1', 2, 2)).toBeNull();
    expect(archive.search('abc 会議', 10).hits).toHaveLength(1);
  });

  it('leaves out a space whose entry is not in its shape', () => {
    lay([line({})], [{ space_id: '../x', name: 'a', jsonl: 'gchat/raw/合成スペース.jsonl' }, { space_id: 'OK', name: 'b', jsonl: 'gchat/raw/../../etc.jsonl' }]);
    expect(GchatArchive.open(dir)!.spaces()).toEqual([]);
  });
});

describe('sniffArchiveFile', () => {
  it('goes by the first bytes, not the name', () => {
    expect(sniffArchiveFile(Buffer.from('%PDF-1.4'))).toBe('application/pdf');
    expect(sniffArchiveFile(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffArchiveFile(Buffer.from('<html>'))).toBeNull();
  });
});

describe('ArchivesAccessStore', () => {
  it('uses the 役員会 until a save, and a broken file not at all (kept aside, the reason shown)', () => {
    const file = path.join(dir, ARCHIVES_ACCESS_FILE);
    const store = new ArchivesAccessStore(file, () => '2026-12-08T00:00:00.000Z');
    expect(effectiveArchivesAccess(store, (id) => id)).toMatchObject({ departments: ['役員会'], userIds: [], version: 0 });
    store.write({ departments: ['企画課'], userIds: ['u1'], updatedBy: 'u-admin' }, 1);
    expect(effectiveArchivesAccess(store, (id) => `名前:${id}`)).toMatchObject({ departments: ['企画課'], userIds: ['u1'], version: 1, updatedByName: '名前:u-admin' });
    writeFileSync(file, '{ broken');
    expect(effectiveArchivesAccess(store, (id) => id)).toMatchObject({ departments: ['役員会'], version: 0 });
    expect(store.unreadable).toBeTruthy();
    expect(readdirSync(dir).some((n) => n.startsWith('archives-access.unreadable-'))).toBe(true);
  });
});
