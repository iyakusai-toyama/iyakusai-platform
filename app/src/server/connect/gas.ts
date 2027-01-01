import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { BatchKind } from '../../shared/connect.js';
import type { GasAccount, GasAnswer, GasCheck, GasConnection, GasMessage, GasMode, GasQueueResponse, GasSaved, GasSettings, GasStatus, GasWaiting } from '../../shared/gasConnect.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import type { ApprovalNotifier } from '../mailbox/approval-notice.js';
import type { People, Standing } from '../mailbox/service.js';
import type { Batches, BatchOrigin } from './batches.js';
import { GasStore, type ConnectionRow, type RequestRow } from './gas-store.js';
import type { BatchPorts } from './port.js';
import type { BatchItemRow, BatchRow, ConnectStore } from './store.js';

// Mail and official LINE messages a program asks for (2027-01-01, ../../../docs/connect.md): the committee's Google
// Apps Script calls with the key of a connection. A connection belongs to a member and sends by that member's right as
// it is at each message. Nothing asked for is lost: what cannot go out by itself waits for a person, who corrects,
// sends or discards it. What is sent goes as a batch of one message (batches.ts), so that a restart neither loses nor
// repeats it; when it is refused, the batch gives it back here.

const HOUR_MS = 3_600_000;
/**
 * More than this from one connection within an hour is held for a person instead of going out by itself: a script that
 * loops would use up the day's mail of the whole committee, the sign-in mail's too. Nothing is refused.
 */
const HOLD_AFTER_PER_HOUR = 300;
const RECENT_SHOWN = 10;

const STOPPED = '担当者に、この送信元から送信する権限がなくなったため、連携を停止しています。';
const NEEDS_APPROVAL = '担当者のメールには承認が必要なため、自動では送信していません。';
const HELD = `この連携から 1 時間に ${HOLD_AFTER_PER_HOUR} 件を超える依頼が届いたため、自動での送信を止めています。`;
const NOT_CHECKED = '担当者がいまも委員会のメンバーかどうかを確認できないため、自動では送信していません。';
const DELETED = '連携を削除したため、送信していません。';
const SWITCHED = '連携を「人が確認して送信」に変更したため、自動では送信していません。';

export const GAS_CONNECTION_ID = /^gc_[0-9a-f]{24}$/;
export const GAS_REQUEST_ID = /^gr_[0-9a-f]{32}$/;
/** The send token of a request's batch: its ID and the version at which it was handed on. */
const TOKEN = /^(gr_[0-9a-f]{32})_(\d{1,9})$/;
export const isGasToken = (token: string) => TOKEN.test(token);
const BEARER = /^Bearer (gc_[0-9a-f]{24})\.([A-Za-z0-9_-]{43})$/i;

const digest = (secret: string) => createHash('sha256').update(secret).digest();
const refuse = (message: string) => new DomainError('forbidden', message);
const changed = () => new DomainError('conflict', 'ほかの人が先に操作したため、内容が変わりました。いまの内容を確認してください。');
const recipientOf = (message: GasMessage) => ('to' in message ? message.to.join('、') : message.name).slice(0, 400);
const newSecret = () => {
  const secret = randomBytes(32).toString('base64url');
  return { secret, hash: digest(secret).toString('hex') };
};

export interface GasDeps {
  store: ConnectStore;
  people: People;
  standing: Standing;
  batches: () => Batches;
  ports: BatchPorts;
  notifier: ApprovalNotifier | null;
  now: () => number;
}

type Owner = { user: User; account: GasAccount };

export class GasIntegrations implements BatchOrigin {
  private readonly data: GasStore;
  private readonly inFlight = new Map<string, Promise<GasAnswer>>();
  private background: Promise<void> = Promise.resolve();
  /** When its people were last told that it is stopped, or of a trouble (ms), by `${kind} ${connection}`. */
  private readonly toldAt = new Map<string, number>();
  private closing = false;

  constructor(private readonly deps: GasDeps) {
    this.data = new GasStore(deps.store);
  }

  private at(): string {
    return new Date(this.deps.now()).toISOString();
  }

  private name(userId: string): string {
    return this.deps.people.lookup(userId)?.displayName ?? '（不明な利用者）';
  }

  // ---- who may send from what

  private accounts(user: User): GasAccount[] {
    if (user.disabled) return [];
    return [...(this.deps.ports.mail?.integrationAccounts(user) ?? []), ...(this.deps.ports.line?.integrationAccounts(user) ?? [])];
  }

  private account(user: User, kind: BatchKind, accountId: string): GasAccount | null {
    return this.accounts(user).find((a) => a.kind === kind && a.id === accountId) ?? null;
  }

  /** The person in charge, while they may send from it. */
  private owner(row: ConnectionRow): Owner | null {
    const user = this.deps.people.lookup(row.owner_id);
    const account = user && this.account(user, row.kind, row.account_id);
    return user && account ? { user, account } : null;
  }

  /** Who may look at what waits: the person in charge, and everyone who sends from it without an approval. */
  private mayDecide(user: User, connection: ConnectionRow): GasAccount | null {
    const account = this.account(user, connection.kind, connection.account_id);
    return account && (connection.owner_id === user.id || account.automatic) ? account : null;
  }

  // ---- the settings

  private view(user: User, row: ConnectionRow): GasConnection {
    const owner = this.owner(row);
    const own = this.account(user, row.kind, row.account_id);
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      accountId: row.account_id,
      accountName: this.deps.ports[row.kind]?.box(row.account_id)?.name ?? '（今は使えない送信元）',
      mode: row.mode,
      mayAutomatic: own?.automatic === true,
      ownerName: this.name(row.owner_id),
      mine: row.owner_id === user.id,
      active: owner !== null,
      mayTakeOver: !owner && row.owner_id !== user.id && own?.automatic === true,
      mayDelete: this.mayDelete(user, row),
      reason: !owner ? STOPPED : row.mode === 'automatic' && !owner.account.automatic ? NEEDS_APPROVAL : null,
      createdAt: row.created_at,
      waiting: this.data.waitingOf(row.id),
      recent: row.owner_id === user.id || this.mayDecide(user, row) ? this.data.recent(row.id, RECENT_SHOWN).map((r) => ({ at: r.created_at, to: r.recipient, ...this.outcome(r) })) : null,
    };
  }

  private mayDelete(user: User, row: ConnectionRow): boolean {
    return row.owner_id === user.id || (!user.disabled && user.canManageAccess);
  }

  /**
   * A person's own connections; all of them for those who give the rights, who can stop one whose key got out; and those
   * whose person in charge may no longer send, for the ones who may go on with them (they send from it without an approval).
   */
  settings(user: User): GasSettings {
    const accounts = this.accounts(user);
    const theirs = (row: ConnectionRow) => this.mayDelete(user, row) || (!this.owner(row) && accounts.some((a) => a.automatic && a.kind === row.kind && a.id === row.account_id));
    return { accounts, connections: this.data.connections().filter(theirs).map((row) => this.view(user, row)) };
  }

  create(user: User, input: { name: string; kind: BatchKind; accountId: string; mode: GasMode }): GasSaved {
    const account = this.account(user, input.kind, input.accountId);
    if (!account) throw refuse('この送信元から送信する権限がありません。');
    if (input.mode === 'automatic' && !account.automatic) throw refuse('あなたのメールには承認が必要なため、「自動で送信」にはできません。「人が確認して送信」を選んでください。');
    const id = `gc_${randomBytes(12).toString('hex')}`;
    const { secret, hash } = newSecret();
    this.data.addConnection({ id, name: input.name, kind: input.kind, account_id: input.accountId, owner_id: user.id, mode: input.mode, key_hash: hash, created_at: this.at() });
    return { connection: this.view(user, this.data.connection(id)!), key: `${id}.${secret}` };
  }

  private mine(user: User, id: string): ConnectionRow {
    const row = this.data.connection(id);
    if (!row || row.owner_id !== user.id) throw notFound();
    return row;
  }

  setMode(user: User, id: string, mode: GasMode): GasSaved {
    const row = this.mine(user, id);
    const account = this.account(user, row.kind, row.account_id);
    if (!account) throw refuse(STOPPED);
    if (mode === 'automatic' && !account.automatic) throw refuse('あなたのメールには承認が必要なため、「自動で送信」にはできません。');
    this.data.changeConnection(id, { mode });
    return { connection: this.view(user, this.data.connection(id)!) };
  }

  /** The key from before stops at once. */
  newKey(user: User, id: string): GasSaved {
    const row = this.mine(user, id);
    if (!this.account(user, row.kind, row.account_id)) throw refuse(STOPPED);
    return this.rekey(user, id, {});
  }

  private rekey(user: User, id: string, change: { owner_id?: string }): GasSaved {
    const { secret, hash } = newSecret();
    this.data.changeConnection(id, { ...change, key_hash: hash });
    return { connection: this.view(user, this.data.connection(id)!), key: `${id}.${secret}` };
  }

  /** What still waits stays with the people who may send it; what was going out by itself comes back to them. */
  remove(user: User, id: string): GasSaved {
    const row = this.data.connection(id);
    if (!row || !this.mayDelete(user, row)) throw notFound();
    this.data.changeConnection(id, { deleted_at: this.at() });
    return { connection: null };
  }

  /** The person in charge may no longer send: another who may goes on with it, with a key of its own. */
  takeOver(user: User, id: string): GasSaved {
    const row = this.data.connection(id);
    const account = row && this.account(user, row.kind, row.account_id);
    if (!row || !account?.automatic || row.owner_id === user.id || this.owner(row)) throw notFound();
    return this.rekey(user, id, { owner_id: user.id });
  }

  // ---- the program

  /** A wrong key, one of the other kind and no key at all get the same answer. */
  authorize(kind: BatchKind, authorization: unknown): ConnectionRow {
    const parsed = typeof authorization === 'string' ? BEARER.exec(authorization) : null;
    const row = parsed && this.data.connection(parsed[1]!);
    if (!parsed || !row || row.kind !== kind || !timingSafeEqual(digest(parsed[2]!), Buffer.from(row.key_hash, 'hex'))) {
      throw new HttpError(401, { error: 'bad_key', message: `連携のキーが正しくありません。設定 › 外部との連携で発行した、${kind === 'mail' ? 'メール' : '公式LINE'}用のキーを使ってください。` });
    }
    return row;
  }

  /** Whether a request with this key would be taken; nothing is sent. */
  async check(kind: BatchKind, authorization: unknown): Promise<GasCheck> {
    const row = this.authorize(kind, authorization);
    const standing = await this.deps.standing(row.owner_id);
    const owner = this.owner(row);
    if (!owner || standing === 'gone') throw refuse(STOPPED);
    return { name: row.name, from: owner.account.name, mode: row.mode };
  }

  /** Asked again with the same ID, it answers with how the first one stands. */
  async submit(connection: ConnectionRow, externalId: string, message: GasMessage): Promise<GasAnswer> {
    // Someone who left is found out by asking: nobody else may have asked since (their account is closed by the answer).
    const standing = await this.deps.standing(connection.owner_id);
    const earlier = this.data.byExternal(connection.id, externalId);
    if (earlier) return earlier.state === 'launching' ? this.launch(earlier) : this.answer(earlier);
    const owner = this.owner(connection);
    if (!owner || standing === 'gone') {
      this.tell(connection, 'connect_stopped');
      throw refuse(STOPPED);
    }
    const many = () => this.data.since(connection.id, new Date(this.deps.now() - HOUR_MS).toISOString()) >= HOLD_AFTER_PER_HOUR;
    const held = connection.mode === 'confirm' ? null : standing !== 'member' ? NOT_CHECKED : !owner.account.automatic ? NEEDS_APPROVAL : many() ? HELD : null;
    const waits = connection.mode === 'confirm' || held !== null;
    const id = `gr_${randomBytes(16).toString('hex')}`;
    this.data.add({ id, connection_id: connection.id, external_id: externalId, created_at: this.at(), recipient: recipientOf(message), state: waits ? 'waiting' : 'launching', reason: held }, message);
    const row = this.data.request(id)!;
    if (!waits) return this.launch(row);
    this.tell(connection, 'connect_waiting');
    return this.answer(row);
  }

  private outcome(row: RequestRow): { status: GasStatus; reason: string | null } {
    if (row.state === 'waiting' || row.state === 'discarded') return { status: row.state, reason: row.reason };
    const batch = row.batch_id ? this.deps.store.batch(row.batch_id) : null;
    if (!batch || batch.state === 'sending' || batch.state === 'paused') return { status: 'sending', reason: batch?.reason ?? null };
    if (batch.state === 'pending') return { status: 'approval', reason: null };
    const item = this.deps.store.item(batch.id, 0);
    return item?.status === 'unknown' ? { status: 'unknown', reason: item.error } : { status: 'sent', reason: null };
  }

  private answer(row: RequestRow): GasAnswer {
    return { id: row.id, ...this.outcome(row) };
  }

  // ---- what waits for a person

  /** The connection of a request and this person's right to it, looked up once for each connection; null: not theirs. */
  private rights(user: User): (request: RequestRow) => { row: ConnectionRow; account: GasAccount } | null {
    const known = new Map<string, { row: ConnectionRow; account: GasAccount } | null>();
    return (request) => {
      if (!known.has(request.connection_id)) {
        const row = this.data.connectionOf(request);
        const account = this.mayDecide(user, row);
        known.set(request.connection_id, account && { row, account });
      }
      return known.get(request.connection_id)!;
    };
  }

  queue(user: User, kind: BatchKind): GasQueueResponse {
    const rights = this.rights(user);
    const of = (request: RequestRow) => {
      const known = rights(request);
      return known?.row.kind === kind ? known : null;
    };
    return {
      waiting: this.data.inState('waiting').flatMap((r): GasWaiting[] => {
        const c = of(r);
        return c ? [{ id: r.id, version: r.version, connectionId: c.row.id, connectionName: c.row.name, accountId: c.account.id, accountName: c.account.name, receivedAt: r.created_at, message: JSON.parse(r.message!) as GasMessage, reason: r.reason, needsApproval: !c.account.automatic }] : [];
      }),
      sending: this.data.sending(kind).flatMap((r) => {
        const c = of(r);
        return c ? [{ id: r.id, to: r.recipient, connectionName: c.row.name, accountId: c.account.id, reason: this.outcome(r).reason }] : [];
      }),
      unknown: this.data.unknown(kind).flatMap((r) => {
        const c = of(r);
        return c ? [{ id: r.id, version: r.version, to: r.recipient, title: r.subject, connectionName: c.row.name, accountId: c.account.id, at: r.at, reason: r.error }] : [];
      }),
    };
  }

  /** Asked for by every screen again and again: nothing of the messages is read. */
  openCount(user: User, kind: BatchKind): number {
    return this.data.openCounts().reduce((sum, w) => {
      const connection = this.data.connectionOf(w);
      return connection.kind === kind && this.mayDecide(user, connection) ? sum + w.n : sum;
    }, 0);
  }

  /** Sends one as the person corrected it. Its batch goes by the person's own right, and asks a reviewer when theirs does. */
  async send(user: User, id: string, version: number, message: { to: string[]; subject: string; body: string } | { conversationId: string; body: string }): Promise<GasAnswer> {
    const row = this.data.request(id);
    const connection = row && this.rights(user)(row)?.row;
    if (!connection) throw notFound();
    if ('to' in message !== (connection.kind === 'mail')) throw new DomainError('validation', '送信する内容の形が違います。');
    const kept = 'to' in message ? message : { name: row.recipient, ...message };
    if (!this.data.decide(id, version, 'launching', user.id, kept)) throw changed();
    return this.launch(this.data.request(id)!);
  }

  /**
   * Sends or discards the chosen ones, each as it is; 'seen': someone looked into the ones with an unknown result. Those
   * that changed since are left as they are.
   */
  many(user: User, action: 'send' | 'discard' | 'seen', items: { id: string; version: number }[]): number {
    const rights = this.rights(user);
    const theirs = items.filter(({ id }) => {
      const row = this.data.request(id);
      return row !== null && rights(row) !== null;
    });
    const taken = this.deps.store.tx(() => theirs.filter(({ id, version }) => action === 'seen' ? this.data.seen(id, version, this.at()) : this.data.decide(id, version, action === 'send' ? 'launching' : 'discarded', user.id, null)));
    // The answer does not wait for LINE's count of the month before each.
    if (action === 'send') this.inBackground(taken.map((t) => t.id));
    return taken.length;
  }

  private inBackground(ids: string[]): void {
    this.background = this.background.then(async () => {
      for (const id of ids) {
        if (this.closing) return;
        try {
          const row = this.data.request(id);
          if (row?.state === 'launching') await this.launch(row);
        } catch {
          // Its file cannot be read or written now: retry() finds it again.
        }
      }
    });
  }

  // ---- handing a message on

  private launch(row: RequestRow): Promise<GasAnswer> {
    const running = this.inFlight.get(row.id);
    if (running) return running;
    const work = this.handOn(row).finally(() => this.inFlight.delete(row.id));
    this.inFlight.set(row.id, work);
    return work;
  }

  private async handOn(row: RequestRow): Promise<GasAnswer> {
    const connection = this.data.connectionOf(row);
    const token = `${row.id}_${row.version}`;
    try {
      const made = this.deps.store.byToken(token);
      this.data.queued(row.id, row.version, made?.id ?? (await this.makeBatch(row, connection, token)));
    } catch (err) {
      // Anything else (the file, for one): it stays as it is and is handed on again (retry()).
      if (!(err instanceof DomainError || err instanceof HttpError)) throw err;
      if (this.data.wait(row.id, row.version, err.message, null)) this.tell(connection, 'connect_waiting');
    }
    return this.answer(this.data.request(row.id)!);
  }

  private async makeBatch(row: RequestRow, connection: ConnectionRow, clientToken: string): Promise<string> {
    const author = row.decided_by ? this.deps.people.lookup(row.decided_by) : this.owner(connection)?.user;
    const stop = this.stopReason(clientToken);
    if (stop) throw refuse(stop);
    if (!author) throw refuse(STOPPED);
    const message = JSON.parse(row.message!) as GasMessage;
    const source = `連携：${connection.name}`;
    const common = { clientToken, source, columns: [], body: message.body, skipped: [] };
    if ('to' in message) {
      const rows = [{ line: 1, title: recipientOf(message), to: message.to, cells: [] }];
      return this.deps.batches().createMail(author, { ...common, mailboxId: connection.account_id, rows, subject: message.subject, cc: [], bcc: [], replyTo: null, replyDue: null, note: '' }, [], { automated: row.decided_by === null }).id;
    }
    const port = this.deps.ports.line;
    if (!port) throw refuse('このサーバーでは、公式LINE から送信できません。');
    const conversationId = message.conversationId ?? port.integrationRecipient(author, connection.account_id, message.name);
    const rows = [{ line: 1, title: message.name, conversationId, cells: [] }];
    return (await this.deps.batches().createLine(author, { ...common, accountId: connection.account_id, rows, imageIds: [], fileIds: [], publicDays: 1 }, true)).id;
  }

  /** What a stop of the app, or a trouble with its file, left on the way. */
  retry(): void {
    try {
      const left = this.data.inState('launching').filter((r) => !this.inFlight.has(r.id));
      if (left.length > 0) this.inBackground(left.map((r) => r.id));
    } catch {
      // The file cannot be read now: the next round.
    }
  }

  // ---- the batch of a request (batches.ts asks)

  private ofToken(token: string): RequestRow | null {
    const parsed = TOKEN.exec(token);
    const row = parsed && this.data.request(parsed[1]!);
    return row && row.version === Number(parsed![2]) ? row : null;
  }

  owns(token: string): boolean {
    return isGasToken(token);
  }

  /** A message a person sent goes by that person's right; one that goes by itself needs its connection as it is now. */
  stopReason(token: string): string | null {
    const row = this.ofToken(token);
    if (!row || row.decided_by !== null) return null;
    const connection = this.data.connectionOf(row);
    if (connection.deleted_at) return DELETED;
    if (connection.mode !== 'automatic') return SWITCHED;
    const owner = this.owner(connection);
    return !owner ? STOPPED : owner.account.automatic ? null : NEEDS_APPROVAL;
  }

  /** Inside the step that ends the batch: the message waits for a person again. */
  takeBack(batch: BatchRow, item: BatchItemRow, reason: string): void {
    const row = this.ofToken(batch.submit_token);
    if (!row) return;
    const recipient = JSON.parse(item.recipient_json) as string[];
    this.data.wait(row.id, row.version, reason, batch.kind === 'mail' ? { to: recipient, subject: item.subject, body: item.body } : { name: row.recipient, conversationId: recipient[0], body: item.body });
  }

  tookBack(batch: BatchRow): void {
    const row = this.data.request(TOKEN.exec(batch.submit_token)![1]!);
    if (row) this.tell(this.data.connectionOf(row), 'connect_waiting', row.decided_by);
  }

  trouble(batch: BatchRow): void {
    const row = this.ofToken(batch.submit_token);
    if (row) this.tell(this.data.connectionOf(row), 'connect_trouble', row.decided_by);
  }

  /** Also of a mail that did not go out and was sent anew since. */
  label(token: string): string | null {
    const parsed = TOKEN.exec(token);
    const row = parsed && this.data.request(parsed[1]!);
    return row ? `連携：${this.data.connectionOf(row).name}` : null;
  }

  // ---- telling people

  /**
   * The person in charge (and whoever had it sent); when they may no longer send, those who may take it over, or else
   * those who give the right to. Once when something begins to wait, then at most once an hour while more arrives (a
   * stop and a trouble are counted apart from it): the count on the screens is the record.
   */
  private tell(connection: ConnectionRow, kind: 'connect_waiting' | 'connect_trouble' | 'connect_stopped', alsoTo: string | null = null): void {
    if (!this.deps.notifier) return;
    try {
      const now = this.deps.now();
      const waiting = this.data.waitingOf(connection.id);
      const key = `${kind} ${connection.id}`;
      const last = kind !== 'connect_waiting' ? (this.toldAt.get(key) ?? 0) : connection.noticed_at === null || waiting <= 1 ? 0 : Date.parse(connection.noticed_at);
      if (now - last < HOUR_MS) return;
      const owner = this.owner(connection)?.user;
      const also = alsoTo && alsoTo !== owner?.id ? this.deps.people.lookup(alsoTo) : undefined;
      const people = () => {
        const all = this.deps.people.list().filter((u) => !u.disabled);
        const senders = all.filter((u) => this.account(u, connection.kind, connection.account_id)?.automatic);
        return senders.length > 0 ? senders : all.filter((u) => u.canManageAccess);
      };
      const targets = owner || also ? [owner, also].filter((u): u is User => !!u && !u.disabled) : people();
      if (targets.length === 0) return;
      if (kind === 'connect_waiting') this.data.changeConnection(connection.id, { noticed_at: new Date(now).toISOString() });
      else this.toldAt.set(key, now);
      const accountName = this.deps.ports[connection.kind]?.box(connection.account_id)?.name ?? '';
      this.deps.notifier({
        kind,
        requestId: connection.id,
        version: Math.floor(now / 1000),
        actor: targets[0]!,
        targets,
        mailboxName: accountName,
        authorName: this.name(connection.owner_id),
        subject: connection.name,
        connection: { kind: connection.kind, name: connection.name, boxId: connection.account_id, waiting },
      });
    } catch {
      // It waits all the same; the screens show it.
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.background;
    await Promise.allSettled(this.inFlight.values());
  }

  wipe(): void {
    this.data.wipe();
  }
}
