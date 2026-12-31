import type { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { registerLineTools } from '../../src/server/mcp/people-tools.js';

// What an assistant reads of what the committee sent on the official LINE account (line_get_conversation,
// line_list_conversations; docs/mcp.md §5.4): the newest sends, and never the address of a file sent as a link, which
// opens without signing in. The routes' answers are synthetic.

const FILE = `https://app.example/line-files/${'ab'.repeat(32)}.pdf`;

type Handler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

function tools(answers: Record<string, unknown>): Record<string, Handler> {
  const made: Record<string, Handler> = {};
  const server = { registerTool: (name: string, _config: unknown, handler: Handler) => (made[name] = handler) } as unknown as McpServer;
  registerLineTools({
    server,
    run: async (_tool, _target, work) => (await work(() => {})) as never,
    read: async (url) => ({ status: 200, body: answers[url.split('?')[0]!] }),
  });
  return made;
}

const send = (n: number, body: string) => ({ id: `ob_${n}`, createdAt: `2027-01-0${n}T00:00:00.000Z`, actorName: '合成 太郎', statusLabel: '送信済み', body, files: [{ name: '案内.pdf', bytes: 1, kindLabel: 'PDF', url: FILE }] });

const conversation = {
  conversationId: 'lc_0000000000000001',
  account: { name: '合成 公式LINE' },
  title: '合成 花子さん',
  target: { typeLabel: '1:1' },
  triage: { status: 'unhandled', labels: [], assignee: null },
  messages: [{ sentAt: '2027-01-01T00:00:00.000Z', direction: 'outbound', senderLabel: '', content: { kind: 'text', text: `前の案内です${FILE}` } }],
  notes: [],
  reply: { available: false },
  // The route's order: newest first.
  outbox: [send(3, `三つ目です。\n案内.pdf（PDF・1 KB）\n${FILE}`), send(2, '二つ目です。'), send(1, '一つ目です。')],
};

describe('what was sent on LINE, for an assistant', () => {
  it('gives the newest sends in the order they went out, and how many older ones are left out', async () => {
    const { line_get_conversation: read } = tools({ '/api/line/conversations/lc_0000000000000001': conversation });
    const two = (await read!({ conversationId: 'lc_0000000000000001', count: 2 })) as { sent: { text: string }[]; olderSentLeftOut?: number };
    expect(two.sent.map((s) => s.text.slice(0, 3))).toEqual(['二つ目', '三つ目']);
    expect(two.olderSentLeftOut).toBe(1);
    const all = (await read!({ conversationId: 'lc_0000000000000001' })) as { sent: unknown[]; olderSentLeftOut?: number };
    expect(all.sent).toHaveLength(3);
    expect(all.olderSentLeftOut).toBeUndefined();
  });

  it('leaves out the address of a file sent as a link, and keeps its name and the words around it', async () => {
    const item = (snippet: string) => ({ source: 'line', conversationId: 'lc_0000000000000001', account: { name: '合成 公式LINE' }, title: '合成 花子さん', latestAt: '2027-01-03T00:00:00.000Z', messageCount: 1, snippet, statuses: ['unhandled'], labels: [], assignees: [] });
    const made = tools({
      '/api/line/conversations/lc_0000000000000001': conversation,
      '/api/line/accounts': [],
      // A snippet may cut the address at either end.
      '/api/inbox': { total: 3, page: 1, pageSize: 20, items: [item(`案内です。${FILE}`), item(`案内です。https://app.example/line-files/${'ab'.repeat(10)}…`), item(`…${'ab'.repeat(20)}.pdf です`)] },
    });
    const read = await made.line_get_conversation!({ conversationId: 'lc_0000000000000001' });
    const listed = await made.line_list_conversations!({});
    for (const answer of [read, listed]) {
      expect(JSON.stringify(answer)).not.toContain('line-files');
      expect(JSON.stringify(answer)).not.toContain('abababab');
    }
    expect(read).toMatchObject({ messages: [{ text: '前の案内です（ファイルのリンク。画面で開けます）' }], sent: [{}, {}, { files: ['案内.pdf'] }] });
    expect((listed.items as { snippet: string }[]).map((i) => i.snippet)).toEqual(['案内です。（ファイルのリンク。画面で開けます）', '案内です。（ファイルのリンク。画面で開けます）…', '…（ファイルのリンク。画面で開けます） です']);
  });
});
