import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { SessionResponse } from '../../shared/api';
import { api } from '../api';
import { confirmEnded, useConfirm } from '../confirm';
import { passkeysSupported } from '../passkey';
import { ConfirmForm } from './ConfirmForm';

/**
 * 会計 and 連絡先 behind the person's confirmation of the last 12 hours (2026-12-25). Locked when the tab is opened: the
 * screen is not loaded. Locked while in use: the screen is hidden, not thrown away, so what was being typed is there
 * after the confirmation. Nothing is asked where the server says nothing about it (the demo, another sign-in).
 */
export function ConfirmGate({ what, onConfirmed, onSignedOut, children }: { what: string; onConfirmed: () => void; onSignedOut: () => void; children: ReactNode }) {
  const confirm = useConfirm();
  const until = confirm?.until ?? null;
  const locked = until === 0;
  const [opened, setOpened] = useState(!locked);
  if (!locked && !opened) setOpened(true);

  // At the end of the hours (a device woken from sleep: when it is looked at again) the server is asked before locking:
  // the person may have confirmed in another tab. Out of reach, it locks.
  const signedOut = useRef(onSignedOut);
  useEffect(() => {
    signedOut.current = onSignedOut;
  });
  useEffect(() => {
    if (until === null) return;
    const ask = () => {
      api<SessionResponse>('GET', '/api/session').then((s) => {
        if (!s.user) signedOut.current();
      }, confirmEnded);
    };
    const seen = () => {
      if (document.visibilityState === 'visible' && Date.now() >= until) ask();
    };
    const timer = until > 0 ? window.setTimeout(ask, Math.max(0, until - Date.now())) : undefined;
    document.addEventListener('visibilitychange', seen);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', seen);
    };
  }, [until]);

  // The place the keyboard was in the screen, given back after a lock while in use.
  const content = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const wasLocked = useRef(locked);
  useEffect(() => {
    if (wasLocked.current && !locked && lastFocus.current?.isConnected) lastFocus.current.focus();
    wasLocked.current = locked;
  }, [locked]);

  return (
    <>
      {locked && confirm && (
        <div className="layout home-layout">
          <main className="main confirm-gate" aria-labelledby="confirm-gate-title" data-testid="confirm-gate">
            <h2 id="confirm-gate-title">{what}を開くには本人確認が必要です</h2>
            {opened ? (
              <p role="status">
                前の確認から {confirm.hours} 時間たったため、画面を隠しています。入力中の内容は残っているので、確認すると続きから操作できます。
              </p>
            ) : (
              <p className="hint">会計と連絡先は、{confirm.hours} 時間ごとに本人確認をします。一度確認すると、どちらも開けます。</p>
            )}
            <ConfirmForm submitLabel={`${what}を開く`} onDone={onConfirmed} testId="confirm-form" />
            {!confirm.passkey && passkeysSupported() && (
              <p className="hint">
                <a href="#/settings/mfa">設定 › 2段階認証</a> でパスキーを登録すると、パスワードの代わりに指紋や顔、PIN で開けます。
              </p>
            )}
          </main>
        </div>
      )}
      {opened && (
        <div ref={content} className="confirm-content" hidden={locked} onFocus={(e) => (lastFocus.current = e.target as HTMLElement)}>
          {children}
        </div>
      )}
    </>
  );
}
