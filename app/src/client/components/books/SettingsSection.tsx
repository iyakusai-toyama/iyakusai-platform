import { Fragment, useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ACCOUNT_KIND_LABELS, ACCOUNT_KINDS, BOOKS_LIMITS, DEFAULT_TAX_CLASS, normalSide, yen, type AccountInput, type AccountKind, type AccountView, type BooksMe, type BooksSettings, type BooksSummary, type OpeningRow, type SheetsStatus } from '../../../shared/books';
import type { CashScreen } from '../../../shared/books-cash';
import { MASTER_FEATURE } from '../../../shared/books-master';
import { api, fmtDate } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import type { BooksSection } from './BooksView';
import { CashSettings } from './cash/CashSettings';
import { ClaimRulesSettings } from './claims/ClaimRulesSettings';
import { failureOf, YearSelect } from './common';
import { FeatureSwitches } from './FeatureSwitches';
import { InvoiceIssuerSettings } from './InvoiceIssuerSettings';
import { BudgetSettings } from './ledger/BudgetSettings';
import { ReportOpenings } from './ledger/ReportOpenings';
import { MasterFilesPanel } from './MasterFilesPanel';
import { clearSettingsHandoff, readSettingsCat } from './settingsHandoff';
import { StatementRulesSection } from './statements/StatementRulesSection';
import { BooksPageHeader } from './ui/BooksPageHeader';

// 設定 (2026-11-05, 科目と設定 until 2026-12-11): the spreadsheet the books are copied to (its state, and a write now),
// the settings that decide how claims and deposits are booked, the accounts (弥生's 勘定科目 and 補助科目, by the same
// names), and the opening balances. Viewers read them; the editor changes them. After the switch to the single-entry
// book (版 '2') the opening balances are each account's 期首 and the day the books are closed through (期首と締め,
// ReportOpenings), which were a view of 残高と予算 until 2026-12-11; the journals' opening balances are not shown.
// Each part says what it is used for (2026-12-13): the rules are what the app books with by itself, and the spreadsheet
// is a copy to read when the app is down.
// 請求書の発行者と振込先 (2026-12-20, 記帳テスト C-1): what a printed invoice of 請求管理 says besides its record.
// 予算 (2026-12-21): the budget, set in 予算と実績 of 分析・レポート until the chair made that screen read only; its line
// opens this part (settingsHandoff.ts). 外部連携 has 会計帳簿（原本） too while its switch is on (2026-12-25,
// MasterFilesPanel.tsx), and then the one spreadsheet of before only if it is set up. 期首残高と締め (the part named 年度・期首残高 until then) keeps 期首と締め.

interface SettingsData {
  settings: BooksSettings;
  accounts: AccountView[];
  orgKinds: { key: string; label: string }[];
}

type Pane = 'none' | 'settings' | 'new-account' | { account: AccountView } | 'openings';
type SettingsCat = 'accounts' | 'rules' | 'invoice' | 'budget' | 'fiscal' | 'external' | 'advanced';

const SETTINGS_CATS: readonly { key: SettingsCat; label: string }[] = [
  { key: 'accounts', label: '科目と口座' },
  { key: 'rules', label: '記帳のルール' },
  { key: 'invoice', label: '請求書の発行者と振込先' },
  { key: 'budget', label: '予算' },
  { key: 'fiscal', label: '期首残高と締め' },
  { key: 'external', label: '外部連携' },
  { key: 'advanced', label: '高度な設定' },
];

/** The part a link asked for (分析・レポート's 予算; forgotten after the first paint), else 科目と口座. */
function initialCat(): SettingsCat {
  const asked = readSettingsCat();
  return SETTINGS_CATS.find((c) => c.key === asked)?.key ?? 'accounts';
}

function CashSettingsBlock({ year, onSaved }: { year: number; onSaved: () => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<CashScreen>('GET', `/api/books/ledger/cash?fiscalYear=${year}`, undefined, signal);
    },
    [year, refresh],
  );
  const loader = useLoader(load);
  if (!loader.data || !loader.data.me.canEdit) return null;
  return (
    <section className="books-report" aria-labelledby="cash-settings-head">
      <CashSettings
        key={loader.data.settings.version}
        screen={loader.data}
        onSaved={() => {
          setRefresh((n) => n + 1);
          onSaved();
        }}
      />
    </section>
  );
}

export function BooksSettingsSection({
  me,
  year,
  onYear,
  summary,
  onChanged,
  onSection,
}: {
  me: BooksMe;
  year: number;
  onYear: (year: number) => void;
  summary: BooksSummary | null;
  onChanged: () => void;
  onSection?: (s: BooksSection) => void;
}) {
  const [cat, setCat] = useState<SettingsCat>(initialCat);
  useEffect(() => clearSettingsHandoff(), []);
  const [accQuery, setAccQuery] = useState('');
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<SettingsData>('GET', '/api/books/settings', undefined, signal);
    },
    [refresh],
  );
  const loader = useLoader(load);
  const [pane, setPane] = useState<Pane>('none');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = (text: string | null) => {
    setRefresh((n) => n + 1);
    setPane('none');
    setNotice(text);
    onChanged();
  };
  const open = (next: Pane) => {
    setNotice(null);
    setError(null);
    setPane(next);
  };
  const data = loader.data;

  const addDefaults = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ added: number }>('POST', '/api/books/accounts/defaults', {});
      reload(res.added > 0 ? `弥生の一般的な科目を ${res.added} 個追加しました。` : '追加する科目はありませんでした（すべてあります）。');
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  const titleOf = (id: string | null) => (id ? (data?.accounts.find((a) => a.id === id)?.title ?? '（見つからない科目）') : '未設定');
  const isLedger = me.bookMode === 'ledger';
  const features = me.features as Record<string, boolean> | undefined;
  const statementsOn = features?.statements === true;
  const cashOn = features?.cash === true;
  const masterOn = features?.[MASTER_FEATURE] === true;
  const filteredAccounts = useMemo(() => {
    if (!data) return [];
    const q = accQuery.trim().toLowerCase();
    if (!q) return data.accounts;
    return data.accounts.filter((a) => `${a.title} ${a.name} ${a.sub} ${a.note ?? ''} ${a.accountNumber ?? ''}`.toLowerCase().includes(q));
  }, [data, accQuery]);

  const rulesBlock = data && (
    <section className="books-report" aria-labelledby="settings-head">
      <div className="books-report-head">
        <h3 id="settings-head">記帳の決まり</h3>
        {me.canEdit && pane !== 'settings' && (
          <button type="button" className="secondary" onClick={() => open('settings')} data-testid="settings-edit">
            編集
          </button>
        )}
      </div>
      <p className="hint" data-testid="settings-what">
        アプリが自分で帳簿に記帳するときに使う科目と口座です。「立替金の科目」は立替精算を承認したとき、「入金確認の入金先」と「◯◯からの入金」は請求の入金を帳簿に入れるときに使います。
      </p>
      {pane === 'settings' ? (
        <SettingsForm data={data} onCancel={() => setPane('none')} onSaved={() => reload('設定を保存しました。')} />
      ) : (
        <dl className="pay-facts">
          <dt>年度の始まり</dt>
          <dd>{data.settings.fiscalStartMonth}月</dd>
          <dt>立替金の科目</dt>
          <dd>
            {titleOf(data.settings.claimAccountId)}
            {!data.settings.claimAccountId && <span className="books-over">（決めるまで立替精算を承認できません）</span>}
          </dd>
          <dt>入金確認の入金先</dt>
          <dd>{titleOf(data.settings.depositMoneyAccountId)}</dd>
          {data.orgKinds.map((k) => (
            <div key={k.key} className="books-fact-pair">
              <dt>{k.label}からの入金</dt>
              <dd>{titleOf(data.settings.depositAccountByKind[k.key] ?? null)}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );

  const accountsBlock = data && (
    <section className="books-report" aria-labelledby="accounts-head">
      <div className="books-report-head">
        <h3 id="accounts-head">科目（{filteredAccounts.length}）</h3>
        {me.canEdit && (
          <div className="actions">
            <button type="button" onClick={() => open('new-account')} data-testid="account-new">
              ＋ 科目を追加
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void addDefaults()}>
              弥生の一般的な科目を追加
            </button>
          </div>
        )}
      </div>
      {isLedger && (
        <div style={{ marginBottom: 8 }}>
          <label htmlFor="settings-acc-search" className="sr-only">
            科目を検索
          </label>
          <input
            id="settings-acc-search"
            type="search"
            className="list-search"
            value={accQuery}
            onChange={(e) => setAccQuery(e.target.value)}
            placeholder="科目名・説明・口座番号で検索"
            data-testid="settings-acc-search"
          />
        </div>
      )}
      <p className="hint">名前は弥生会計の勘定科目・補助科目と一字一句同じにしてください。説明（何に使う科目か・例）は、記帳と立替精算の申請で科目を選んだときに出ます。</p>
      {pane === 'new-account' && <AccountForm editing={null} onCancel={() => setPane('none')} onSaved={(title) => reload(`科目「${title}」を追加しました。`)} />}
      {filteredAccounts.length === 0 ? (
        <div className="list-empty">
          <p>{data.accounts.length === 0 ? '科目がまだありません。' : '条件に一致する科目はありません。'}</p>
          {data.accounts.length === 0 && me.canEdit && <p className="hint">「弥生会計連携」の画面で弥生の期首残高・仕訳を取り込むと、弥生の科目がそのまま登録されます。</p>}
        </div>
      ) : (
        ACCOUNT_KINDS.map((kind) => {
          const items = filteredAccounts.filter((a) => a.kind === kind);
          if (items.length === 0) return null;
          return (
            <table key={kind} className="books-table books-accounts">
              <caption>{ACCOUNT_KIND_LABELS[kind]}</caption>
              <thead>
                <tr>
                  <th scope="col">科目</th>
                  <th scope="col">区分</th>
                  <th scope="col">税区分</th>
                  <th scope="col">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((a) => {
                  const editing = typeof pane === 'object' && pane.account.id === a.id;
                  return (
                    <Fragment key={a.id}>
                      <tr className={a.active ? '' : 'books-inactive'}>
                        <th scope="row">
                          {a.title}
                          {a.label && (
                            <span className="hint">
                              （弥生: {a.name}
                              {a.sub ? ` / ${a.sub}` : ''}）
                            </span>
                          )}
                          {a.money && <span className="pay-badge">口座</span>}
                          {!a.active && <span className="pay-badge">無効</span>}
                          {a.note && (
                            <span className="hint books-account-note" data-testid="account-note">
                              {a.note}
                            </span>
                          )}
                        </th>
                        <td>{a.group}</td>
                        <td>{a.taxClass}</td>
                        <td>
                          {me.canEdit && !editing && (
                            <button type="button" className="link-button pay-link" onClick={() => open({ account: a })} aria-label={`${a.title}を編集`}>
                              編集
                            </button>
                          )}
                        </td>
                      </tr>
                      {editing && (
                        <tr className="books-edit-row">
                          <td colSpan={4}>
                            <AccountForm key={a.id} editing={a} onCancel={() => setPane('none')} onSaved={(title) => reload(`科目「${title}」を変更しました。`)} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          );
        })
      )}
    </section>
  );

  if (isLedger) {
    return (
      <div className="pay-view" data-testid="books-settings">
        <BooksPageHeader
          title="会計設定"
          purpose="科目・ルール・予算・期首残高と締め・外部連携をカテゴリ別に管理します"
          help={[
            'よく触る「科目と口座」「記帳のルール」と、年初の「予算」「期首残高と締め」、普段触らない「高度な設定」を分けています。',
            '毎月の締め作業は「月次締め」画面で行います。',
            '分析・レポートは見るだけの画面です。予算・期首残高・締めの日を変えるときは、ここで行います。',
          ]}
        />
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
        <LoadStatus loader={loader} what="設定" />
        <div className="books-v2-settings-grid">
          <nav className="books-v2-settings-menu" aria-label="会計設定のカテゴリ">
            {SETTINGS_CATS.map((c) => (
              <button
                key={c.key}
                type="button"
                className="books-v2-settings-btn"
                aria-current={cat === c.key ? 'true' : undefined}
                onClick={() => setCat(c.key)}
                data-testid={`books-settings-cat-${c.key}`}
              >
                {c.label}
              </button>
            ))}
          </nav>
          <div className="books-v2-surface">
            {cat === 'accounts' && accountsBlock}
            {cat === 'rules' && (
              <>
                {rulesBlock}
                {statementsOn && <StatementRulesSection me={me} />}
                {cashOn && <CashSettingsBlock year={year} onSaved={onChanged} />}
                {me.canView && <ClaimRulesSettings canEdit={me.canEdit} />}
              </>
            )}
            {cat === 'invoice' && <InvoiceIssuerSettings canEdit={me.canEdit} />}
            {cat === 'budget' && <BudgetSettings key={year} me={me} year={year} onChanged={onChanged} />}
            {cat === 'fiscal' && (
              <>
                {onSection && (
                  <p className="hint" style={{ marginTop: 0 }}>
                    毎月の締め実行・役員会レポート出力は{' '}
                    <button type="button" className="link-button pay-link" onClick={() => onSection('month-close')}>
                      月次締め画面 ›
                    </button>{' '}
                    で行います。
                  </p>
                )}
                <ReportOpenings me={me} year={year} onChanged={onChanged} />
              </>
            )}
            {cat === 'external' && (
              <>
                {masterOn && <MasterFilesPanel canEdit={me.canEdit} onChanged={onChanged} />}
                {(!masterOn || summary?.sheets.configured) && <SheetsPanel canEdit={me.canEdit} initial={summary?.sheets ?? null} />}
              </>
            )}
            {cat === 'advanced' && <FeatureSwitches me={me} onChanged={onChanged} />}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="pay-view" data-testid="books-settings">
      <div className="pay-head">
        <div className="pane-title">
          <h2>設定</h2>
          <span className="pane-sub">会計のほかの画面のもとになる決まりと科目</span>
        </div>
      </div>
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
      <SheetsPanel canEdit={me.canEdit} initial={summary?.sheets ?? null} />
      <LoadStatus loader={loader} what="設定" />
      {data && (
        <>
          {rulesBlock}
          {me.canView && <ClaimRulesSettings canEdit={me.canEdit} />}
          {me.canView && <InvoiceIssuerSettings canEdit={me.canEdit} />}
          <section className="books-report" aria-labelledby="openings-head">
            <div className="books-report-head">
              <h3 id="openings-head">期首残高</h3>
              <div className="actions">
                <YearSelect year={year} onChange={onYear} />
                {me.canEdit && pane !== 'openings' && (
                  <button type="button" className="secondary" onClick={() => open('openings')} data-testid="openings-edit">
                    編集
                  </button>
                )}
              </div>
            </div>
            <Openings key={`${year}:${refresh}`} year={year} accounts={data.accounts} editing={pane === 'openings'} onCancel={() => setPane('none')} onSaved={() => reload(`${year}年度の期首残高を保存しました。`)} />
          </section>
          {accountsBlock}
        </>
      )}
    </div>
  );
}

function SheetsPanel({ canEdit, initial }: { canEdit: boolean; initial: SheetsStatus | null }) {
  const [status, setStatus] = useState<SheetsStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const s = status ?? initial;
  const syncNow = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setStatus(await api<SheetsStatus>('POST', '/api/books/sheets/sync', {}));
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="books-report" aria-labelledby="sheets-head" data-testid="sheets-panel">
      <div className="books-report-head">
        <h3 id="sheets-head">スプレッドシート</h3>
        <div className="actions">
          {s?.url && (
            <a className="button secondary" href={s.url} target="_blank" rel="noopener noreferrer">
              開く
            </a>
          )}
          {canEdit && s?.configured && (
            <button type="button" className="secondary" disabled={busy} onClick={() => void syncNow()} data-testid="sheets-sync">
              {busy ? '書き込んでいます…' : '今すぐ書き込む'}
            </button>
          )}
        </div>
      </div>
      <p className="hint" data-testid="sheets-what">
        帳簿の写しを共有ドライブのスプレッドシートに書き込みます。アプリが止まっても委員が帳簿を読めるようにするためのもので、表は読むだけです。
      </p>
      {!s ? (
        <p className="hint">読み込んでいます…</p>
      ) : !s.configured ? (
        <p className="hint">まだ連携していません。設定はシステム課に依頼してください。</p>
      ) : (
        <>
          <dl className="pay-facts">
            <dt>最後に書き込めた時刻</dt>
            <dd>{s.lastOkAt ? fmtDate(s.lastOkAt) : 'まだ書き込んでいない'}</dd>
            <dt>状態</dt>
            <dd>{s.lastError ? <span className="books-over">書き込めませんでした: {s.lastError}</span> : s.pending ? '変更を待って書き込みます（数分以内）' : '最新です'}</dd>
          </dl>
          <p className="hint">帳簿を変更すると、数分以内に表に書き込みます。表は保護されているので、修正は会計の画面で行ってください。</p>
        </>
      )}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function SettingsForm({ data, onCancel, onSaved }: { data: SettingsData; onCancel: () => void; onSaved: () => void }) {
  const s = data.settings;
  const [month, setMonth] = useState(s.fiscalStartMonth);
  const [claim, setClaim] = useState(s.claimAccountId ?? '');
  const [money, setMoney] = useState(s.depositMoneyAccountId ?? '');
  const [byKind, setByKind] = useState<Record<string, string>>(Object.fromEntries(data.orgKinds.map((k) => [k.key, s.depositAccountByKind[k.key] ?? ''])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = data.accounts.filter((a) => a.active);
  const options = (items: AccountView[]) =>
    items.map((a) => (
      <option key={a.id} value={a.id}>
        {a.title}
      </option>
    ));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('PUT', '/api/books/settings', {
        expectedVersion: s.version,
        settings: { fiscalStartMonth: month, claimAccountId: claim || null, depositMoneyAccountId: money || null, depositAccountByKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v || null])) },
      });
      onSaved();
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="pay-form" onSubmit={(e) => void submit(e)} data-testid="settings-form">
      <label>
        年度の始まりの月
        <select value={month} onChange={(e) => setMonth(Number(e.target.value))}>
          {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
            <option key={m} value={m}>
              {m}月
            </option>
          ))}
        </select>
        <span className="hint">弥生会計の会計期間と同じにします（医薬祭は 1 月始まり）。</span>
      </label>
      <label>
        立替金の科目
        <select value={claim} onChange={(e) => setClaim(e.target.value)} data-testid="settings-claim">
          <option value="">選んでください</option>
          {options(active.filter((a) => !a.money && (a.kind === 'asset' || a.kind === 'liability')))}
        </select>
        <span className="hint">立替精算を承認してから返金するまでの科目です（弥生で使っている科目。例: 立替金、未払金）。</span>
      </label>
      <label>
        入金確認の入金先
        <select value={money} onChange={(e) => setMoney(e.target.value)}>
          <option value="">選んでください</option>
          {options(active.filter((a) => a.money))}
        </select>
        <span className="hint">「入金から記帳」で入金を帳簿に入れるとき、最初から選んでおく口座です（請求書に書いた振込先の口座）。</span>
      </label>
      <fieldset className="books-forms">
        <legend>団体の種類ごとの収入の科目</legend>
        <p className="hint">その種類の団体からの入金を帳簿に入れるときの収入の科目です（入金から記帳と、口座の明細の行を請求・入金確認の入金と結び付けるときに使います）。決めないと、そのたびに選びます。</p>
        {data.orgKinds.map((k) => (
          <label key={k.key}>
            {k.label}
            <select value={byKind[k.key] ?? ''} onChange={(e) => setByKind({ ...byKind, [k.key]: e.target.value })}>
              <option value="">決めない（記帳のときに選ぶ）</option>
              {options(active.filter((a) => a.kind === 'income'))}
            </select>
          </label>
        ))}
      </fieldset>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy}>
          {busy ? '保存中…' : '保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}

function AccountForm({ editing, onCancel, onSaved }: { editing: AccountView | null; onCancel: () => void; onSaved: (title: string) => void }) {
  const [input, setInput] = useState<AccountInput>(
    editing
      ? { name: editing.name, sub: editing.sub, kind: editing.kind, group: editing.group, money: editing.money, label: editing.label, taxClass: editing.taxClass, active: editing.active }
      : { name: '', sub: '', kind: 'expense', group: '', money: false, label: '', taxClass: DEFAULT_TAX_CLASS, active: true },
  );
  const [note, setNote] = useState(editing?.note ?? '');
  const [accountNumber, setAccountNumber] = useState(editing?.accountNumber ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const set = <K extends keyof AccountInput>(key: K, value: AccountInput[K]) => setInput({ ...input, [key]: value });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // 口座番号 goes with a money account only (its field shows only then); another account's is cleared.
      const number = input.money ? accountNumber : '';
      if (editing) await api('PUT', `/api/books/accounts/${encodeURIComponent(editing.id)}`, { expectedVersion: editing.version, account: input, note, accountNumber: number });
      else await api('POST', '/api/books/accounts', { account: input, note, accountNumber: number });
      onSaved(input.label || `${input.name}${input.sub ? ` / ${input.sub}` : ''}`);
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.message, field: f.field });
    } finally {
      setBusy(false);
    }
  };
  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  const locked = editing?.used === true;
  return (
    <form className="pay-form books-account-form" onSubmit={(e) => void submit(e)} noValidate data-testid="account-form">
      <h4>{editing ? `${editing.title} を編集` : '科目を追加'}</h4>
      {locked && <p className="hint">仕訳で使っている科目のため、名前と種類は変更できません。使わなくなったら「無効」にしてください。</p>}
      <label>
        科目名（弥生の勘定科目）
        <input type="text" value={input.name} maxLength={BOOKS_LIMITS.accountName} disabled={locked} onChange={(e) => set('name', e.target.value)} aria-invalid={error?.field === 'name'} data-testid="account-name" />
      </label>
      {fieldError('name')}
      <label>
        補助科目（なければ空）
        <input type="text" value={input.sub} maxLength={BOOKS_LIMITS.accountName} disabled={locked} onChange={(e) => set('sub', e.target.value)} aria-invalid={error?.field === 'sub'} />
      </label>
      {fieldError('sub')}
      <label>
        種類
        <select value={input.kind} disabled={locked} onChange={(e) => setInput({ ...input, kind: e.target.value as AccountKind, money: e.target.value === 'asset' ? input.money : false })} data-testid="account-kind">
          {ACCOUNT_KINDS.map((k) => (
            <option key={k} value={k}>
              {ACCOUNT_KIND_LABELS[k]}
            </option>
          ))}
        </select>
      </label>
      {fieldError('kind')}
      <label className="checkbox">
        <input type="checkbox" checked={input.money} disabled={input.kind !== 'asset'} onChange={(e) => set('money', e.target.checked)} />
        口座（現金・預金）として使う
      </label>
      {fieldError('money')}
      {/* 口座番号 (2026-12-12): shown on the account's card in 口座. */}
      {input.money && (
        <>
          <label>
            口座番号（空でもよい）
            <input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={accountNumber}
              maxLength={BOOKS_LIMITS.accountNumber}
              onChange={(e) => setAccountNumber(e.target.value)}
              aria-invalid={error?.field === 'accountNumber'}
              aria-describedby="account-number-hint"
              data-testid="account-number-input"
            />
            <span className="hint" id="account-number-hint">
              「口座」のカードに出ます。ゆうちょ銀行は記号と番号をハイフンでつなぎます（例: 12345-1234567）。
            </span>
          </label>
          {fieldError('accountNumber')}
        </>
      )}
      <label>
        区分（決算書の見出し・空なら種類の名前）
        <input type="text" value={input.group} maxLength={BOOKS_LIMITS.accountLabel} onChange={(e) => set('group', e.target.value)} />
      </label>
      <label>
        画面での名前（空なら科目名）
        <input type="text" value={input.label} maxLength={BOOKS_LIMITS.accountLabel} onChange={(e) => set('label', e.target.value)} />
      </label>
      {fieldError('label')}
      <label>
        税区分（弥生の税区分）
        <input type="text" value={input.taxClass} maxLength={BOOKS_LIMITS.taxClass} onChange={(e) => set('taxClass', e.target.value)} />
      </label>
      {fieldError('taxClass')}
      {/* 科目の説明 (2026-12-11, R12): shown under the 科目 where it is chosen (記帳・立替精算の申請). */}
      <label>
        説明（何に使う科目か・例。空でもよい）
        <textarea value={note} rows={2} maxLength={BOOKS_LIMITS.accountNote} onChange={(e) => setNote(e.target.value)} aria-invalid={error?.field === 'note'} aria-describedby="account-note-hint" data-testid="account-note-input" />
        <span className="hint" id="account-note-hint">
          例: 文具・コピー用紙など。印刷は広告宣伝費。{BOOKS_LIMITS.accountNote} 文字まで。
        </span>
      </label>
      {fieldError('note')}
      <label className="checkbox">
        <input type="checkbox" checked={!input.active} onChange={(e) => set('active', !e.target.checked)} />
        無効（記帳の選択肢に出さない）
      </label>
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="account-save">
          {busy ? '保存中…' : editing ? '保存' : '追加'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}

/** The opening balances, each on its usual side (資産は借方、負債・純資産は貸方) so the amounts read as balances. */
function Openings({ year, accounts, editing, onCancel, onSaved }: { year: number; accounts: AccountView[]; editing: boolean; onCancel: () => void; onSaved: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<{ fiscalYear: number; rows: OpeningRow[] }>('GET', `/api/books/openings?fiscalYear=${year}`, undefined, signal), [year]);
  const loader = useLoader(load);
  const sheet = useMemo(() => accounts.filter((a) => a.kind === 'asset' || a.kind === 'liability' || a.kind === 'equity'), [accounts]);
  const shown = (kind: AccountKind, debitPositive: number) => (normalSide(kind) === 'debit' ? debitPositive : -debitPositive);
  const [values, setValues] = useState<Map<string, string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = loader.data?.rows;
  if (!rows) return <LoadStatus loader={loader} what="期首残高" />;

  if (!editing) {
    if (rows.length === 0) return <p className="hint">{year}年度の期首残高はまだありません。</p>;
    return (
      <table className="books-table" data-testid="openings">
        <caption className="sr-only">{year}年度の期首残高</caption>
        <thead>
          <tr>
            <th scope="col">科目</th>
            <th scope="col">種類</th>
            <th scope="col" className="num">
              期首残高
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.accountId}>
              <th scope="row">{r.title}</th>
              <td>{ACCOUNT_KIND_LABELS[r.kind]}</td>
              <td className="num">{yen(shown(r.kind, r.amountYen))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  const current = values ?? new Map(rows.map((r) => [r.accountId, String(shown(r.kind, r.amountYen))]));
  const parsed = sheet.map((a) => {
    const text = (current.get(a.id) ?? '').normalize('NFKC').replace(/[,円\s]/g, '').replace(/^−/, '-');
    const ok = text === '' || /^-?\d{1,9}$/.test(text);
    const n = ok && text !== '' ? Number(text) : 0;
    return { a, ok, debitPositive: normalSide(a.kind) === 'debit' ? n : -n };
  });
  const bad = parsed.find((p) => !p.ok);
  const total = parsed.reduce((s, p) => s + p.debitPositive, 0);
  const save = async () => {
    if (busy || bad || total !== 0) return;
    setBusy(true);
    setError(null);
    try {
      await api('PUT', '/api/books/openings', { fiscalYear: year, rows: parsed.filter((p) => p.debitPositive !== 0).map((p) => ({ accountId: p.a.id, amountYen: p.debitPositive })) });
      onSaved();
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="pay-form books-budget"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="openings-form"
    >
      <p className="hint">{year}年度の始めの残高です。資産は借方、負債・純資産は貸方に入力し（逆の側は −）、差は繰越利益などで合わせます。</p>
      {(['asset', 'liability', 'equity'] as const).map((kind) => (
        <fieldset key={kind} className="books-budget-group">
          <legend>{ACCOUNT_KIND_LABELS[kind]}</legend>
          {sheet
            .filter((a) => a.kind === kind)
            .map((a) => (
              <label key={a.id} className="books-budget-line">
                <span>{a.title}</span>
                <input type="text" inputMode="numeric" autoComplete="off" value={current.get(a.id) ?? ''} placeholder="0" onChange={(e) => setValues(new Map(current).set(a.id, e.target.value))} />
                <span aria-hidden="true">円</span>
              </label>
            ))}
        </fieldset>
      ))}
      <p className={total === 0 ? 'hint' : 'status warning'} role="status">
        {bad ? `「${bad.a.title}」は数字で入力してください。` : total === 0 ? '借方と貸方の合計が合っています。' : `借方と貸方の合計が ${yen(Math.abs(total))} 合いません（${total > 0 ? '借方' : '貸方'}が多い）。`}
      </p>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy || bad !== undefined || total !== 0} data-testid="openings-save">
          {busy ? '保存中…' : '期首残高を保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}
