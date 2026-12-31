import type { FastifyInstance } from 'fastify';
import type { ConnectView } from '../../shared/connect.js';
import type { MailApprovalCounts } from '../../shared/mailbox.js';
import type { CommitteeAddresses } from '../mailbox/addresses.js';
import type { ApprovalNotifier } from '../mailbox/approval-notice.js';
import type { MailSender } from '../mailbox/send.js';
import type { MailboxService, People } from '../mailbox/service.js';
import type { MailboxStore } from '../mailbox/store.js';
import { Batches } from './batches.js';
import type { ConnectConfig } from './config.js';
import { CommitteeMailPort } from './mail-port.js';
import type { BatchPorts } from './port.js';
import { registerConnectRoutes, type ConnectRouteDeps } from './routes.js';
import { GoogleSheetSource, type SheetSource } from './sheet-source.js';
import { openConnectStore } from './store.js';

// The pieces of connect/ put together, for the committee mailbox (mailbox/routes.ts) and for the demo
// (demo-extras/mail-send.ts). Opened first, because the options of the mail and of the official LINE say that it is
// there; its routes are made last, when both are.

export interface ConnectParts extends Pick<ConnectRouteDeps, 'reader' | 'maySend' | 'parse' | 'onMade' | 'roundMs'> {
  people: People;
  /** Null: no mail is sent on this server. */
  mail: { store: MailboxStore; addresses: CommitteeAddresses; service: MailboxService; sender: MailSender; maxAttachmentBytes: number; gapMs?: number } | null;
  notifier: ApprovalNotifier | null;
}

export interface ConnectRuntime {
  view: ConnectView;
  /** `line` is set by whoever registers the official LINE's routes. */
  ports: BatchPorts;
  /** After register(). */
  batches: Batches | null;
  register: (app: FastifyInstance, parts: ConnectParts) => void;
  wipe: () => void;
  close: () => void;
}

/** Null when connect.sqlite3 cannot be opened (the feature is off; the file is left as it is). */
export function openConnect(dataDir: string, config: ConnectConfig, options: { sheets?: SheetSource; now: () => number }): ConnectRuntime | null {
  const store = openConnectStore(dataDir);
  if (!store) return null;
  const sheets = options.sheets ?? (config.sheetKey ? new GoogleSheetSource(config.sheetKey) : null);
  const ports: BatchPorts = { mail: null, line: null };
  const rt: ConnectRuntime = {
    view: { sheetAccount: sheets?.account ?? null },
    ports,
    batches: null,
    register(app, parts) {
      const { mail, people, notifier, ...routes } = parts;
      if (mail) ports.mail = new CommitteeMailPort(mail.store, mail.addresses, people, mail.service, mail.sender, mail.gapMs);
      rt.batches = new Batches({ store, people, ports, notifier, now: options.now });
      registerConnectRoutes(app, { ...routes, batches: rt.batches, sheets, line: ports.line, maxAttachmentBytes: mail?.maxAttachmentBytes ?? null });
    },
    wipe: () => store.wipe(),
    close: () => store.close(),
  };
  return rt;
}

/** The counts beside 「承認待ち・予約」 with the batches' own. */
export function withBatches(counts: MailApprovalCounts, batches: { toReview: number; returned: number; failed: number } | undefined): MailApprovalCounts {
  if (!batches) return counts;
  const failed = (counts.failed ?? 0) + batches.failed;
  return { ...counts, toReview: counts.toReview + batches.toReview, returned: counts.returned + batches.returned, ...(failed > 0 ? { failed } : {}) };
}
