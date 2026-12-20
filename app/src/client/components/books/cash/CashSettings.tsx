import { useState, type FormEvent } from 'react';
import { yen } from '../../../../shared/books';
import { CASH_CLOSE_RULES, type CashCloseRule, type CashScreen, type CashSettings as Settings } from '../../../../shared/books-cash';
import { api } from '../../../api';
import { failureOf, parseYen, type Failure } from '../common';

// 設定 of the 現金 section (会計の確定): the line from which a movement needs the second person's check (要件 §4 B: 10
// 万円以上; a setting, not in the code), and which money accounts are cash (the safe, the change…). Kept with a version
// (409 for an older screen). A movement keeps the line of the day it was put in.

// K3 (2026-12-20): what 月の締め does when a cash account has no count since the month began (stop it, as before, or
// leave it to 手で確認).

const CLOSE_RULE_WORDS: Record<CashCloseRule, [string, string]> = {
  stop: ['締めを止める', 'その月の初日より後に数えた記録が無いと、締められません（今までどおり）。'],
  manual: ['止めずに「手で確認」にする', '締めは止めず、締めの記録に「手で確認の項目：現金の実査」と残します。金庫を数えない月がある委員会向けです。'],
};

export function CashSettings({ screen, onSaved }: { screen: CashScreen; onSaved: () => void }) {
  const chosen = screen.settings.accountIds ?? screen.cashAccounts.map((a) => a.accountId);
  const [checkYen, setCheckYen] = useState(String(screen.settings.checkYen));
  const [ids, setIds] = useState<string[]>(chosen);
  const [closeRule, setCloseRule] = useState<CashCloseRule>(screen.settings.closeRule);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [saved, setSaved] = useState<Settings | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const line = parseYen(checkYen);
    if (line === null) {
      setError({ message: '確認が要る金額を数字で入力してください（例：100000）。', field: 'checkYen', conflict: false, status: 0, details: null });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ settings: Settings }>('PUT', '/api/books/ledger/cash/settings', { expectedVersion: screen.settings.version, settings: { checkYen: line, accountIds: ids, closeRule } });
      setSaved(res.settings);
      onSaved();
    } catch (err) {
      setError(failureOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="pay-form cash-form" onSubmit={(e) => void submit(e)} noValidate aria-labelledby="cash-settings-head" data-testid="cash-settings">
      <h3 id="cash-settings-head">現金の設定</h3>
      <label>
        2 人目の確認が要る金額（円以上）
        <input type="text" inputMode="numeric" autoComplete="off" value={checkYen} onChange={(e) => setCheckYen(e.target.value)} aria-invalid={error?.field === 'checkYen'} data-testid="cash-settings-check" />
        <span className="hint">この金額以上の出し入れは、立ち会った人がアプリで確認するまで「確認待ち」になります。変えても、すでに登録した出し入れはそのときの金額のままです。</span>
      </label>
      {error?.field === 'checkYen' && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
      <fieldset className="cash-accounts">
        <legend>現金の口座</legend>
        <p className="hint">金庫・釣り銭など、現金として出し入れを登録する口座。選ばないあいだは、科目名に「現金」が入る口座です。</p>
        {screen.moneyAccounts.map((a) => (
          <label key={a.accountId} className="checkbox">
            <input type="checkbox" checked={ids.includes(a.accountId)} onChange={(e) => setIds((now) => (e.target.checked ? [...now, a.accountId] : now.filter((x) => x !== a.accountId)))} data-testid={`cash-settings-account-${a.accountId}`} />
            <span>{a.title}</span>
          </label>
        ))}
      </fieldset>
      {error?.field === 'accountIds' && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
      <fieldset className="cash-accounts" data-testid="cash-settings-close-rule">
        <legend>月次締めで、その月に金庫を数えた記録が無いとき</legend>
        {CASH_CLOSE_RULES.map((r) => (
          <label key={r} className="checkbox">
            <input type="radio" name="cash-close-rule" value={r} checked={closeRule === r} onChange={() => setCloseRule(r)} data-testid={`cash-settings-close-${r}`} />
            <span>
              {CLOSE_RULE_WORDS[r][0]}
              <span className="hint cash-close-rule-note">{CLOSE_RULE_WORDS[r][1]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {error?.field === 'closeRule' && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
      {error && error.field !== 'checkYen' && error.field !== 'accountIds' && error.field !== 'closeRule' && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      {saved && (
        <p className="status ok" role="status">
          {`保存しました（${yen(saved.checkYen)}以上は確認が要ります）。`}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="cash-settings-save">
          {busy ? '保存中…' : '保存する'}
        </button>
      </div>
    </form>
  );
}
