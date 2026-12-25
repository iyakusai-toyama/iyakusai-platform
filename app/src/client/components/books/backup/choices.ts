import { backupDone, type BackupChoice, type BackupDecision, type BackupPlan, type BackupRowView } from '../../../../shared/books-backup.js';

// What is chosen for the rows of 控えの取り込み (2026-12-26), apart from the screen: what each row starts with, what is
// kept when the 控え is read again, what is still missing, and what is sent.

export interface Draft {
  /** '' : left as it is for now. */
  choice: BackupChoice | '';
  tx: string;
  witnessId: string;
  reason: string;
}
export type Drafts = Readonly<Record<string, Draft>>;

export const CHOICE_LABELS: Record<BackupChoice, string> = {
  import: '帳簿に取り込む',
  same: '帳簿の取引と結び付ける',
  skip: '取り込まない',
  keep: '帳簿はこのままにする',
};

const NONE: Draft = { choice: '', tx: '', witnessId: '', reason: '' };
export const startOf = (r: BackupRowView): Draft => (r.selected ? { ...NONE, choice: 'import' } : NONE);
/** A choice the row does not have (any more) is none. */
export const draftOf = (drafts: Drafts, r: BackupRowView): Draft => {
  const d = drafts[r.number] ?? startOf(r);
  return d.choice === '' || r.choices.includes(d.choice) ? d : NONE;
};

/** Of one transaction it may be, that one is offered at once. */
export const choose = (d: Draft, r: BackupRowView, choice: Draft['choice']): Draft => ({ ...d, choice, tx: choice === 'same' && d.tx === '' && r.similar.length === 1 ? r.similar[0]!.number : d.tx });

/** What a choice was made on: how the row stands, and the transactions shown for it. */
const seen = (r: BackupRowView) => JSON.stringify([r.state, r.message, r.choices, r.witness, r.similar.map((t) => t.number)]);

/**
 * The 控え read again: a row that is as it was keeps what was chosen for it. One written over starts afresh. One that
 * stands otherwise in the book now is chosen again by the person, and one left for later stays so: neither goes in
 * without being looked at.
 */
export function carry(before: BackupPlan | null, drafts: Drafts, next: BackupPlan): Drafts {
  const was = new Map((before?.rows ?? []).map((r) => [r.number, r]));
  return Object.fromEntries(
    next.rows.flatMap((r): [string, Draft][] => {
      const [old, d] = [was.get(r.number), drafts[r.number]];
      if (!old || !d || JSON.stringify(old.written) !== JSON.stringify(r.written)) return [];
      return [[r.number, d.choice === '' || seen(old) === seen(r) ? d : NONE]];
    }),
  );
}

export interface Missing {
  number: string;
  field: 'tx' | 'witnessId' | 'reason';
  message: string;
}

/** The first thing a chosen row still needs, by row. */
export function missingOf(plan: BackupPlan, drafts: Drafts): Missing[] {
  return plan.rows.flatMap((r): Missing[] => {
    const d = draftOf(drafts, r);
    if (d.choice === 'same' && d.tx.trim() === '') return [{ number: r.number, field: 'tx', message: '結び付ける取引を選ぶか、伝票番号を入力してください。' }];
    if (d.choice === 'skip' && d.reason.trim() === '') return [{ number: r.number, field: 'reason', message: '取り込まない理由を入力してください。' }];
    if (d.choice === 'import' && r.witness === 'required' && d.witnessId === '') return [{ number: r.number, field: 'witnessId', message: '立ち会った人を選択してください。' }];
    return [];
  });
}

export function decisionsOf(plan: BackupPlan, drafts: Drafts): BackupDecision[] {
  return plan.rows.flatMap((r): BackupDecision[] => {
    const d = draftOf(drafts, r);
    if (d.choice === '' || r.number === '') return [];
    return [
      {
        number: r.number,
        choice: d.choice,
        ...(d.choice === 'same' ? { tx: d.tx.trim() } : {}),
        ...(d.choice === 'skip' ? { reason: d.reason.trim() } : {}),
        ...(d.choice === 'import' && r.witness !== 'none' && d.witnessId !== '' ? { witnessId: d.witnessId } : {}),
      },
    ];
  });
}

/** The rows a person looks at first, those that go in as they are, and those that are done. */
export const partsOf = (plan: BackupPlan) => ({
  look: plan.rows.filter((r) => r.state !== 'ready' && !backupDone(r.state)),
  ready: plan.rows.filter((r) => r.state === 'ready'),
  done: plan.rows.filter((r) => backupDone(r.state)),
});
