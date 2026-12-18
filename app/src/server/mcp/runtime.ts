import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ClientDirectory, type ClientDocumentFetch } from './client-metadata.js';
import type { McpConfig } from './config.js';
import { McpConnections } from './connections.js';

// Connections from AI assistants as the app runs them (2026-12-18): the configuration (mcp.json), the connections
// beside the account file, the directory of assistants (their metadata documents) and the log of tool calls.

export const MCP_CALLS_FILE = 'mcp-calls.jsonl';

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
 * mail's content or a token. `file` null keeps the lines in memory (tests).
 */
export class McpCallLog {
  readonly memory: McpCall[] = [];

  constructor(private readonly file: string | null) {}

  record(call: McpCall): void {
    if (!this.file) {
      this.memory.push(call);
      return;
    }
    // Losing a log line must never stop a call.
    try {
      appendFileSync(this.file, `${JSON.stringify(call)}\n`, { mode: 0o600 });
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
}

export function createMcpRuntime(o: { accountsFile: string; origin: string; config: McpConfig; fetch?: ClientDocumentFetch; now?: () => number }): McpRuntime {
  return {
    origin: o.origin,
    config: o.config,
    connections: McpConnections.besideAccounts(o.accountsFile, { accessTokenMinutes: o.config.accessTokenMinutes, connectionDays: o.config.connectionDays, ...(o.now ? { now: o.now } : {}) }),
    clients: new ClientDirectory({ hosts: o.config.clientHosts, ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.now ? { now: o.now } : {}) }),
    calls: new McpCallLog(join(dirname(o.accountsFile), MCP_CALLS_FILE)),
  };
}
