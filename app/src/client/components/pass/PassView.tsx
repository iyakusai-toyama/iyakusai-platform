import { useCallback, useEffect, useRef, useState } from 'react';
import { jstDate } from '../../../shared/calendar';
import { isPassForm, monthLabel, PASS_APPLICATION_FORM, PASS_REPORT_FORM, passHref, shiftMonth, type PassRoute, type PassUse } from '../../../shared/pass-uses';
import type { PrintFormMember } from '../../../shared/print-forms';
import { ApiFailure, toFailure } from '../../api';
import { UNDO_MS, type HeldEntry } from '../../heldForms';
import { useLoader } from '../../useLoader';
import { HeldList } from '../HeldForms';
import { LoadStatus } from '../LoadStatus';
import { MailIcon } from '../MailIcons';
import { loadMembers } from '../print/FillTable';
import { FormFill, type Typed } from '../print/FormFill';
import { HELD_FORM_PREFIX, loadForms, PrintFormRows } from '../print/PrintForms';
import { passApi } from './passApi';
import { dayText, timesText } from './passForm';
import { PassReport } from './PassReport';
import { HELD_USE_PREFIX, PassUseForm } from './PassUseForm';
import './pass.css';

/**
 * 白パス (事務, 2026-12-28, docs/pass-uses.md): the members report each use of a 特別駐車券 here, and at the end of the month
 * anyone sets the month's reports on the university's form (PassReport.tsx), adds what is missing and prints it. The
 * form that applies for the passes is filled in from the head of the screen; both forms are printed blank below.
 */

interface PassViewProps {
  route: PassRoute;
  userName: string;
  onRoute: (route: PassRoute) => void;
}

const NO_MEMBERS: PrintFormMember[] = [];

export function PassView({ route, userName, onRoute }: PassViewProps) {
  const back = () => onRoute({ month: route.month, form: null });
  return (
    <main className={route.form ? 'main print-main is-fill' : 'main pass-main'} aria-label="白パス">
      {route.form && (
        <div className="pane-title">
          <h2>白パス</h2>
        </div>
      )}
      {route.form === 'application' && <FormFill formId={PASS_APPLICATION_FORM} from="白パス" userName={userName} onBack={back} />}
      {route.form === 'report' && <PassReport key={route.month} month={route.month!} userName={userName} onBack={back} />}
      {route.form === null && <PassUses asked={route.month} onRoute={onRoute} />}
    </main>
  );
}

interface Notice {
  text: string;
  /** What 元に戻す puts back. */
  undo?: PassUse;
}

function PassUses({ asked, onRoute }: { asked: string | null; onRoute: (route: PassRoute) => void }) {
  const loader = useLoader(useCallback((signal: AbortSignal) => passApi.month(asked, signal), [asked]));
  const { data, retry: reload } = loader;
  const members = useLoader(loadMembers);
  const forms = useLoader(loadForms);
  const today = data?.today ?? jstDate(new Date());
  const month = asked ?? today.slice(0, 7);
  const uses = data?.month === month ? data.uses : null;

  const [round, setRound] = useState(0);
  const openAnew = useCallback(() => setRound((n) => n + 1), []);
  const [editRound, setEditRound] = useState(0);
  const openEditAnew = useCallback(() => setEditRound((n) => n + 1), []);
  const [editing, setEditing] = useState<string | null>(null);
  const edited = uses?.find((use) => use.id === editing);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  /** The list with a report just saved: its month is the one shown. */
  const show = (use: PassUse) => {
    const saved = use.date.slice(0, 7);
    if (saved === month) reload();
    else onRoute({ month: saved, form: null });
  };
  const closeEdit = (id: string) => {
    setEditing(null);
    // The form goes: the focus goes back to the button that opened it, once the line is drawn again.
    window.requestAnimationFrame(() => document.getElementById(`pass-edit-${id}`)?.focus());
  };

  const remove = async (use: PassUse) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      const { use: gone } = await passApi.remove(use.id, use.version);
      setNotice({ text: `${dayText(use.date)}・${use.name}の使用報告を削除しました。`, undo: gone });
      heading.current?.focus();
      reload();
    } catch (err) {
      setFailed({ id: use.id, message: toFailure(err).message });
      if (err instanceof ApiFailure && (err.status === 409 || err.status === 404)) reload();
    }
    setBusy(false);
  };
  const putBack = async (gone: PassUse) => {
    if (busy) return;
    setBusy(true);
    try {
      const { use } = await passApi.restore(gone.id, gone.version);
      setNotice({ text: `${dayText(use.date)}・${use.name}の使用報告を元に戻しました。` });
      show(use);
    } catch (err) {
      setNotice({ text: `元に戻せませんでした。${toFailure(err).message}`, undo: gone });
    }
    setBusy(false);
  };

  const resumeReport = (entry: HeldEntry) => {
    const first = (entry.values as Typed).values.rows.find((row) => row.date !== '');
    onRoute({ month: first?.date.slice(0, 7) ?? month, form: 'report' });
  };
  const resumeEdit = (entry: HeldEntry) => {
    const use = entry.context as PassUse;
    setEditing(use.id);
    if (use.date.slice(0, 7) !== month) onRoute({ month: use.date.slice(0, 7), form: null });
  };

  const form = (id: string) => forms.data?.forms.find((f) => f.id === id);
  const sheets = uses?.reduce((sum, use) => sum + use.count, 0) ?? 0;
  const blank = forms.data?.forms.filter((f) => isPassForm(f.id)) ?? [];
  return (
    <>
      <div className="pane-title pass-head">
        <h2>白パス</h2>
        {form(PASS_APPLICATION_FORM)?.fill && (
          <a className="button secondary" href={passHref({ month: null, form: 'application' })} data-testid="pass-application-open">
            申請用紙に入力
          </a>
        )}
      </div>
      <HeldList prefix={HELD_FORM_PREFIX} of={(id) => id === PASS_APPLICATION_FORM} onResume={() => onRoute({ month: null, form: 'application' })} />
      <div className="pass-columns">
        <section className="panel pass-new" aria-labelledby="pass-new-title">
          <h3 id="pass-new-title">使用を報告</h3>
          <p className="hint">白パスを使用したら、1 回ごとに報告してください。月末にこの報告から使用報告書を作成します。</p>
          {!data && <LoadStatus loader={loader} what="入力欄" />}
          {members.error && (
            <p className="status warning held-line" role="status">
              <span>委員の一覧を読み込めませんでした。ほかの委員の分は、直接入力できます。</span>
              <button type="button" className="secondary" onClick={members.retry}>
                再試行
              </button>
            </p>
          )}
          {data && <PassUseForm key={round} me={data.me} members={members.data?.members ?? NO_MEMBERS} purposes={data.purposes} today={today} onSaved={show} onReload={reload} onReset={openAnew} />}
        </section>
        <section className="pass-list" aria-labelledby="pass-list-title" data-testid="pass-list">
          <div className="pass-list-head">
            <h3 id="pass-list-title" ref={heading} tabIndex={-1}>
              {monthLabel(month)}の使用報告
            </h3>
            <div className="pass-months" role="group" aria-label="表示する月">
              <button type="button" className="secondary" onClick={() => onRoute({ month: shiftMonth(month, -1), form: null })} data-testid="pass-month-before">
                ‹ 前の月
              </button>
              <button type="button" className="secondary" disabled={month >= today.slice(0, 7)} onClick={() => onRoute({ month: shiftMonth(month, 1), form: null })} data-testid="pass-month-after">
                次の月 ›
              </button>
            </div>
          </div>
          <HeldList prefix={HELD_FORM_PREFIX} of={(id) => id === PASS_REPORT_FORM} onResume={resumeReport} />
          {!edited && <HeldList prefix={`${HELD_USE_PREFIX}pu_`} onResume={resumeEdit} />}
          <div className="pass-list-tools">
            <p data-testid="pass-total">{uses && uses.length > 0 && `${uses.length} 件・合計 ${sheets} 枚`}</p>
            {forms.data && !form(PASS_REPORT_FORM)?.fill?.lines ? (
              <p className="hint" data-testid="pass-report-none">
                使用報告書の用紙がサーバーに無いため、ここからは作成できません。
              </p>
            ) : (
              <a className="button secondary" href={passHref({ month, form: 'report' })} data-testid="pass-report-open">
                使用報告書を作成
              </a>
            )}
          </div>
          {data && <LoadStatus loader={loader} what="使用報告" />}
          {uses?.length === 0 && <p className="empty">{monthLabel(month)}の使用報告はまだありません。</p>}
          {uses && uses.length > 0 && (
            <ul className="rows-list pass-rows" aria-label={`${monthLabel(month)}の使用報告（新しい順）`}>
              {[...uses].reverse().map((use) =>
                use === edited ? (
                  <li key={use.id} className="pass-row is-editing">
                    <PassUseForm
                      key={editRound}
                      use={use}
                      me={data!.me}
                      members={members.data?.members ?? NO_MEMBERS}
                      purposes={data!.purposes}
                      today={today}
                      onReset={openEditAnew}
                      onCancel={() => closeEdit(use.id)}
                      onReload={() => {
                        setEditing(null);
                        reload();
                      }}
                      onSaved={(now) => {
                        closeEdit(use.id);
                        setNotice({ text: `${dayText(now.date)}・${now.name}の使用報告を保存しました。` });
                        show(now);
                      }}
                    />
                  </li>
                ) : (
                  <UseRow
                    key={use.id}
                    use={use}
                    failed={failed?.id === use.id ? failed.message : null}
                    onEdit={() => {
                      setFailed(null);
                      setEditing(use.id);
                    }}
                    onRemove={() => void remove(use)}
                  />
                ),
              )}
            </ul>
          )}
        </section>
        {blank.length > 0 && (
          <section className="pass-blank" aria-labelledby="pass-blank-title" data-testid="pass-blank">
            <h3 id="pass-blank-title">白紙の用紙</h3>
            <PrintFormRows forms={blank} />
          </section>
        )}
      </div>
      {notice && (
        <div className="dock-notice" role="status" data-testid="pass-notice">
          <span>{notice.text}</span>
          {notice.undo && (
            <button type="button" className="dock-notice-action" aria-disabled={busy} onClick={() => void putBack(notice.undo!)}>
              元に戻す
            </button>
          )}
          <button type="button" className="dock-notice-close" aria-label="この知らせを閉じる" onClick={() => setNotice(null)}>
            <MailIcon name="close" size={18} />
          </button>
        </div>
      )}
    </>
  );
}

function UseRow({ use, failed, onEdit, onRemove }: { use: PassUse; failed: string | null; onEdit: () => void; onRemove: () => void }) {
  const which = `${dayText(use.date)} ${use.name}`;
  // Who wrote it, when it is not the user themselves, and who changed it last.
  const by = [use.reportedBy !== use.name && `報告：${use.reportedBy}`, use.edited && `編集：${use.edited.by}`].filter(Boolean).join('・');
  return (
    <li className="pass-row" data-testid="pass-use">
      <p className="pass-row-when">
        <strong>{dayText(use.date)}</strong> <span>{timesText(use)}</span>
      </p>
      <p className="pass-row-who">
        <strong>{use.name}</strong> {[use.number, use.group].filter(Boolean).join('・')}
      </p>
      <p className="pass-row-what">
        {use.purpose}・{use.count} 枚{by && <span className="hint">（{by}）</span>}
      </p>
      <div className="pass-row-actions">
        <button type="button" className="secondary small" id={`pass-edit-${use.id}`} aria-label={`${which}の使用報告を編集`} onClick={onEdit}>
          編集
        </button>
        <button type="button" className="secondary small" aria-label={`${which}の使用報告を削除`} onClick={onRemove}>
          削除
        </button>
      </div>
      {failed && (
        <p className="status error" role="alert">
          {failed}
        </p>
      )}
    </li>
  );
}
