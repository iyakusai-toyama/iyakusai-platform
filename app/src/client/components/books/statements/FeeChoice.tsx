import { useId } from 'react';
import { yen } from '../../../../shared/books';
import { STATEMENT_FEE_ACCOUNT_NAME } from '../../../../shared/books-statements';
import { feeSized, TRANSFER_FEE_MAX } from '../../../../shared/payments';

// 記帳テストの指摘 N11 (2026-12-20): a payment the payer took the bank's fee off (請求 5,000円・入金 4,560円), confirmed
// with its shortfall accepted, was booked as a 収入 of 4,560円 — 予算と実績 then counted the 出展料 at 4,560円. The
// difference can be booked as 支払手数料: the 収入 is the invoice's amount and the 支払手数料 the difference, two
// transactions tied to the bank line together. The same choice on 銀行明細's「請求を選んで照合」and its candidates,
// 請求管理's 確定 and 入金から記帳. The default is to book it so (AI の判断, left to it by the chair: 「オススメで」) while the
// shortfall is of a bank fee's size (feeSized). A larger one may be a discount or money not paid: the default is not to
// split it, and it is said beside the choice, which stays the person's (2026-12-31). Without an active 支払手数料 it is
// said that the 収入 stays what came in.
//
// Two choices, not a box to tick (再試験 2026-12-20): with a box ticked by default, a tester told to "book the fee"
// pressed it and so took the tick off, and another pressed it to see what it meant. Each choice says what it books.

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
  /** The choice that splits (its `-no`: the one that does not). */
  testId: string;
}) {
  const name = useId();
  const usual = feeSized(shortYen);
  if (!feeAccount) {
    return <p className="hint">{`科目に「${STATEMENT_FEE_ACCOUNT_NAME}」が無いので、差額は分けずに、入金の額 ${yen(lineYen)} を収入として記帳します。`}</p>;
  }
  return (
    <fieldset className="stmt-fee-choice">
      <legend>{`帳簿への記帳のしかた（差額 ${yen(shortYen)}${usual ? '・振込手数料を引かれた分' : ''}）`}</legend>
      {!usual && (
        <p className="status warning" data-testid={`${testId}-large`}>
          {`差額が ${yen(TRANSFER_FEE_MAX)} を超えています。振込手数料としては大きいので、値引きや払い足りない分ではないか確かめてください。`}
        </p>
      )}
      <label className="stmt-check-line">
        <input type="radio" name={name} checked={on} onChange={() => onChange(true)} data-testid={testId} />
        {`分ける：収入 ${yen(remainingYen)}（請求の額）と${STATEMENT_FEE_ACCOUNT_NAME} ${yen(shortYen)}${usual ? '（おすすめ）' : ''}`}
        <span className="hint">予算と実績では、請求の科目が請求の額で数えられます。2 つの取引にして、入金の行と結び付けます。</span>
      </label>
      <label className="stmt-check-line">
        <input type="radio" name={name} checked={!on} onChange={() => onChange(false)} data-testid={`${testId}-no`} />
        {`分けない：入金の額 ${yen(lineYen)} の収入 1 件`}
      </label>
    </fieldset>
  );
}
