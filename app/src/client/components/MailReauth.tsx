import { ConfirmForm } from './ConfirmForm';

/**
 * Shown in place of the mail screens after `idleHours` without mail use on this device: the password or a passkey
 * opens mail again. Other screens (tasks, rental, settings) stay signed in.
 */
export function MailReauth({ idleHours, onDone }: { idleHours: number; onDone: () => void }) {
  return (
    <main className="main mail-reauth" aria-labelledby="mail-reauth-title" data-testid="mail-reauth">
      <h2 id="mail-reauth-title">メールを開くには本人確認が必要です</h2>
      <p className="hint">この端末で {idleHours} 時間メールを使っていなかったため、メールの画面をロックしています。</p>
      <ConfirmForm submitLabel="メールを開く" onDone={onDone} testId="mail-reauth-form" />
    </main>
  );
}
