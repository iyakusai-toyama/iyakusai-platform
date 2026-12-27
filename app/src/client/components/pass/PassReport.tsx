import { useCallback, useMemo } from 'react';
import { PASS_REPORT_FORM } from '../../../shared/pass-uses';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { FormFill } from '../print/FormFill';
import { passApi } from './passApi';

/**
 * 白パス › 使用報告書を作成 (`#/pass/<month>/report`): 入力して印刷 of the university's form with the month's reports on it
 * already. What is added or changed there stays on the form (this browser only): the reports are as the members wrote them.
 */
export function PassReport({ month, userName, onBack }: { month: string; userName: string; onBack: () => void }) {
  const loader = useLoader(useCallback((signal: AbortSignal) => passApi.month(month, signal), [month]));
  const uses = loader.data?.uses;
  const reported = useMemo(() => uses && { month, uses }, [month, uses]);
  if (reported) return <FormFill formId={PASS_REPORT_FORM} from="白パス" userName={userName} reported={reported} onBack={onBack} />;
  return (
    <>
      <div>
        <button type="button" className="secondary" onClick={onBack}>
          ← 白パスに戻る
        </button>
      </div>
      <LoadStatus loader={loader} what="使用報告" />
    </>
  );
}
