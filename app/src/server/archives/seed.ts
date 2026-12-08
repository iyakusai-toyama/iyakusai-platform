import { deflateSync } from 'node:zlib';
import type { ArchiveSeed } from './gchat.js';

// The demo's past chat logs (2026-12-08): synthetic spaces, people and words only. The real logs never go into the
// repository, the tests or the public demo.

function png(): Buffer {
  // A 2×2 grey picture, made here so no binary file is kept in the repository.
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    let c = ~0;
    for (const b of out.subarray(4, 8 + data.length)) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    out.writeUInt32BE(~c >>> 0, 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  header[9] = 0;
  const rows = Buffer.from([0, 0x88, 0x88, 0, 0x88, 0x88]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

function pdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

const base = { quote: null, links: [], driveFiles: [], reactions: [] };

export function demoArchiveSeed(): ArchiveSeed {
  return {
    spaces: [
      {
        id: 'demo-space-all',
        name: '合成の全体スペース',
        messages: [
          { ...base, id: 'demo/1', at: '2026-01-10T19:00:00+09:00', author: '委員A', kind: 'message', text: '今年の定例ミーティングの曜日を決めたいので、投票をお願いします。' },
          { ...base, id: 'demo/2', at: '2026-01-10T19:05:00+09:00', author: '委員A', kind: 'poll', text: '【投票】定例ミーティングの曜日\n- 月: 4票\n- 水: 2票' },
          { ...base, id: 'demo/3', at: '2026-01-11T09:12:00+09:00', author: '委員B', kind: 'message', text: '月曜で了解です。', quote: { author: '委員A', text: '今年の定例ミーティングの曜日を決めたいので…' }, reactions: [{ emoji: '👍', count: 3 }] },
          { ...base, id: 'demo/4', at: '2026-01-12T20:30:00+09:00', author: '委員C', kind: 'file', text: '[添付] 合成の配置図.png、合成の資料.pdf', attachments: [{ name: '合成の配置図.png', file: png() }, { name: '合成の資料.pdf', file: pdf() }] },
          { ...base, id: 'demo/5', at: '2026-01-13T08:00:00+09:00', author: '委員B', kind: 'message', text: '資料ありがとうございます。\n来週の定例で確認します。' },
        ],
      },
      {
        id: 'demo-space-board',
        name: '合成の役員スペース',
        messages: [
          { ...base, id: 'demo/6', at: '2026-02-01T21:00:00+09:00', author: '委員A', kind: 'message', text: '会計の引き継ぎの進み具合を共有します。' },
          { ...base, id: 'demo/7', at: '2026-02-01T21:10:00+09:00', author: '委員D', kind: 'message', text: '確認しました。来週の定例で報告します。' },
          // Enough messages to page through (100 at a time).
          ...Array.from({ length: 148 }, (_, i) => ({
            ...base,
            id: `demo/f${i + 1}`,
            at: `2026-02-${String(2 + Math.floor(i / 6)).padStart(2, '0')}T${String(9 + (i % 6) * 2).padStart(2, '0')}:00:00+09:00`,
            author: i % 2 === 0 ? '委員A' : '委員D',
            kind: 'message' as const,
            text: `合成の連絡 ${i + 1}`,
          })),
        ],
      },
    ],
  };
}
