import { randomBytes } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { DemoMailStatusResponse, MailSendRequest } from '../../shared/mailbox.js';
import type { MailDraftContent } from '../../shared/mailDrafts.js';
import { MailEvents } from '../connect/event-sources.js';
import { openConnect, withBatches, type ConnectRuntime } from '../connect/runtime.js';
import { SAMPLE_MAILBOXES } from '../connector/fixtures.js';
import { SYSTEM_ACTOR } from '../domain/seed.js';
import { notFound, type User } from '../domain/types.js';
import { CommitteeAddresses } from '../mailbox/addresses.js';
import { MailApprovals } from '../mailbox/approval.js';
import { requestBySubmitToken, setReviewGrant } from '../mailbox/approval-store.js';
import type { OutgoingAttachment } from '../mailbox/compose.js';
import type { MailboxConfig, MailboxDefinition, MailSendConfig } from '../mailbox/config.js';
import { openMailDrafts, type MailDraftStore } from '../mailbox/drafts.js';
import { registerMailSendRoutes } from '../mailbox/routes.js';
import { MailSender } from '../mailbox/send.js';
import { MailboxService, type People } from '../mailbox/service.js';
import { registerSignatureRoutes, SignatureStore } from '../mailbox/signature.js';
import type { MailTransport } from '../mailbox/smtp.js';
import type { LinePort } from '../connect/port.js';
import { MailboxStore } from '../mailbox/store.js';
import { DemoSheetSource } from './connect-sheet.js';
import { FULL_USER_ID } from './context.js';

// デモの全データのメールの送信（2026-12-16）: 新しいメール・下書き・承認（承認待ち・差し戻し）・署名・送信箱を、デモの
// データのフォルダの下の demo-mail/ で動かす。委員会の受信箱と同じ送信の道（mailbox/routes.ts の registerMailSendRoutes）
// と同じ部品（MailboxStore・MailSender・MailApprovals・下書き・署名）を使い、違うのは次の点だけ。
// - 外へは何も出ない（模擬送信）。transport は何もしない関数を直接渡すので、SMTP にもグローバルの fetch にも触れない。
//   送ったメールは demo-mail/ の mail.sqlite3 に記録され、送信箱に出る。合成の受信箱（state.json）のスレッドには加わらない
//   （返信は作れない。合成のスレッドの受信は state.json にあり、ここの送信からは答えられない）。
// - 個人情報送信モード（2026-12-31）も同じ何もしない transport で使える（本番で要る mail-private.json は読まない）。
// - 入れるのは合成の現役委員（syntheticCurrentMemberIds）だけ。権限管理だけのデモ管理者（u-admin、要件 R13）は 404。
// - 受信の取り込み（/v1/mail/ingest）と /api/mail/status は登録しない（受信は今までどおり合成の受信箱）。
// 送信と校閲の権限は種で入れるだけで、画面からは変えられない（受信箱の権限の画面は合成の受信箱のまま）。
// 人・団体・アドレスはすべて架空。アドレスは予約ドメイン（.example・.invalid）だけ。

export { DEMO_MAIL_DIR } from './context.js';
/** 差出人の名前と、署名の団体の行。実在の名前は使わない。 */
const DEMO_FROM_NAME = '学園祭実行委員会（デモ）';
/** 送ったメールの記録用の BCC（MailSender が必須とする）。模擬送信なので、どこにも届かない。 */
const DEMO_RECORD_BCC = 'record@shared-mail.example';

/** 合成の共有受信箱 3 つと同じ ID・名前・アドレス（connector/fixtures.ts）。 */
const MAILBOXES: MailboxDefinition[] = SAMPLE_MAILBOXES.map((m, i) => ({ id: m.id, name: m.name, address: m.address, catchAll: i === 0, forwardsTo: [], subjectTag: null }));

/** 何も送らない transport。外への通信は一切しない。 */
const MOCK_TRANSPORT: MailTransport = { send: async () => {} };

function demoConfig(dataDir: string): MailboxConfig & { send: MailSendConfig } {
  return {
    dataDir,
    mailboxes: MAILBOXES,
    domainAliases: {},
    // 受信の取り込みは登録しないので使われない。
    ingestKey: randomBytes(32),
    previewDiscordUserIds: [],
    idleHours: 12,
    backfillUseGroupDelivery: false,
    draftBccAddress: DEMO_RECORD_BCC,
    restrictedSenderDomains: [],
    send: {
      // MOCK_TRANSPORT が受け取るだけで、どこにも接続しない。
      smtp: { host: 'smtp.demo.invalid', port: 465, security: 'tls', user: 'sender@shared-mail.example', password: '' },
      fromName: DEMO_FROM_NAME,
      mailboxIds: MAILBOXES.map((m) => m.id),
      // 公開デモのディスクを使いすぎないよう、本番より小さくする。
      maxAttachmentBytes: 2 * 1024 * 1024,
      maxRecipients: 99,
    },
  };
}

/** デモのメールの送信の部品。 */
export interface DemoMailSend {
  store: MailboxStore;
  drafts: MailDraftStore | null;
  signatures: SignatureStore | null;
  addresses: CommitteeAddresses;
  service: MailboxService;
  sender: MailSender;
  approvals: MailApprovals;
  sendConfig: MailSendConfig;
  organization: string;
  /** シートの宛先と差し込み送信（2026-12-31、connect-sheet.ts の合成の表）。保存ファイルを開けないときは null。 */
  connect: ConnectRuntime | null;
  /** 「サンプルをリセット」: 送信・下書き・承認と権限を消して種を入れ直す。署名は残す。 */
  reset(now: string): Promise<void>;
  close(): void;
}

const DAY_MS = 86_400_000;
const at = (now: string, daysAgo: number) => new Date(Date.parse(now) - daysAgo * DAY_MS);

interface SeedSent {
  token: string;
  userId: string;
  mailboxId: string;
  daysAgo: number;
  to: string[];
  subject: string;
  body: string;
  /** 個人情報送信モードで送った分。本文と添付は残らず、送信箱に記録だけが出る。 */
  privately?: { memo: string; files: OutgoingAttachment[] };
}

/** 送信済みの種 3 通（最後の 1 通は個人情報送信モード）。 */
const SEED_SENT: SeedSent[] = [
  {
    token: 'demoseed-sent-0001',
    userId: FULL_USER_ID,
    mailboxId: 'mbx-support',
    daysAgo: 3.2,
    to: ['来場予定者サンプル3 <visitor3@visitor.example>'],
    subject: '当日の入場のご案内',
    body: '来場予定者サンプル3 様\n\nお問い合わせありがとうございます。当日は正門からお入りください。受付で入場の案内をお渡しします。\nほかにご不明な点があれば、このメールにご返信ください。\n\n学園祭実行委員会（デモ） 全権限デモ',
  },
  {
    token: 'demoseed-sent-0002',
    userId: 'u-editor-c',
    mailboxId: 'mbx-billing',
    daysAgo: 1.4,
    to: ['印刷会社サンプル <invoice@print-vendor.example>'],
    subject: '請求書の受領のご連絡',
    body: '印刷会社サンプル ご担当者様\n\n請求書を受け取りました。社内で確認のうえ、期日までにお支払いします。\n\n学園祭実行委員会（デモ） 編集担当C',
  },
  {
    token: 'demoseed-sent-0003',
    userId: FULL_USER_ID,
    mailboxId: 'mbx-support',
    daysAgo: 0.8,
    to: ['レンタカー会社サンプル <reserve@rentacar.example>'],
    subject: '車両の予約に必要な書類の送付',
    body: '（個人情報送信モードのため、この本文はどこにも残りません）',
    privately: { memo: '前日搬入の車の予約。運転する委員 1 名の免許証の写しを送付', files: [{ filename: 'sample.txt', contentType: 'text/plain', content: Buffer.from('sample') }] },
  },
];

/** 承認待ちの種 1 件（u-editor-a が依頼し、校閲者の u-full が承認か差し戻しをする）。 */
const SEED_APPROVAL = {
  token: 'demoseed-approval-0001',
  userId: 'u-editor-a',
  mailboxId: 'mbx-sales',
  daysAgo: 0.2,
  to: ['協賛企業サンプルA 広報担当 <pr@sponsor-a.example>'],
  subject: '協賛のお礼と当日のご案内',
  body: '協賛企業サンプルA 広報担当様\n\nこのたびはご協賛いただき、ありがとうございます。当日は受付で関係者の名札をお渡しします。開場の 30 分前にお越しください。\n\n学園祭実行委員会（デモ） 編集担当A',
  note: '協賛企業に初めて送るメールです。言い回しを確認してください。',
};

/** 「連携からの送信待ち」の種（2027-01-01）: フォームの受付から頼まれた 2 通が、人の確認を待っている。連携は u-full のもの。 */
const SEED_ASKED = {
  name: '出展申込フォームの受付',
  mailboxId: 'mbx-support',
  mails: [
    {
      requestId: 'demoseed-asked-0001',
      to: ['出展団体サンプル4 <booth4@exhibitor.example>'],
      subject: '【受付】出展のお申し込みを受け付けました',
      body: '出展団体サンプル4 ご担当者様\n\n出展のお申し込みを受け付けました。\n内容を確認のうえ、担当者からご連絡します。\n\n学園祭実行委員会（デモ）',
    },
    {
      requestId: 'demoseed-asked-0002',
      to: ['出展団体サンプル5 <booth5@exhibitor.example>'],
      subject: '【受付】出展のお申し込みを受け付けました',
      body: '出展団体サンプル5 ご担当者様\n\n出展のお申し込みを受け付けました。\n内容を確認のうえ、担当者からご連絡します。\n\n学園祭実行委員会（デモ）',
    },
  ],
};

/** 下書きの種 1 件（u-full）。 */
const SEED_DRAFT: MailDraftContent = {
  mailboxId: 'mbx-sales',
  to: '出展団体サンプル2 <booth2@exhibitor.example>',
  cc: '',
  bcc: '',
  replyTo: '',
  subject: '出展ブースの配置について',
  body: '出展団体サンプル2 ご担当者様\n\n出展ブースの配置が決まりましたので、お知らせします。\n（ここに配置図の説明を書く）\n\n学園祭実行委員会（デモ） 全権限デモ',
  replyDue: '',
  dueSentence: false,
  note: '',
  clientToken: 'demoseed-draft-0001',
  attachments: [],
};

/**
 * 種を入れる。送信の権限がまだ 1 つも無いとき（初めての起動とリセットのあと）だけ入れる。権限: u-full は 3 箱の送信と
 * 校閲（承認者）、u-editor-c は請求の送信。ほかの現役委員は付与なしで、校閲者のいる箱では承認を依頼する側になる。
 * 中身（送信済み 3 通・承認待ち 1 件・下書き 1 件）は送信の識別子でも重ねない。日付は起動時刻からの相対。
 */
async function seed(d: Omit<DemoMailSend, 'reset' | 'close' | 'connect'>, people: People, now: string): Promise<void> {
  if (d.store.sendGrants().length > 0) return;
  for (const m of MAILBOXES) {
    d.store.setSendGrant(FULL_USER_ID, m.id, true, SYSTEM_ACTOR, now);
    setReviewGrant(d.store, FULL_USER_ID, m.id, true, SYSTEM_ACTOR, now);
  }
  d.store.setSendGrant('u-editor-c', 'mbx-billing', true, SYSTEM_ACTOR, now);

  for (const s of SEED_SENT) {
    const user = people.lookup(s.userId);
    if (!user || d.store.outgoingByToken(s.token)) continue;
    const request: MailSendRequest = { clientToken: s.token, mailboxId: s.mailboxId, to: s.to, cc: [], bcc: [], subject: s.subject, body: s.body, replyToReceiptId: null, markThreadDone: false, privateSend: s.privately ? { memo: s.privately.memo } : null };
    await d.sender.sendMail(user, request, s.privately?.files ?? [], at(now, s.daysAgo));
  }
  const author = people.lookup(SEED_APPROVAL.userId);
  if (author && !requestBySubmitToken(d.store, SEED_APPROVAL.token)) {
    const a = SEED_APPROVAL;
    d.approvals.submit(author, { clientToken: a.token, mailboxId: a.mailboxId, to: a.to, cc: [], bcc: [], subject: a.subject, body: a.body, replyToReceiptId: null, markThreadDone: false, note: a.note }, [], at(now, a.daysAgo));
  }
  if (d.drafts && people.lookup(FULL_USER_ID) && !d.drafts.list(FULL_USER_ID).some((x) => x.content.clientToken === SEED_DRAFT.clientToken)) {
    d.drafts.create(FULL_USER_ID, SEED_DRAFT, at(now, 0.05).toISOString());
  }
}

/** 連携がまだ 1 つも無いとき（初めての起動とリセットのあと）だけ入れる。GAS と同じ口を通し、キーは残さない。 */
async function seedAsked(connect: ConnectRuntime | null, people: People): Promise<void> {
  const user = people.lookup(FULL_USER_ID);
  if (!connect?.gas || !user || connect.gas.settings(user).connections.length > 0) return;
  const { key } = connect.gas.create(user, { name: SEED_ASKED.name, kind: 'mail', accountId: SEED_ASKED.mailboxId, mode: 'confirm' });
  const connection = connect.gas.authorize('mail', `Bearer ${key!}`);
  for (const { requestId, ...mail } of SEED_ASKED.mails) await connect.gas.submit(connection, requestId, mail);
}

/** mail.sqlite3 の行（meta 以外）と添付のファイルを消す。ファイル自体は開いたまま残す（Windows では開いたファイルを消せない）。 */
function wipe(store: MailboxStore): void {
  const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('meta','sqlite_sequence')").all() as { name: string }[]).map((t) => t.name);
  store.db.exec('BEGIN IMMEDIATE');
  try {
    for (const t of tables) store.db.exec(`DELETE FROM "${t.replaceAll('"', '""')}"`);
    store.db.exec('COMMIT');
  } catch (err) {
    store.db.exec('ROLLBACK');
    throw err;
  }
  for (const entry of readdirSync(store.attachmentDir)) rmSync(path.join(store.attachmentDir, entry), { recursive: true, force: true });
}

/**
 * デモのメールの送信を `dir`（デモのデータのフォルダの下の demo-mail/）で開き、種を入れる。`people` はデモの利用者
 * （state.json の今の値を読む）。開けないときは投げる（runtime.ts が tryDemoExtra で包み、ほかの機能は動く）。
 */
export async function openDemoMailSend(dir: string, people: People, now: string): Promise<DemoMailSend> {
  const config = demoConfig(dir);
  const store = new MailboxStore(dir);
  let drafts: MailDraftStore | null = null;
  try {
    drafts = openMailDrafts(dir);
    let signatures: SignatureStore | null;
    try {
      signatures = SignatureStore.open(dir);
    } catch {
      console.error('デモの署名の設定を読み込めないため、署名の設定だけを止めました。ほかの機能は動きます。');
      signatures = null;
    }
    const addresses = new CommitteeAddresses(config.mailboxes, config.domainAliases);
    const service = new MailboxService(store, addresses, people, config.send.mailboxIds, () => new Date().toISOString());
    const sender = new MailSender(store, addresses, config, MOCK_TRANSPORT, service, MOCK_TRANSPORT);
    // 承認の知らせ（Discord・プッシュ）は送らない。件数は画面に出る。
    const approvals = new MailApprovals(store, addresses, people, service, sender, null);
    const parts = { store, drafts, signatures, addresses, service, sender, approvals, sendConfig: config.send, organization: DEMO_FROM_NAME };
    await seed(parts, people, now);
    const opened = drafts;
    const connect = openConnect(dir, { sheetKey: null }, { sheets: new DemoSheetSource(), now: Date.now });
    return {
      ...parts,
      connect,
      async reset(when: string) {
        wipe(store);
        opened?.db.exec('DELETE FROM drafts');
        connect?.wipe();
        await seed(parts, people, when);
        await seedAsked(connect, people);
      },
      close() {
        connect?.close();
        opened?.close();
        store.close();
      },
    };
  } catch (err) {
    drafts?.close();
    store.close();
    throw err;
  }
}

/** registerDemoMailSend に渡すもの。 */
export interface DemoMailSendDeps {
  requireUser: (request: FastifyRequest) => User;
  /** 合成の現役委員（syntheticCurrentMemberIds）として確かめられた人か。今の state.json で判定する。 */
  isMember: (user: User) => boolean;
  people: People;
  /** 公式LINE の模擬送信（http/line-routes.ts）で差し込み送信するときの口。 */
  linePort: LinePort | null;
  /** 公式LINE の返信の権限が 1 つでもある人か（シートを読み込める人の判定）。 */
  mayReplyLine: (user: User) => boolean;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
  clock: () => string;
}

/**
 * デモのメールの送信の道: 委員会の受信箱と同じ送信の道（mock の印つき）、署名の道、承認の件数と送信箱の有無
 * （GET /api/demo/mail）。合成の現役委員でない人（u-admin など）には、どれも無いのと同じ 404 で答える。
 */
export function registerDemoMailSend(app: FastifyInstance, rt: DemoMailSend, deps: DemoMailSendDeps): void {
  const reader = (request: FastifyRequest): User => {
    const user = deps.requireUser(request);
    if (user.disabled || !deps.isMember(user)) throw notFound();
    return user;
  };
  registerSignatureRoutes(app, rt.signatures, { signedIn: reader, parse: deps.parse, clock: deps.clock, organization: rt.organization });
  const sending = registerMailSendRoutes(app, {
    service: rt.service,
    addresses: rt.addresses,
    sender: rt.sender,
    sendConfig: rt.sendConfig,
    approvals: rt.approvals,
    signatures: rt.signatures,
    organization: rt.organization,
    drafts: rt.drafts,
    reader: (request) => reader(request),
    parse: deps.parse,
    clock: deps.clock,
    now: () => Date.parse(deps.clock()),
    mock: true,
    connect: rt.connect?.view ?? null,
    ...(rt.connect ? { integrationLabel: rt.connect.integrationLabel } : {}),
  });
  if (rt.connect) {
    rt.connect.ports.line = deps.linePort;
    rt.connect.register(app, {
      people: deps.people,
      // 模擬送信なので、間はほとんど空けない（進み具合は見える）。
      mail: { store: rt.store, addresses: rt.addresses, service: rt.service, sender: rt.sender, maxAttachmentBytes: rt.sendConfig.maxAttachmentBytes, gapMs: 300 },
      notifier: null,
      standing: () => Promise.resolve('member'),
      // GAS にも何も出さない。どの URL も、受け取ったことにする。
      events: { sources: [new MailEvents(rt.store, rt.addresses, (user) => !user.disabled && deps.isMember(user), () => null)], mailboxes: rt.addresses.mailboxes, fetch: null },
      reader: (request) => reader(request),
      maySend: (user) => sending.optionsFor(user).from.length > 0 || deps.mayReplyLine(user),
      parse: deps.parse,
      onMade: (user, clientToken) => void rt.drafts?.deleteByToken(user.id, clientToken),
    });
    app.addHook('onReady', () => seedAsked(rt.connect, deps.people));
  }
  app.get('/api/demo/mail', async (request): Promise<DemoMailStatusResponse> => {
    const user = reader(request);
    return { approvals: withBatches(rt.approvals.counts(user), rt.connect, user), sentBox: true };
  });
}
