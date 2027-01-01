import type { Page } from '@playwright/test';

// The settings with every part listed (2027-01-01): what a master administrator of the committee's server has, 33 parts.
// Only the list is under test, so a part with no answer of its own here is answered 500: its panel says it could not
// read and stays listed (404 and 403 would take it off the list). All data is synthetic.

const people = [
  { id: 'iy-000001', displayName: '合成 委員長', roleLabel: '総務部' },
  { id: 'iy-000002', displayName: '合成 太郎', roleLabel: '企画部' },
  { id: 'iy-000003', displayName: '合成 花子', roleLabel: 'システム課' },
];

function grants(box: { id: string; name: string; address: string }) {
  return {
    people,
    mailboxes: [box],
    grants: [{ userId: 'iy-000002', mailboxId: box.id }],
    sendGrants: [],
    sendable: [box.id],
    departments: ['企画部', 'システム課', '総務部'],
    departmentGrants: [],
    ingest: { messages: 1, latestStoredAt: '2026-12-31T00:00:00Z', sources: {} },
  };
}

/** Opens the settings as a master administrator (the default) or as a member with no administration. */
export async function openFullSettings(page: Page, hash: string, o: { admin?: boolean } = {}): Promise<void> {
  const admin = o.admin ?? true;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (route.request().method() !== 'GET') return respond({ error: 'not_found' }, 404);
    switch (path) {
      case '/api/session':
        return respond({
          demoAuthentication: false,
          authMode: 'discord',
          user: { id: 'iy-000001', displayName: '合成 委員長', roleLabel: '総務部', canManageAccess: admin },
          account: { initialLoginId: 'iy-000001', studentId: '21000001', departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 } },
          degraded: false,
          passwordPolicy: { minLength: 12, maxLength: 128 },
          sessionDays: 14,
          liveView: { watch: admin },
        });
      case '/api/mail/status':
        return respond({ enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 0 });
      case '/api/line/accounts':
        return respond([{ id: 'oa', name: '合成 公式LINE', kind: 'official_account', access: 'edit', canReply: true, sending: 'line', conversationCount: 0, unhandledCount: 0 }]);
      case '/api/auth/cards':
        return respond({ cards: [], devices: [], deviceRegistered: false, people: [] });
      case '/api/mail/admin/access':
        return respond(grants({ id: 'contact', name: '問い合わせ', address: 'contact@committee.example' }));
      case '/api/line/admin/access':
        return respond(grants({ id: 'oa', name: '合成 公式LINE', address: '@synthetic' }));
      case '/api/auth/mfa':
        return respond({ enrolled: false, totp: null, passkeys: [], backupCodesLeft: 0, backupCodesAt: null, enrolledAt: null, rememberedDevices: 0, thisDeviceRemembered: false, canEnroll: true, loginEmail: null, rememberDays: 30 });
      case '/api/mcp/connections':
        return respond({ enabled: true, endpoint: 'https://app.example.invalid/mcp', refused: null, scopes: [], connectionDays: 90, connections: [] });
      case '/api/connect/integrations':
        return respond({ accounts: [{ kind: 'mail', id: 'contact', name: '問い合わせ', address: 'contact@committee.example', automatic: true }], connections: [], origin: 'https://app.example.invalid', scripts: {} });
      case '/api/oidc/site-roles':
        return admin ? respond({ version: 0, canEdit: true, people: [], history: [] }) : respond({ error: 'not_found' }, 404);
      case '/api/oidc/clients':
        return admin ? respond({ version: 0, issuer: null, discovery: null, clients: [] }) : respond({ error: 'not_found' }, 404);
      case '/api/auth/admin/mfa':
        return admin ? respond({ people: [] }) : respond({ error: 'not_found' }, 404);
      case '/api/claude-token':
        return respond({ error: 'unavailable', message: '合成データです。' }, 500);
      case '/api/bank/status':
        return admin
          ? respond({
              configured: true, environment: 'sunabar', environmentLabel: 'sunabar（試験環境）', state: 'disconnected', scopes: [], connectedAt: null, connectedBy: null,
              accessTokenExpiresAt: null, refreshable: false, lastRefreshedAt: null, lastError: null, canConnect: true, canCheck: true, redirectUri: null,
            })
          : respond({ error: 'forbidden', message: '銀行の連携は、権限管理者と会計を見る人だけが使えます。' }, 403);
      default:
        // The panels of the settings: kept on the list by a failure that is not 404. The rest of the app is not there.
        return /^\/api\/(push\/meta|signature|availability\/me|auth\/admin\/|payments\/admin\/|rental\/admin\/|feature-settings|assignments|department-roles|member-names|auth-settings|dayof|system\/|app-update|rollover)/.test(path)
          ? respond({ error: 'unavailable', message: '合成データです。' }, 500)
          : respond({ error: 'not_found' }, 404);
    }
  });
  await page.goto(hash);
  await page.getByRole('heading', { name: '設定', exact: true, level: 2 }).waitFor({ state: 'attached' });
}
