import { useCallback, useRef, useState, type MouseEvent } from 'react';
import { yen } from '../../../../shared/books';
import type { BackupImportResult, BackupImportView, BackupPlan, BackupRowView } from '../../../../shared/books-backup';
import { api, fmtDate } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import type { BooksSection, BooksSectionDef } from '../BooksView';
import { failureOf } from '../common';
import { openLedgerWith } from '../ledger/ledgerHandoff';
import { openSettingsAt } from '../settingsHandoff';
import { BooksPageHeader } from '../ui/BooksPageHeader';
import { BackupRow } from './BackupRow';
import { carry, decisionsOf, draftOf, missingOf, partsOf, type Draft, type Drafts, type Missing } from './choices';
import './backup-import.css';

// 控えの取り込み (会計 › 編集・記帳, 2026-12-26): what was written on the 控え while the app was down, put in the book. The
// person reads the 控え, looks at the rows that need it first, and puts in the rest with one button: the rows that fit
// are chosen from the start, everything else waits for a choice. Nothing goes in before the button, and a 控え or a book
// that changed since the reading is read again and shown before anything goes in.

const HELP = [
  'システムが止まっている間に「会計帳簿（控え）」の「記帳」に書いた内容を、帳簿に登録する画面です。',
  '「取り込める行」は最初から選択されています。「確認が必要な行」は、1 行ずつ扱いを選んでください。',
  '控えの内容が違うときは、控えを修正してから［再読み込み］を押します。',
  '同じ控えを何度読み込んでも、取り込み済みの行が二重に登録されることはありません。',
];

const plain = (e: MouseEvent<HTMLAnchorElement>) => !(e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0);

export function BackupImportSection({ sections, onSection, onChanged }: { sections: readonly BooksSectionDef[]; onSection: (section: BooksSection) => void; onChanged: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<BackupImportView>('GET', '/api/books/backup-import', undefined, signal), []);
  const loader = useLoader(load);
  const [fresh, setFresh] = useState<BackupImportView | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [plan, setPlan] = useState<BackupPlan | null>(null);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [busy, setBusy] = useState<'read' | 'import' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** What the rows still need, as said at the last press of 登録; each goes when its row is changed. */
  const [shown, setShown] = useState<Missing[]>([]);
  const list = useRef<HTMLDivElement>(null);

  const view = fresh ?? loader.data;
  const year = picked ?? view?.defaultYear ?? null;
  const file = view?.files.find((f) => f.fiscalYear === year) ?? null;

  const go = (section: string) =>
    sections.some((s) => s.key === section)
      ? (e: MouseEvent<HTMLAnchorElement>) => {
          if (!plain(e)) return;
          e.preventDefault();
          onSection(section);
        }
      : null;
  const openTx = (txId: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    openLedgerWith({ txId });
    if (!plain(e)) return;
    e.preventDefault();
    onSection('ledger');
  };

  /** Reads the 控え; what was chosen stays for the rows that are as they were. */
  const read = async (words: { notice?: string; error?: string } = {}) => {
    if (year === null) return;
    setBusy('read');
    setNotice(words.notice ?? null);
    setError(words.error ?? null);
    setShown([]);
    try {
      const answer = await api<{ plan: BackupPlan; view: BackupImportView }>('POST', '/api/books/backup-import/read', { fiscalYear: year });
      setDrafts((d) => carry(plan, d, answer.plan));
      setPlan(answer.plan);
      setFresh(answer.view);
      onChanged();
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(null);
    }
  };

  /** Shows what is missing at its row, and puts the cursor there. */
  const point = (missing: Missing[]) => {
    setShown(missing);
    const first = missing[0];
    if (!first) return;
    requestAnimationFrame(() => {
      const row = list.current?.querySelector(`[data-testid="backup-row-${first.number}"]`);
      (row?.querySelector<HTMLElement>(`[data-field="${first.field}"]`) ?? row?.querySelector<HTMLElement>('select'))?.focus();
    });
  };

  const register = async () => {
    if (!plan) return;
    const missing = missingOf(plan, drafts);
    setError(null);
    point(missing);
    if (missing.length > 0) return;
    setBusy('import');
    setNotice(null);
    try {
      const answer = await api<BackupImportResult>('POST', '/api/books/backup-import', { fiscalYear: plan.fiscalYear, token: plan.token, rows: decisionsOf(plan, drafts) });
      // A row that was left for later stays so: taking the others in is no reason to choose it.
      const kept = Object.fromEntries(plan.rows.map((r) => [r.number, draftOf(drafts, r)]));
      setDrafts(carry(plan, kept, answer.plan));
      setPlan(answer.plan);
      setFresh(answer.view);
      setNotice(answer.notice);
      setBusy(null);
      onChanged();
      window.scrollTo({ top: 0 });
    } catch (err) {
      const f = failureOf(err);
      setBusy(null);
      if (f.conflict) return read({ error: f.message.replace('再読み込みして、内容を確認してください。', '再読み込みしました。内容を確認して、もう一度登録してください。') });
      setError(f.message);
      const number = typeof f.details?.row === 'string' ? f.details.row : null;
      if (number) point([{ number, field: (f.field as Missing['field'] | null) ?? 'tx', message: f.message }]);
    }
  };

  if (!view) {
    return (
      <div className="pay-view" data-testid="books-backup-import">
        <BooksPageHeader title="控えの取り込み" purpose="停止中に控えに書いた記帳を、帳簿に登録します" help={HELP} />
        <LoadStatus loader={loader} what="控えの取り込み" />
      </div>
    );
  }

  const parts = plan ? partsOf(plan) : null;
  const decisions = plan ? decisionsOf(plan, drafts) : [];
  const n = (choice: string) => decisions.filter((d) => d.choice === choice).length;
  const breakdown = [
    [n('import'), '取り込む'],
    [n('same'), '結び付ける'],
    [n('skip'), '取り込まない'],
    [n('keep'), '帳簿はこのまま'],
  ].flatMap(([count, label]) => (count ? [`${label} ${count} 行`] : []));
  const allChosen = parts !== null && parts.ready.length > 0 && parts.ready.every((r) => draftOf(drafts, r).choice !== '');
  const setAll = (on: boolean) => setDrafts((d) => ({ ...d, ...Object.fromEntries(parts!.ready.map((r) => [r.number, { ...draftOf(d, r), choice: on ? ('import' as const) : ('' as const) }])) }));
  const row = (r: BackupRowView) => (
    <BackupRow
      key={`${r.number}:${r.sheetRow}`}
      row={r}
      plan={plan!}
      draft={draftOf(drafts, r)}
      missing={shown.find((m) => m.number === r.number) ?? null}
      disabled={busy !== null}
      onDraft={(d: Draft) => {
        setDrafts((all) => ({ ...all, [r.number]: d }));
        setShown((all) => all.filter((m) => m.number !== r.number));
      }}
      onGo={go}
      onTx={openTx}
    />
  );
  const readButton = (
    <button type="button" className={plan ? 'secondary' : undefined} disabled={busy !== null || !file} onClick={() => void read()} data-testid="backup-read">
      {busy === 'read' ? '読み込み中…' : plan ? '再読み込み' : '控えを読み込む'}
    </button>
  );

  return (
    <div className="pay-view backup-import" data-testid="books-backup-import" ref={list}>
      <BooksPageHeader title="控えの取り込み" purpose="停止中に控えに書いた記帳を、帳簿に登録します" help={HELP} primary={view.unready ? undefined : readButton} />
      <LoadStatus loader={loader} what="控えの取り込み" />
      {view.unready && (
        <p className="status info" role="status" data-testid="backup-unready">
          {view.unready}
          {view.unready.startsWith('会計設定') && go('settings') && (
            <>
              {' '}
              <a
                href="#/books/settings"
                onClick={(e) => {
                  openSettingsAt(view.unready!.includes('外部連携') ? 'external' : 'advanced');
                  go('settings')!(e);
                }}
              >
                会計設定を開く ›
              </a>
            </>
          )}
        </p>
      )}
      {file && (
        <div className="backup-file">
          {view.files.length > 1 && (
            <label className="books-inline-field">
              <span>年度</span>
              <select
                value={year ?? ''}
                disabled={busy !== null}
                onChange={(e) => {
                  setPicked(Number(e.target.value));
                  setPlan(null);
                  setDrafts({});
                  setNotice(null);
                  setError(null);
                  setShown([]);
                }}
                data-testid="backup-year"
              >
                {view.files.map((f) => (
                  <option key={f.fiscalYear} value={f.fiscalYear}>
                    {f.fiscalYear}年度
                  </option>
                ))}
              </select>
            </label>
          )}
          <a href={file.url} target="_blank" rel="noopener noreferrer">
            {file.fiscalYear}年度の控えを開く
          </a>
          <span className="hint" data-testid="backup-last">
            {file.lastRead ? `最後に読み込んだ日時：${fmtDate(file.lastRead.at)}（${file.lastRead.byName}）・未処理 ${file.lastRead.left} 行` : 'まだ読み込んでいません。'}
          </span>
        </div>
      )}
      {notice && (
        <p className="status ok" role="status" data-testid="backup-notice">
          {notice}
        </p>
      )}
      {error && (
        <p className="status error" role="alert" data-testid="backup-error">
          {error}
        </p>
      )}
      {plan && parts && (
        <>
          {plan.notes.map((text) => (
            <p key={text} className="status info" role="status">
              {text}
            </p>
          ))}
          <p className="backup-counts" role="status" data-testid="backup-counts">
            {plan.rows.length === 0 ? '控えの「記帳」には、まだ何も書かれていません。' : `確認が必要な行 ${parts.look.length} ・ 取り込める行 ${parts.ready.length} ・ 処理済み ${parts.done.length}`}
          </p>
          {parts.look.length > 0 && (
            <section className="pay-section" aria-labelledby="backup-look">
              <h3 id="backup-look">確認が必要な行（{parts.look.length}）</h3>
              <ul className="backup-rows">{parts.look.map(row)}</ul>
            </section>
          )}
          {parts.ready.length > 0 && (
            <section className="pay-section" aria-labelledby="backup-ready">
              <div className="backup-ready-head">
                <h3 id="backup-ready">取り込める行（{parts.ready.length}）</h3>
                {parts.ready.length > 1 && (
                  <button type="button" className="secondary" disabled={busy !== null} onClick={() => setAll(!allChosen)} data-testid="backup-all">
                    {allChosen ? 'すべての選択を解除' : 'すべて選択'}
                  </button>
                )}
              </div>
              <ul className="backup-rows">{parts.ready.map(row)}</ul>
            </section>
          )}
          {parts.done.length > 0 && (
            <details className="backup-done">
              <summary>処理済みの行（{parts.done.length}）</summary>
              <ul className="backup-rows">{parts.done.map(row)}</ul>
            </details>
          )}
          {(parts.look.length > 0 || parts.ready.length > 0 || decisions.length > 0) && (
            <div className="backup-bar">
              <p>
                {decisions.length === 0 ? '登録する行の扱いを選んでください。' : breakdown.join('・')}
                {shown.length > 0 && (
                  <span className="field-error" role="alert" data-testid="backup-missing">
                    {' '}
                    確認が必要な入力：{shown.map((m) => m.number).slice(0, 5).join('・')}
                    {shown.length > 5 && ` ほか ${shown.length - 5} 行`}
                  </span>
                )}
              </p>
              <button type="button" disabled={busy !== null || decisions.length === 0} onClick={() => void register()} data-testid="backup-register">
                {busy === 'import' ? '登録中…' : decisions.length > 0 && n('import') === decisions.length ? `${decisions.length} 行を帳簿に取り込む` : `選んだ ${decisions.length} 行を登録`}
              </button>
            </div>
          )}
        </>
      )}
      {file && file.receipts.length > 0 && (
        <section className="pay-section" aria-labelledby="backup-receipts" data-testid="backup-receipts">
          <h3 id="backup-receipts">証憑の添付待ち（{file.receipts.length}）</h3>
          <p className="hint">控えに「証憑 有」と書かれていて、帳簿の取引にまだ付いていないものです。</p>
          <ul className="backup-rows">
            {file.receipts.map((r) => (
              <li key={r.number} className="backup-row">
                <div className="backup-row-head">
                  <strong>{r.number}</strong>
                  <a href="#/books/ledger" onClick={openTx(r.tx.id)}>
                    {r.tx.number}
                  </a>
                  <span>{r.tx.date.replaceAll('-', '/')}</span>
                  <span className="pay-amount">{yen(r.tx.amountYen)}</span>
                  <span>{r.tx.title}</span>
                </div>
                <p className="backup-row-words">{[r.tx.memo, r.tx.counterparty].filter(Boolean).join(' ／ ')}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
