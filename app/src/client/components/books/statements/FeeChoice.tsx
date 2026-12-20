import { yen } from '../../../../shared/books';
import { STATEMENT_FEE_ACCOUNT_NAME } from '../../../../shared/books-statements';

// 記帳テストの指摘 N11 (2026-12-20): a payment the payer took the bank's fee off (請求 5,000円・入金 4,560円), confirmed
// with its shortfall accepted, was booked as a 収入 of 4,560円 — 予算と実績 then counted the 出展料 at 4,560円. The
// difference can be booked as 支払手数料: the 収入 is the invoice's amount and the 支払手数料 the difference, two
// transactions tied to the bank line together. The same choice on 銀行明細's「請求を選んで照合」and 請求管理's 確定.
// The default is to book it so (AI の判断); a shortfall larger than a bank's fee is not offered (a discount or money
// not paid), nor is it without an active 支払手数料 (then it is said that the 収入 stays what came in).

export function FeeChoice({
  shortYen,
  lineYen,
  remainingYen,
  feeAccount,
  on,
  onChange,
  testId,
}: {
  shortYen: number;
  lineYen: number;
  remainingYen: number;
  /** Whether an active 支払手数料 is there. */
  feeAccount: boolean;
  on: boolean;
  onChange: (on: boolean) => void;
  testId: string;
}) {
  if (!feeAccount) {
    return <p className="hint">{`科目に「${STATEMENT_FEE_ACCOUNT_NAME}」が無いので、差額は分けずに、入金の額 ${yen(lineYen)} を収入として記帳します。`}</p>;
  }
  return (
    <label className="stmt-check-line">
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} data-testid={testId} />
      {`差額 ${yen(shortYen)} を${STATEMENT_FEE_ACCOUNT_NAME}（支出）として記帳する`}
      <span className="hint">
        {on
          ? `収入 ${yen(remainingYen)}（請求の額）と${STATEMENT_FEE_ACCOUNT_NAME} ${yen(shortYen)} の 2 つの取引にして、入金 ${yen(lineYen)} の行と結びます。予算と実績では、請求の科目が請求の額で数えられます。`
          : `差額は分けずに、入金の額 ${yen(lineYen)} を収入として記帳します。`}
      </span>
    </label>
  );
}
