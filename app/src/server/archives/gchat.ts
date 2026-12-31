import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ArchiveAttachment, ArchiveMessage, ArchiveSpace } from '../../shared/archives.js';

// The past chat logs (2026-12-08): the committee's Google Chat, written out once with Google Takeout, made into one
// JSON line per message by the drive's import tool (_目録/gchat/tools/gchat_to_jsonl.py: times in JST, passwords
// masked), and copied into the server's data as they are:
//
//   <dir>/raw/_spaces.json             the spaces: {spaces: [{space_id, name, jsonl: "gchat/raw/<name>.jsonl", ...}]}
//                                      (or <dir>/_spaces.json)
//   <dir>/raw/<name>.jsonl             one message per line, oldest first
//   <dir>/attachments/<name>/<file>    the attachments (a message's attachments[].path is "gchat/attachments/<name>/<file>")
//
// Read once when the server starts (about 1,600 messages); never written. A message or line that is not in its shape
// is left out; an attachment whose file is missing is listed without a file.

export const GCHAT_ARCHIVE_DIR = path.join('archives', 'gchat');

interface Stored extends ArchiveMessage {
  /** The attachments' files, relative to the archive folder, in the order of `attachments` (null when missing). */
  files: (string | null)[];
  /** The text the search looks in (NFKC, lower case). */
  haystack: string;
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const KINDS = new Set<ArchiveMessage['kind']>(['message', 'file', 'drive', 'link', 'poll', 'system', 'empty']);
const SPACE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const normalizeQuery = (s: string): string => s.normalize('NFKC').toLowerCase();

function kindOfName(name: string): ArchiveAttachment['kind'] {
  const ext = path.extname(name).toLowerCase();
  if (IMAGE_EXT.has(ext)) return 'image';
  if (ext === '.pdf') return 'pdf';
  return 'other';
}

/** The file's own type, from its first bytes (never from its name): what the server sends it as. */
export function sniffArchiveFile(data: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'application/pdf' | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && (data.subarray(0, 6).toString('latin1') === 'GIF87a' || data.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'image/gif';
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (data.length >= 5 && data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}

/** The synthetic logs of the demo and the tests: spaces with their messages (already in the stored shape) and files. */
export interface ArchiveSeed {
  spaces: { id: string; name: string; messages: (Omit<ArchiveMessage, 'spaceId' | 'seq' | 'attachments'> & { attachments?: { name: string; file?: Buffer }[] })[] }[];
}

export class GchatArchive {
  private readonly spaceList: ArchiveSpace[];
  private readonly bySpace = new Map<string, Stored[]>();
  private readonly memoryFiles = new Map<string, Buffer>();

  private constructor(private readonly dir: string | null, spaces: { id: string; name: string; messages: Stored[] }[]) {
    this.spaceList = spaces.map((s) => ({
      id: s.id,
      name: s.name,
      messages: s.messages.length,
      first: s.messages[0]?.at ?? null,
      last: s.messages.at(-1)?.at ?? null,
    }));
    for (const s of spaces) this.bySpace.set(s.id, s.messages);
  }

  /** The imported logs in `dir`, or null when they are not there (not imported yet). Throws when they cannot be read. */
  static open(dir: string): GchatArchive | null {
    // The drive keeps the index beside the lines (raw/_spaces.json); a copy may also have it at the top.
    const index = [path.join(dir, 'raw', '_spaces.json'), path.join(dir, '_spaces.json')].find((p) => existsSync(p));
    if (!index) return null;
    const raw = JSON.parse(readFileSync(index, 'utf8')) as unknown;
    const listed = isObject(raw) && Array.isArray(raw.spaces) ? raw.spaces : [];
    const spaces: { id: string; name: string; messages: Stored[] }[] = [];
    for (const entry of listed) {
      if (!isObject(entry)) continue;
      const id = str(entry.space_id);
      const name = str(entry.name);
      const jsonl = str(entry.jsonl).replace(/^gchat\//, '');
      if (!SPACE_ID.test(id) || !name || !jsonl.startsWith('raw/') || jsonl.includes('..')) continue;
      const file = path.join(dir, jsonl);
      if (!existsSync(file)) continue;
      const messages: Stored[] = [];
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let row: unknown;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        const message = fromLine(dir, id, messages.length + 1, row);
        if (message) messages.push(message);
      }
      spaces.push({ id, name, messages });
    }
    return new GchatArchive(dir, spaces);
  }

  /** Logs held in memory (the demo, the tests). Attachments without a file are listed as missing. */
  static fromSeed(seed: ArchiveSeed): GchatArchive {
    const memory = new Map<string, Buffer>();
    const spaces = seed.spaces.map((space) => ({
      id: space.id,
      name: space.name,
      messages: space.messages.map((m, i) => {
        const seq = i + 1;
        const files: (string | null)[] = [];
        const attachments: ArchiveAttachment[] = (m.attachments ?? []).map((a, index) => {
          const key = a.file ? `${space.id}/${seq}/${index}` : null;
          if (key && a.file) memory.set(key, a.file);
          files.push(key);
          return { index, name: a.name, kind: key ? kindOfName(a.name) : null };
        });
        const message: ArchiveMessage = { ...m, spaceId: space.id, seq, attachments };
        return { ...message, files, haystack: haystackOf(message) };
      }),
    }));
    const archive = new GchatArchive(null, spaces);
    for (const [k, v] of memory) archive.memoryFiles.set(k, v);
    return archive;
  }

  spaces(): ArchiveSpace[] {
    return this.spaceList;
  }

  space(id: string): ArchiveSpace | null {
    return this.spaceList.find((s) => s.id === id) ?? null;
  }

  period(): { first: string; last: string } | null {
    const firsts = this.spaceList.map((s) => s.first).filter((v): v is string => !!v).sort();
    const lasts = this.spaceList.map((s) => s.last).filter((v): v is string => !!v).sort();
    return firsts.length && lasts.length ? { first: firsts[0]!, last: lasts.at(-1)! } : null;
  }

  /** Messages `start`..`start+count-1` of a space (seq from 1). */
  messages(spaceId: string, start: number, count: number): ArchiveMessage[] {
    const all = this.bySpace.get(spaceId) ?? [];
    return all.slice(Math.max(0, start - 1), Math.max(0, start - 1) + count).map(publicOf);
  }

  /** Messages containing every word of the query (NFKC, any case), newest first: `limit` of them after the first `skip`. */
  search(query: string, limit: number, skip = 0): { hits: ArchiveMessage[]; more: boolean } {
    const words = normalizeQuery(query).split(/\s+/).filter(Boolean);
    if (words.length === 0) return { hits: [], more: false };
    const found: Stored[] = [];
    for (const list of this.bySpace.values()) for (const m of list) if (words.every((w) => m.haystack.includes(w))) found.push(m);
    found.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    return { hits: found.slice(skip, skip + limit).map(publicOf), more: found.length > skip + limit };
  }

  /** An attachment's bytes and name, or null when there is no such attachment or its file cannot be read. */
  file(spaceId: string, seq: number, index: number): { name: string; data: Buffer } | null {
    const message = (this.bySpace.get(spaceId) ?? [])[seq - 1];
    const rel = message?.files[index];
    const name = message?.attachments[index]?.name;
    if (!message || !rel || !name) return null;
    if (this.dir === null) {
      const data = this.memoryFiles.get(rel);
      return data ? { name, data } : null;
    }
    const full = path.resolve(this.dir, rel);
    if (!full.startsWith(path.resolve(this.dir) + path.sep)) return null;
    try {
      return { name, data: readFileSync(full) };
    } catch {
      return null;
    }
  }
}

function haystackOf(m: ArchiveMessage): string {
  return normalizeQuery([m.author, m.text, m.quote?.text ?? '', ...m.attachments.map((a) => a.name), ...m.driveFiles, ...m.links.map((l) => l.title)].join('\n'));
}

function publicOf(m: Stored): ArchiveMessage {
  return { id: m.id, spaceId: m.spaceId, seq: m.seq, at: m.at, author: m.author, kind: m.kind, text: m.text, quote: m.quote, attachments: m.attachments, links: m.links, driveFiles: m.driveFiles, reactions: m.reactions };
}

/** One stored line in the shape of the screen, or null when it is not a message. */
function fromLine(dir: string, spaceId: string, seq: number, row: unknown): Stored | null {
  if (!isObject(row)) return null;
  const at = str(row.ts);
  const id = str(row.message_id);
  const kind = str(row.kind) as ArchiveMessage['kind'];
  if (!at || !id || !KINDS.has(kind)) return null;
  const files: (string | null)[] = [];
  const attachments: ArchiveAttachment[] = (Array.isArray(row.attachments) ? row.attachments : []).filter(isObject).map((a, index) => {
    const name = str(a.name) || 'ファイル';
    const rel = str(a.path).replace(/^gchat\//, '');
    const ok = rel.startsWith('attachments/') && !rel.split('/').includes('..') && existsSync(path.join(dir, rel)) && statSync(path.join(dir, rel)).isFile();
    files.push(ok ? rel : null);
    return { index, name, kind: ok ? kindOfName(rel) : null };
  });
  const quote = isObject(row.quote) ? { author: str(row.quote.author), text: str(row.quote.text) } : null;
  const links = (Array.isArray(row.urls) ? row.urls : []).filter(isObject).map((u) => ({ title: str(u.title), url: str(u.url) })).filter((u) => /^https?:\/\//.test(u.url));
  const driveFiles = (Array.isArray(row.drive_links) ? row.drive_links : []).filter(isObject).map((d) => str(d.title)).filter(Boolean);
  const reactions = (Array.isArray(row.reactions) ? row.reactions : []).filter(isObject).map((r) => ({ emoji: str(r.emoji), count: typeof r.count === 'number' ? r.count : 0 })).filter((r) => r.emoji);
  const message: ArchiveMessage = { id, spaceId, seq, at, author: str(row.author) || '（不明）', kind, text: str(row.content), quote, attachments, links, driveFiles, reactions };
  return { ...message, files, haystack: haystackOf(message) };
}
