import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CLAIM_DEADLINE_DAYS_DEFAULT, CLAIM_NO_RECEIPT_RULES, CLAIM_RULE_LIMITS, validateClaimRules, type ClaimNoReceiptRule, type ClaimRules } from '../../../shared/books-claims.js';
import { DomainError } from '../../domain/types.js';
import { CashStore } from '../cash/store.js';
import type { BooksRouteContext } from '../context.js';
import type { BooksStore } from '../store.js';

// 立替の確認の決まり (2026-12-20, 記帳テスト N7): the days within which a claim is filed after the day paid (the
// committee's rule, 30 by default; 0: none), and what the screen says of a claim without a receipt. Kept in the books'
// settings with their own version (like 現金の設定), not in BooksSettings: an earlier image reads the book as before.
// They only change words on the screens (the form's line, the check's notes): no claim is refused or sent back by them.

const DAYS_KEY = 'claims.deadlineDays';
const NO_RECEIPT_KEY = 'claims.noReceipt';
const VERSION_KEY = 'claims.rulesVersion';

export function claimRules(store: BooksStore): ClaimRules {
  const days = store.setting<unknown>(DAYS_KEY, CLAIM_DEADLINE_DAYS_DEFAULT);
  const noReceipt = store.setting<unknown>(NO_RECEIPT_KEY, 'unset');
  return {
    deadlineDays: typeof days === 'number' && Number.isInteger(days) && days >= 0 && days <= CLAIM_RULE_LIMITS.deadlineDaysMax ? days : CLAIM_DEADLINE_DAYS_DEFAULT,
    noReceipt: CLAIM_NO_RECEIPT_RULES.includes(noReceipt as ClaimNoReceiptRule) ? (noReceipt as ClaimNoReceiptRule) : 'unset',
    version: store.setting<number>(VERSION_KEY, 1),
  };
}

/**
 * The money account a bank transfer of refunds leaves from (N6): 入金確認の入金先 (設定 › 記帳の決まり) when it is an
 * active money account that is not cash, else the only such account. Null when none is plain (the member chooses).
 */
export function transferMoneyAccountId(store: BooksStore): string | null {
  const cash = new Set(new CashStore(store).cashAccountIds());
  const bank = store.accounts().filter((a) => a.money === 1 && a.active === 1 && !cash.has(a.id));
  const deposit = store.setting<string | null>('depositMoneyAccountId', null);
  if (deposit && bank.some((a) => a.id === deposit)) return deposit;
  return bank.length === 1 ? bank[0]!.id : null;
}

export function registerClaimRulesRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  ctx.addHistoryText((h) => (h.action === 'claim_rules_updated' ? '立替の確認の決まりを変更しました' : null));

  app.get('/api/books/claims/rules', async (request): Promise<{ rules: ClaimRules }> => {
    ctx.viewer(request);
    return { rules: claimRules(store) };
  });

  app.put('/api/books/claims/rules', async (request): Promise<{ rules: ClaimRules }> => {
    const user = ctx.editor(request);
    const body = deps.parse(z.strictObject({ expectedVersion: z.number().int().min(1), rules: z.unknown() }), request.body);
    const input = ctx.checked(() => validateClaimRules(body.rules));
    store.tx(() => {
      if (claimRules(store).version !== body.expectedVersion) throw new DomainError('conflict', 'ほかの人が先に立替の確認の決まりを変更しました。再読み込みしてください。');
      store.setSetting(DAYS_KEY, input.deadlineDays);
      store.setSetting(NO_RECEIPT_KEY, input.noReceipt);
      store.setSetting(VERSION_KEY, body.expectedVersion + 1);
      store.addHistory('settings', 'claims', user.id, deps.clock(), 'claim_rules_updated', { deadlineDays: input.deadlineDays, noReceipt: input.noReceipt });
    });
    return { rules: claimRules(store) };
  });
}
