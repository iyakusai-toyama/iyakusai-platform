import { useId, useState } from 'react';
import { AVAILABILITY_PUSH_PATH, availabilityStateLabel, type AvailabilityMeResponse } from '../../../shared/availability';
import { dateLabel } from '../../../shared/calendar';
import { fmtDate } from '../../api';

// The iPhone's part of 設定 › スケジュールの共有 (2026-12-28, a trial): whether the periods arrive, the key (shown once,
// right after it is made), and how to build the shortcut that sends them. The member is often on that iPhone, so each
// value to paste has its own copy button. The action names are those of the Japanese ショートカット app.

/** A value to paste elsewhere, with a button that copies it; the field can be selected by hand when copying fails. */
export function CopyField({ label, value, testId, hint }: { label: string; value: string; testId: string; hint?: string }) {
  const id = useId();
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const copy = () => {
    if (!navigator.clipboard) return setCopied('failed');
    navigator.clipboard.writeText(value).then(
      () => setCopied('ok'),
      () => setCopied('failed'),
    );
  };
  return (
    <div className="avail-copy">
      <label htmlFor={id}>{label}</label>
      <div className="avail-copy-row">
        <input id={id} readOnly value={value} onFocus={(e) => e.currentTarget.select()} aria-describedby={hint ? `${id}-hint` : undefined} data-testid={testId} />
        <button type="button" className="secondary" onClick={copy} aria-label={`${label}をコピー`}>
          {copied === 'ok' ? 'コピーしました' : 'コピー'}
        </button>
      </div>
      {hint && (
        <p className="hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {copied === 'failed' && <p className="hint">コピーできませんでした。欄を選んで、手でコピーしてください。</p>}
    </div>
  );
}

/** Whether the periods arrive, in one line. */
export function PhoneState({ me }: { me: AvailabilityMeResponse }) {
  const c = me.connection!;
  const at = c.fetchedAt ? fmtDate(c.fetchedAt) : '';
  const text =
    c.state === 'ok' || c.state === 'stale'
      ? `${at} に iPhone から受け取りました（これからの予定あり ${c.iphone!.periods} 件、${dateLabel(c.iphone!.coveredTo)}まで）。${c.state === 'stale' ? `${availabilityStateLabel('stale', 'iphone')}。ショートカットの自動実行を確認してください。` : ''}`
      : c.state === 'pending'
        ? `${availabilityStateLabel('pending', 'iphone')}。下の手順でショートカットを作成し、1 回実行してください。`
        : `${availabilityStateLabel(c.state, 'iphone')}（最後は ${at}）。空き具合は表示していません。ショートカットを 1 回実行してください。`;
  return (
    <p className={`status ${c.state === 'ok' ? 'ok' : c.state === 'error' ? 'warning' : 'info'}`} data-testid="availability-state">
      {text}
    </p>
  );
}

/** The key right after it was made: it cannot be shown again. */
export function PhoneKey({ value }: { value: string }) {
  return (
    <div className="avail-key" data-testid="availability-key-block">
      <CopyField label="送信用の鍵" value={`Bearer ${value}`} testId="availability-key" hint="この画面を閉じると、もう表示できません。ほかの人に教えないでください。この鍵でできるのは、自分の予定ありを送ることだけです。" />
    </div>
  );
}

export function ShortcutSteps({ me, open }: { me: AvailabilityMeResponse; open: boolean }) {
  const days = me.horizonDays;
  return (
    <details className="avail-shortcut" open={open} data-testid="availability-shortcut-steps">
      <summary>ショートカットの作り方</summary>
      <p className="hint">iPhone の「ショートカット」アプリで、新しいショートカットに次の順でアクションを追加します。</p>
      <ol className="avail-steps">
        <li>
          <strong>カレンダーイベントを検索</strong>：フィルタを 2 つ追加します。「開始日」が「次の期間内（未来）」{days} 日と、「終日」が「いいえ」です。
        </li>
        <li>
          <strong>各項目を繰り返す</strong>：手順 1 の結果を繰り返します。
        </li>
        <li>
          繰り返しの中に<strong>テキスト</strong>：「繰り返し項目」の開始日、半角スペース、「繰り返し項目」の終了日の順に入れます。どちらも日付フォーマットを「ISO 8601」にし、「ISO 8601 の時刻を含める」をオンにします。<strong>題名は入れません。</strong>
        </li>
        <li>
          繰り返しの後に<strong>URL の内容を取得</strong>：次のように設定します。
          <CopyField label="URL" value={new URL(AVAILABILITY_PUSH_PATH, window.location.origin).toString()} testId="availability-push-url" />
          <ul className="avail-params">
            <li>方法：POST</li>
            <li>ヘッダ：キー「Authorization」、値は送信用の鍵（「Bearer 」から全部）</li>
            <li>本文を要求：JSON。「busy」（テキスト）に手順 2 の「繰り返しの結果」、「days」（数字）に {days}</li>
          </ul>
        </li>
        <li>
          <strong>結果を表示</strong>：1 回実行して「予定あり ◯ 件を受け取りました」と出れば完了です。
        </li>
        <li>毎日自動で送るには、「時刻」のオートメーションでこのショートカットを選び、「すぐに実行」にします。</li>
      </ol>
      <p className="hint">送るのは開始と終了の時刻だけです。題名などがまじった内容は、サーバーが受け取らずに断ります。終日の予定は送りません。</p>
    </details>
  );
}
