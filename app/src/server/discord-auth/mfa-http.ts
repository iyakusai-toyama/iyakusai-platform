import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MFA_REMEMBER_DAYS, type MfaAddedResponse, type MfaAdminRemoveResponse, type MfaAdminResponse, type MfaEmailCodeSent, type MfaSetupResponse, type MfaStatusResponse, type MfaTotpBeginResponse } from '../../shared/mfa.js';
import type { NameRoster } from './names.js';
import { AccountError, MfaError, type DiscordAccountService, type RelyingParty, type SecondFactor, type SessionIdentity } from './service.js';
import type { AttemptLimiter, FailureLimiter } from './http.js';
import { SIGNATURE_MAX_CHARS, type AssertionResponse } from './mfa/webauthn.js';

// Browser routes of the second factor (2026-12-12): the second step of a password sign-in, passing it again on a
// signed-in session, the member's own settings, and access administrators removing a lost one. A code to the login
// e-mail passes it when the passkey and the authenticator app cannot be used (2026-12-17; no new backup codes). Behind the same gate
// as every /api/ route (proxy, Host, Origin, X-SMM-CSRF); temporary staff never reach them (not on their allow-list).

/** Ties the second step of a sign-in to the browser that typed the password. */
export const MFA_LOGIN_COOKIE = '__Host-iy_mfa_login';
/** This browser passed the second factor: not asked again here for 30 days (per account, kept on the server). */
export const MFA_DEVICE_COOKIE = '__Host-iy_mfa_device';

export interface MfaRouteDeps {
  service: DiscordAccountService;
  names: NameRoster;
  cookie: { path: string; secure: boolean; httpOnly: boolean; sameSite: 'strict' };
  identityOf: (request: FastifyRequest) => SessionIdentity | null;
  requireToken: (request: FastifyRequest, reply: FastifyReply) => string | null;
  clientKey: (request: FastifyRequest) => string | null;
  limiter: AttemptLimiter;
  /** Wrong second factors per client, shared with wrong passwords. */
  loginFailures: FailureLimiter;
  sendError: (reply: FastifyReply, err: unknown) => unknown;
  setSession: (reply: FastifyReply, token: string) => void;
  relyingParty: (request: FastifyRequest) => RelyingParty;
  singleCookie: (request: FastifyRequest, name: string) => string | null;
}

const fail = (error: string, message: string) => ({ error, message });
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

const b64 = (max: number) => z.string().max(max).regex(/^[A-Za-z0-9_-]*$/);
const assertion = z.strictObject({
  id: b64(1400),
  rawId: b64(1400),
  type: z.literal('public-key'),
  response: z.strictObject({ clientDataJSON: b64(4096), authenticatorData: b64(4096), signature: b64(SIGNATURE_MAX_CHARS), userHandle: b64(128).nullable().optional() }),
  // Fields browsers add to the JSON form and the server does not read.
  authenticatorAttachment: z.string().max(32).nullable().optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()).optional(),
});
const registration = z.strictObject({
  id: b64(1400),
  rawId: b64(1400),
  type: z.literal('public-key'),
  response: z.strictObject({ clientDataJSON: b64(4096), attestationObject: b64(65_536), transports: z.array(z.string().max(16)).max(8).optional() }),
  authenticatorAttachment: z.string().max(32).nullable().optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()).optional(),
});
const factor = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('totp'), code: z.string().min(1).max(16) }),
  z.strictObject({ method: z.literal('email'), code: z.string().min(1).max(16) }),
  z.strictObject({ method: z.literal('backup'), code: z.string().min(1).max(32) }),
  z.strictObject({ method: z.literal('passkey'), credential: assertion }),
]);
const loginBody = z.strictObject({ challengeId: z.string().max(64), factor });
const verifyBody = z.strictObject({ factor });
const reauthPasskeyBody = z.strictObject({ credential: assertion });
const setupBody = z.strictObject({ password: z.string().min(1).max(1024) });
const proveBody = z.strictObject({ setupId: z.string().max(64), code: z.string().max(16).optional(), factor: factor.optional() });
const setupIdBody = z.strictObject({ setupId: z.string().max(64) });
const totpFinishBody = z.strictObject({ setupId: z.string().max(64), code: z.string().min(1).max(16) });
const passkeyFinishBody = z.strictObject({ setupId: z.string().max(64), label: z.string().max(80), credential: registration });
const removeBody = z.strictObject({ setupId: z.string().max(64), kind: z.enum(['passkey', 'totp', 'all']), id: b64(1400).optional() });
const adminRemoveBody = z.strictObject({ account: z.string().regex(/^iy-\d{8}$/), password: z.string().min(1).max(1024), confirmed: z.literal(true) });

const MFA_ANSWERS: Record<MfaError['code'], [number, string, string]> = {
  email_required: [409, 'mfa_email_required', '最初の2段目を登録するには、ログイン用メールに届く確認コードが要ります。先に「ログイン用メール」でアドレスを登録してください（メールでのログインが使えないときは、権限設定者に相談してください）。'],
  send_failed: [503, 'unavailable', '確認コードのメールを送信できませんでした。しばらくしてからやり直してください。'],
  wrong_code: [400, 'validation', 'コードが正しくないか、期限が切れています。間違いが続いたときは、はじめからやり直してください。'],
  no_setup: [409, 'mfa_setup_expired', '手続きの期限が切れました。もう一度パスワードの入力から始めてください。'],
  not_enrolled: [409, 'conflict', '2段目が登録されていません。'],
  exists: [409, 'conflict', '認証アプリはもう登録されています。入れ替えるときは、先に今の認証アプリを削除してください。'],
  limit: [409, 'conflict', 'パスキーは 10 個まで登録できます。使わないパスキーを削除してから追加してください。'],
  duplicate: [409, 'conflict', 'このパスキーはもう登録されています。'],
  invalid: [400, 'validation', 'パスキーを確かめられませんでした。もう一度やり直してください。'],
  forbidden: [403, 'forbidden', 'この委員の2段目を解除できるのはマスター管理者だけです（権限設定者・マスター管理者の分）。'],
  self: [403, 'forbidden', '自分の2段目は、ここでは解除できません。設定 › アカウント で削除するか、ほかの権限設定者に頼んでください。'],
  temporary_staff: [403, 'forbidden', '臨時スタッフのアカウントには2段目を登録できません。'],
  email_unavailable: [409, 'mfa_email_unavailable', 'ここでは、メールのコードを2段目に使えません（メールのコードでログインしたとき、ログイン用メールが無いとき、メールでのログインが無効のとき）。パスキーか認証アプリを使ってください。'],
};

export function installMfaRoutes(app: FastifyInstance, d: MfaRouteDeps) {
  const mfaError = (reply: FastifyReply, err: unknown) => {
    if (!(err instanceof MfaError)) return d.sendError(reply, err);
    const [status, code, message] = MFA_ANSWERS[err.code];
    return reply.code(status).send(fail(code, message));
  };
  const invalid = (reply: FastifyReply) => reply.code(400).send(fail('invalid_request', '入力の形式が正しくないか、長すぎます。'));
  const deviceCookie = (reply: FastifyReply, token: string) => reply.setCookie(MFA_DEVICE_COOKIE, token, { ...d.cookie, maxAge: MFA_REMEMBER_DAYS * 86_400 });
  /** A signed-in committee member's token, else the answer is sent (401, or 403 for temporary staff). */
  const member = (request: FastifyRequest, reply: FastifyReply): string | null => {
    const token = d.requireToken(request, reply);
    if (!token) return null;
    if (d.identityOf(request)?.temporaryStaff) {
      void reply.code(403).send(fail('forbidden', MFA_ANSWERS.temporary_staff[2]));
      return null;
    }
    return token;
  };
  const accountLabel = (identity: SessionIdentity) => identity.studentId ?? identity.initialLoginId;
  const emailSent = (reply: FastifyReply, sent: { emailHint: string; expiresInSeconds: number }) => {
    const response: MfaEmailCodeSent = { ok: true, ...sent };
    return reply.header('Cache-Control', 'no-store').send(response);
  };
  const tooMany = (reply: FastifyReply) => reply.code(429).send(fail('rate_limited', '試行が続いたため、しばらく待ってから再試行してください。'));

  // The second step of a password sign-in, in the browser that typed the password (the binding cookie).
  app.post('/api/auth/mfa/login', async (request, reply) => {
    const body = loginBody.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const client = d.clientKey(request);
    if (!d.limiter.allow(client)) return reply.code(429).send(fail('rate_limited', '試行が続いたため、しばらく待ってから再試行してください。'));
    if (d.loginFailures.blocked(client)) return reply.code(429).send(fail('rate_limited', '試行が続いたため、しばらく待ってから再試行してください。'));
    try {
      const { sessionToken, deviceToken, previousLoginAt, failedSince } = await d.service.completeMfaLogin({
        challengeId: body.data.challengeId,
        binding: d.singleCookie(request, MFA_LOGIN_COOKIE),
        factor: body.data.factor as SecondFactor,
        deviceToken: d.singleCookie(request, MFA_DEVICE_COOKIE),
        client,
      });
      d.setSession(reply, sessionToken);
      deviceCookie(reply, deviceToken);
      reply.clearCookie(MFA_LOGIN_COOKIE, d.cookie);
      return { ok: true, signIn: { previousLoginAt: iso(previousLoginAt), failedSince } };
    } catch (err) {
      if (err instanceof AccountError && err.code === 'REJECTED') {
        d.loginFailures.fail(client);
        return reply.code(401).send(fail('unauthenticated', '2段目が正しくないか、期限が切れています。パスキーをもう一度使うか、コードを入れ直してください。5 回まちがえたときや 5 分を過ぎたときは、パスワードからやり直してください。'));
      }
      return mfaError(reply, err);
    }
  });

  // A code to the login e-mail for a waiting sign-in (2026-12-17), in the browser that typed the password.
  app.post('/api/auth/mfa/login/email', async (request, reply) => {
    const body = z.strictObject({ challengeId: z.string().max(64) }).safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const client = d.clientKey(request);
    if (!d.limiter.allow(client)) return tooMany(reply);
    try {
      return emailSent(reply, await d.service.sendLoginEmailFactor({ challengeId: body.data.challengeId, binding: d.singleCookie(request, MFA_LOGIN_COOKIE), client }));
    } catch (err) {
      if (err instanceof AccountError && err.code === 'REJECTED') return reply.code(401).send(fail('unauthenticated', '2段目の期限が切れました。パスワードからやり直してください。'));
      if (err instanceof AccountError && err.code === 'RATE_LIMITED') return reply.code(429).send(fail('rate_limited', 'コードのメールは 1 分に 1 通・1 時間に 5 通までです。しばらく待ってから再送信してください。'));
      return mfaError(reply, err);
    }
  });

  // A new passkey challenge for a waiting sign-in (each try uses one up).
  app.post('/api/auth/mfa/login/passkey', async (request, reply) => {
    const body = z.strictObject({ challengeId: z.string().max(64) }).safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    if (!d.limiter.allow(d.clientKey(request))) return reply.code(429).send(fail('rate_limited', '試行が続いたため、しばらく待ってから再試行してください。'));
    try {
      return { passkey: d.service.loginPasskeyOptions(body.data.challengeId, d.singleCookie(request, MFA_LOGIN_COOKIE)) };
    } catch (err) {
      if (err instanceof AccountError && err.code === 'REJECTED') return reply.code(401).send(fail('unauthenticated', '2段目の期限が切れました。パスワードからやり直してください。'));
      return d.sendError(reply, err);
    }
  });

  // Passing the second factor again on this session (a screen that needs it fresh).
  app.post('/api/auth/mfa/verify/options', async (request, reply) => {
    const token = member(request, reply);
    if (!token) return reply;
    try {
      return { passkey: await d.service.stepUpPasskeyOptions(token, d.relyingParty(request)) };
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  // A code to the login e-mail for passing the second factor again on this session (2026-12-17).
  app.post('/api/auth/mfa/verify/email', async (request, reply) => {
    const token = member(request, reply);
    if (!token) return reply;
    const client = d.clientKey(request);
    if (!d.limiter.allow(client)) return tooMany(reply);
    try {
      return emailSent(reply, await d.service.sendStepUpEmailFactor({ sessionToken: token, client }));
    } catch (err) {
      if (err instanceof AccountError && err.code === 'RATE_LIMITED') return reply.code(429).send(fail('rate_limited', 'コードのメールは 1 分に 1 通・1 時間に 5 通までです。しばらく待ってから再送信してください。'));
      return mfaError(reply, err);
    }
  });

  app.post('/api/auth/mfa/verify', async (request, reply) => {
    const body = verifyBody.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    const client = d.clientKey(request);
    if (!d.limiter.allow(client) || d.loginFailures.blocked(client)) return reply.code(429).send(fail('rate_limited', '試行が続いたため、しばらく待ってから再試行してください。'));
    try {
      const { sessionToken } = await d.service.verifySecondFactor({ sessionToken: token, factor: body.data.factor as SecondFactor, client });
      d.setSession(reply, sessionToken);
      return { ok: true };
    } catch (err) {
      if (err instanceof AccountError && err.code === 'REJECTED') {
        d.loginFailures.fail(client);
        return reply.code(401).send(fail('unauthenticated', '2段目が正しくありません。もう一度やり直してください。'));
      }
      return mfaError(reply, err);
    }
  });

  // A passkey in place of typing the password again (POST /api/auth/reauth), for the screens' own locks (2026-12-25).
  // `passkey: null`: the account has none.
  app.post('/api/auth/reauth/passkey/options', async (request, reply) => {
    const token = member(request, reply);
    if (!token) return reply;
    try {
      return { passkey: await d.service.stepUpPasskeyOptions(token, d.relyingParty(request), true) };
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  app.post('/api/auth/reauth/passkey', async (request, reply) => {
    const body = reauthPasskeyBody.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    const client = d.clientKey(request);
    if (!d.limiter.allow(client) || d.loginFailures.blocked(client)) return tooMany(reply);
    try {
      const { sessionToken } = await d.service.confirmWithPasskey({ sessionToken: token, credential: body.data.credential as AssertionResponse, client });
      d.setSession(reply, sessionToken);
      return { ok: true };
    } catch (err) {
      if (err instanceof AccountError && err.code === 'REJECTED') {
        d.loginFailures.fail(client);
        return reply.code(401).send(fail('unauthenticated', 'パスキーを確認できませんでした。もう一度試すか、パスワードを使ってください。'));
      }
      return mfaError(reply, err);
    }
  });

  app.get('/api/auth/mfa', async (request, reply) => {
    const token = member(request, reply);
    if (!token) return reply;
    try {
      const s = await d.service.mfaStatus(token, d.singleCookie(request, MFA_DEVICE_COOKIE));
      const response: MfaStatusResponse = {
        ...s,
        totp: s.totp ? { createdAt: iso(s.totp.createdAt)! } : null,
        passkeys: s.passkeys.map((p) => ({ ...p, createdAt: iso(p.createdAt)!, lastUsedAt: iso(p.lastUsedAt) })),
        backupCodesAt: iso(s.backupCodesAt),
        enrolledAt: iso(s.enrolledAt),
        rememberDays: MFA_REMEMBER_DAYS,
      };
      return response;
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  // Changing one's own second factor: the password, then the proof (e-mail code for the first, else the current factor).
  app.post('/api/auth/mfa/setup', async (request, reply) => {
    const body = setupBody.safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send(fail('invalid_request', 'パスワードを入力してください。'));
    const token = member(request, reply);
    if (!token) return reply;
    if (!d.limiter.allow(d.clientKey(request))) return reply.code(429).send(fail('rate_limited', '試行が続いたため、しばらく待ってから再試行してください。'));
    try {
      const r = await d.service.beginMfaSetup({ sessionToken: token, password: body.data.password, rp: d.relyingParty(request), client: d.clientKey(request) });
      const response: MfaSetupResponse = r;
      return response;
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  app.post('/api/auth/mfa/setup/prove', async (request, reply) => {
    const body = proveBody.safeParse(request.body ?? {});
    if (!body.success || (!body.data.code && !body.data.factor)) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    if (!d.limiter.allow(d.clientKey(request)) || d.loginFailures.blocked(d.clientKey(request))) return reply.code(429).send(fail('rate_limited', '試行が続いたため、しばらく待ってから再試行してください。'));
    try {
      const { openUntil } = await d.service.proveMfaSetup({ sessionToken: token, setupId: body.data.setupId, code: body.data.code, factor: body.data.factor as SecondFactor | undefined, client: d.clientKey(request) });
      return { ok: true, openUntil: iso(openUntil) };
    } catch (err) {
      if (err instanceof MfaError && err.code === 'wrong_code') d.loginFailures.fail(d.clientKey(request));
      return mfaError(reply, err);
    }
  });

  // A code to the login e-mail as the proof by the current factor (2026-12-17): a lost passkey can be replaced.
  app.post('/api/auth/mfa/setup/email', async (request, reply) => {
    const body = setupIdBody.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    const client = d.clientKey(request);
    if (!d.limiter.allow(client)) return tooMany(reply);
    try {
      return emailSent(reply, await d.service.sendSetupEmailFactor({ sessionToken: token, setupId: body.data.setupId, client }));
    } catch (err) {
      if (err instanceof AccountError && err.code === 'RATE_LIMITED') return reply.code(429).send(fail('rate_limited', 'コードのメールは 1 分に 1 通・1 時間に 5 通までです。しばらく待ってから再送信してください。'));
      return mfaError(reply, err);
    }
  });

  app.post('/api/auth/mfa/setup/passkey', async (request, reply) => {
    const body = setupIdBody.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    try {
      return { passkey: await d.service.setupPasskeyOptions(token, body.data.setupId) };
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  app.post('/api/auth/mfa/totp/begin', async (request, reply) => {
    const body = setupIdBody.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    try {
      const response: MfaTotpBeginResponse = await d.service.beginTotpSetup({ sessionToken: token, setupId: body.data.setupId, accountLabel: accountLabel(d.identityOf(request)!) });
      return reply.header('Cache-Control', 'no-store').send(response);
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  const added = (reply: FastifyReply, result: { sessionToken: string | null; backupCodes: string[] | null }) => {
    if (result.sessionToken) d.setSession(reply, result.sessionToken);
    const response: MfaAddedResponse = { ok: true, backupCodes: result.backupCodes };
    return reply.header('Cache-Control', 'no-store').send(response);
  };

  app.post('/api/auth/mfa/totp/finish', async (request, reply) => {
    const body = totpFinishBody.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    if (!d.limiter.allow(d.clientKey(request))) return reply.code(429).send(fail('rate_limited', '試行が続いたため、しばらく待ってから再試行してください。'));
    try {
      return added(reply, await d.service.finishTotpSetup({ sessionToken: token, setupId: body.data.setupId, code: body.data.code, client: d.clientKey(request) }));
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  app.post('/api/auth/mfa/passkey/begin', async (request, reply) => {
    const body = setupIdBody.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    const identity = d.identityOf(request)!;
    try {
      return await d.service.beginPasskeySetup({
        sessionToken: token,
        setupId: body.data.setupId,
        userName: accountLabel(identity),
        displayName: d.names.nameOf(identity.discordUserId) ?? accountLabel(identity),
      });
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  app.post('/api/auth/mfa/passkey/finish', async (request, reply) => {
    const body = passkeyFinishBody.safeParse(request.body ?? {});
    if (!body.success) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    try {
      return added(reply, await d.service.finishPasskeySetup({ sessionToken: token, setupId: body.data.setupId, credential: body.data.credential, label: body.data.label, client: d.clientKey(request) }));
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  app.post('/api/auth/mfa/remove', async (request, reply) => {
    const body = removeBody.safeParse(request.body ?? {});
    if (!body.success || (body.data.kind === 'passkey' && !body.data.id)) return invalid(reply);
    const token = member(request, reply);
    if (!token) return reply;
    try {
      return { ok: true, ...(await d.service.removeMfaFactor({ sessionToken: token, setupId: body.data.setupId, kind: body.data.kind, id: body.data.id, client: d.clientKey(request) })) };
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  app.post('/api/auth/mfa/devices/forget', async (request, reply) => {
    const token = member(request, reply);
    if (!token) return reply;
    try {
      await d.service.forgetMfaDevices(token);
      reply.clearCookie(MFA_DEVICE_COOKIE, d.cookie);
      return { ok: true };
    } catch (err) {
      return mfaError(reply, err);
    }
  });

  // Access administrators: who has a second factor, and removing a lost one once the request is made sure to be the person's own.
  const adminView = (viewer: SessionIdentity): MfaAdminResponse => {
    const master = d.service.isMasterAccount(viewer.discordUserId);
    return {
      viewerIsMaster: master,
      people: d.service
        .mfaOverview()
        .map((p) => ({
          account: p.initialLoginId,
          name: d.names.nameOf(p.discordUserId) ?? p.studentId ?? p.initialLoginId,
          studentId: p.studentId,
          departments: p.departments,
          enrolled: p.enrolled,
          passkeys: p.passkeys,
          totp: p.totp,
          backupCodesLeft: p.backupCodesLeft,
          enrolledAt: iso(p.enrolledAt),
          self: p.discordUserId === viewer.discordUserId,
          removable: p.enrolled && p.discordUserId !== viewer.discordUserId && (master || !p.admin),
          hasLoginEmail: p.hasLoginEmail,
        }))
        .sort((x, y) => x.name.localeCompare(y.name, 'ja')),
    };
  };

  app.get('/api/auth/admin/mfa', async (request, reply) => {
    const identity = d.identityOf(request);
    if (!identity) return reply.code(401).send(fail('unauthenticated', 'ログインしてください。'));
    if (!identity.admin) return reply.code(403).send(fail('forbidden', '2段目の一覧は権限設定者だけが見られます。'));
    return adminView(identity);
  });

  app.post('/api/auth/admin/mfa/remove', async (request, reply) => {
    const body = adminRemoveBody.safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send(fail('validation', '本人からの依頼であることを確かめたことにチェックを入れ、あなたのパスワードを入力してください。'));
    const token = d.requireToken(request, reply);
    if (!token) return reply;
    const identity = d.identityOf(request)!;
    if (!identity.admin) return reply.code(403).send(fail('forbidden', '2段目を解除できるのは権限設定者だけです。'));
    if (!d.limiter.allow(d.clientKey(request))) return reply.code(429).send(fail('rate_limited', '試行が続いたため、しばらく待ってから再試行してください。'));
    try {
      const { notice } = await d.service.adminRemoveMfa({ sessionToken: token, password: body.data.password, account: body.data.account, client: d.clientKey(request) });
      const response: MfaAdminRemoveResponse = { ...adminView(identity), notice };
      return response;
    } catch (err) {
      return mfaError(reply, err);
    }
  });
}
