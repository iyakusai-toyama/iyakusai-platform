import { useCallback, useMemo, useState, type FormEvent } from 'react';
import { BOOKS_LIMITS, PREAPPROVAL_ABOVE_YEN, yen, type AccountView, type ClaimView } from '../../../../shared/books';
import type { ClaimantChoice } from '../../../../shared/books-claims';
import type { FileboxItemView } from '../../../../shared/books-filebox';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf, newClientToken, parseYen, todayInJapan } from '../common';
import { FileboxPick } from '../filebox/FileboxPick';
import { bundleFields, numbersOf } from '../filebox/parts';
import { sendReceipts } from '../receiptFiles';
import { claimDepartmentOptions, defaultDepartment } from './claimDepartment';
import { ClaimReceiptPicker } from './ClaimReceiptPicker';
import { YenInput } from '../YenInput';
import { yenProblem } from '../yenText';
import './claim-form.css';

// 代わりに登録 (2026-12-19): 会計の確定 records a claim for the member who spent, from a receipt handed over without a
// claim. Opened from 証憑 (the file shown on the left goes on the claim) or from 立替精算 (a file of 証憑 chosen, or
// photos taken there). The member is chosen first; the fields are read off the receipt; approval is left to another
// member with 会計の確定 (the chair's decision (a)), and the form says so before it is sent.
// まとめて (2026-12-19): several files chosen in 証憑 go on one claim (a shopping run's receipts), the fields their sum.
// 部局 (2026-12-20, 記帳テスト K8): the committee's departments, as in the claim form; the member's own first chosen.
// その場で返金した may come chosen (2026-12-20, B-4: opened from 現金（金庫）, where such a receipt was put in first).
// One's own may be chosen too (2026-12-31: a receipt of one's own put in 証憑 had to be filed again on another screen):
// it is an ordinary claim of one's own, approved and paid back by another member, so not その場で返金した.

type Load = { claimants: ClaimantChoice[]; accounts: AccountView[] };

export function ClaimOnBehalfForm({
  files,
  withFilebox,
  initialSpot = false,
  onSaved,
  onCancel,
}: {
  /** その場で返金した chosen at first (opened from 現金（金庫）). */
  initialSpot?: boolean;
  /** The files of 証憑 this claim is recorded from (opened from 証憑, one or several): they go on the claim, and fill the fields. */
  files: FileboxItemView[];
  /** 証憑 is switched on: a file not dealt with may be chosen here (opened from 立替精算). */
  withFilebox: boolean;
  onSaved: (claim: ClaimView, problem: string | null) => void;
  onCancel?: () => void;
}) {
  const load = useCallback(
    async (signal: AbortSignal): Promise<Load> => {
      const [people, settings] = await Promise.all([
        api<{ claimants: ClaimantChoice[] }>('GET', '/api/books/claims/claimants', undefined, signal),
        api<{ accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal),
      ]);
      return { claimants: people.claimants, accounts: settings.accounts };
    },
    [],
  );
  const loaded = useLoader(load);
  if (!loaded.data) return <LoadStatus loader={loaded} what="委員と科目" />;
  return <Form data={loaded.data} files={files} withFilebox={withFilebox} initialSpot={initialSpot} onSaved={onSaved} onCancel={onCancel} />;
}

const fromFiles = (files: FileboxItemView[]) => {
  if (files.length === 0) return { spentOn: null, amount: null, payee: null, purpose: null };
  const b = bundleFields(files);
  return { spentOn: b.date, amount: b.amountYen !== null ? String(b.amountYen) : null, payee: b.partner || null, purpose: b.memo };
};

function Form({
  data,
  files,
  withFilebox,
  initialSpot,
  onSaved,
  onCancel,
}: {
  data: Load;
  files: FileboxItemView[];
  withFilebox: boolean;
  initialSpot: boolean;
  onSaved: (claim: ClaimView, problem: string | null) => void;
  onCancel?: () => void;
}) {
  const first = fromFiles(files);
  const missing = files.length > 1 ? bundleFields(files).missing : 0;
  const [claimantId, setClaimantId] = useState('');
  const [spentOn, setSpentOn] = useState(first.spentOn ?? todayInJapan());
  const [amount, setAmount] = useState(first.amount ?? '');
  const [payee, setPayee] = useState(first.payee ?? '');
  const [purpose, setPurpose] = useState(first.purpose ?? '');
  const [department, setDepartment] = useState('');
  const [accountId, setAccountId] = useState('');
  const [preapproval, setPreapproval] = useState('');
  // その場で返金した (2026-12-19): the cash went back with the receipt; recorded, approved and paid back at once.
  const moneyChoices = useMemo(() => data.accounts.filter((a) => a.active && a.money), [data.accounts]);
  const [spot, setSpot] = useState(initialSpot);
  const [paidOn, setPaidOn] = useState(todayInJapan());
  const [moneyId, setMoneyId] = useState(() => moneyChoices.find((a) => a.name === '現金')?.id ?? moneyChoices[0]?.id ?? '');
  const [picked, setPicked] = useState<FileboxItemView | null>(null);
  const [filled, setFilled] = useState<string[]>([]);
  const [photos, setPhotos] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const [token] = useState(newClientToken);
  const claimant = data.claimants.find((c) => c.id === claimantId) ?? null;
  const own = claimant?.self === true;
  const onSpot = spot && !own;
  const amountYen = parseYen(amount);
  const needsPreapproval = amountYen !== null && amountYen > PREAPPROVAL_ABOVE_YEN;
  const choices = useMemo(() => data.accounts.filter((a) => a.active && a.kind === 'expense').sort((a, b) => a.title.localeCompare(b.title, 'ja')), [data.accounts]);
  const accountNote = accountId ? (data.accounts.find((a) => a.id === accountId)?.note ?? '') : '';
  // The files that go on the claim: those opened in 証憑, or the one chosen here.
  const attached = files.length > 0 ? files : picked ? [picked] : [];

  const pick = (item: FileboxItemView | null) => {
    setPicked(item);
    if (!item) {
      setFilled([]);
      return;
    }
    // Only the fields not typed yet are filled from the file.
    const f = fromFiles([item]);
    const done: string[] = [];
    if (f.amount && !amount) {
      setAmount(f.amount);
      done.push('金額');
    }
    if (f.spentOn) {
      setSpentOn(f.spentOn);
      done.push('日付');
    }
    if (f.payee && !payee) {
      setPayee(f.payee);
      done.push('払った先');
    }
    if (f.purpose && !purpose) {
      setPurpose(f.purpose);
      done.push('何を');
    }
    setFilled(done);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!claimant) {
      setError({ message: '立て替えた人を選んでください。', field: 'claimantId' });
      return;
    }
    if (amountYen === null) {
      setError({ message: yenProblem(amount, '1980'), field: 'amountYen' });
      return;
    }
    if (onSpot && !accountId) {
      setError({ message: 'その場で返金した立替は、科目を選んでください（承認と返金を一度にするため）。', field: 'accountId' });
      return;
    }
    setBusy(true);
    setError(null);
    const claim = { spentOn, amountYen, payee, purpose, department, accountId: accountId || null, preapproval: needsPreapproval ? preapproval : '' };
    let saved: ClaimView;
    try {
      saved = (
        await api<{ claim: ClaimView }>('POST', '/api/books/claims/on-behalf', {
          clientToken: token,
          claimantId: claimant.id,
          claim,
          ...(attached.length > 0 ? { fileboxItems: attached.map((f) => ({ id: f.id, expectedVersion: f.version })) } : {}),
          ...(onSpot ? { paidOnTheSpot: { paidOn, moneyAccountId: moneyId, accountId } } : {}),
        })
      ).claim;
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.conflict ? `${f.message}（入力した内容は残っています）` : f.message, field: f.field });
      setBusy(false);
      return;
    }
    const upload = await sendReceipts(`/api/books/claims/${encodeURIComponent(saved.id)}/receipts`, photos);
    setBusy(false);
    onSaved(saved, upload.error);
  };

  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;

  return (
    <form className="pay-form" onSubmit={(e) => void submit(e)} noValidate data-testid="claim-onbehalf-form">
      <h2>立替を代わりに登録する</h2>
      <p className="status info" data-testid="claim-onbehalf-rule">
        手渡しで受け取ったレシートなど、本人が申請していない立替を、立て替えた委員の申請として登録します。登録すると「確認待ち」に入ります。<strong>承認は、登録した人とは別の「会計の確定」の人がします。</strong>本人の「自分の申請」にも、代わりに登録したことと一緒に出ます。
      </p>
      <label>
        立て替えた人
        <select
          value={claimantId}
          onChange={(e) => {
            setClaimantId(e.target.value);
            const next = data.claimants.find((c) => c.id === e.target.value);
            setDepartment(next ? defaultDepartment(next.departments) : '');
          }}
          required
          aria-invalid={error?.field === 'claimantId'}
          data-testid="claim-onbehalf-claimant"
        >
          <option value="">選んでください</option>
          {data.claimants.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
              {c.self ? '（自分）' : ''}
              {c.departments.length > 0 ? `（${c.departments.join('・')}）` : ''}
            </option>
          ))}
        </select>
        {own && (
          <span className="hint" data-testid="claim-onbehalf-own">
            ご自身の立替は、ご自身の申請として登録します。承認と返金は、ほかの「会計の確定」の人がします。
          </span>
        )}
      </label>
      {fieldError('claimantId')}
      {files.length > 0 ? (
        <>
          <p className="hint" data-testid="claim-onbehalf-file">
            {files.length === 1 ? `証憑 No.${files[0]!.no} をこの立替の領収書として付けます。` : `証憑 ${numbersOf(files)}（${files.length} 件）を、まとめてこの立替の領収書として付けます。金額は合計です。`}
          </p>
          {missing > 0 && (
            <p className="status warning" data-testid="claim-onbehalf-missing">
              金額が入っていない証憑が {missing} 件あります（合計に入っていません）。金額を確かめて直してください。
            </p>
          )}
        </>
      ) : (
        <>
          {withFilebox && <FileboxPick picked={picked} onPick={pick} filled={filled} />}
          <ClaimReceiptPicker files={photos} onFiles={setPhotos} max={Math.max(0, BOOKS_LIMITS.receipts - (picked ? 1 : 0))} hint={withFilebox ? '証憑に入っていないレシートは、ここで撮るか選んでください。' : undefined} />
        </>
      )}
      <label>
        金額（円）
        <YenInput value={amount} onValue={setAmount} required aria-invalid={error?.field === 'amountYen'} data-testid="claim-onbehalf-amount" />
      </label>
      {fieldError('amountYen')}
      <label>
        払った日
        <input type="date" value={spentOn} onChange={(e) => setSpentOn(e.target.value)} required aria-invalid={error?.field === 'spentOn'} />
      </label>
      {fieldError('spentOn')}
      <label>
        払った先（店・サービス）
        <input type="text" value={payee} onChange={(e) => setPayee(e.target.value)} aria-invalid={error?.field === 'payee'} data-testid="claim-onbehalf-payee" />
      </label>
      {fieldError('payee')}
      <label>
        何を、何のために
        <input type="text" value={purpose} onChange={(e) => setPurpose(e.target.value)} required aria-invalid={error?.field === 'purpose'} data-testid="claim-onbehalf-purpose" />
      </label>
      {fieldError('purpose')}
      <label>
        部局
        <select value={department} onChange={(e) => setDepartment(e.target.value)} data-testid="claim-onbehalf-department">
          <option value="">（選ばない）</option>
          {claimDepartmentOptions(null).map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
        <span className="hint">何のために使ったお金か（ほかの部局のための買い物なら、その部局）。</span>
      </label>
      <label>
        {onSpot ? '科目' : '科目（分かれば）'}
        <select value={accountId} onChange={(e) => setAccountId(e.target.value)} aria-invalid={error?.field === 'accountId'} aria-describedby={accountNote ? 'claim-onbehalf-account-note' : undefined} data-testid="claim-onbehalf-account">
          <option value="">{onSpot ? '選んでください' : '決めない（承認する人が決めます）'}</option>
          {choices.map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
            </option>
          ))}
        </select>
      </label>
      {accountNote && (
        <p className="hint" id="claim-onbehalf-account-note">
          {accountNote}
        </p>
      )}
      {fieldError('accountId')}
      <fieldset className="claim-refund claim-spot" data-testid="claim-onbehalf-spot">
        <legend>返金</legend>
        <label className="claim-spot-toggle">
          <input type="checkbox" checked={onSpot} disabled={own} onChange={(e) => setSpot(e.target.checked)} data-testid="claim-onbehalf-spot-check" />
          レシートを受け取ったその場で返金した
        </label>
        {onSpot ? (
          <>
            <label>
              返した日
              <input type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} aria-invalid={error?.field === 'paidOn'} />
            </label>
            {fieldError('paidOn')}
            <label>
              返したお金の口座
              <select value={moneyId} onChange={(e) => setMoneyId(e.target.value)} aria-invalid={error?.field === 'moneyAccountId'} data-testid="claim-onbehalf-money">
                {moneyChoices.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title}
                  </option>
                ))}
              </select>
            </label>
            {fieldError('moneyAccountId')}
            <p className="status warning" data-testid="claim-onbehalf-spot-note">
              返金済みとして登録します。承認は、あとでほかの「会計の確定」の人が［承認する］で行います。承認されるまで、月次締めの「確認待ちの立替」に残りとして出ます。
            </p>
          </>
        ) : (
          <p className="hint">{own ? 'ご自身への返金は、ほかの人がするので選べません。' : '返金がまだなら、このまま登録します（返金待ちを経て、ほかの申請とまとめて返金します）。'}</p>
        )}
      </fieldset>
      {needsPreapproval && (
        <label>
          事前の承認（{yen(PREAPPROVAL_ABOVE_YEN)}を超える買い物）
          <input type="text" value={preapproval} onChange={(e) => setPreapproval(e.target.value)} />
          <span className="hint">誰がいつ認めたか（例: 部長 10/1、役員会 10/3）。無ければ空のままで構いません。</span>
        </label>
      )}
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="claim-onbehalf-submit">
          {busy ? '登録中…' : onSpot ? '登録して返金済みにする' : '立替として登録'}
        </button>
        {onCancel && (
          <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
            キャンセル
          </button>
        )}
      </div>
    </form>
  );
}
