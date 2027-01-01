import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { SessionResponse, SessionUser } from '../../shared/api';
import type { TaskContextResponse } from '../../shared/tasks';
import { TASK_ROLE_LABELS } from '../../shared/tasks';
import { api, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { AccessManagersPanel } from './AccessManagersPanel';
import { AdminPanel } from './AdminPanel';
import { AssignmentsPanel } from './AssignmentsPanel';
import { DepartmentRolesPanel } from './DepartmentRolesPanel';
import { DiscordAccountPanel } from './DiscordAccountPanel';
import { FeaturesPanel } from './FeaturesPanel';
import { LoadStatus } from './LoadStatus';
import { LoginActivityPanel } from './LoginActivityPanel';
import { LoginEmailPanel } from './LoginEmailPanel';
import { LiveViewPanel } from '../live-view/LiveViewPanel';
import { MailAccessPanel } from './MailAccessPanel';
import { McpConnectionsPanel } from './McpConnectionsPanel';
import { MemberNamesPanel } from './MemberNamesPanel';
import { MfaAdminPanel } from './MfaAdminPanel';
import { MfaPanel } from './MfaPanel';
import { OidcClientsPanel } from './OidcClientsPanel';
import { SiteRolesPanel } from './SiteRolesPanel';
import { RegistrationSettingsPanel } from './RegistrationSettingsPanel';
import { RentalAccessPanel } from './RentalAccessPanel';
import { RolloverPanel } from './rollover/RolloverPanel';
import { SignaturePanel } from './SignaturePanel';
import { AvailabilityPanel } from './availability/AvailabilityPanel';
import { CardSettingsPanel } from './CardSettingsPanel';
import { GasSettingsPanel } from './connect/GasSettingsPanel';
import { AccountingAccessPanel } from './payments/AccountingAccessPanel';
import { BankPanel } from './bank/BankPanel';
import { Facts } from './books/common';
import { DayOfSettingsPanel } from './dayof/DayOfSettingsPanel';
import { SystemStatusPanel } from './SystemStatusPanel';
import { WatchPanel } from './WatchPanel';
import { FeatureSettingsPanel } from './FeatureSettingsPanel';
import { AppUpdatePanel } from './AppUpdatePanel';
import { ClaudeTokenPanel } from './ClaudeTokenPanel';
import { PushPanel } from './PushPanel';
import { ThemeChoices } from './ThemeChoices';
import './payments/payments.css';
import { HelpText, useHelp } from './Help';
import { partHelp } from './settingsHelp';
import { parseSettingsSection, type SettingsSection } from './settingsSections';

export { parseSettingsSection, SETTINGS_SECTIONS, type SettingsSection } from './settingsSections';

type Group = 'self' | 'grants' | 'ops';
const GROUPS: { key: Group; label: string }[] = [
  { key: 'self', label: '自分の設定' },
  { key: 'grants', label: '権限' },
  { key: 'ops', label: '委員会の運営' },
];

interface Part {
  key: SettingsSection;
  group: Group;
  label: string;
  body: ReactNode;
  /** Listed only once its panel has said it can be used (the bank: most members are not allowed to see it). */
  listedWhenKnown?: boolean;
}

const NARROW = '(max-width: 900px)';
function useNarrow(): boolean {
  const query = () => (typeof window.matchMedia === 'function' ? window.matchMedia(NARROW) : null);
  const [narrow, setNarrow] = useState(() => query()?.matches ?? false);
  useEffect(() => {
    const list = query();
    if (!list) return;
    const changed = () => setNarrow(list.matches);
    list.addEventListener('change', changed);
    return () => list.removeEventListener('change', changed);
  }, []);
  return narrow;
}

interface MockPerson {
  principalId: string;
  label: string;
  email: string;
  provenance: string;
  membership: string;
  active: boolean;
  dm: string;
}

const PROVENANCE: Record<string, string> = { direct: '直接', nested: '入れ子', organization: '全組織' };

/** Settings: the viewer's own account, card and colours, then (access administrators) the grants and the committee's settings. */
export function SettingsView({
  session,
  user,
  tasks,
  committeeMail = false,
  demoMail = false,
  committeeLine = false,
  section = null,
  onSection = () => undefined,
  onChanged,
}: {
  session: SessionResponse;
  user: SessionUser;
  tasks: TaskContextResponse | null;
  /** The committee mailbox is configured: its edit grants replace the synthetic access screen. */
  committeeMail?: boolean;
  /** The demo's sending (2026-12-16, SessionUser.demoMail): the signature, and a line on the grants it cannot change. */
  demoMail?: boolean;
  /**
   * The committee's official LINE account is open here (2026-10-28): its grants below the mailbox's. Only a hint since
   * 2026-11-30: with it the part is listed at once; without it (the accounts are not loaded while the mail asks for the
   * password again) the part is listed once its panel finds the grants on the server.
   */
  committeeLine?: boolean;
  /** The part opened (`#/settings/<section>`); none shows the first part on a PC and the list on a phone. */
  section?: SettingsSection | null;
  onSection?: (section: SettingsSection | null) => void;
  onChanged: () => void;
}) {
  const account = 'authMode' in session && session.authMode === 'account' ? session : null;
  const discord = 'authMode' in session && session.authMode === 'discord' ? session : null;
  const admin = user.canManageAccess;
  const narrow = useNarrow();

  // Every part stays mounted (hidden when not shown), so a choice not saved yet survives a look at another part, and
  // a part whose server has no such feature (its panel answers 404 or 403) says so and leaves the list.
  const [usable, setUsable] = useState<Partial<Record<SettingsSection, boolean>>>({});
  // One callback per part for the whole life of the screen (the panels report from an effect that depends on it).
  const [report] = useState(() => {
    const reporters: Partial<Record<SettingsSection, (ok: boolean) => void>> = {};
    return (key: SettingsSection) => (reporters[key] ??= (ok: boolean) => setUsable((u) => (u[key] === ok ? u : { ...u, [key]: ok })));
  });

  const parts: Part[] = [
    { key: 'account', group: 'self', label: 'アカウント', body: <AccountSection session={session} user={user} tasks={tasks} onChanged={onChanged} /> },
    // 2段階認証 (2026-12-12): committee members with the Discord login; temporary staff and a server from before are answered 403/404 and it leaves the list.
    ...(discord ? [{ key: 'mfa', group: 'self', label: '2段階認証', body: <MfaPanel onChanged={onChanged} onAvailable={report('mfa')} />, listedWhenKnown: true } as Part] : []),
    // AI の接続 (MCP, 2026-12-18): listed once the server says it is on (mcp.json); the Discord login only.
    ...(discord ? [{ key: 'mcp', group: 'self', label: 'AI の接続', body: <McpConnectionsPanel onAvailable={report('mcp')} />, listedWhenKnown: true } as Part] : []),
    // The card login messages and the card writer say 「設定 → 委員カード」: the same name here.
    ...(discord ? [{ key: 'card', group: 'self', label: '委員カード', body: <CardSettingsPanel admin={admin} onChanged={onChanged} /> } as Part] : []),
    { key: 'theme', group: 'self', label: '画面の色', body: <ThemeSection /> },
    // Push notifications (2026-12-04): listed once the server says they are on for this person (push.json).
    ...(discord ? [{ key: 'notifications', group: 'self', label: '通知', body: <PushPanel onAvailable={report('notifications')} />, listedWhenKnown: true } as Part] : []),
    // The mail and official LINE signature (2026-11-10): with the committee mailbox only (the panel answers 404 otherwise).
    // The demo's sending (2026-12-16) has its own signatures (the demo's mail folder).
    ...(committeeMail || demoMail ? [{ key: 'signature', group: 'self', label: '署名', body: <SignaturePanel onAvailable={report('signature')} /> } as Part] : []),
    // Free/busy (2026-11-20): listed once the server says the feature is on (availability.json), so it never flashes.
    { key: 'availability', group: 'self', label: 'スケジュールの共有', body: <AvailabilityPanel onAvailable={report('availability')} />, listedWhenKnown: true },
    // 外部との連携 (2027-01-01): those who may send from a mailbox or the official LINE, on a server with connect.json (others are answered 403 or 404, or with nothing to connect).
    ...(committeeMail || demoMail ? [{ key: 'connect', group: 'self', label: '外部との連携', body: <GasSettingsPanel onAvailable={report('connect')} />, listedWhenKnown: true } as Part] : []),
    ...(admin
      ? ([
          ...(discord ? [{ key: 'managers', group: 'grants', label: '権限設定者', body: <AccessManagersPanel onChanged={onChanged} onAvailable={report('managers')} /> } as Part] : []),
          {
            key: 'mail',
            group: 'grants',
            label: committeeMail ? 'メールの権限' : '受信箱の権限',
            body: committeeMail ? (
              <MailAccessPanel />
            ) : (
              <>
                {demoMail && (
                  <p className="hint" data-testid="demo-mail-grants">
                    デモのメールの送信と校閲（承認）の権限は、最初から入っている分だけです。この画面からは変えられません。
                  </p>
                )}
                <AdminPanel user={user} onChanged={onChanged} demoControls={session.demoAuthentication === true} />
              </>
            ),
          },
          ...(committeeMail
            ? [{ key: 'line', group: 'grants', label: '公式LINE の権限', body: <MailAccessPanel variant="line" onAvailable={report('line')} />, listedWhenKnown: !committeeLine } as Part]
            : []),
          { key: 'accounting', group: 'grants', label: '会計の権限', body: <AccountingAccessPanel onAvailable={report('accounting')} /> },
          { key: 'rental', group: 'grants', label: '物品の権限', body: <RentalAccessPanel onChanged={onChanged} onAvailable={report('rental')} /> },
          // Webサイトの役割 (2026-12-12; named so since 2026-12-16): access administrators with the Discord login; a server from before answers 404.
          // The demo's full data answers it with synthetic roles (2026-12-16); the basic demo answers 404 and it is never listed.
          ...(discord || session.demoAuthentication === true
            ? [{ key: 'siteroles', group: 'grants', label: 'Webサイト', body: <SiteRolesPanel onAvailable={report('siteroles')} />, listedWhenKnown: true } as Part]
            : []),
          // Stopping a feature for a while (2026-11-09: rental); first of the committee's settings.
          { key: 'features', group: 'ops', label: '機能の有効・無効', body: <FeaturesPanel onChanged={onChanged} onAvailable={report('features')} /> },
          // 機能の設定 (2026-12-11): with the committee mailbox only; a server from before answers 404 and it leaves the list.
          // The demo has its own (2026-12-16, its full data only; the basic demo answers 404 and the part is never listed).
          ...(committeeMail || session.demoAuthentication === true
            ? [{ key: 'featureconfig', group: 'ops', label: '機能の設定', body: <FeatureSettingsPanel onAvailable={report('featureconfig')} demo={!committeeMail} />, listedWhenKnown: true } as Part]
            : []),
          // 部署の割り振り (2026-12-04): a server from before answers 404 and the part leaves the list.
          { key: 'assignments', group: 'ops', label: '部署の割り振り', body: <AssignmentsPanel onAvailable={report('assignments')} rolesListed={usable.roles === true} />, listedWhenKnown: true },
          // ロールと部署 (2026-12-07): masters only, with the Discord login; others are answered 404 and never see it.
          ...(discord ? [{ key: 'roles', group: 'ops', label: 'ロールと部署', body: <DepartmentRolesPanel onAvailable={report('roles')} />, listedWhenKnown: true } as Part] : []),
          // 委員の氏名 (2026-12-07): the same masters only (names are personal data); others are answered 404 and never see it.
          ...(discord ? [{ key: 'names', group: 'ops', label: '委員の氏名', body: <MemberNamesPanel onAvailable={report('names')} />, listedWhenKnown: true } as Part] : []),
          // 登録と臨時スタッフ (2026-12-11): the same masters only; others are answered 404 and never see it.
          ...(discord ? [{ key: 'registration', group: 'ops', label: '登録と臨時スタッフ', body: <RegistrationSettingsPanel onAvailable={report('registration')} />, listedWhenKnown: true } as Part] : []),
          { key: 'dayof', group: 'ops', label: '当日の欄', body: <DayOfSettingsPanel onAvailable={report('dayof')} /> },
          // Login e-mail addresses (2026-11-30): a server from before answers 404 and the part leaves the list.
          ...(discord ? [{ key: 'loginmail', group: 'ops', label: 'ログイン用メール', body: <LoginEmailPanel onAvailable={report('loginmail')} /> } as Part] : []),
          // 2段階認証の解除 (2026-12-12): a lost second factor, removed once the request is made sure to be the person's own; a server from before answers 404.
          ...(discord ? [{ key: 'mfaadmin', group: 'ops', label: '2段階認証の解除', body: <MfaAdminPanel onAvailable={report('mfaadmin')} />, listedWhenKnown: true } as Part] : []),
          // ほかのサイトのログイン (2026-12-12): masters only; others are answered 404 and never see it.
          ...(discord ? [{ key: 'oidc', group: 'ops', label: 'ほかのサイトのログイン', body: <OidcClientsPanel onAvailable={report('oidc')} />, listedWhenKnown: true } as Part] : []),
          ...(discord ? [{ key: 'login', group: 'ops', label: 'ログインの記録', body: <LoginActivityPanel /> } as Part] : []),
          // みんなの画面 (2027-01-01): the master administrators only, as the session says; the server answers the others 404. It asks only while it is the part opened.
          ...('liveView' in session && session.liveView?.watch ? [{ key: 'screens', group: 'ops', label: 'みんなの画面', body: <LiveViewPanel active={section === 'screens'} onChanged={onChanged} /> } as Part] : []),
        ] as Part[])
      : []),
    // The server's state (2026-11-21): every member (temporary staff are answered 403). Listed once the server answers (a
    // server from before it answers 404). It asks again only while it is the part opened.
    { key: 'system', group: 'ops', label: 'サーバーの状態', body: <SystemStatusPanel active={section === 'system'} onAvailable={report('system')} />, listedWhenKnown: true },
    // 期限と見張り (2026-12-11): access administrators (the server answers the others 404 and the part leaves the list).
    ...(admin ? [{ key: 'watch', group: 'ops', label: '期限と見張り', body: <WatchPanel onAvailable={report('watch')} />, listedWhenKnown: true } as Part] : []),
    // システムの更新 (2026-12-11): the master administrators only, with the Discord login; the others are answered 404 and never see it.
    ...(admin && discord ? [{ key: 'update', group: 'ops', label: 'システムの更新', body: <AppUpdatePanel onAvailable={report('update')} />, listedWhenKnown: true } as Part] : []),
    // Bot の AI（Claude）(2026-12-11): those who may replace the token (CLAUDE_TOKEN_EDITORS), with the Discord login, once
    // the host tool is set up (host.json); the others are answered 404 and never see it.
    ...(admin && discord ? [{ key: 'claude', group: 'ops', label: 'Bot の AI（Claude）', body: <ClaudeTokenPanel onAvailable={report('claude')} />, listedWhenKnown: true } as Part] : []),
    // 権限管理者 and 会計を見る: the panel says which (its status answers 403 for everyone else). The demo (2026-12-16)
    // has a mock bank with its full data only: listed once its server answers (the basic demo answers 404).
    ...(discord && committeeMail ? [{ key: 'bank', group: 'ops', label: '銀行の連携', body: <BankPanel onAvailable={report('bank')} />, listedWhenKnown: !admin } as Part] : []),
    ...(session.demoAuthentication === true ? [{ key: 'bank', group: 'ops', label: '銀行の連携', body: <BankPanel onAvailable={report('bank')} />, listedWhenKnown: true } as Part] : []),
    ...(admin ? [{ key: 'rollover', group: 'ops', label: '年度の切り替え', body: <RolloverPanel onAvailable={report('rollover')} /> } as Part] : []),
    ...(account?.composition === 'mock' ? [{ key: 'directory', group: 'ops', label: '模擬ディレクトリ', body: <MockDirectory onChanged={onChanged} /> } as Part] : []),
  ];
  const listed = parts.filter((p) => usable[p.key] !== false && (!p.listedWhenKnown || usable[p.key] === true));
  // A part this person may have but whose server has not answered yet is opened (its own loading shows), so a link
  // to it does not jump to the first part and back.
  const opened = section ? parts.find((p) => p.key === section && usable[p.key] !== false) : undefined;
  const shown: SettingsSection = opened?.key ?? 'account';
  // On a phone with nothing opened, the list is the screen and no part is the current one.
  const current = narrow && !section ? null : shown;

  const paneRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const chosen = useRef<{ to: SettingsSection | null; from: SettingsSection | null } | null>(null);
  useEffect(() => {
    const move = chosen.current;
    chosen.current = null;
    if (!move) return;
    if (move.to) {
      // The opened part starts at its top (the list may have been scrolled far down); on a phone the list is gone, so
      // the focus goes to the part instead of being lost with it.
      if (narrow) paneRef.current?.querySelector<HTMLElement>(`[data-section="${move.to}"]`)?.focus({ preventScroll: true });
      window.scrollTo({ top: 0 });
    } else if (move.from) {
      navRef.current?.querySelector<HTMLElement>(`[data-testid="settings-section-${move.from}"]`)?.focus();
    }
  }, [section, narrow]);

  // A link of the list carries its part (data-part); the way back to the list carries none.
  const select = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    const key = parseSettingsSection(event.currentTarget.dataset.part);
    if (key === section) return;
    chosen.current = { to: key, from: shown };
    onSection(key);
  };

  return (
    <main className={`main settings ${section ? 'has-section' : 'no-section'}`} aria-labelledby="settings-title">
      <h2 id="settings-title">設定</h2>
      <div className="settings-body">
        <nav ref={navRef} className="settings-nav" aria-label="設定の項目">
          {GROUPS.map((group) => {
            const items = listed.filter((p) => p.group === group.key);
            if (items.length === 0) return null;
            return (
              <div key={group.key} className="settings-nav-group">
                <p className="settings-nav-heading" id={`settings-group-${group.key}`}>
                  {group.label}
                </p>
                <ul aria-labelledby={`settings-group-${group.key}`}>
                  {items.map((p) => (
                    <NavItem key={p.key} part={p} current={p.key === current} help={partHelp(p.key, { committeeMail })} onSelect={select} />
                  ))}
                </ul>
              </div>
            );
          })}
        </nav>
        <div ref={paneRef} className="settings-pane">
          <a className="settings-back" href="#/settings" onClick={select}>
            ← 設定の一覧
          </a>
          {parts.map((p) => (
            <div key={p.key} className="settings-part" data-section={p.key} hidden={p.key !== shown} tabIndex={-1}>
              {p.body}
            </div>
          ))}
        </div>
      </div>
    </main>
  );
}

/**
 * One item of the list, with a ? that opens what the part is for under it (2026-12-04), so a name like 当日の欄 or
 * 権限設定者 can be understood before opening it (on a phone, opening and coming back is two taps and a change of
 * screen). The ? and its text are beside the link, not in it: the link keeps its name.
 */
function NavItem({ part, current, help, onSelect }: { part: Part; current: boolean; help: string | undefined; onSelect: (event: MouseEvent<HTMLAnchorElement>) => void }) {
  const { open, id, button } = useHelp(part.label);
  const item = useRef<HTMLLIElement>(null);
  // An item low in a long list opens its text below the screen (on a PC the list stays on the screen and scrolls by
  // itself): the text is brought just into view, the list moving as little as it can.
  useEffect(() => {
    if (open) item.current?.querySelector('.help-text')?.scrollIntoView({ block: 'nearest' });
  }, [open]);
  return (
    <li ref={item} className={help ? 'has-help' : undefined}>
      <a href={`#/settings/${part.key}`} aria-current={current ? 'page' : undefined} onClick={onSelect} data-part={part.key} data-testid={`settings-section-${part.key}`}>
        {part.label}
      </a>
      {help && (
        <>
          {button}
          <HelpText id={id} open={open}>
            <p>{help}</p>
          </HelpText>
        </>
      )}
    </li>
  );
}

function AccountSection({ session, user, tasks, onChanged }: { session: SessionResponse; user: SessionUser; tasks: TaskContextResponse | null; onChanged: () => void }) {
  const account = 'authMode' in session && session.authMode === 'account' ? session : null;
  const discord = 'authMode' in session && session.authMode === 'discord' ? session : null;
  const taskRoles = !tasks
    ? '確認中です。'
    : !tasks.enabled
      ? 'このサーバーではタスク機能が設定されていません。'
      : !tasks.bound
        ? 'タスク機能の権限がありません。'
        : tasks.memberships.length === 0
          ? 'どの部署にも入っていません。'
          : tasks.memberships.map((m) => `${m.workspace.name}：${TASK_ROLE_LABELS[m.role]}`).join('、');
  return (
    <section aria-labelledby="settings-account-title">
      <h3 id="settings-account-title">アカウント</h3>
      <Facts
        items={[
          ['名前', user.displayName],
          ['所属', discord?.account?.departments.length ? discord.account.departments.join('・') : user.roleLabel],
          ['ログインID', discord?.account?.initialLoginId ?? null],
          // The login e-mail (2026-11-30): registered by an access administrator; shown only where the server has it.
          ['ログイン用メール', discord?.emailLogin ? (discord.account?.loginEmail ?? '未登録') : null],
          ['委員会タスク', taskRoles],
        ]}
      />
      {discord ? (
        <DiscordAccountPanel session={discord} onChanged={onChanged} />
      ) : account ? (
        <p className="hint">
          パスワードは、ログアウトして「初回登録・パスワード再設定」から再設定してください。再設定すると、ほかの端末もすべてログアウトします。
        </p>
      ) : session.demoAuthentication ? (
        <p className="hint">デモです。見る人は、画面の上の「見る人を切り替える」で変更します。</p>
      ) : (
        <p className="hint">利用者はリバースプロキシの認証で識別しています。</p>
      )}
    </section>
  );
}

/**
 * The colour theme for this browser (2026-10-28); a choice takes effect at once, with no save. The header's colour
 * button opens the same list (ThemeChoices, 2026-12-10).
 */
function ThemeSection() {
  return (
    <section aria-labelledby="settings-theme-title">
      <h3 id="settings-theme-title">画面の色</h3>
      <ThemeChoices name="theme" className="settings-theme-list" />
      <p className="hint">画面の上の色のボタンからも選べます。この端末のこのブラウザーだけに保存されます。</p>
    </section>
  );
}

function MockDirectory({ onChanged }: { onChanged: () => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<{ notice: string; people: MockPerson[] }>('GET', '/api/mock/directory', undefined, signal);
    },
    [refresh],
  );
  const directory = useLoader(load);
  const [message, setMessage] = useState<string | null>(null);
  async function apply(principalId: string, action: string) {
    setMessage(null);
    try {
      const res = await api<{ revoked: { sessions: number } }>('POST', '/api/mock/directory', { principalId, action });
      setMessage(`模擬ディレクトリを変更しました（終了したセッション: ${res.revoked.sessions}）。`);
      setRefresh((n) => n + 1);
      onChanged();
    } catch (err) {
      setMessage(toFailure(err).message);
    }
  }
  return (
    <section className="admin" aria-label="模擬ディレクトリ" data-testid="mock-directory">
      <h3>模擬ディレクトリ（試用専用・合成データ）</h3>
      <p className="hint">会員資格の喪失・利用停止・Discord 連携の置き換えを模擬して、ログインとセッションへの反映を確認できます。本番構成にはこの画面と API はありません。</p>
      <LoadStatus loader={directory} what="模擬ディレクトリ" compact />
      {message && <p className="status info">{message}</p>}
      <table>
        <thead>
          <tr>
            <th>人物</th>
            <th>メール</th>
            <th>会員資格</th>
            <th>状態</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {(directory.data?.people ?? []).map((p) => (
            <tr key={p.principalId} data-mock-person={p.principalId}>
              <td>{p.label}</td>
              <td>{p.email}</td>
              <td>
                {PROVENANCE[p.provenance] ?? p.provenance}・{p.membership === 'member' ? '会員' : p.membership === 'removed' ? '喪失' : '未確定'}
              </td>
              <td>
                {p.active ? '有効' : '停止'}・DM {p.dm === 'open' ? '受信可' : '拒否'}
              </td>
              <td className="admin-actions">
                <button type="button" className="secondary" onClick={() => void apply(p.principalId, p.membership === 'member' ? 'remove_membership' : 'restore_membership')}>
                  {p.membership === 'member' ? '会員資格を解除' : '会員資格を戻す'}
                </button>
                <button type="button" className="secondary" onClick={() => void apply(p.principalId, p.active ? 'disable' : 'enable')}>
                  {p.active ? '利用停止' : '利用再開'}
                </button>
                <button type="button" className="secondary" onClick={() => void apply(p.principalId, 'replace_binding')}>
                  Discord 連携を置き換え
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
