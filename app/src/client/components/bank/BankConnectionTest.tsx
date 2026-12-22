import { Fragment, useCallback, useState } from 'react';
import {
  BANK_TEST_IDS,
  BANK_TEST_ISSUE_MAX,
  BANK_TEST_NAMES,
  type BankTestId,
  type BankTestInput,
  type BankTestNamePosition,
  type BankTestResult,
  type BankTestRunResponse,
  type BankTestStatusChange,
  type BankTestView,
} from '../../../shared/bank';
import { zenginName } from '../../../shared/books-claims';
import { tokyoDate } from '../../../shared/payments';
import { api, fmtDate, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';

// 接続試験 (2026-12-22): under the bank panel, only with the bank's 開発環境 and for a 権限管理者 with 会計を見る (the
// server decides again). A table of the bank's test sheet: each row runs one API, asks for what it needs where the row
// opens, and shows its last result. Accounts are chosen from the lists the app last read, never typed.

const MARK = (ok: boolean) => (ok ? '成功' : '失敗');
const detail = (r: BankTestResult) => [r.status === null ? null : `HTTP ${r.status}`, r.count === null ? null : `${r.count} 件`].filter(Boolean).join('・');
const by = (r: BankTestResult) => r.by ?? 'アプリの自動更新';
const day = (iso: string) => fmtDate(iso).split(' ')[0]!;

/** Run by the row's button alone; the other rows open first. */
const AT_ONCE: readonly BankTestId[] = [7, 13, 14];
/** Done with 銀行と接続する, above. */
const BY_CONNECTING: readonly BankTestId[] = [5, 6];
const CHANGE_NAMES: Record<BankTestStatusChange, string> = { 1: '停止', 2: '再開', 3: '削除' };
/** What the bank allows from the account's state (1=停止・削除、2=再開・削除、3=該当なし). */
const CHANGES_FROM: Record<string, BankTestStatusChange[]> = { 1: ['1', '3'], 2: ['2', '3'], 3: [] };

interface Draft {
  dateFrom: string;
  dateTo: string;
  account: string;
  target: string;
  type: '1' | '2';
  count: string;
  holderName: string;
  position: BankTestNamePosition;
  change: BankTestStatusChange;
  nameChange: '1' | '2';
}

const firstDraft = (): Draft => ({
  dateFrom: tokyoDate(new Date(Date.now() - 30 * 86_400_000).toISOString()),
  dateTo: tokyoDate(new Date().toISOString()),
  account: '',
  target: '',
  type: '2',
  count: '1',
  holderName: '',
  position: '1',
  change: '1',
  nameChange: '1',
});

export function BankConnectionTest({ connected, refresh, onRan }: { connected: boolean; refresh: number; onRan: () => void }) {
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<BankTestView>('GET', '/api/bank/connection-test', undefined, signal);
    },
    [refresh],
  );
  const loader = useLoader(load);
  const view = loader.data;
  const [draft, setDraft] = useState(firstDraft);
  const [opened, setOpened] = useState<BankTestId | null>(null);
  const [running, setRunning] = useState<BankTestId | null>(null);
  const [message, setMessage] = useState<{ id: BankTestId; text: string; error: boolean } | null>(null);
  const [copied, setCopied] = useState<{ text: string; error: boolean } | null>(null);

  const run = async (input: BankTestInput, question?: string) => {
    if (question && !window.confirm(question)) return;
    setRunning(input.id);
    setMessage(null);
    try {
      const { result } = await api<BankTestRunResponse>('POST', '/api/bank/connection-test/run', input);
      const what = detail(result);
      setMessage({ id: input.id, text: `${result.ok ? '成功しました' : '失敗しました'}${what ? `（${what}）` : ''}。${result.note}`, error: !result.ok });
    } catch (err) {
      setMessage({ id: input.id, text: toFailure(err).message, error: true });
    } finally {
      setRunning(null);
      onRan();
    }
  };

  const copy = async (v: BankTestView) => {
    const { count, since, until } = v.tooMany;
    const lines = [
      ['ID', 'API', '結果', '実行日', '実行者'],
      ['1', 'リクエスト制御', since ? `429 の応答 ${count} 回` : '未実行', since && until ? [...new Set([day(since), day(until)])].join('〜') : '', ''],
      ...v.tests.map((t) => {
        // The sheet wants the success; without one, the last failure.
        const r = t.lastOk ?? t.last;
        return [String(t.id), BANK_TEST_NAMES[t.id], r ? `${MARK(r.ok)}${detail(r) ? `（${detail(r)}）` : ''}` : '未実行', r ? day(r.at) : '', r ? by(r) : ''];
      }),
    ];
    try {
      await navigator.clipboard.writeText(lines.map((l) => l.join('\t')).join('\n'));
      setCopied({ text: 'コピーしました。表計算ソフトに貼り付けられます。', error: false });
    } catch {
      setCopied({ text: 'コピーできませんでした。下の表を選択してコピーしてください。', error: true });
    }
  };

  const busy = running !== null || !connected;
  const left = view ? BANK_TEST_IDS.filter((id) => id !== 64 && !view.tests.find((t) => t.id === id)?.lastOk) : [];
  return (
    <section className="bank-test" aria-label="接続試験">
      <h4>接続試験</h4>
      <p className="hint">
        銀行の開発環境に対して、申し込んだ API を 1 つずつ実行します。結果は記録され、銀行の接続試験表に書き写せます。ID は接続試験表（法人）の番号です。curl などのツールで直接実行することは、銀行の決まりで禁止されています。
      </p>
      {!connected && <p className="status info">先に、上の「銀行と接続する」で接続してください。接続すると、5 と 6 の結果も記録されます。</p>}
      <LoadStatus loader={loader} what="接続試験の結果" compact />
      {view && (
        <>
          <div className="admin-actions">
            <button type="button" className="secondary" onClick={() => void copy(view)}>
              結果の一覧をコピー
            </button>
            {copied && (
              <span className={`status ${copied.error ? 'error' : 'ok'}`} role={copied.error ? 'alert' : 'status'}>
                {copied.text}
              </span>
            )}
          </div>
          <table className="bank-test-table">
            <thead>
              <tr>
                <th scope="col">ID</th>
                <th scope="col">API</th>
                <th scope="col">最後の結果</th>
                <th scope="col">実行</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>1</td>
                <th scope="row">リクエスト制御</th>
                <td>
                  <TooMany value={view.tooMany} />
                </td>
                <td className="hint">実行は不要</td>
              </tr>
              {view.tests.map((t) => {
                const name = BANK_TEST_NAMES[t.id];
                const own = message?.id === t.id ? message : null;
                const open = opened === t.id;
                const label = !AT_ONCE.includes(t.id) ? (open ? '閉じる' : t.id === 64 ? '確認して実行' : '入力して実行') : running === t.id ? '実行中…' : '実行';
                return (
                  <Fragment key={t.id}>
                    <tr className={open || own ? 'has-more' : undefined}>
                      <td>{t.id}</td>
                      <th scope="row">{name}</th>
                      <td>
                        <Last last={t.last} lastOk={t.lastOk} noted={own !== null} />
                      </td>
                      <td>
                        {BY_CONNECTING.includes(t.id) ? (
                          <span className="hint">「銀行と接続する」で実行</span>
                        ) : AT_ONCE.includes(t.id) ? (
                          <button type="button" className="secondary" disabled={busy} aria-label={`${name}：${label}`} onClick={() => void run({ id: t.id } as BankTestInput)}>
                            {label}
                          </button>
                        ) : (
                          <button type="button" className="secondary" aria-expanded={open} aria-label={`${name}：${label}`} onClick={() => setOpened(open ? null : t.id)}>
                            {label}
                          </button>
                        )}
                      </td>
                    </tr>
                    {(open || own) && (
                      <tr className="bank-test-more">
                        <td colSpan={4}>
                          {open && <TestForm id={t.id} view={view} left={left} draft={draft} set={(changes) => setDraft((d) => ({ ...d, ...changes }))} busy={busy} running={running === t.id} run={run} />}
                          {own && (
                            <p className={`status ${own.error ? 'error' : 'ok'}`} role={own.error ? 'alert' : 'status'}>
                              {own.text}
                            </p>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function TooMany({ value }: { value: BankTestView['tooMany'] }) {
  if (!value.since) return <>—</>;
  return (
    <>
      <span className={`pay-badge ${value.count === 0 ? 'paid' : 'short'}`}>429 の応答 {value.count} 回</span>
      <div className="hint">
        {fmtDate(value.since)} からの記録{value.lastAt && `（最後は ${fmtDate(value.lastAt)}）`}
      </div>
    </>
  );
}

function Last({ last, lastOk, noted }: { last: BankTestResult | null; lastOk: BankTestResult | null; noted: boolean }) {
  if (!last) return <>未実行</>;
  return (
    <>
      <span className={`pay-badge ${last.ok ? 'paid' : 'short'}`}>{MARK(last.ok)}</span> {detail(last)}
      <div className="hint">
        {fmtDate(last.at)}・{by(last)}
      </div>
      {/* Right after a press the same words are under the row. */}
      {!noted && last.note && <div className="hint">{last.note}</div>}
      {!last.ok && lastOk && (
        <div className="hint">
          前回の成功：{fmtDate(lastOk.at)}・{by(lastOk)}
        </div>
      )}
    </>
  );
}

interface TestFormProps {
  id: BankTestId;
  view: BankTestView;
  /** The tests with no success yet (64 aside). */
  left: BankTestId[];
  draft: Draft;
  set: (changes: Partial<Draft>) => void;
  busy: boolean;
  running: boolean;
  run: (input: BankTestInput, question?: string) => Promise<void>;
}

function TestForm({ id, view, left, draft, set, busy, running, run }: TestFormProps) {
  const { accounts, virtualAccounts } = view;
  // 60 reads one virtual account or all of a parent account; 62 and 63 change one that still can be.
  const changeable = virtualAccounts.filter((v) => v.changeable !== '3');
  const targets = id === 60 ? [...accounts, ...virtualAccounts] : changeable;
  const account = accounts.find((a) => a.ref === draft.account) ?? (id === 59 ? undefined : accounts[0]);
  const target = targets.find((a) => a.ref === draft.target) ?? targets[0];
  const closed = view.tests.find((t) => t.id === 64)?.lastOk;
  const changes = CHANGES_FROM[changeable.find((v) => v.ref === target?.ref)?.changeable ?? ''] ?? (['1', '2', '3'] as const);
  const change = changes.find((c) => c === draft.change) ?? changes[0] ?? '3';
  const name = zenginName(draft.holderName);
  const count = Number(draft.count);
  const period = { dateFrom: draft.dateFrom, dateTo: draft.dateTo };
  const dated = id === 15 || id === 16 || id === 17 || id === 60;
  const named = id === 61 || (id === 63 && draft.nameChange === '1');
  const needsAccount = id === 15 || id === 16 || id === 17 || id === 61;
  const needsTarget = id === 60 || id === 62 || id === 63;

  const wanting =
    needsAccount && !account
      ? '先に 13 の「口座一覧照会」を実行してください（円普通預金の口座が選べるようになります）。'
      : id === 60 && !target
        ? '先に 13 の「口座一覧照会」か 59 の「振込入金口座 一覧照会」を実行してください。'
        : needsTarget && !target
          ? '先に 59 の「振込入金口座 一覧照会」を実行してください。1 つも無いときは、61 で発行してから 59 をもう一度実行します。'
          : null;
  if (wanting) return <p className="status info">{wanting}</p>;

  const submit = () => {
    switch (id) {
      case 15:
      case 16:
      case 17:
        return run({ id, account: account!.ref, ...period });
      case 59:
        return run({ id, account: account?.ref ?? null });
      case 60:
        return run({ id, target: target!.ref, ...period });
      case 61:
        return run(
          { id, account: account!.ref, type: draft.type, count, holderName: name, position: draft.position },
          `銀行の開発環境で、振込入金口座（${draft.type === '1' ? '期限型' : '継続型'}）を ${count} 口座発行します。${name ? `追加名義は「${name}」です。` : ''}発行しますか？`,
        );
      case 62:
        return run({ id, target: target!.ref, change }, `振込入金口座「${target!.label}」を${CHANGE_NAMES[change]}します。${change === '3' ? '削除すると元に戻せません。' : ''}${CHANGE_NAMES[change]}しますか？`);
      case 63:
        return run(
          { id, target: target!.ref, change: draft.nameChange, holderName: draft.nameChange === '1' ? name : '', position: draft.position },
          draft.nameChange === '1' ? `振込入金口座「${target!.label}」の追加名義を「${name}」に変更します。変更しますか？` : `振込入金口座「${target!.label}」の追加名義を削除します。削除しますか？`,
        );
      case 64:
        return run(
          { id },
          `${closed ? `解約の申込みは ${fmtDate(closed.at)} に受け付け済みです。もう一度申し込みますか？` : ''}振込入金口座の契約の解約を申し込みます。元に戻せません。${left.length > 0 ? `まだ成功していない試験があります（ID ${left.join('・')}）。` : ''}ほかの試験はすべて終わりましたか？「OK」を押すと、解約を申し込みます。`,
        );
      default:
        return undefined;
    }
  };
  const label = id === 61 ? '発行する' : id === 62 ? `${CHANGE_NAMES[change]}する` : id === 63 ? (draft.nameChange === '1' ? '変更する' : '削除する') : id === 64 ? '解約を申し込む' : '実行する';

  return (
    <form
      className="pay-form bank-test-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {(needsAccount || (id === 59 && accounts.length > 0)) && (
        <label>
          {id === 59 || id === 61 ? '入金口座' : '口座'}
          <select value={account?.ref ?? ''} onChange={(e) => set({ account: e.target.value })}>
            {id === 59 && <option value="">指定しない（すべて）</option>}
            {accounts.map((a) => (
              <option key={a.ref} value={a.ref}>
                {a.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {id === 59 && accounts.length === 0 && <p className="hint">すべての振込入金口座を照会します。13 の「口座一覧照会」を実行すると、入金口座で絞り込めます。</p>}
      {needsTarget && (
        <label>
          {id === 60 ? '照会する口座' : '振込入金口座'}
          <select value={target!.ref} onChange={(e) => set({ target: e.target.value })}>
            {id === 60 && accounts.length > 0 && (
              <optgroup label="入金口座（その振込入金口座すべて）">
                {accounts.map((a) => (
                  <option key={a.ref} value={a.ref}>
                    {a.label}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="振込入金口座">
              {(id === 60 ? virtualAccounts : changeable).map((v) => (
                <option key={v.ref} value={v.ref}>
                  {v.label}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
      )}
      {dated && (
        <div className="bank-test-pair">
          <label>
            開始日
            <input type="date" required value={draft.dateFrom} max={draft.dateTo} onChange={(e) => set({ dateFrom: e.target.value })} />
          </label>
          <label>
            終了日
            <input type="date" required value={draft.dateTo} min={draft.dateFrom} onChange={(e) => set({ dateTo: e.target.value })} />
          </label>
        </div>
      )}
      {id === 60 && <p className="hint">期間は、今日から 6 か月前までの日付にしてください。</p>}
      {id === 61 && (
        <div className="bank-test-pair">
          <label>
            種類
            <select value={draft.type} onChange={(e) => set({ type: e.target.value as Draft['type'] })}>
              <option value="2">継続型</option>
              <option value="1">期限型</option>
            </select>
          </label>
          <label>
            発行する数（{BANK_TEST_ISSUE_MAX} まで）
            <input type="number" required min={1} max={BANK_TEST_ISSUE_MAX} step={1} inputMode="numeric" value={draft.count} onChange={(e) => set({ count: e.target.value })} />
          </label>
        </div>
      )}
      {id === 62 && (
        <label>
          変更の内容
          <select value={change} onChange={(e) => set({ change: e.target.value as BankTestStatusChange })}>
            {changes.map((c) => (
              <option key={c} value={c}>
                {CHANGE_NAMES[c]}
                {c === '3' ? '（元に戻せません）' : ''}
              </option>
            ))}
          </select>
        </label>
      )}
      {id === 63 && (
        <label>
          設定の内容
          <select value={draft.nameChange} onChange={(e) => set({ nameChange: e.target.value as Draft['nameChange'] })}>
            <option value="1">追加名義を変更</option>
            <option value="2">追加名義を削除</option>
          </select>
        </label>
      )}
      {named && (
        <>
          <div className="bank-test-pair">
            <label>
              追加名義{id === 61 ? '（任意）' : ''}
              <input type="text" required={id === 63} maxLength={40} value={draft.holderName} onChange={(e) => set({ holderName: e.target.value })} />
            </label>
            <label>
              追加名義の位置
              <select value={draft.position} onChange={(e) => set({ position: e.target.value as BankTestNamePosition })}>
                <option value="1">口座名義の後ろ</option>
                <option value="2">口座名義の前</option>
              </select>
            </label>
          </div>
          <p className="hint">
            カナ・英数字・( ) / - . と空白が使えます。{name && `銀行には「${name}」と送ります。`}
          </p>
        </>
      )}
      {id === 64 && (
        <p className="status warning">
          {closed && `解約の申込みは ${fmtDate(closed.at)} に受け付け済みです。`}試験の最後に行ってください。解約を申し込むと元に戻せません。振込入金口座の契約は、申し込んだ月の末日に解約されます。
        </p>
      )}
      <div className="admin-actions">
        <button type="submit" className={id === 64 || (id === 62 && change === '3') ? 'danger' : undefined} disabled={busy}>
          {running ? '実行中…' : label}
        </button>
      </div>
    </form>
  );
}
