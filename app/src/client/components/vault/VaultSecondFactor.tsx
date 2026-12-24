import { useCallback, useEffect, useRef } from 'react';
import { ApiFailure, api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { SecondFactorForm } from '../SecondFactorForm';
import { factorKinds, type MfaEmailCodeSent, type MfaFactorKind, type MfaStatusResponse, type PasskeyRequestOptions, type SecondFactorInput } from '../../../shared/mfa';
import { closeVault, openVault } from './vaultApi';
import '../mfa.css';

type Need = { opened: string } | { needs: 'password' | 'enroll' } | { needs: 'second_factor'; methods: MfaFactorKind[] };

/**
 * Opens the book with the second factor (2026-12-24). It asks the server first: a factor passed a moment ago (at the
 * sign-in) opens the book without asking twice; a person without one is led to register it.
 */
export function VaultSecondFactor({ intro, onOpened, onPassword }: { intro: string; onOpened: (until: string) => void; onPassword: () => void }) {
  const load = useCallback(async (signal: AbortSignal): Promise<Need> => {
    const answer = await openVault();
    if (answer.opened) {
      // Left while the answer was on its way: nobody holds this opening.
      if (signal.aborted) closeVault();
      return { opened: answer.until };
    }
    if (answer.needs !== 'second_factor') return { needs: answer.needs };
    return { needs: 'second_factor', methods: factorKinds(await api<MfaStatusResponse>('GET', '/api/auth/mfa', undefined, signal)) };
  }, []);
  const loader = useLoader(load);
  const need = loader.data;

  // The answer is acted on once, with the callbacks of the latest render.
  const callbacks = useRef({ onOpened, onPassword });
  useEffect(() => {
    callbacks.current = { onOpened, onPassword };
  });
  useEffect(() => {
    if (!need) return;
    if ('opened' in need) callbacks.current.onOpened(need.opened);
    else if (need.needs === 'password') callbacks.current.onPassword();
  }, [need]);

  // Asked after a button elsewhere (次へ, the form's 登録 above it): into view, with the keyboard on its first control.
  const box = useRef<HTMLDivElement>(null);
  const asking = !!need && 'needs' in need && need.needs === 'second_factor';
  useEffect(() => {
    if (!asking) return;
    box.current?.querySelector<HTMLElement>('button, input')?.focus({ preventScroll: true });
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    box.current?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [asking]);

  const passFactor = async (factor: SecondFactorInput) => {
    await api('POST', '/api/auth/mfa/verify', { factor });
    const answer = await openVault();
    if (answer.opened) onOpened(answer.until);
    else if (answer.needs === 'password') onPassword();
    else throw new ApiFailure(409, null, '確認はできましたが、パスワード帳を開けませんでした。もう一度確認してください。');
  };

  if (need && 'needs' in need && need.needs === 'enroll') {
    return (
      <div className="vault-locked" data-testid="vault-enroll">
        <p>パスワード帳を開くには、2段階認証の登録が必要です。パスキーか認証アプリを登録してから、もう一度開いてください。</p>
        <a className="button" href="#/settings/mfa">
          2段階認証を登録
        </a>
      </div>
    );
  }
  if (need && 'needs' in need && need.needs === 'second_factor') {
    return (
      <div ref={box} className="account-form vault-reauth">
        <SecondFactorForm
          title="2段階認証"
          intro={<p>{intro}</p>}
          methods={need.methods}
          passkey={async () => (await api<{ passkey: PasskeyRequestOptions | null }>('POST', '/api/auth/mfa/verify/options', {})).passkey}
          onFactor={passFactor}
          sendEmailCode={() => api<MfaEmailCodeSent>('POST', '/api/auth/mfa/verify/email', {})}
          testId="vault-second-factor"
        />
      </div>
    );
  }
  return <LoadStatus loader={loader} what="2段階認証" compact />;
}
