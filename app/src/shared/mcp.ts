// Connections from AI assistants (MCP, 2026-12-18, ../../docs/mcp.md): what the consent page and the settings screen
// are told. A member lets an assistant (an MCP client such as Claude) use parts of the app as themselves; each part is
// a scope the member sees on the consent page. Nothing here names a token.

/** In the order of the screens. */
export const MCP_SCOPES = ['mail:read', 'mail:draft', 'mail:outgoing', 'mail:revise', 'mail:triage', 'tasks:read', 'tasks:write', 'office:read', 'office:write', 'items:read', 'contacts:read', 'line:read', 'books:read', 'books:records', 'books:write', 'confirm:prepare'] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

/**
 * What mcp.json offers when it names no `scopes`. 会計 is not among them: the committee's books go to an assistant's
 * service, and an assistant writes in them, only where the file says so ("books:read", "books:write" written out in
 * `scopes`). Nor is mail on its way out ("mail:outgoing" to read it, "mail:revise" to change the text of what waits for
 * an approval, 2026-12-31): a connection made before them does not start reading or changing what others wrote.
 * Nor are 事務 ("office:read"), 物品と当日 ("items:read"), 連絡先と団体 ("contacts:read") and 公式LINE ("line:read")
 * (2027-01-01).
 */
export const DEFAULT_MCP_SCOPES: readonly McpScope[] = ['mail:read', 'mail:draft', 'tasks:read', 'tasks:write'];

/**
 * Scopes a member turns on by hand (2026-12-21, review): left out when a client asks for no scope (or none known), and
 * unticked when the consent page opens, so a connection made for mail or tasks does not book anything by itself, nor
 * changes a mail others wrote (mail:revise, 2026-12-31), sorts the mail (mail:triage) or writes in the calendar and the
 * decisions (office:write, 2027-01-01), nor hands the assistant's service the names, addresses and conversations of
 * people outside the committee (contacts:read, line:read) or the names people paid under (books:records, 2027-01-01).
 * confirm:prepare only puts things before the member, and is asked for by hand like what writes.
 */
export const OPT_IN_MCP_SCOPES: readonly McpScope[] = ['mail:revise', 'mail:triage', 'office:write', 'contacts:read', 'line:read', 'books:records', 'books:write', 'confirm:prepare'];

export const isMcpScope =(v: unknown): v is McpScope => (MCP_SCOPES as readonly unknown[]).includes(v);

/** What each scope lets the assistant do, as the consent page says it. */
export const MCP_SCOPE_LABELS: Record<McpScope, string> = {
  'mail:read': 'メールを読む（受信箱の一覧・スレッドの本文・検索）',
  'mail:draft': 'メールの下書きを作る・AI が作った下書きを書き直す（送信はできません）',
  'mail:outgoing': '送る前のメールを読む（承認待ち・予約の一覧と全文、自分が画面で書いた下書き。承認・差し戻し・送信はできません）',
  'mail:revise': '承認待ちのメールの本文を直す（あなたが校閲する受信箱の、ほかの委員が書いたもの。直したあとも承認待ちのまま。宛先・件名の変更、承認、送信はできません。「送る前のメールを読む」も要ります。最初は印が外れています）',
  'mail:triage': '届いたメールを整理する（対応状況・担当・ラベル・期限・対応メモ。送信・移動・削除はできません。最初は印が外れています）',
  'tasks:read': 'タスクを読む（一覧・詳細・履歴）',
  'tasks:write': 'タスクを作る・更新する（担当・期限・状況など）',
  'office:read': '事務を読む（掲示板・News・決定事項・委員会の予定・議事録。投稿や変更はできません）',
  'office:write': '事務に書く（委員会の予定を足す・直す、決定事項を登録する・直す・取り消す。掲示板への投稿や、予定の削除はできません。最初は印が外れています）',
  'items:read': '物品と当日の連絡板を読む（貸出物品・消耗品の在庫と貸出先、団体ごとの回収の状況、当日の連絡。貸出・返却の登録や書き込みはできません）',
  'contacts:read': '連絡先と団体を読む（氏名・メール・電話・住所・メモ、協賛や出展の状況、団体への一斉メールの状況。変更や送信はできません。最初は印が外れています）',
  'line:read': '公式LINE を読む（会話・対応メモ・あなたの書きかけの返信。返信や配信はできません。最初は印が外れています）',
  'books:read': '会計を読む（残高・予算と実績・取引・立替精算の状況・口座と科目の一覧。記帳や承認はできません）',
  'books:records': '会計の帳簿を読む（出納帳・現金の数え・仕訳帳・総勘定元帳・月の締めの確かめ・請求と入金。入金には振込の名義が入ります。変更や締めはできません。最初は印が外れています）',
  'books:write': '会計に記帳する（銀行明細・証憑・未収と未払を読み、取引の記帳・銀行明細の照合と登録・対象外・証憑の添付をする。承認・返金・取り消し・締めはできません。最初は印が外れています）',
  'confirm:prepare': '確認待ちを作る（掲示板への投稿と、承認待ちのメールの承認・差し戻しを用意する。あなたがホームの「AI からの確認待ち」で押すまで、何も起きません。メールには「送る前のメールを読む」も要ります。最初は印が外れています）',
};

/** Why this member cannot connect an assistant. */
export type McpRefusal = 'temporary_staff' | 'mfa_not_enrolled' | 'not_listed';

/** POST /api/mcp/request/view: the request as the signed-in member sees it on the consent page. */
export interface McpRequestView {
  /** The assistant's name, as its own metadata document says (shown as a claim, beside the host that says it). */
  clientName: string;
  /** The host that publishes the assistant's metadata document (its identity); registered: the host of its way back. */
  clientHost: string;
  /**
   * Registered at the registration endpoint (Gemini): no metadata document; the name is what the registration said,
   * and only the way back was checked. Absent for an assistant of a metadata document.
   */
  registered?: boolean;
  /** Registered: the whole way back (the only thing of the assistant checked), shown in full. Absent otherwise. */
  returnUri?: string;
  /** Where the browser goes back with the code. */
  returnHost: string;
  /** The way back is a program on this computer (a loopback address): any local program could be the one asking. */
  loopback: boolean;
  scopes: McpScope[];
  refused: McpRefusal | null;
  needsPassword: boolean;
  needsMfa: boolean;
  /** The password and the second factor count when typed within this many minutes. */
  windowMinutes: number;
  /** How long the connection lasts once made. */
  connectionDays: number;
  expiresInSeconds: number;
}

export interface McpRedirect {
  redirect: string;
}

/** One connection of a member, without its tokens. */
export interface McpConnectionView {
  id: string;
  clientName: string;
  clientHost: string;
  /** A registered assistant's whole way back (absent for an assistant of a metadata document). */
  returnUri?: string;
  scopes: McpScope[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  /** Access administrators' list only: whose connection it is. */
  memberName?: string;
}

/** GET /api/mcp/connections. */
export interface McpConnectionsResponse {
  /** mcp.json is in place: the endpoint exists. */
  enabled: boolean;
  /** The address to give the assistant (the MCP server's URL); null while off. */
  endpoint: string | null;
  /** Why this member cannot connect, or null. */
  refused: McpRefusal | null;
  /** The parts this server offers (mcp.json may leave some out). */
  scopes: McpScope[];
  connectionDays: number;
  /** The member's own connections. */
  connections: McpConnectionView[];
  /** Access administrators: every member's connections (names only, no content). Absent for others. */
  all?: McpConnectionView[];
}
