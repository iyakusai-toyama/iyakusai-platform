import type { FastifyInstance } from 'fastify';
import type { BatchKind, ConnectView } from '../../shared/connect.js';
import type { MailApprovalCounts } from '../../shared/mailbox.js';
import type { User } from '../domain/types.js';
import type { CommitteeAddresses } from '../mailbox/addresses.js';
import type { ApprovalNotifier } from '../mailbox/approval-notice.js';
import { BATCH_TOKEN_PREFIX, type MailSender } from '../mailbox/send.js';
import type { MailboxService, People, Standing } from '../mailbox/service.js';
import type { MailboxStore } from '../mailbox/store.js';
import { Batches } from './batches.js';
import type { ConnectConfig } from './config.js';
import type { Fetch } from './event-post.js';
import { registerEventRoutes } from './event-routes.js';
import type { EventSource } from './event-sources.js';
import { GasEvents } from './events.js';
import { registerGasRoutes } from './gas-routes.js';
import { GasIntegrations } from './gas.js';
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
  standing: Standing;
  /** What Google Apps Script can be told of, and the way there; null: nothing is told from this server. */
  events: { sources: EventSource[]; mailboxes: readonly { id: string; name: string }[]; fetch: Fetch | null } | null;
}

export interface ConnectRuntime {
  view: ConnectView;
  /** `line` is set by whoever registers the official LINE's routes. */
  ports: BatchPorts;
  /** After register(). */
  batches: Batches | null;
  gas: GasIntegrations | null;
  events: GasEvents | null;
  register: (app: FastifyInstance, parts: ConnectParts) => void;
  /** 「連携：〈名前〉」 of a mail that a connection asked for (the 送信箱). */
  integrationLabel: (sendToken: string) => string | null;
  /** What a program asked for and needs this person: it waits, or nobody can tell whether it went out. */
  askedCount: (user: User, kind: BatchKind) => number;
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
    gas: null,
    events: null,
    register(app, parts) {
      const { mail, people, notifier, standing, events, ...routes } = parts;
      if (mail) ports.mail = new CommitteeMailPort(mail.store, mail.addresses, people, mail.service, mail.sender, mail.gapMs);
      const asked = new GasIntegrations({ store, people, standing, ports, notifier, batches: () => rt.batches!, now: options.now });
      rt.gas = asked;
      rt.batches = new Batches({ store, people, ports, notifier, now: options.now, origin: asked });
      registerConnectRoutes(app, { ...routes, batches: rt.batches, sheets, line: ports.line, maxAttachmentBytes: mail?.maxAttachmentBytes ?? null });
      registerGasRoutes(app, asked, routes);
      if (events) {
        rt.events = new GasEvents({ store, people, standing, notifier, now: options.now, ...events });
        registerEventRoutes(app, rt.events, routes);
      }
    },
    integrationLabel: (token) => {
      const submitToken = token.startsWith(BATCH_TOKEN_PREFIX) ? store.submitTokenOf(token) : null;
      return submitToken ? (rt.gas?.label(submitToken) ?? null) : null;
    },
    askedCount: (user, kind) => rt.gas?.openCount(user, kind) ?? 0,
    wipe: () => {
      rt.gas?.wipe();
      rt.events?.wipe();
      store.wipe();
    },
    close: () => store.close(),
  };
  return rt;
}

/** The counts beside 「承認待ち・予約」 with the batches' own and what the connections asked for. */
export function withBatches(counts: MailApprovalCounts, connect: ConnectRuntime | null | undefined, user: User): MailApprovalCounts {
  const batches = connect?.batches?.counts(user);
  if (!connect || !batches) return counts;
  const failed = (counts.failed ?? 0) + batches.failed;
  const asked = connect.askedCount(user, 'mail');
  const askedLine = connect.askedCount(user, 'line');
  return { ...counts, toReview: counts.toReview + batches.toReview, returned: counts.returned + batches.returned, ...(failed > 0 ? { failed } : {}), ...(asked > 0 ? { asked } : {}), ...(askedLine > 0 ? { askedLine } : {}) };
}
