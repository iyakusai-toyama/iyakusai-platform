import { useCallback, useState, type FormEvent } from 'react';
import { BOOKS_LIMITS, type AccountView, type BooksMe } from '../../../../shared/books';
import { isSuspenseAccount } from '../../../../shared/books-ledger';
import {
  ruleCategoryFits,
  STATEMENT_RULE_LIMITS,
  STATEMENT_RULE_MATCH_LABELS,
  STATEMENT_RULE_MATCHES,
  type StatementRuleInput,
  type StatementRuleMatch,
  type StatementRulesResponse,
  type StatementRuleView,
} from '../../../../shared/books-statements';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';
import './statements.css';

// 設定 › 明細のルール (A-4b, 2026-12-12; 見直し_v1 §5.3 (a), 委員長の決定 Q4「候補に出すだけ」): when a bank line's 摘要
// matches a rule, 口座's statement offers the rule's 科目・相手先・部局 as a candidate (札「ルール」); a person presses 登録
// every time. Each rule says which lines it is for in words (入金の行で、摘要が「…」と同じ・すべての口座), what it offers,
// and why it offers nothing when its 科目 cannot be used. 会計の確定 adds, edits, turns off and removes them; rules stay
// from one fiscal year to the next. A list, not a table, so that it reads the same on a phone. Shown while 明細から記帳
// (statements) is on, after the switch to the single-entry book.

type Pane = { kind: 'none' } | { kind: 'new' } | { kind: 'edit'; rule: StatementRuleView };

/** Which lines a rule is for, in words: 出金の行で、摘要が「フリコミテスウリヨウ」と同じ（すべての口座）. */
export function ruleWhereText(r: Pick<StatementRuleView, 'direction' | 'text' | 'match' | 'accountName'>): string {
  return `${r.direction === 'in' ? '入金' : '出金'}の行で、摘要が「${r.text}」${STATEMENT_RULE_MATCH_LABELS[r.match]}（${r.accountName || 'すべての口座'}）`;
}

/** What a rule offers, in words. */
export const ruleOfferText = (r: Pick<StatementRuleView, 'categoryName' | 'counterparty' | 'department'>) => [r.categoryName, r.counterparty, r.department].filter(Boolean).join('・') || '—';

export function StatementRulesSection({ me }: { me: BooksMe }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => {
      void refresh;
      const [rules, settings] = await Promise.all([
        api<StatementRulesResponse>('GET', '/api/books/ledger/statements/rules', undefined, signal),
        api<{ accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal),
      ]);
      return { rules: rules.rules, accounts: settings.accounts };
    },
    [refresh],
  );
  const loader = useLoader(load);
  const [pane, setPane] = useState<Pane>({ kind: 'none' });
  const [notice, setNotice] = useState<string | null>(null);
  const data = loader.data;
  const done = (text: string) => {
    setPane({ kind: 'none' });
    setNotice(text);
    setRefresh((n) => n + 1);
  };

  return (
    <section className="books-report stmt-rules" aria-labelledby="stmt-rules-head" data-testid="stmt-rules">
      <div className="books-report-head">
        <h3 id="stmt-rules-head">{`明細のルール${data ? `（${data.rules.length}）` : ''}`}</h3>
        {me.canEdit && pane.kind === 'none' && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setNotice(null);
              setPane({ kind: 'new' });
            }}
            data-testid="stmt-rule-new"
          >
            ルールを追加
          </button>
        )}
      </div>
      <p className="hint">
        口座の明細の行の摘要（振込人）がルールに合うと、ルールの科目・相手先・部局を候補（札「ルール」）に出します。ルールだけで帳簿に登録することはありません（登録は毎回、行を確かめた人が押します）。ルールは年度をまたいで残ります。明細の行を開いて登録するときに「次から同じ摘要は、この科目を候補にする」を選んでも追加できます。
      </p>
      {notice && (
        <p className="status ok" role="status" data-testid="stmt-rule-notice">
          {notice}
        </p>
      )}
      <LoadStatus loader={loader} what="明細のルール" />
      {data && pane.kind === 'new' && <RuleForm accounts={data.accounts} editing={null} onCancel={() => setPane({ kind: 'none' })} onSaved={done} />}
      {data && data.rules.length === 0 && pane.kind !== 'new' && <p className="hint">まだルールがありません。</p>}
      {data && data.rules.length > 0 && (
        <ul className="stmt-rule-list" data-testid="stmt-rule-list">
          {data.rules.map((r) => (
            <li key={r.id} className={r.active ? '' : 'books-inactive'} data-testid="stmt-rule">
              {pane.kind === 'edit' && pane.rule.id === r.id ? (
                <RuleForm accounts={data.accounts} editing={r} onCancel={() => setPane({ kind: 'none' })} onSaved={done} />
              ) : (
                <>
                  <div className="stmt-rule-head">
                    <strong className="stmt-rule-name">{r.name}</strong>
                    {!r.active && <span className="pay-badge">無効</span>}
                    {r.problem && <span className="pay-badge short">候補に出ていません</span>}
                    {me.canEdit && pane.kind === 'none' && (
                      <button
                        type="button"
                        className="link-button pay-link"
                        onClick={() => {
                          setNotice(null);
                          setPane({ kind: 'edit', rule: r });
                        }}
                        aria-label={`${r.name}を編集`}
                        data-testid="stmt-rule-edit"
                      >
                        編集
                      </button>
                    )}
                  </div>
                  {r.note && <p className="hint">{r.note}</p>}
                  <p>{ruleWhereText(r)}</p>
                  <p>{`候補：${ruleOfferText(r)}`}</p>
                  {r.problem && <p className="field-error">{r.problem}</p>}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RuleForm({ accounts, editing, onCancel, onSaved }: { accounts: AccountView[]; editing: StatementRuleView | null; onCancel: () => void; onSaved: (text: string) => void }) {
  const [input, setInput] = useState<StatementRuleInput>(
    editing
      ? { name: editing.name, note: editing.note, match: editing.match, text: editing.text, direction: editing.direction, accountId: editing.accountId, categoryId: editing.categoryId, counterparty: editing.counterparty, department: editing.department, active: editing.active }
      : { name: '', note: '', match: 'contains', text: '', direction: 'out', accountId: null, categoryId: null, counterparty: '', department: '', active: true },
  );
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const set = <K extends keyof StatementRuleInput>(key: K, value: StatementRuleInput[K]) => setInput((i) => ({ ...i, [key]: value }));
  const kind = input.direction === 'in' ? 'income' : 'expense';
  const fits = (a: AccountView) => ruleCategoryFits(a, input.direction) && (a.active || a.id === input.categoryId);
  const categories = accounts.filter((a) => fits(a) && a.kind === kind);
  // 預り金・仮受金 (#276) and 仮払金 (#279): money that carries no 収支, either way.
  const held = accounts.filter((a) => fits(a) && isSuspenseAccount(a));
  const banks = accounts.filter((a) => a.money && (a.active || a.id === input.accountId));
  const run = async (fn: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await fn());
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.message, field: f.field });
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (editing) await api('PUT', `/api/books/ledger/statements/rules/${encodeURIComponent(editing.id)}`, { ...input, expectedVersion: editing.version });
      else await api('POST', '/api/books/ledger/statements/rules', input);
      return editing ? `明細のルール「${input.name.trim()}」を保存しました。` : `明細のルール「${input.name.trim()}」を追加しました。`;
    });
  };
  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  return (
    <form className="pay-form stmt-rule-form" onSubmit={submit} noValidate data-testid="stmt-rule-form">
      <h4>{editing ? `${editing.name} を編集` : '明細のルールを追加'}</h4>
      <label>
        名前
        <input type="text" value={input.name} maxLength={STATEMENT_RULE_LIMITS.name} onChange={(e) => set('name', e.target.value)} aria-invalid={error?.field === 'name'} data-testid="stmt-rule-name" />
      </label>
      {fieldError('name')}
      <label>
        説明（何のためのルールか。空でもよい）
        <input type="text" value={input.note} maxLength={STATEMENT_RULE_LIMITS.note} onChange={(e) => set('note', e.target.value)} aria-invalid={error?.field === 'note'} data-testid="stmt-rule-note" />
      </label>
      {fieldError('note')}
      <fieldset className="stmt-rule-where">
        <legend>合う明細の行</legend>
        <label>
          向き
          <select value={input.direction} onChange={(e) => setInput((i) => ({ ...i, direction: e.target.value as 'in' | 'out', categoryId: null }))} data-testid="stmt-rule-direction">
            <option value="out">出金の行（支出の科目）</option>
            <option value="in">入金の行（収入の科目）</option>
          </select>
        </label>
        <label>
          摘要の文字（ネットバンキングの明細のとおり。半角カナ・小さい「ョ」などの違いは同じとみなします）
          <input type="text" value={input.text} maxLength={STATEMENT_RULE_LIMITS.text} onChange={(e) => set('text', e.target.value)} aria-invalid={error?.field === 'text'} data-testid="stmt-rule-text" />
        </label>
        {fieldError('text')}
        <label>
          合わせ方
          <select value={input.match} onChange={(e) => set('match', e.target.value as StatementRuleMatch)} data-testid="stmt-rule-match">
            {STATEMENT_RULE_MATCHES.map((m) => (
              <option key={m} value={m}>{`摘要がこの文字${STATEMENT_RULE_MATCH_LABELS[m]}`}</option>
            ))}
          </select>
        </label>
        <label>
          口座
          <select value={input.accountId ?? ''} onChange={(e) => set('accountId', e.target.value || null)} aria-invalid={error?.field === 'accountId'} data-testid="stmt-rule-account">
            <option value="">すべての口座</option>
            {banks.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title}
              </option>
            ))}
          </select>
        </label>
        {fieldError('accountId')}
      </fieldset>
      <fieldset className="stmt-rule-where">
        <legend>候補に出すもの（どれか 1 つ以上）</legend>
        <label>
          科目
          <select value={input.categoryId ?? ''} onChange={(e) => set('categoryId', e.target.value || null)} aria-invalid={error?.field === 'categoryId'} data-testid="stmt-rule-category">
            <option value="">（科目は出さない）</option>
            <optgroup label={input.direction === 'in' ? '収入の科目' : '支出の科目'}>
              {categories.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.active ? a.title : `${a.title}（無効）`}
                </option>
              ))}
            </optgroup>
            {held.length > 0 && (
              <optgroup label="預り金・仮受金・仮払金（収支に入らない）">
                {held.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.active ? a.title : `${a.title}（無効）`}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        {fieldError('categoryId')}
        <label>
          相手先
          <input type="text" value={input.counterparty} maxLength={BOOKS_LIMITS.counterparty} onChange={(e) => set('counterparty', e.target.value)} aria-invalid={error?.field === 'counterparty'} data-testid="stmt-rule-counterparty" />
        </label>
        {fieldError('counterparty')}
        <label>
          部局
          <input type="text" value={input.department} maxLength={BOOKS_LIMITS.department} onChange={(e) => set('department', e.target.value)} aria-invalid={error?.field === 'department'} data-testid="stmt-rule-department" />
        </label>
        {fieldError('department')}
      </fieldset>
      {editing && (
        <label className="checkbox">
          <input type="checkbox" checked={!input.active} onChange={(e) => set('active', !e.target.checked)} data-testid="stmt-rule-inactive" />
          無効（候補に出さない。ルールは残る）
        </label>
      )}
      {error && !['name', 'note', 'text', 'accountId', 'categoryId', 'counterparty', 'department'].includes(error.field ?? '') && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="stmt-rule-save">
          {busy ? '保存中…' : editing ? '保存' : '追加'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
      {editing && (
        <div className="actions stmt-rule-remove">
          {confirmRemove ? (
            <>
              <span>このルールを削除しますか？（帳簿と明細の行は変わりません）</span>
              <button
                type="button"
                className="secondary danger"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await api('POST', `/api/books/ledger/statements/rules/${encodeURIComponent(editing.id)}/remove`, { expectedVersion: editing.version });
                    return `明細のルール「${editing.name}」を削除しました。`;
                  })
                }
                data-testid="stmt-rule-remove-confirm"
              >
                削除する
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmRemove(false)}>
                キャンセル
              </button>
            </>
          ) : (
            <button type="button" className="secondary danger" disabled={busy} onClick={() => setConfirmRemove(true)} data-testid="stmt-rule-remove">
              削除
            </button>
          )}
        </div>
      )}
    </form>
  );
}
