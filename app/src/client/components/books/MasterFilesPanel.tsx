import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { MASTER_KIND_LABELS, MASTER_KINDS, type MasterFilesView, type MasterFileState, type MasterFileView, type MasterKind, type MissingMasterFile } from '../../../shared/books-master';
import { api, fmtDate } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { failureOf, type Failure } from './common';

// 会計帳簿（原本・控え） in 会計設定 › 外部連携 (2026-12-25): for each fiscal year a line of its original and one of its
// backup — how the spreadsheet's last write went, 開く, and the choice of the file. 会計を見る reads and opens, 会計の確定 chooses and writes now. The file is made and
// shared by a person (the app cannot make one), so the form says those steps and has the address to share it with.

const STATE_BADGE: Record<MasterFileState, { label: string; tone: string }> = {
  waiting: { label: '年度の開始待ち', tone: '' },
  pending: { label: '書き込み待ち', tone: 'partial' },
  ok: { label: '最新', tone: 'paid' },
  failed: { label: '書き込めていません', tone: 'short' },
};
/** While a write is to come, how often the screen reads how it went. */
const POLL_MS = 10_000;
const FILES = '/api/books/master-files';
/** The line that is being edited. */
const lineOf = (kind: MasterKind, year: number) => `${kind}-${year}`;

export function MasterFilesPanel({ canEdit, onChanged }: { canEdit: boolean; onChanged: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<MasterFilesView>('GET', FILES, undefined, signal), []);
  const loader = useLoader(load);
  const [latest, setLatest] = useState<MasterFilesView | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const v = latest ?? loader.data;

  const waiting = v?.files.some((f) => f.state === 'pending') ?? false;
  useEffect(() => {
    if (!waiting) return;
    const ac = new AbortController();
    const timer = setInterval(() => {
      api<MasterFilesView>('GET', FILES, undefined, ac.signal)
        .then(setLatest)
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      ac.abort();
      clearInterval(timer);
    };
  }, [waiting]);

  const syncNow = async () => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const next = await api<MasterFilesView>('POST', `${FILES}/sync`, {});
      setLatest(next);
      if (next.files.every((f) => f.state === 'ok' || f.state === 'waiting')) setNotice('会計帳簿に書き込みました。');
      onChanged();
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="books-report" aria-labelledby="master-files-head" data-testid="master-files">
      <div className="books-report-head">
        <h3 id="master-files-head">会計帳簿（原本・控え）</h3>
        {canEdit && v?.configured && v.ready && v.files.some((f) => f.state !== 'waiting') && (
          <button type="button" className="secondary" disabled={busy} onClick={() => void syncNow()} data-testid="master-sync">
            {busy ? '書き込み中…' : '今すぐ書き込む'}
          </button>
        )}
      </div>
      <p className="hint">
        年度ごとの帳簿（収支計算書・貸借対照表・出納帳・仕訳帳など）を、共有ドライブのスプレッドシート 2 つに書き込みます。帳簿を変更すると数分以内に、変更が無い日も 1 日 1 回書き込みます。次の年度のファイルが未指定のときは、年度が始まる 1 か月前から、アプリのホームと会計のホームでお知らせします。
      </p>
      <dl className="books-master-kinds">
        <div>
          <dt>原本</dt>
          <dd>閲覧するための帳簿です。システムだけが書き込みます。</dd>
        </div>
        <div>
          <dt>控え</dt>
          <dd>システムが使えないあいだ、会計の担当者が記帳するための帳簿です。「記帳」のシートだけに書き込めます。編集者をあとから追加したときは、［今すぐ書き込む］を押してください。押すまで、その人はほかのシートも編集できます。</dd>
        </div>
      </dl>
      <LoadStatus loader={loader} what="会計帳簿" />
      {notice && (
        <p className="status ok" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      {v && !v.ready && <p className="hint">単式の帳簿に切り替えたあとに使えます。</p>}
      {v && v.ready && !v.configured && <p className="hint">サーバーの準備がまだです。スプレッドシートに書き込むための鍵の設定を、システム課に依頼してください。</p>}
      {v && v.ready && (v.configured || v.files.length > 0) && (
        <ul className="books-master-list">
          {[...v.years].reverse().map((year) => (
            <li key={year} data-testid={`master-year-${year}`}>
              <h4>{year}年度</h4>
              <MissingNotice missing={v.missing.filter((m) => m.fiscalYear === year)} />
              {MASTER_KINDS.map((kind) => (
                <FileRow
                  key={kind}
                  kind={kind}
                  year={year}
                  file={v.files.find((f) => f.fiscalYear === year && f.kind === kind) ?? null}
                  missing={v.missing.find((m) => m.fiscalYear === year && m.kind === kind) ?? null}
                  view={v}
                  canEdit={canEdit && v.configured}
                  editing={editing === lineOf(kind, year)}
                  onEdit={() => {
                    setNotice(null);
                    setError(null);
                    setEditing(lineOf(kind, year));
                  }}
                  onCancel={() => setEditing(null)}
                  onSaved={(next, words) => {
                    setLatest(next);
                    setEditing(null);
                    setNotice(words);
                    onChanged();
                  }}
                  onConflict={() => void api<MasterFilesView>('GET', FILES).then(setLatest, () => undefined)}
                />
              ))}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** What is still to be chosen for a year, said above its lines. */
function MissingNotice({ missing }: { missing: MissingMasterFile[] }) {
  const first = missing[0];
  if (!first) return null;
  const kinds = missing.map((m) => MASTER_KIND_LABELS[m.kind]).join('と');
  return (
    <p className={`status ${first.begun ? 'error' : 'warning'}`} data-testid={`master-missing-${first.fiscalYear}`}>
      {first.begun
        ? `${first.fiscalYear}年度の${kinds}のファイルが未指定のため、書き込めていません。指定すると、年度の初めの分からまとめて書き込みます。`
        : `${first.startsOn.replaceAll('-', '/')} から書き込みます。それまでに、${first.fiscalYear}年度の${kinds}のファイルを指定してください。`}
    </p>
  );
}

interface RowProps {
  kind: MasterKind;
  year: number;
  file: MasterFileView | null;
  missing: MissingMasterFile | null;
  view: MasterFilesView;
  canEdit: boolean;
  editing: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSaved: (next: MasterFilesView, words: string) => void;
  onConflict: () => void;
}

function FileRow({ kind, year, file, missing, view, canEdit, editing, onEdit, onCancel, onSaved, onConflict }: RowProps) {
  const label = MASTER_KIND_LABELS[kind];
  const badge = file ? STATE_BADGE[file.state] : { label: 'ファイル未指定', tone: missing ? (missing.begun ? 'short' : 'partial') : '' };
  return (
    <div className="books-master-file" data-testid={`master-${kind}-${year}`}>
      <div className="books-master-row">
        <strong>{label}</strong>
        <span className={`pay-badge ${badge.tone}`}>{badge.label}</span>
        <span className="books-master-when">
          {file?.lastOkAt ? `最後の書き込み：${fmtDate(file.lastOkAt)}` : file?.state === 'waiting' ? `${file.startsOn.replaceAll('-', '/')} から書き込みます` : file ? 'まだ書き込んでいません' : ''}
        </span>
        <span className="actions">
          {file && (
            <a className="button secondary" href={file.url} target="_blank" rel="noopener noreferrer" aria-label={`${year}年度の会計帳簿（${label}）を開く`}>
              開く
            </a>
          )}
          {canEdit && !editing && (
            <button type="button" className="secondary" onClick={onEdit} data-testid={`master-edit-${kind}-${year}`} aria-label={`${year}年度の${label}のファイルを${file ? '変更' : '指定'}`}>
              {file ? '変更' : 'ファイルを指定'}
            </button>
          )}
        </span>
      </div>
      {file?.lastError && (
        <p className="status error">
          書き込めませんでした：{file.lastError}。
          {file.failingSince && `${fmtDate(file.failingSince)} から続いています。原因が解消すると、自動で書き込みます。`}
        </p>
      )}
      {editing && <FileForm kind={kind} year={year} file={file} view={view} onCancel={onCancel} onSaved={onSaved} onConflict={onConflict} />}
    </div>
  );
}

function FileForm({ kind, year, file, view, onCancel, onSaved, onConflict }: Omit<RowProps, 'missing' | 'canEdit' | 'editing' | 'onEdit'>) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const id = `master-file-${kind}-${year}`;
  const book = `${year}年度の${MASTER_KIND_LABELS[kind]}`;

  const copy = () => {
    if (!navigator.clipboard || !view.account) return setCopied('failed');
    navigator.clipboard.writeText(view.account).then(
      () => setCopied('ok'),
      () => setCopied('failed'),
    );
  };
  const save = async (value: string | null) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api<MasterFilesView>('PUT', FILES, { expectedVersion: view.version, kind, fiscalYear: year, file: value });
      onSaved(next, value === null ? `${book}のファイルの指定を解除しました。スプレッドシートはそのまま残ります。` : `${book}のファイルを保存しました。`);
    } catch (err) {
      const f = failureOf(err);
      setError(f);
      if (f.conflict) onConflict();
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() === '') return setError({ message: 'スプレッドシートの URL を入力してください。', field: 'file', conflict: false, status: 422, details: null });
    void save(text.trim());
  };

  return (
    <form className="pay-form" onSubmit={submit} noValidate data-testid="master-file-form">
      <ol className="books-master-steps">
        <li>共有ドライブに、{book}に使う空の Google スプレッドシートを作成します。</li>
        <li>
          スプレッドシートの［共有］で、次のアドレスを「編集者」として追加します。
          <div className="books-master-account">
            <code data-testid="master-account">{view.account}</code>
            <button type="button" className="secondary" onClick={copy}>
              {copied === 'ok' ? 'コピーしました' : 'アドレスをコピー'}
            </button>
          </div>
          {copied === 'failed' && <span className="hint">コピーできませんでした。アドレスを選択してコピーしてください。</span>}
        </li>
        {kind === 'backup' && <li>同じ［共有］で、記帳する会計の担当者も「編集者」として追加します。</li>}
        <li>スプレッドシートの URL を下の欄に貼り付けて保存します。</li>
      </ol>
      <label htmlFor={id}>
        {book}のスプレッドシートの URL
        <input id={id} type="url" value={text} onChange={(e) => setText(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/…" autoComplete="off" aria-invalid={error?.field === 'file'} aria-describedby={error ? `${id}-error` : undefined} data-testid="master-file-input" />
      </label>
      {error && (
        <p className="status error" role="alert" id={`${id}-error`}>
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="master-file-save">
          {busy ? '確認中…' : '保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
        {file && (
          <button type="button" className="secondary books-master-remove" disabled={busy} onClick={() => void save(null)} data-testid="master-file-remove">
            指定を解除
          </button>
        )}
      </div>
    </form>
  );
}
