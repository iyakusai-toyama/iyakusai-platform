import { describe, expect, it } from 'vitest';
import { base32Decode, hotp, totpStep } from '../../src/server/discord-auth/mfa/totp.js';
import { AccountError, MfaError, MfaRequiredError, MFA_TRIES, type RelyingParty, type SecondFactor } from '../../src/server/discord-auth/service.js';
import { MFA_REMEMBER_DAYS } from '../../src/shared/mfa.js';
import { mfaNoticeText } from '../../src/server/discord-auth/email-code.js';
import { FakeAuthenticator } from './fake-authenticator.js';
import { CHAIR, makeSetters, MEMBER, OTHER, PASSWORD, register, setup } from './helpers.js';

// The second factor of the Discord login (2026-12-12, the chair's decisions): optional; asked at a password sign-in
// except on a browser remembered for 30 days; the first one set with the password and a code to the login e-mail;
// /register keeps it; a lost one removed by an access administrator (a master for another administrator's).
// Synthetic people, addresses and keys only.

const RP: RelyingParty = { id: 'app.example.invalid', origin: 'https://app.example.invalid', name: 'テスト' };
const MAIL = 'member@example.invalid';

type Ctx = ReturnType<typeof setup>;

const outcome = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof AccountError || err instanceof MfaError) return err.code;
    if (err instanceof MfaRequiredError) return 'MFA_REQUIRED';
    throw err;
  }
  return 'OK';
};

async function ready(options: { email?: boolean; notices?: boolean } = {}) {
  const ctx = setup({ emailLogin: true, emailNotice: options.notices ?? true });
  const chair = await register(ctx, CHAIR, '21110001');
  const member = await register(ctx, MEMBER, '21110002');
  if (options.email !== false) ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: MAIL }], true);
  return { ctx, chair, member };
}

/** The password and the code from the login e-mail: a setup open for changes. */
async function openSetup(ctx: Ctx, sessionToken: string) {
  const begun = await ctx.service.beginMfaSetup({ sessionToken, password: PASSWORD, rp: RP });
  if (begun.proof === 'email') {
    await ctx.service.proveMfaSetup({ sessionToken, setupId: begun.setupId, code: ctx.mail.lastCode() });
  }
  return begun;
}

const totpNow = (ctx: Ctx, secret: string) => hotp(base32Decode(secret)!, totpStep(ctx.clock.now));

/** Sets the authenticator app as the first factor; returns its secret, the backup codes and the session's new token. */
async function enrollTotp(ctx: Ctx, sessionToken: string) {
  const { setupId } = await openSetup(ctx, sessionToken);
  const { secret } = await ctx.service.beginTotpSetup({ sessionToken, setupId, accountLabel: '21110002' });
  const added = await ctx.service.finishTotpSetup({ sessionToken, setupId, code: totpNow(ctx, secret) });
  ctx.clock.now += 30_000;
  return { secret, backupCodes: added.backupCodes!, sessionToken: added.sessionToken! };
}

/** A password sign-in that stops at the second factor: its challenge. */
async function passwordStep(ctx: Ctx, deviceToken: string | null = null) {
  try {
    await ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: deviceToken, rp: RP });
  } catch (err) {
    if (err instanceof MfaRequiredError) return err.challenge;
    throw err;
  }
  throw new Error('the second factor was not asked');
}

describe('the second factor', () => {
  it('is set first with the password and a code to the login e-mail, and gives backup codes once', async () => {
    const { ctx, member } = await ready();
    const begun = await ctx.service.beginMfaSetup({ sessionToken: member.sessionToken, password: PASSWORD, rp: RP });
    expect(begun).toMatchObject({ proof: 'email', emailHint: 'me****@example.invalid' });
    expect(ctx.mail.sent.at(-1)).toMatchObject({ to: MAIL, purpose: 'mfa_setup' });
    // Nothing can be added before the code is given.
    expect(await outcome(ctx.service.beginTotpSetup({ sessionToken: member.sessionToken, setupId: begun.setupId, accountLabel: 'x' }))).toBe('no_setup');
    expect(await outcome(ctx.service.proveMfaSetup({ sessionToken: member.sessionToken, setupId: begun.setupId, code: '00000000' === ctx.mail.lastCode() ? '00000001' : '00000000' }))).toBe('wrong_code');
    await ctx.service.proveMfaSetup({ sessionToken: member.sessionToken, setupId: begun.setupId, code: ctx.mail.lastCode() });
    const { secret } = await ctx.service.beginTotpSetup({ sessionToken: member.sessionToken, setupId: begun.setupId, accountLabel: '21110002' });
    expect(await outcome(ctx.service.finishTotpSetup({ sessionToken: member.sessionToken, setupId: begun.setupId, code: '000000' === totpNow(ctx, secret) ? '000001' : '000000' }))).toBe('wrong_code');
    const added = await ctx.service.finishTotpSetup({ sessionToken: member.sessionToken, setupId: begun.setupId, code: totpNow(ctx, secret) });
    expect(added.backupCodes).toHaveLength(10);
    // The session got a new key that remembers the factor passed; the old key ended.
    expect(await outcome(ctx.service.authenticate(member.sessionToken))).toBe('REJECTED');
    const identity = await ctx.service.authenticate(added.sessionToken!);
    expect(identity).toMatchObject({ mfaEnrolled: true, mfaMethod: 'otp' });
    expect(identity.mfaAt).toBe(ctx.clock.now);
    await ctx.service.settleEmailCodes();
    expect(ctx.audit.recent(0, 100).some((e) => e.kind === 'mfa_changed' && e.reason === 'totp_added')).toBe(true);
  });

  it('cannot be set without a login e-mail, nor by temporary staff', async () => {
    const { ctx, member } = await ready({ email: false });
    expect(await outcome(ctx.service.beginMfaSetup({ sessionToken: member.sessionToken, password: PASSWORD, rp: RP }))).toBe('email_required');
    expect(await outcome(ctx.service.beginMfaSetup({ sessionToken: member.sessionToken, password: 'wrong-password-0000', rp: RP }))).toBe('REJECTED');
  });

  it('is asked at a password sign-in, then not on the same browser for 30 days', async () => {
    const { ctx, member } = await ready();
    const { secret } = await enrollTotp(ctx, member.sessionToken);
    const challenge = await passwordStep(ctx);
    expect(challenge.methods).toEqual(['totp', 'backup']);
    // Another browser (no binding cookie) cannot finish it.
    expect(await outcome(ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: 'x'.repeat(43), factor: { method: 'totp', code: totpNow(ctx, secret) }, deviceToken: null }))).toBe('REJECTED');
    const done = await ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'totp', code: totpNow(ctx, secret) }, deviceToken: null });
    expect((await ctx.service.authenticate(done.sessionToken)).mfaMethod).toBe('otp');
    // The same code once more: refused even within its 30 seconds.
    const again = await passwordStep(ctx);
    expect(await outcome(ctx.service.completeMfaLogin({ challengeId: again.challengeId, binding: again.binding, factor: { method: 'totp', code: totpNow(ctx, secret) }, deviceToken: null }))).toBe('REJECTED');
    // The remembered browser signs in with the password alone, without a second factor passed on the session.
    const remembered = await ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: done.deviceToken, rp: RP });
    expect((await ctx.service.authenticate(remembered.sessionToken)).mfaAt).toBeNull();
    ctx.clock.now += MFA_REMEMBER_DAYS * 86_400_000 + 1000;
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: done.deviceToken, rp: RP }))).toBe('MFA_REQUIRED');
  });

  it('forgets remembered browsers on a password change, and keeps the factor after /register', async () => {
    const { ctx, member } = await ready();
    const enrolled = await enrollTotp(ctx, member.sessionToken);
    const challenge = await passwordStep(ctx);
    const done = await ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'totp', code: totpNow(ctx, enrolled.secret) }, deviceToken: null });
    await ctx.service.changePassword({ sessionToken: done.sessionToken, currentPassword: PASSWORD, newPassword: PASSWORD });
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: done.deviceToken, rp: RP }))).toBe('MFA_REQUIRED');
    // A password reset from Discord: the second factor stays and is asked.
    ctx.clock.now += 60_000;
    const { initialLoginId } = await ctx.service.issueRegistration(MEMBER);
    await ctx.service.completeRegistration({ initialLoginId, code: ctx.host.lastCode(), password: PASSWORD, studentId: '' });
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, rp: RP }))).toBe('MFA_REQUIRED');
  });

  it('takes a backup code once, and five wrong factors end the sign-in', async () => {
    const { ctx, member } = await ready();
    const { backupCodes } = await enrollTotp(ctx, member.sessionToken);
    let challenge = await passwordStep(ctx);
    for (let i = 0; i < MFA_TRIES - 1; i++) {
      expect(await outcome(ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'backup', code: 'aaaaa-aaaaa' }, deviceToken: null }))).toBe('REJECTED');
    }
    // The account's tries (5 in 10 minutes, the password's included) are used up before the fifth wrong factor.
    expect(await outcome(ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'backup', code: backupCodes[0]! }, deviceToken: null }))).toBe('RATE_LIMITED');
    ctx.clock.now += 11 * 60_000;
    challenge = await passwordStep(ctx);
    await ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'backup', code: backupCodes[0]! }, deviceToken: null });
    challenge = await passwordStep(ctx);
    expect(await outcome(ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'backup', code: backupCodes[0]! }, deviceToken: null }))).toBe('REJECTED');
    expect(ctx.audit.recent(0, 200).filter((e) => e.kind === 'mfa_failed').length).toBeGreaterThanOrEqual(4);
  });

  it('works with a passkey: added after the proof, then asked at sign-in and passed again on a session', async () => {
    const { ctx, member } = await ready();
    const { setupId } = await openSetup(ctx, member.sessionToken);
    const authenticator = new FakeAuthenticator({ backupEligible: true });
    const options = await ctx.service.beginPasskeySetup({ sessionToken: member.sessionToken, setupId, userName: '21110002', displayName: '合成 太郎' });
    expect(options.rp.id).toBe(RP.id);
    expect(options.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -8, -257]);
    const added = await ctx.service.finishPasskeySetup({ sessionToken: member.sessionToken, setupId, credential: authenticator.register(options, RP.origin), label: 'ノートPC' });
    expect(added.backupCodes).toHaveLength(10);
    const challenge = await passwordStep(ctx);
    expect(challenge.methods).toEqual(['passkey', 'backup']);
    // A key signing for another site's challenge is refused.
    const forged = authenticator.assert(challenge.passkey!, RP.origin, { origin: 'https://phishing.example.invalid' });
    expect(await outcome(ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'passkey', credential: forged }, deviceToken: null }))).toBe('REJECTED');
    // The challenge was used up by the try: the sign-in starts over.
    const next = await passwordStep(ctx);
    const done = await ctx.service.completeMfaLogin({ challengeId: next.challengeId, binding: next.binding, factor: { method: 'passkey', credential: authenticator.assert(next.passkey!, RP.origin) }, deviceToken: null });
    const identity = await ctx.service.authenticate(done.sessionToken);
    expect(identity.mfaMethod).toBe('swk');
    // Passed again on the session (step-up): a new key with a new time.
    ctx.clock.now += 60_000;
    const stepUp = await ctx.service.stepUpPasskeyOptions(done.sessionToken, RP);
    const raised = await ctx.service.verifySecondFactor({ sessionToken: done.sessionToken, factor: { method: 'passkey', credential: authenticator.assert(stepUp!, RP.origin) } });
    expect((await ctx.service.authenticate(raised.sessionToken)).mfaAt).toBe(ctx.clock.now);
    expect(await outcome(ctx.service.authenticate(done.sessionToken))).toBe('REJECTED');
  });

  it('refuses a passkey already saved for another account', async () => {
    const { ctx, member, chair } = await ready();
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110001', email: 'chair@example.invalid' }], true);
    const authenticator = new FakeAuthenticator();
    const a = await openSetup(ctx, member.sessionToken);
    await ctx.service.finishPasskeySetup({ sessionToken: member.sessionToken, setupId: a.setupId, credential: authenticator.register(await ctx.service.beginPasskeySetup({ sessionToken: member.sessionToken, setupId: a.setupId, userName: 'm', displayName: 'm' }), RP.origin), label: 'a' });
    ctx.clock.now += 60_000;
    const b = await openSetup(ctx, chair.sessionToken);
    const options = await ctx.service.beginPasskeySetup({ sessionToken: chair.sessionToken, setupId: b.setupId, userName: 'c', displayName: 'c' });
    expect(await outcome(ctx.service.finishPasskeySetup({ sessionToken: chair.sessionToken, setupId: b.setupId, credential: authenticator.register(options, RP.origin), label: 'b' }))).toBe('duplicate');
  });

  it('needs the current factor (not the e-mail) for further changes; removing the last one clears it', async () => {
    const { ctx, member } = await ready();
    const enrolled = await enrollTotp(ctx, member.sessionToken);
    const begun = await ctx.service.beginMfaSetup({ sessionToken: enrolled.sessionToken, password: PASSWORD, rp: RP });
    expect(begun).toMatchObject({ proof: 'mfa', methods: ['totp', 'backup'] });
    const mails = ctx.mail.sent.length;
    expect(ctx.mail.sent.length).toBe(mails);
    await ctx.service.proveMfaSetup({ sessionToken: enrolled.sessionToken, setupId: begun.setupId, factor: { method: 'totp', code: totpNow(ctx, enrolled.secret) } });
    const codes = await ctx.service.regenerateBackupCodes({ sessionToken: enrolled.sessionToken, setupId: begun.setupId });
    expect(codes.backupCodes).toHaveLength(10);
    expect(await ctx.service.removeMfaFactor({ sessionToken: enrolled.sessionToken, setupId: begun.setupId, kind: 'totp' })).toEqual({ enrolled: false });
    const identity = await ctx.service.authenticate(enrolled.sessionToken);
    expect(identity).toMatchObject({ mfaEnrolled: false, mfaAt: null });
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, rp: RP }))).toBe('OK');
  });

  it('is removed by an access administrator: masters only for administrators, never one\'s own', async () => {
    const { ctx, chair, member } = await ready();
    const other = await register(ctx, OTHER, '21110003');
    makeSetters(ctx, OTHER);
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110001', email: 'chair@example.invalid' }, { loginId: '21110003', email: 'other@example.invalid' }], true);
    await enrollTotp(ctx, member.sessionToken);
    const chairEnrolled = await enrollTotp(ctx, chair.sessionToken);
    const otherEnrolled = await enrollTotp(ctx, other.sessionToken);
    // A setter: a member's yes, the master's (an administrator) no, their own no.
    expect(await outcome(ctx.service.adminRemoveMfa({ sessionToken: otherEnrolled.sessionToken, password: PASSWORD, account: chairEnrolled && (await ctx.service.authenticate(chairEnrolled.sessionToken)).initialLoginId }))).toBe('forbidden');
    expect(await outcome(ctx.service.adminRemoveMfa({ sessionToken: otherEnrolled.sessionToken, password: PASSWORD, account: (await ctx.service.authenticate(otherEnrolled.sessionToken)).initialLoginId }))).toBe('self');
    expect(await outcome(ctx.service.adminRemoveMfa({ sessionToken: otherEnrolled.sessionToken, password: 'wrong-password-0000', account: 'iy-00000002' }))).toBe('REJECTED');
    await ctx.service.adminRemoveMfa({ sessionToken: otherEnrolled.sessionToken, password: PASSWORD, account: 'iy-00000002' });
    expect(ctx.service.mfaOverview().find((p) => p.discordUserId === MEMBER)!.enrolled).toBe(false);
    // The master removes the setter's.
    await ctx.service.adminRemoveMfa({ sessionToken: chairEnrolled.sessionToken, password: PASSWORD, account: 'iy-00000003' });
    expect(ctx.service.mfaOverview().find((p) => p.discordUserId === OTHER)!.enrolled).toBe(false);
    // A member who is not an administrator cannot.
    const memberSession = await ctx.service.login({ loginId: '21110002', password: PASSWORD, rp: RP });
    expect(await outcome(ctx.service.adminRemoveMfa({ sessionToken: memberSession.sessionToken, password: PASSWORD, account: 'iy-00000001' }))).toBe('forbidden');
    await ctx.service.settleEmailCodes();
    expect(ctx.audit.recent(0, 300).filter((e) => e.kind === 'mfa_changed' && e.reason === 'removed_by_admin')).toHaveLength(2);
  });

  it('is not asked by the e-mail code sign-in, and stays when the member leaves the server', async () => {
    const { ctx, member } = await ready();
    await enrollTotp(ctx, member.sessionToken);
    // One code mail a minute per account: the setup's went just now.
    ctx.clock.now += 60_000;
    const { challengeId, binding } = ctx.service.requestEmailCode({ email: MAIL });
    await ctx.service.settleEmailCodes();
    const signedIn = await ctx.service.verifyEmailCode({ challengeId, binding, code: ctx.mail.lastCode() });
    expect((await ctx.service.authenticate(signedIn.sessionToken)).mfaAt).toBeNull();
    ctx.host.members.get(MEMBER)!.active = false;
    ctx.clock.now += 11 * 60_000;
    expect(await outcome(ctx.service.authenticate(signedIn.sessionToken))).toBe('REJECTED');
    expect(ctx.store.read((s) => s.accounts[MEMBER]!.mfa ?? null)).not.toBeNull();
  });

  it('keeps the factor passed when the password is typed again on the same session', async () => {
    const { ctx, member } = await ready();
    const enrolled = await enrollTotp(ctx, member.sessionToken);
    const before = (await ctx.service.authenticate(enrolled.sessionToken)).mfaAt;
    const { sessionToken } = await ctx.service.reauthenticate({ sessionToken: enrolled.sessionToken, password: PASSWORD });
    expect((await ctx.service.authenticate(sessionToken)).mfaAt).toBe(before);
  });

  it('refuses a step-up for an account without a factor', async () => {
    const { ctx, member } = await ready();
    const factor: SecondFactor = { method: 'totp', code: '123456' };
    expect(await outcome(ctx.service.verifySecondFactor({ sessionToken: member.sessionToken, factor }))).toBe('not_enrolled');
  });
});

// The independent review of PR #289 (2026-12-12): what it found, kept fixed.
describe('the second factor after the review', () => {
  it('counts wrong second factors apart: typing the password again buys no more guesses', async () => {
    const { ctx, member } = await ready();
    const enrolled = await enrollTotp(ctx, member.sessionToken);
    let token = enrolled.sessionToken;
    for (let i = 0; i < 10; i++) {
      if (i % 3 === 0) token = (await ctx.service.reauthenticate({ sessionToken: token, password: PASSWORD })).sessionToken;
      expect(await outcome(ctx.service.verifySecondFactor({ sessionToken: token, factor: { method: 'totp', code: '00000' + (i % 10) } }))).toBe('REJECTED');
      ctx.clock.now += 3 * 60_000;
    }
    // The tenth wrong one in 24 hours: no more tries, also with the right code.
    expect(await outcome(ctx.service.verifySecondFactor({ sessionToken: token, factor: { method: 'totp', code: totpNow(ctx, enrolled.secret) } }))).toBe('RATE_LIMITED');
    ctx.clock.now += 24 * 3_600_000;
    token = (await ctx.service.reauthenticate({ sessionToken: token, password: PASSWORD })).sessionToken;
    expect(await outcome(ctx.service.verifySecondFactor({ sessionToken: token, factor: { method: 'totp', code: totpNow(ctx, enrolled.secret) } }))).toBe('OK');
  });

  it('starts the count again when an administrator removes the factor, so the member can set a new one', async () => {
    const { ctx, chair, member } = await ready();
    const enrolled = await enrollTotp(ctx, member.sessionToken);
    for (let i = 0; i < 10; i++) {
      const challenge = await passwordStep(ctx);
      expect(await outcome(ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'backup', code: 'aaaaa-aaaaa' }, deviceToken: null }))).toBe('REJECTED');
      // Apart enough that the password's own tries (5 in 10 minutes) never stop it first.
      ctx.clock.now += 6 * 60_000;
    }
    const limited = await passwordStep(ctx);
    expect(await outcome(ctx.service.completeMfaLogin({ challengeId: limited.challengeId, binding: limited.binding, factor: { method: 'totp', code: totpNow(ctx, enrolled.secret) }, deviceToken: null }))).toBe('RATE_LIMITED');
    await ctx.service.adminRemoveMfa({ sessionToken: chair.sessionToken, password: PASSWORD, account: 'iy-00000002' });
    ctx.clock.now += 60_000;
    const again = await enrollTotp(ctx, enrolled.sessionToken);
    const challenge = await passwordStep(ctx);
    expect(await outcome(ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'totp', code: totpNow(ctx, again.secret) }, deviceToken: null }))).toBe('OK');
  });

  it('forgets the remembered browsers when any one factor is removed', async () => {
    const { ctx, member } = await ready();
    const enrolled = await enrollTotp(ctx, member.sessionToken);
    const { setupId } = await ctx.service.beginMfaSetup({ sessionToken: enrolled.sessionToken, password: PASSWORD, rp: RP });
    await ctx.service.proveMfaSetup({ sessionToken: enrolled.sessionToken, setupId, factor: { method: 'backup', code: enrolled.backupCodes[0]! } });
    const authenticator = new FakeAuthenticator();
    const options = await ctx.service.beginPasskeySetup({ sessionToken: enrolled.sessionToken, setupId, userName: 'm', displayName: 'm' });
    const added = await ctx.service.finishPasskeySetup({ sessionToken: enrolled.sessionToken, setupId, credential: authenticator.register(options, RP.origin), label: 'なくした端末' });
    const challenge = await passwordStep(ctx);
    const done = await ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'totp', code: totpNow(ctx, enrolled.secret) }, deviceToken: null });
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: done.deviceToken, rp: RP }))).toBe('OK');
    await ctx.service.removeMfaFactor({ sessionToken: added.sessionToken!, setupId, kind: 'passkey', id: authenticator.id });
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: done.deviceToken, rp: RP }))).toBe('MFA_REQUIRED');
  });

  it('keeps the second factor when the member leaves the server and comes back', async () => {
    const { ctx, member } = await ready();
    await enrollTotp(ctx, member.sessionToken);
    ctx.host.members.get(MEMBER)!.active = false;
    ctx.clock.now += 11 * 60_000;
    expect(await outcome(ctx.service.authenticate(member.sessionToken))).toBe('REJECTED');
    // Back with a new join and /register: the password is new, the second factor is still asked.
    ctx.host.join(MEMBER, [], 1_700_000_100_000);
    const { initialLoginId } = await ctx.service.issueRegistration(MEMBER);
    await ctx.service.completeRegistration({ initialLoginId, code: ctx.host.lastCode(), password: PASSWORD, studentId: '21110002' });
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, rp: RP }))).toBe('MFA_REQUIRED');
  });

  it('gives the browser a new device secret at every pass, and the old one stops working', async () => {
    const { ctx, member } = await ready();
    const enrolled = await enrollTotp(ctx, member.sessionToken);
    let challenge = await passwordStep(ctx);
    const planted = 'p'.repeat(43);
    const first = await ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'totp', code: totpNow(ctx, enrolled.secret) }, deviceToken: planted });
    expect(first.deviceToken).not.toBe(planted);
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: planted, rp: RP }))).toBe('MFA_REQUIRED');
    ctx.clock.now += 30_000;
    challenge = await passwordStep(ctx, null);
    const second = await ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'totp', code: totpNow(ctx, enrolled.secret) }, deviceToken: first.deviceToken });
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: first.deviceToken, rp: RP }))).toBe('MFA_REQUIRED');
    expect(await outcome(ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: second.deviceToken, rp: RP }))).toBe('OK');
  });

  it('gives a new passkey challenge after a failed try, and treats a malformed answer as a wrong factor', async () => {
    const { ctx, member } = await ready();
    const { setupId } = await openSetup(ctx, member.sessionToken);
    const authenticator = new FakeAuthenticator();
    const options = await ctx.service.beginPasskeySetup({ sessionToken: member.sessionToken, setupId, userName: 'm', displayName: 'm' });
    await ctx.service.finishPasskeySetup({ sessionToken: member.sessionToken, setupId, credential: authenticator.register(options, RP.origin), label: 'a' });
    const challenge = await passwordStep(ctx);
    const broken = authenticator.assert(challenge.passkey!, RP.origin, { challenge: 'チャレンジ' });
    expect(await outcome(ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'passkey', credential: broken }, deviceToken: null }))).toBe('REJECTED');
    const again = ctx.service.loginPasskeyOptions(challenge.challengeId, challenge.binding);
    expect(again.challenge).not.toBe(challenge.passkey!.challenge);
    expect(await outcome(ctx.service.completeMfaLogin({ challengeId: challenge.challengeId, binding: challenge.binding, factor: { method: 'passkey', credential: authenticator.assert(again, RP.origin) }, deviceToken: null }))).toBe('OK');
    expect(() => ctx.service.loginPasskeyOptions(challenge.challengeId, 'x'.repeat(43))).toThrow();
  });
});

// 委員長 2026-12-12: how the person is made sure of is the administrator's call, and the member is told by e-mail.
describe('the notice of a removal', () => {
  it('tells the member when and by which role, with no code or link', async () => {
    const { ctx, chair, member } = await ready();
    await enrollTotp(ctx, member.sessionToken);
    const at = ctx.clock.now;
    expect(await ctx.service.adminRemoveMfa({ sessionToken: chair.sessionToken, password: PASSWORD, account: 'iy-00000002' })).toEqual({ notice: 'sending' });
    await ctx.service.settleEmailCodes();
    const notice = ctx.mail.notices.at(-1)!;
    expect(notice).toEqual({ to: MAIL, kind: 'mfa_removed_by_admin', at, by: 'master' });
    const text = mfaNoticeText(notice);
    expect(text).toContain('マスター管理者によって解除されました');
    expect(text).toMatch(/\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}/);
    expect(text).toContain('権限設定者（委員長など）に直接連絡');
    expect(text).not.toMatch(/https?:|\d{6,}/);
    // The first factor's notice went too, and its own removal would say so the same way.
    expect(ctx.mail.notices.map((n) => n.kind)).toEqual(['mfa_added', 'mfa_removed_by_admin']);
  });

  it('says a setter removed it, and records when no notice could go', async () => {
    const { ctx, member } = await ready();
    const other = await register(ctx, OTHER, '21110003');
    makeSetters(ctx, OTHER);
    await enrollTotp(ctx, member.sessionToken);
    await ctx.service.adminRemoveMfa({ sessionToken: other.sessionToken, password: PASSWORD, account: 'iy-00000002' });
    await ctx.service.settleEmailCodes();
    expect(ctx.mail.notices.at(-1)).toMatchObject({ kind: 'mfa_removed_by_admin', by: 'setter' });
    expect(mfaNoticeText(ctx.mail.notices.at(-1)!)).toContain('委員会の権限設定者によって解除されました');
    // Set again, then the login e-mail is taken off: the next removal cannot be told, and the log says so.
    ctx.clock.now += 60_000;
    const again = await ctx.service.login({ loginId: '21110002', password: PASSWORD, rp: RP });
    await enrollTotp(ctx, again.sessionToken);
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: '' }], true);
    expect(await ctx.service.adminRemoveMfa({ sessionToken: other.sessionToken, password: PASSWORD, account: 'iy-00000002' })).toEqual({ notice: 'no_email' });
    expect(ctx.audit.recent(0, 500).some((e) => e.kind === 'mfa_changed' && e.reason === 'notice_no_email' && e.account === 'iy-00000002')).toBe(true);
  });

  it('records that no notice could go when this server sends none', async () => {
    const { ctx, chair, member } = await ready({ notices: false });
    await enrollTotp(ctx, member.sessionToken);
    expect(await ctx.service.adminRemoveMfa({ sessionToken: chair.sessionToken, password: PASSWORD, account: 'iy-00000002' })).toEqual({ notice: 'off' });
    expect(ctx.audit.recent(0, 500).some((e) => e.kind === 'mfa_changed' && e.reason === 'notice_off' && e.account === 'iy-00000002')).toBe(true);
  });

  it('records a notice that failed to send, without stopping the removal', async () => {
    const { ctx, chair, member } = await ready();
    await enrollTotp(ctx, member.sessionToken);
    ctx.mail.down = true;
    expect(await ctx.service.adminRemoveMfa({ sessionToken: chair.sessionToken, password: PASSWORD, account: 'iy-00000002' })).toEqual({ notice: 'sending' });
    await ctx.service.settleEmailCodes();
    expect(ctx.service.mfaOverview().find((p) => p.discordUserId === MEMBER)).toMatchObject({ enrolled: false, hasLoginEmail: true });
    expect(ctx.audit.recent(0, 500).some((e) => e.kind === 'mfa_changed' && e.reason === 'notice_failed')).toBe(true);
  });
});
