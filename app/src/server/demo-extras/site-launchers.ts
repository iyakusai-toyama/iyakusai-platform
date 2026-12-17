import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { departmentsOfLabel } from '../../shared/mailbox.js';
import { SITE_ROLES, type OidcLaunchersResponse, type SiteRole, type SiteRolesResponse } from '../../shared/oidc.js';
import type { User } from '../domain/types.js';
import { FULL_USER_ID } from './context.js';

// デモの追加層（Webサイトのタブ、2026-12-16）。タブは 2026-12-16 から「WebGenEngine を開く入口と、役割・2段階認証の案内」
// だけになり、GET /api/oidc/launchers（Discord ログインの発行元）で出す。デモには発行元が無いので、全データのデモだけ、
// その答えと、役割を付ける画面（設定 › Webサイト、GET・PUT /api/oidc/site-roles）を合成の役割で答える。役割はプロセスの中
// だけに持ち、再起動で初めに戻る。「開く」は、デモでは WebGenEngine を開けないことを書いた説明のページ（外へは出ない）。

/** The demo's page in place of WebGenEngine (the launcher's ［開く］). */
export const DEMO_SITE_PAGE = '/demo/website';

/** The website roles the demo starts with: 全権限デモ the administrator, A an editor, C a writer. */
const FIRST_ROLES: Readonly<Record<string, SiteRole>> = { [FULL_USER_ID]: 'admin', 'u-editor-a': 'editor', 'u-editor-c': 'writer' };

const PAGE = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Webサイトの編集画面（デモ）</title>
<style>body{font:16px/1.8 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#1f2a24}h1{font-size:1.4rem}</style>
</head><body>
<h1>Webサイトの編集画面（デモ）</h1>
<p>デモでは、Webサイトの編集画面（WebGenEngine）は開けません。</p>
<p>本番では、ここから WebGenEngine が開き、統合アプリのアカウントでログインして記事やページを書き、公開します。入れる人と役割（管理者・編集者・書き手）は、アプリの 設定 › Webサイト で決めます。</p>
<p>このタブを閉じて、アプリに戻ってください。</p>
</body></html>`;

const roleBody = z.strictObject({ account: z.string().min(1).max(100), role: z.enum(SITE_ROLES).nullable(), expectedVersion: z.number().int().min(0) });

export interface DemoSiteLaunchersDeps {
  requireUser: (request: FastifyRequest) => User;
  /** The demo's people now (the mail state's users). */
  listUsers: () => readonly User[];
}

/** The demo's answers for the Webサイト tab and its roles. Registered for the demo's full data only (app.ts). */
export function registerDemoSiteLaunchers(app: FastifyInstance, deps: DemoSiteLaunchersDeps): void {
  const roles = new Map<string, SiteRole>(Object.entries(FIRST_ROLES));
  const history: SiteRolesResponse['history'] = [];
  let version = 1;
  const nameOf = (id: string) => deps.listUsers().find((u) => u.id === id)?.displayName ?? id;

  const view = (me: User): SiteRolesResponse => ({
    version,
    canEdit: true,
    people: deps
      .listUsers()
      .filter((u) => !u.disabled)
      .map((u) => ({ account: u.id, name: u.displayName, studentId: null, departments: departmentsOfLabel(u.roleLabel), role: roles.get(u.id) ?? null, self: u.id === me.id })),
    history: [...history],
  });
  const manager = (request: FastifyRequest, reply: FastifyReply): User | null => {
    const user = deps.requireUser(request);
    if (user.disabled || !user.canManageAccess) {
      void reply.code(404).send({ error: 'not_found', message: 'API が見つかりません。' });
      return null;
    }
    return user;
  };

  app.get('/api/oidc/launchers', async (request, reply): Promise<OidcLaunchersResponse> => {
    const user = deps.requireUser(request);
    reply.header('Cache-Control', 'no-store');
    const role = user.disabled ? null : (roles.get(user.id) ?? null);
    return {
      launchers: role ? [{ id: 'demo-website', name: 'Webサイトの編集画面（デモ）', url: DEMO_SITE_PAGE, siteUrl: null }] : [],
      role,
      // The demo has no second factor: nothing to set up before opening.
      mfaEnrolled: true,
      manageRoles: user.canManageAccess && !user.disabled,
      // Registering sites (設定 › ほかのサイトのログイン) needs the Discord login.
      registerSites: false,
    };
  });

  app.get('/api/oidc/site-roles', async (request, reply) => {
    const me = manager(request, reply);
    return me ? view(me) : reply;
  });

  app.put('/api/oidc/site-roles', async (request, reply) => {
    const me = manager(request, reply);
    if (!me) return reply;
    const body = roleBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'validation', message: '入力の形が正しくありません。' });
    if (body.data.expectedVersion !== version) return reply.code(409).send({ error: 'conflict', message: '役割が別の操作で変わりました。読み込み直してからやり直してください。' });
    const target = deps.listUsers().find((u) => u.id === body.data.account && !u.disabled);
    if (!target) return reply.code(404).send({ error: 'not_found', message: 'その委員のアカウントが見つかりません。' });
    const before = roles.get(target.id) ?? null;
    if (body.data.role) roles.set(target.id, body.data.role);
    else roles.delete(target.id);
    version += 1;
    history.unshift({ at: new Date().toISOString(), actorName: nameOf(me.id), targetName: target.displayName, before, after: body.data.role });
    return view(me);
  });

  app.get(DEMO_SITE_PAGE, async (_request, reply) =>
    reply.header('Content-Type', 'text/html; charset=utf-8').header('Cache-Control', 'no-store').header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'").send(PAGE),
  );
}
