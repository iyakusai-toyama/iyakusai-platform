/**
 * 事務 › News (2026-12-28; ../../docs/news.md): what changed in the system, in words for the committee members. The Bot
 * writes an item after a change reached production (it reads ログ › システムの更新's records through POST /v1/bot/news); an
 * access administrator may correct or hide one. ログ › システムの更新 stays the full record, with versions and pull requests.
 */

/** The screen an item is about; 全体: more than one, or none in particular (the login, the notifications). */
export const NEWS_AREAS = ['ホーム', 'タスク', 'カレンダー', 'メール', '公式LINE', '連絡先', '掲示板', 'Webサイト', '会計', '物品貸出', 'パスワード帳', '印刷', '白パス', 'Bot', 'ログ', '設定', '全体'] as const;
export type NewsArea = (typeof NEWS_AREAS)[number];

export const NEWS_KINDS = ['new', 'change', 'fix'] as const;
export type NewsKind = (typeof NEWS_KINDS)[number];
export const NEWS_KIND_LABELS: Record<NewsKind, string> = { new: '新機能', change: '変更', fix: '修正' };

/** The places in the app an item may lead to. Nothing else is linked (the Bot chooses from this list). */
export const NEWS_LINKS = [
  { href: '#/home', label: 'ホーム' },
  { href: '#/tasks', label: 'タスク' },
  { href: '#/tasks/candidates', label: 'タスク候補' },
  { href: '#/calendar', label: 'カレンダー' },
  { href: '#/all', label: 'メール' },
  { href: '#/all?sent=1', label: '送信箱' },
  { href: '#/all?drafts=1', label: '下書き' },
  { href: '#/line', label: '公式LINE' },
  { href: '#/contacts', label: '連絡先' },
  { href: '#/decisions', label: '決定の記録' },
  { href: '#/board', label: 'お知らせ' },
  { href: '#/board/candidates', label: 'お知らせの候補' },
  { href: '#/site', label: 'Webサイト' },
  { href: '#/vault', label: 'パスワード帳' },
  { href: '#/print', label: '印刷' },
  { href: '#/pass', label: '白パス' },
  { href: '#/books', label: '会計' },
  { href: '#/books/claims', label: '立替の申請' },
  { href: '#/bot', label: 'Bot' },
  { href: '#/bot/minutes', label: '議事録' },
  { href: '#/logs', label: 'Bot の依頼' },
  { href: '#/logs/ai', label: 'AI の使用量' },
  { href: '#/settings', label: '設定' },
  { href: '/rental', label: '物品貸出' },
] as const;

export const newsLinkLabel = (href: string): string | null => NEWS_LINKS.find((l) => l.href === href)?.label ?? null;

export const NEWS_LIMITS = {
  /** What the Bot is asked to keep to: an administrator's correction may be longer (NEWS_EDIT_LIMITS). */
  title: 60,
  /** The whole text, its paragraphs together. */
  body: 500,
  paragraphs: 3,
  /** Changes and pull requests given to the Bot at a time (one day's, the oldest first). */
  batchReleases: 10,
  batchPrs: 30,
  /** Earlier items told to the Bot, so that it does not write the same again. */
  recent: 60,
  /** A change is given to the Bot this long after it went in: a second one right after it is then told together. */
  quietMinutes: 10,
  /** Answers that cannot be used before the batch is given up (an administrator can have it tried again). */
  attempts: 3,
  /** The first start: the changes of this many days before it are written about too. */
  backfillDays: 14,
  /** An item is new for a person for this long, unless they opened News since. */
  freshDays: 14,
  /** The newest items given to the home screen, read or not (it shows BULLETIN_LIMITS.homeItems rows with the notices). */
  homeItems: 3,
  page: 100,
  countMax: 1000,
} as const;

/** What a correction may take (2026-12-31): far over what an item needs, and as many paragraphs as wanted. */
export const NEWS_EDIT_LIMITS = { title: 300, body: 10_000 } as const;

export const NEWS_ID = /^nw_[0-9a-f]{16}$/;

export const NEWS_HREF = '#/board/news';
export const newsItemHref = (id: string) => `#/board/news?n=${encodeURIComponent(id)}`;

/** What the Bot writes and an administrator corrects. Paragraphs of `body` are apart by a blank line. */
export interface NewsInput {
  area: NewsArea;
  kind: NewsKind;
  title: string;
  body: string;
  href: string | null;
}

export interface NewsItem extends NewsInput {
  id: string;
  /** When the change went into production (ISO 8601). */
  at: string;
  /** When the item was put on (UTC): 既読 is kept as the latest of these a person has seen. */
  publishedAt: string;
  unread: boolean;
  /** Administrators only (left out for everyone else, who get no hidden item). */
  hidden?: boolean;
  revision?: number;
  editedByName?: string | null;
}

/** How the writing goes, for the access administrators. */
export interface NewsStatus {
  /** The Bot writes (off: nothing is given to it). */
  writing: boolean;
  /** Changes not written about yet. */
  waiting: number;
  /** Changes given up after NEWS_LIMITS.attempts answers that could not be used, and why the last one could not. */
  failed: number;
  problem: string | null;
  /** The Bot's last request since this server started; null: none (an earlier Bot, or it does not run). */
  botSeenAt: string | null;
}

/** GET /api/bulletin/news?count=. */
export interface NewsListResponse {
  items: NewsItem[];
  total: number;
  /** null for everyone but the access administrators. */
  status: NewsStatus | null;
}

/** News' part of the home screen (GET /api/bulletin/summary): how many are new, and the newest items, read or not. */
export interface NewsSummary {
  unread: number;
  items: Pick<NewsItem, 'id' | 'at' | 'area' | 'kind' | 'title' | 'unread'>[];
}

export const newsParagraphs = (body: string): string[] =>
  body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

/** The month of an item in Japan time: 2026-12. */
export const newsMonth = (at: string): string => new Date(Date.parse(at) + 9 * 3_600_000).toISOString().slice(0, 7);
export const newsMonthLabel = (month: string): string => `${Number(month.slice(0, 4))}年${Number(month.slice(5, 7))}月`;

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
/** 12/28（月） in Japan time. */
export function newsDayLabel(at: string): string {
  const d = new Date(Date.parse(at) + 9 * 3_600_000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WEEKDAYS[d.getUTCDay()]}）`;
}

// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f]/;

/** Why a text is over what a correction may take, with how long it is now. */
const tooLong = (label: string, text: string, max: number): string | null =>
  text.length > max ? `${label}は ${max.toLocaleString('ja-JP')} 文字までです（いま ${text.length.toLocaleString('ja-JP')} 文字）。` : null;

/** Why an item cannot be put on as written (its form), or null. The rules for anyone who writes one. */
export function newsFormProblem(item: NewsInput): string | null {
  if (!item.title.trim()) return '題がありません。';
  if (/\n/.test(item.title) || CONTROLS.test(item.title) || CONTROLS.test(item.body)) return '使えない文字が入っています。';
  if (newsParagraphs(item.body).length === 0) return '本文がありません。';
  if (item.href !== null && newsLinkLabel(item.href) === null) return 'リンク先が一覧にありません。';
  return tooLong('題', item.title, NEWS_EDIT_LIMITS.title) ?? tooLong('本文', item.body, NEWS_EDIT_LIMITS.body);
}

/** Why an item the Bot wrote is longer than it was asked to keep to, or null. */
function newsLengthProblem(item: NewsInput): string | null {
  if (item.title.length > NEWS_LIMITS.title) return `題が長すぎます（${NEWS_LIMITS.title}字まで）。`;
  if (newsParagraphs(item.body).length > NEWS_LIMITS.paragraphs) return `段落が多すぎます（${NEWS_LIMITS.paragraphs}つまで）。`;
  if (item.body.length > NEWS_LIMITS.body) return `本文が長すぎます（${NEWS_LIMITS.body}字まで）。`;
  return null;
}

// What must not be in a text put on without anyone reading it first: every member reads News, and its material (pull
// requests, records of the server's work) holds the names of things only the people in charge need.
const UNFIT: readonly [RegExp, string][] = [
  [/https?:\/\/|\bwww\./i, 'URL'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+/, 'メールアドレス'],
  [/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/, 'IP アドレス'],
  [/(?<!\d)0\d{1,4}-\d{1,4}-\d{3,4}(?!\d)/, '電話番号'],
  [/#\d+|\bPR\b|プルリクエスト/i, 'PR の番号'],
  [/~\/|\/(?:srv|home|etc|var|opt|data|usr|root|mnt)\/|[A-Za-z]:\\/, 'サーバーの中の場所'],
  [/[A-Za-z0-9_-]\.(?:tsx?|m?js|py|jsonl?|sqlite3?|sh|md|toml|ya?ml|env|key)\b/i, 'ファイル名'],
  [/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/i, '版の番号か識別子'],
  [/\b(?!(?:[a-z0-9-]+\.)*iyakusai\.com\b)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|jp|io|dev|local|internal)\b/i, 'ほかのサイトやサーバーの名前'],
  [/\b[a-z][a-z0-9]*_[a-z0-9_]+\b/, 'プログラムの中の名前'],
  [/`|\*\*|^#{1,6} /m, '書式の記号'],
];

/** Why an item the Bot wrote is not put on, or null: its form and length, and words that are not for every member. */
export function newsTextProblem(item: NewsInput): string | null {
  const form = newsFormProblem(item) ?? newsLengthProblem(item);
  if (form) return form;
  const text = `${item.title}\n${item.body}`;
  const found = UNFIT.find(([pattern]) => pattern.test(text));
  return found ? `${found[1]}が入っています。` : null;
}
