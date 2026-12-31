import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ClientDirectory, type ClientDocumentFetch } from './client-metadata.js';
import type { McpConfig } from './config.js';
import { McpConnections } from './connections.js';
import { McpProposals } from './proposals.js';
import { ClientRegistry } from './registrations.js';

// Connections from AI assistants as the app runs them (2026-12-18): the configuration (mcp.json), the connections
// beside the account file, the directory of assistants (their metadata documents, and with mcp.json's `registration`
// the registered ones of mcp-clients.json) and the log of tool calls.

export const MCP_CALLS_FILE = 'mcp-calls.jsonl';
/** When the log of calls is this large it becomes mcp-calls.jsonl.1 (the one before that is dropped). */
export const CALLS_FILE_MAX_BYTES = 5 * 1024 * 1024;
const CALL_TARGET = /^[A-Za-z0-9_:.-]{1,80}$/;

/** One tool call of an assistant: who, through which connection, which tool, on what (an ID), and whether it worked. */
export interface McpCall {
  at: number;
  /** iy- ID of the member. */
  account: string;
  connection: string;
  /** The assistant's host. */
  client: string;
  tool: string;
  target?: string;
  ok: boolean;
}

/**
 * The log of tool calls: one JSON line each, appended beside the account file. It never holds an argument's text, a
 * mail's content or a token, and it is kept to about 10 MB (two parts). `file` null keeps the lines in memory (tests).
 */
export class McpCallLog {
  readonly memory: McpCall[] = [];
  private written = 0;

  constructor(private readonly file: string | null) {}

  record(call: McpCall): void {
    // What a tool was called on is an ID the server gave; anything of another shape (a sentence an assistant put in an
    // ID's place) is not written.
    const entry: McpCall = { ...call, ...(call.target !== undefined ? { target: CALL_TARGET.test(call.target) ? call.target : '（ID の形でない値）' } : {}) };
    if (!this.file) {
      this.memory.push(entry);
      return;
    }
    // Losing a log line must never stop a call.
    try {
      // The file is kept to two parts of CALLS_FILE_MAX_BYTES at most: the one written now and the one before it.
      if (this.written++ % 200 === 0 && existsSync(this.file) && statSync(this.file).size > CALLS_FILE_MAX_BYTES) renameSync(this.file, `${this.file}.1`);
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // ignored
    }
  }
}

export interface McpRuntime {
  /** The app's public origin: the issuer and the endpoint are made from it. */
  origin: string;
  config: McpConfig;
  connections: McpConnections;
  clients: ClientDirectory;
  calls: McpCallLog;
  /** AI からの確認待ち (2027-01-01). */
  proposals: McpProposals;
}

export function createMcpRuntime(o: { accountsFile: string; origin: string; config: McpConfig; fetch?: ClientDocumentFetch; now?: () => number }): McpRuntime {
  // The registered clients (Gemini), beside the connections: only with mcp.json's `registration`.
  const registry = o.config.registration ? ClientRegistry.besideAccounts(o.accountsFile, { config: o.config.registration, ...(o.now ? { now: o.now } : {}) }) : null;
  return {
    origin: o.origin,
    config: o.config,
    connections: McpConnections.besideAccounts(o.accountsFile, { accessTokenMinutes: o.config.accessTokenMinutes, connectionDays: o.config.connectionDays, ...(o.now ? { now: o.now } : {}) }),
    clients: new ClientDirectory({ clients: o.config.clients, registry, ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.now ? { now: o.now } : {}) }),
    calls: new McpCallLog(join(dirname(o.accountsFile), MCP_CALLS_FILE)),
    proposals: McpProposals.besideAccounts(o.accountsFile, o.now ? { now: o.now } : {}),
  };
}
