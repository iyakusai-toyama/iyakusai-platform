// The Bot ("assistant") feature shared by the server and the screens: the browser API
// (../docs/contracts/bot-front.md §4) and the shapes of the Bot host's integration API (§3) that
// the server relays. Discord IDs are JSON strings: `1000000000000000001` is above
// Number.MAX_SAFE_INTEGER and would lose precision in JSON.parse.

import type { RaciRole } from './tasks.js';

export const ASSISTANT_LIMITS = {
  questionMax: 10_000,
  /** The compatible prefix sent in the similar-questions GET URL. */
  similarQueryMax: 1000,
  toneMax: 1000,
  docContentMax: 50_000,
  imagePromptMax: 10_000,
  reminderTextMax: 1500,
  returnCommentMax: 10_000,
  /** Largest file the browser API relays (contract §3-3 / §4). */
  fileMaxBytes: 20 * 1024 * 1024,
} as const;

export const ASK_MODELS = ['auto', 'sonnet', 'opus', 'gemini'] as const;
export const ASK_EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh'] as const;
export const ASK_FORMATS = ['docx', 'md', 'txt'] as const;
export const DOC_TYPES = ['request', 'notice', 'report', 'minutes', 'mail', 'free'] as const;
export const DOC_FORMATS = ['docx', 'md', 'txt'] as const;
export const IMAGE_ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4'] as const;
export const REMINDER_REPEATS = ['none', 'daily', 'weekly', 'monthly'] as const;
/**
 * What a member can do with a task candidate. done (2026-12-12): close a waiting candidate because the work is
 * already finished, as opposed to ng (not needed). The Bot keeps both as the same closed state and tells them
 * apart in its decision log, so an older Bot simply never offers done.
 */
export const CANDIDATE_ACTIONS = ['ok', 'ng', 'done', 'undo', 'return'] as const;

/** taskdraft (2026-11-09): task drafting, read by the person who asked only (contract §9). */
export type AssistantJobKind = 'ask' | 'doc' | 'image' | 'remind' | 'screening' | 'taskdraft';
export type AssistantJobState = 'queued' | 'running' | 'done' | 'failed' | 'canceled';
/** Jobs a browser may create (remind and screening have their own routes). */
export type BrowserJobKind = 'ask' | 'doc' | 'image';
export type ReminderRepeat = (typeof REMINDER_REPEATS)[number];
export type CandidateAction = (typeof CANDIDATE_ACTIONS)[number];

export interface AssistantNamed {
  id: string;
  name: string;
}

export interface AssistantFile {
  name: string;
  mime: string;
  size: number;
  /** Browser URL: `/api/assistant/files/<jobId>/<name>` (rewritten by the server). */
  url: string;
}

export interface AssistantReminder {
  id: number;
  text: string;
  /** ISO 8601 with +09:00. */
  due: string;
  repeat: ReminderRepeat;
  creator: AssistantNamed;
  target: AssistantNamed;
  channel: AssistantNamed | null;
  canComplete: boolean;
  canDelete: boolean;
}

export interface AssistantJobResult {
  /** Discord Markdown subset (bold, `-#` small lines, bullets, links). Rendered as text, never as HTML. */
  text: string;
  files: AssistantFile[];
  reminder?: AssistantReminder;
  message?: string;
  taskNumber?: number | null;
  /** taskdraft: the proposed tasks (checked by this server before the browser sees it). */
  draft?: TaskDraft;
}

// ---- task drafting (taskdraft, 2026-11-09, contract §9): an outline in, tasks and proposed assignees out

export const TASK_DRAFT_LIMITS = {
  overviewMax: 20_000,
  /** People the Bot may propose: more than a committee has (contract §9-2). */
  rosterMax: 1000,
  /** Open tasks sent so the Bot does not propose the same work again: more than the committee keeps open (contract §9-2). */
  openTasksMax: 1000,
} as const;

/** Someone the Bot could also ask, with the counts the code (not the AI) took from the task list. */
export interface TaskDraftPerson {
  id: string;
  name: string;
  /** "企画課｜主担当 2・副担当 1・期限超過 1". */
  facts: string;
}

export interface TaskDraftItem {
  title: string;
  tags: string[];
  deadline: string | null;
  purpose: string;
  deliverable: string;
  completionCriteria: string;
  openQuestions: string;
  /** A Task user from the roster sent with the request, or null. */
  assigneeId: string | null;
  assigneeName: string | null;
  /** 'ai': the Bot chose; 'rule': the code chose (department, then fewest open tasks); null: no proposal. */
  assigneeBy: 'ai' | 'rule' | null;
  assigneeFacts: string;
  reason: string;
  helperIds: string[];
  helperNames: string[];
  alternatives: TaskDraftPerson[];
}

export interface TaskDraft {
  /** A new parent task (project) for the items, or null (one item, or drafting under an existing parent). */
  parent: TaskDraftItem | null;
  items: TaskDraftItem[];
  notes: string;
  /** Things to decide that the outline did not say. */
  questions: string[];
  /** The existing parent the items go under, when the draft was asked for from one. */
  parentTask: { id: string; title: string } | null;
  /** Committee documents the Bot read for hints. */
  sources: { label: string; excerpt: string }[];
  model?: string;
}

/** POST /api/assistant/taskdraft: the browser sends the outline; the server adds the roster and the open tasks. */
export interface TaskDraftRequest {
  clientOperationId: string;
  overview: string;
  deadline?: string | null;
  tags?: string[];
  parentId?: string | null;
  useSources?: boolean;
}

export interface AssistantJob {
  id: string;
  kind: AssistantJobKind;
  op: string | null;
  state: AssistantJobState;
  actor: AssistantNamed;
  input: Record<string, unknown>;
  progress: { phase: string; text: string } | null;
  result: AssistantJobResult | null;
  error: { code: string; message: string } | null;
  /** Discord message the job posted (ask, doc, image). Only Discord links pass through. */
  discordUrl: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AssistantModelOption {
  id: string;
  label: string;
  ask: boolean;
  doc: boolean;
}

export interface AssistantMeta {
  /** taskdraft is absent from a Bot from before 2026-11-09 (read it as false). */
  features: { ask: boolean; doc: boolean; image: boolean; remind: boolean; screening: boolean; taskdraft?: boolean };
  models: AssistantModelOption[];
  docTypes: { id: string; label: string }[];
  reminderChannels: AssistantNamed[];
  shareChannel: AssistantNamed | null;
  isAdmin: boolean;
  bot: { alive: boolean; lastSeenAt: string | null };
  /** The AI the Bot answers with and, through OpenCode Go, how much of its allowance is used (2026-11-21). Absent from a
   * Bot from before then; null when the Bot has not written it yet. The Bot reads it every 5 minutes (see aiStatus.ts). */
  ai?: AssistantAiStatus | null;
  /** Added by this server (not the Bot): the committee address mail drafts put in BCC to keep a copy, from the mailbox settings. */
  mailBcc?: string;
  /**
   * The demo's mock Bot (2026-12-16, server/demo-extras/bot.ts, demo mode with SMM_DEMO_DATA=full only): synthetic
   * answers, no AI, nothing sent to Discord. The real Bot never sends it.
   */
  mock?: boolean;
}

/** One OpenCode Go window: 5 hours (rolling), the week, the month. Using 100% of any one stops the AI until it resets. */
export interface AssistantAiWindow {
  key: 'rolling' | 'weekly' | 'monthly';
  label: string;
  percent: number;
  /** OpenCode's own word ("ok" while usable). */
  status: string;
  resetsAt: string | null;
}

export interface AssistantAiStatus {
  provider: 'opencode_go' | 'claude_subscription';
  model: string | null;
  modelLabel: string | null;
  /** The last reading worked. */
  ok: boolean;
  /** This reading failed and the windows are the last good ones (fetchedAt is theirs). */
  stale: boolean;
  error: string | null;
  fetchedAt: string | null;
  windows: AssistantAiWindow[];
  /** The models an officer can switch to (2026-11-21). Absent or empty from an older Bot: then no switching is offered. */
  choices?: AssistantAiChoice[];
  /** The last switch; null before any (or from an older Bot). */
  lastChange?: AssistantAiChange | null;
}

export interface AssistantAiChoice {
  model: string;
  label: string;
}

export interface AssistantAiChange {
  model: string | null;
  previous: string | null;
  at: string | null;
  /** The officer's display name on Discord. */
  byName: string | null;
}

/** Answer of POST /api/assistant/ai-model: done (the Bot rewrote its setting) or pending (it will within seconds). */
export interface AssistantAiModelChange {
  id: string;
  state: 'done' | 'pending';
  model: string;
  previous?: string | null;
}

/** A Go model id as the Bot writes it (the Bot checks the actual list again before switching). */
export const AI_MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,59}$/;

/** Answer of GET /assistant/members: the people a reminder can be for (`id` is `discord-<ID>`). */
export interface AssistantMemberListResponse {
  members: AssistantNamed[];
}

export interface AssistantSummary {
  /** Candidates waiting for approval (posted). Automatically made tasks are listed but not counted (2026-12-24). */
  pendingCandidates: number;
  reminders: { overdue: number; today: number; upcoming7d: number };
}

export interface AssistantCandidate {
  id: number;
  state: string;
  decision: string | null;
  title: string;
  description: string;
  deadline: string | null;
  departments: string[];
  assigneeName: string | null;
  /**
   * The Bot found the one member that assigneeName means (2026-12-28). False: 起票する leaves 主担当 unassigned, and the
   * screen says so. Absent from an older Bot.
   */
  assigneeKnown?: boolean;
  sources: { label: string; excerpt: string }[];
  taskNumber: number | null;
  discordUrl: string | null;
  createdAt: string;
  actions: CandidateAction[];
  /** How a closed (rejected) candidate was closed: 'done' for 完了済みとして閉じる, otherwise null (or absent from an older Bot). */
  closedAs?: 'done' | null;
  /**
   * The AI's RACI suggestion (2026-12-19), on a waiting candidate only and only from a Bot that puts it into the task
   * with 起票する (absent otherwise). What is kept on the screen goes in; nothing is added that is not here.
   */
  raci?: CandidateRaci;
}

/**
 * Why the AI put someone or a department on a candidate's RACI (2026-12-19). The Bot keeps only the marks its code
 * could confirm (the person's departments, the tasks they held, the RACI they were on, who spoke in the sources, a name
 * in the sources, where they spoke in the last 30 days); the AI writes no sentence about a person. comment (2026-12-28):
 * named in the comment the candidate was returned with, which needs no other mark.
 */
export const CANDIDATE_RACI_BASES = ['comment', 'post', 'named', 'talk', 'task', 'history', 'raci', 'dept', 'active', 'scope'] as const;
export type CandidateRaciBasis = (typeof CANDIDATE_RACI_BASES)[number];
export const CANDIDATE_RACI_BASIS_WORDS: Record<CandidateRaciBasis, string> = {
  comment: '差し戻しで指定',
  post: '役職',
  task: '似たタスクの経験',
  dept: '所属',
  history: 'この部局の担当歴',
  raci: 'この部局の承認・相談・報告の歴',
  talk: '根拠で発言',
  named: '根拠に名前',
  active: '最近この部局の部屋でよく発言',
  scope: '担当範囲',
};
export interface CandidateRaciEntry {
  /** The same entry for the screen and the Bot (`A:user:discord-…`, `C:dept:kaikei`). */
  key: string;
  kind: 'user' | 'dept';
  /** A Task user (discord-…) or a department key. */
  id: string;
  name: string;
  /** For a person: the counted facts when the suggestion was made (所属・主担当・副担当・期限超過). */
  facts: string | null;
  basis: CandidateRaciBasis[];
  /**
   * What the marks stand for, in the Bot's words (2026-12-27): 会計課長, the message, the similar task and its number.
   * Counted or read by the Bot's code, never written by the AI. Absent from an older suggestion: the words above then.
   */
  details?: string[];
}
export interface CandidateRaci {
  /** R: who does it (becomes the assignee), only when the sources name nobody. */
  responsible: CandidateRaciEntry | null;
  /** 副担当 (R補, 2026-12-28): only people named for it in the sources or in a return. Absent from an older Bot. */
  helpers?: CandidateRaciEntry[];
  accountable: CandidateRaciEntry[];
  consulted: CandidateRaciEntry[];
  informed: CandidateRaciEntry[];
  /**
   * Others who could take each role (2026-12-27), shown unticked: the next ones for R and A, and for C and I those
   * with only a loose tie (所属・担当歴). Only what is picked on the screen goes into the task.
   */
  alternatives?: Record<'responsible' | RaciRole, CandidateRaciEntry[]> & { helpers?: CandidateRaciEntry[] };
  /** What a return asked for and the Bot could not settle on one member (2026-12-28): said on the screen, not dropped. */
  missed?: CandidateRaciMissed[];
}
export const CANDIDATE_RACI_LETTERS = ['R', 'H', 'A', 'C', 'I'] as const;
export interface CandidateRaciMissed {
  role: (typeof CANDIDATE_RACI_LETTERS)[number];
  /** As written in the comment; empty when the comment named nobody the Bot could take. */
  name: string;
  /** many: more than one member has the name (they are in alternatives); none: nobody has it. */
  why: 'many' | 'none';
}
/** What 起票する sends with a suggestion: the entries taken off, and the others picked (only when some are). */
export interface CandidateRaciChoice {
  skip: string[];
  pick?: string[];
}

export const SCREENING_RUN_STATES = ['idle', 'requested', 'running', 'stalled'] as const;
export const SCREENING_RUN_RESULTS = ['ok', 'error', 'skipped', 'running', 'abandoned'] as const;
export type ScreeningRunState = (typeof SCREENING_RUN_STATES)[number];
export type ScreeningRunResult = (typeof SCREENING_RUN_RESULTS)[number];

/**
 * Finding task candidates is started by hand (2026-12-07; it used to run at 0, 9 and 18 o'clock). `state`: idle (can
 * start), requested (asked, not started yet), running, stalled (asked long ago and never started; can ask again).
 * `backlog` is the new messages that did not fit in the last run and wait for the next one (contract §11).
 */
export interface AssistantScreeningStatus {
  canRun: boolean;
  state: ScreeningRunState;
  requestedAt: string | null;
  requestedBy: string | null;
  lastRun: {
    startedAt: string;
    finishedAt: string | null;
    status: ScreeningRunResult;
    messages: number;
    candidates: number;
    auto: number;
    review: number;
  } | null;
  backlog: number;
  /** The Bot takes the roster for the RACI suggestions with 今すぐ抽出する (2026-12-19); absent from an older one. */
  acceptsRoster?: boolean;
  /** The roster may carry each person's posts (役職, 2026-12-27); absent from an older Bot host, which refuses them. */
  acceptsPosts?: boolean;
  /** A return may carry the same roster, for the people its comment names (2026-12-28); absent from an older one. */
  acceptsReturnRoster?: boolean;
}

/** Answer of GET /api/assistant/candidates. `screening` is null when the Bot host does not tell it (an older Bot). */
export interface AssistantCandidateList {
  candidates: AssistantCandidate[];
  screening: AssistantScreeningStatus | null;
}

/** Trims the text and removes control characters except tab, CR and LF (contract §3-4). */
export function cleanText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
}
