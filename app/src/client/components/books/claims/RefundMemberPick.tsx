import { useCallback, useState } from 'react';
import type { ClaimantChoice } from '../../../../shared/books-claims';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { RefundAccountForm, type Account } from './RefundAccount';

// 返金先を代わりに登録 (会計の確定): for the member it was opened for (返金待ち, a claim), or for one chosen here from the
// committee (2026-12-31: before, only a member who had a claim could be reached). One's own is on 立替の申請 › 返金先.

type Member = { id: string; name: string };

export function RefundMemberPick({ member, onSaved, onCancel }: { member: Member | null; onSaved: (member: Member, account: Account) => void; onCancel: () => void }) {
  if (member) return <RefundAccountForm key={member.id} member={member} onSaved={(account) => onSaved(member, account)} onCancel={onCancel} />;
  return <Pick onSaved={onSaved} onCancel={onCancel} />;
}

function Pick({ onSaved, onCancel }: { onSaved: (member: Member, account: Account) => void; onCancel: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<{ claimants: ClaimantChoice[] }>('GET', '/api/books/claims/claimants', undefined, signal), []);
  const loader = useLoader(load);
  const [id, setId] = useState('');
  if (!loader.data) return <LoadStatus loader={loader} what="委員" />;
  const members = loader.data.claimants.filter((m) => !m.self);
  const chosen = members.find((m) => m.id === id) ?? null;
  return (
    <>
      <div className="pay-form">
        <label>
          返金先を代わりに登録する委員
          <select value={id} onChange={(e) => setId(e.target.value)} data-testid="refund-for-member">
            <option value="">選んでください</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
                {m.departments.length > 0 ? `（${m.departments.join('・')}）` : ''}
              </option>
            ))}
          </select>
        </label>
      </div>
      {chosen && <RefundAccountForm key={chosen.id} member={chosen} onSaved={(account) => onSaved(chosen, account)} onCancel={onCancel} />}
    </>
  );
}
