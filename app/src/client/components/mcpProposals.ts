import { bulletinAudienceLabel, bulletinPeriodLabel, type BulletinInput } from '../../shared/bulletin.js';
import { yen, type AccountView, type ClaimView } from '../../shared/books.js';
import type { ClaimRules, RefundSummary } from '../../shared/books-claims.js';
import { ORG_KIND_LABELS, type OrgView } from '../../shared/organizations.js';
import { INVOICE_STATE_LABELS, type AllocationView, type InvoiceInput, type InvoiceView } from '../../shared/payments.js';
import type { InvoiceBookedTx } from '../../shared/books-invoices.js';
import { ITEM_KIND_LABELS } from '../../shared/books-ledger.js';
import type { StatementCandidate, StatementLineView } from '../../shared/books-statements.js';
import type { TxDetailResponse } from '../../shared/books-ledger-tx.js';
import { CLOSE_STATE_LABELS, type MonthCloseView } from '../../shared/books-month-close.js';
import { parseRecipient, type MailApprovalDetail } from '../../shared/mailbox.js';
import { sendAtLabel } from '../../shared/mailSchedule.js';
import { screenMail } from '../../shared/mailScreen.js';
import { INVOICE_FIELDS, invoiceDraftOf, madeByLine, permissionLabel, RENTAL_LEVELS, rentalLevelOf, TX_FIELDS, txDraftOf, type McpAssignmentProposal, type McpHolder, type McpMailGrant, type McpPermissionProposal, type McpSettingProposal, type McpClaimProposal, type McpInvoiceProposal, type McpLineProposal, type McpMailProposal, type McpMonthProposal, type McpNewInvoiceProposal, type McpPaybackProposal, type McpTxDraft, type McpTxProposal, type McpUnreceiveProposal } from '../../shared/mcpProposals.js';
import type { AssignmentsResponse } from '../../shared/assignments.js';
import { FEATURE_SETTINGS_ITEM_LABELS, LINE_FREE_MONTHLY_MESSAGES, type FeatureSettingsResponse, type MinutesRetentionPreview, type RestrictedSenderPreview } from '../../shared/feature-settings.js';
import type { MailAccessResponse } from '../../shared/mailbox.js';
import type { AccountingAccessResponse } from '../../shared/payments.js';
import type { RentalAccessResponse } from '../../shared/rental-access.js';
import { daysToClaim, lateClaim, noReceiptText } from './books/claims/claimRule.js';

// What the member reads before they press an AI からの確認待ち (2027-01-01, McpProposalsPanel.tsx): whom it reaches first,
// then the rest, whole. Apart from React for the unit tests.

export interface ShownProposal {
  /** `strong`: what decides (whom it reaches, when). */
  rows: { label: string; value: string; strong?: true }[];
  text: string;
  /** What the mail screen's own checks would point out. */
  warnings: string[];
  /** Why it cannot be pressed here; null when it can. */
  blocked: string | null;
  /** What is ticked before the press. */
  says: string;
  press: string;
}

export function shownNotice(n: BulletinInput): ShownProposal {
  const audience = bulletinAudienceLabel(n.departments);
  return {
    rows: [
      { label: 'あて先', value: audience, strong: true },
      { label: '件名', value: `${n.title}${n.important ? '（重要）' : ''}` },
      { label: '掲載', value: bulletinPeriodLabel(n.startsOn, n.endsOn) },
    ],
    text: n.body || '（本文なし）',
    warnings: [],
    blocked: null,
    says: `この内容で、${audience}に向けて掲示板に出します。出すと、委員に知らせが届きます`,
    press: '掲示板に出す',
  };
}

/** `detail`: the mail as the server has it now, never as the AI told it. */
export function shownMail(b: McpMailProposal, detail: MailApprovalDetail, now: Date = new Date()): ShownProposal {
  const m = detail.message;
  const list = (label: string, values: string[]) => (values.length > 0 ? [{ label, value: values.join('、') }] : []);
  const rows: ShownProposal['rows'] = [{ label: '宛先', value: m.to.join('、'), strong: true }, ...list('CC', m.cc), ...list('BCC', m.bcc), { label: '差出人', value: `${detail.mailbox.name}（書いた人：${detail.authorName}）` }, { label: '件名', value: m.subject || '（件名なし）' }];
  const files = list('添付', detail.attachments.map((a) => a.filename));
  const stale = detail.version !== b.expectedVersion || detail.state !== 'pending' || !detail.canReview;
  const changed = 'このメールは、AI が用意したあとに変わったか、もう承認待ちではありません。ここからは実行できません。メールの画面で確かめるか、AI に用意し直すよう頼んでください。';
  if (b.kind === 'mail_return') {
    return {
      rows: [...rows, ...files, { label: '理由', value: b.comment, strong: true }],
      text: m.body,
      warnings: [],
      blocked: stale ? changed : null,
      says: 'この理由を付けて、書いた人に差し戻します。相手には届きません',
      press: '差し戻す',
    };
  }
  const when = b.sendAt ? sendAtLabel(b.sendAt, now) : null;
  const parsed = (values: string[]) => values.flatMap((v) => parseRecipient(v) ?? []);
  const warnings = stale
    ? []
    : screenMail({ subject: m.subject, body: m.body, to: parsed(m.to), cc: parsed(m.cc), replyTo: m.replyTo ? parseRecipient(m.replyTo) : null, fromAddress: detail.mailbox.address, fromName: '', attachments: detail.attachments.length, now })
        .filter((f) => f.level === 'warning')
        .map((f) => f.text);
  return {
    rows: [...rows, { label: '送る日時', value: when ?? '承認したらすぐ', strong: true }, ...files, ...(b.comment ? [{ label: '申し送り', value: b.comment }] : [])],
    text: m.body,
    warnings,
    blocked: stale ? changed : b.sendAt && Date.parse(b.sendAt) <= now.getTime() ? '送る日時を過ぎています。メールの画面で日時を選び直してください。' : null,
    says: `${warnings.length > 0 ? `注意 ${warnings.length} 件を確認したうえで、` : ''}この宛先と内容で、${when ? `${when} に委員会のアドレスから` : '委員会のアドレスからすぐ'}送信します`,
    press: when ? `承認して ${when} に送信` : '承認して送信',
  };
}

const CHANGED_BOOKS = 'AI が用意したあとに変わったか、もう済んでいます。ここからは実行できません。会計の画面で確かめるか、AI に用意し直すよう頼んでください。';

/** The claim as the server has it now. `accounts`: the 科目 of spending; `rules`: the committee's (立替の確認の決まり). */
export function shownClaim(b: McpClaimProposal, c: ClaimView, accounts: Pick<AccountView, 'id' | 'title'>[], rules: Pick<ClaimRules, 'deadlineDays' | 'noReceipt'>): ShownProposal {
  const undo = b.kind === 'claim_unapprove' || b.kind === 'claim_unpay';
  const stale = c.version !== b.expectedVersion || c.state !== (b.kind === 'claim_unapprove' ? 'approved' : b.kind === 'claim_unpay' ? 'paid' : 'submitted');
  const own = b.kind === 'claim_unapprove' ? false : b.kind === 'claim_unpay' ? c.mine : c.mine || c.recordedByMe === true;
  const rows: ShownProposal['rows'] = [
    { label: '申請した人', value: c.claimantName, strong: true },
    { label: '金額', value: yen(c.amountYen), strong: true },
    { label: '番号', value: c.number },
    { label: '払った日', value: c.spentOn },
    { label: '払った先', value: c.payee || '（なし）' },
    { label: '部局', value: c.department || '（なし）' },
    { label: '領収書', value: c.receipts.length > 0 ? `${c.receipts.length} 枚（${c.receipts.map((r) => r.name).join('、')}）` : 'なし' },
    ...(c.preapproval ? [{ label: '事前の承認', value: c.preapproval }] : []),
    ...(undo && c.accountTitle ? [{ label: '科目', value: c.accountTitle }] : []),
    ...(c.paidOn ? [{ label: '返金した日', value: `${c.paidOn}${c.paidFromTitle ? `（${c.paidFromTitle}）` : ''}` }] : []),
  ];
  const blocked = stale ? `この申請は、${CHANGED_BOOKS}` : own ? '自分の立替と、自分が代わりに登録した立替は、「会計の確定」の権限があるほかの人が行います。' : null;
  if (b.kind === 'claim_unapprove' || b.kind === 'claim_unpay') {
    const back = b.kind === 'claim_unpay' ? '返金待ち' : '確認待ち';
    return {
      rows: [...rows, { label: '理由', value: b.note, strong: true }],
      text: c.purpose,
      warnings: [],
      blocked,
      says: `${b.kind === 'claim_unpay' ? '返金済みにしたこと' : '承認'}を取り消して、${back}に戻します。帳簿の記録も取り消されます${b.kind === 'claim_unpay' ? '（渡したお金は戻りません）' : ''}`,
      press: b.kind === 'claim_unpay' ? '返金を取り消す' : '承認を取り消す',
    };
  }
  if (b.kind === 'claim_reject') {
    return { rows: [...rows, { label: '理由', value: b.note, strong: true }], text: c.purpose, warnings: [], blocked, says: `この理由を付けて、${c.claimantName}さんに差し戻します`, press: '差し戻す' };
  }
  const account = accounts.find((a) => a.id === b.accountId);
  const warnings = [
    ...(c.receipts.length === 0 ? [noReceiptText(rules.noReceipt)] : []),
    ...(lateClaim(daysToClaim(c.spentOn, c.submittedAt), rules.deadlineDays) ? [`払った日から ${rules.deadlineDays} 日を過ぎた申請です（委員会の決まり）。`] : []),
    ...(account && c.accountId && c.accountId !== b.accountId ? [`申請に付いている科目は「${c.accountTitle ?? '（なし）'}」です。AI は「${account.title}」を選びました。`] : []),
  ];
  return {
    rows: [...rows, { label: '科目', value: account?.title ?? '（見つかりません）', strong: true }],
    text: c.purpose,
    warnings: blocked ? [] : warnings,
    blocked: blocked ?? (account ? null : '科目が見つかりません。会計の画面で科目を選んで承認してください。'),
    says: `${warnings.length > 0 ? `注意 ${warnings.length} 件を確認したうえで、` : ''}${c.claimantName}さんの ${yen(c.amountYen)} を承認して、返金待ちとして帳簿に登録します`,
    press: '承認して帳簿に登録',
  };
}

export function shownVoid(b: Extract<McpTxProposal, { kind: 'tx_void' }>, { tx: t, link, closedThrough }: Pick<TxDetailResponse, 'tx' | 'link' | 'closedThrough'>): ShownProposal {
  const side = (title: string, value: string | null) => (value ? [{ label: title, value }] : []);
  const stale = t.version !== b.expectedVersion || t.voided;
  const closed = closedThrough !== null && (t.date <= closedThrough || (!t.itemId && t.accrualDate <= closedThrough));
  return {
    rows: [
      { label: '取引', value: `${t.number}（${t.kindLabel}）`, strong: true },
      { label: '金額', value: yen(t.amountYen), strong: true },
      { label: '日付', value: t.accrualDate === t.date ? t.date : `${t.date}（発生日 ${t.accrualDate}）` },
      ...side(t.kind === 'move' ? '移す元の口座' : '口座', t.accountTitle),
      ...side('移す先の口座', t.toAccountTitle),
      ...side(t.kind === 'reclass' ? '元の科目' : '科目', t.categoryTitle),
      ...side('先の科目', t.toCategoryTitle),
      { label: '相手先', value: t.counterparty || '（なし）' },
      { label: '記帳した人', value: `${t.createdByName}（${t.sourceLabel}）` },
      { label: '理由', value: b.reason, strong: true },
    ],
    text: t.memo || '（摘要なし）',
    warnings: [],
    blocked: stale ? `この取引は、${CHANGED_BOOKS}` : !t.editableHere ? (t.editElsewhere ?? 'この取引は、記帳した画面で取り消してください。') : link ? '明細の行と結び付いているため、取り消せません。先に明細との結び付けを解除してください。' : closed ? `締めた期間（${closedThrough} まで）の取引です。` : null,
    says: `この取引を取り消します。${yen(t.amountYen)} が、合計と残高から外れます（あとで戻せます）`,
    press: '取り消す',
  };
}

export function shownClose(b: Extract<McpMonthProposal, { kind: 'month_close' }>, v: Pick<MonthCloseView, 'target' | 'closedThrough' | 'canEdit'>): ShownProposal {
  const t = v.target;
  const stale = v.closedThrough !== b.expected || t.month !== b.month;
  const left = t.checks.filter((c) => c.state === 'open' || c.state === 'unknown');
  return {
    rows: [
      { label: '締める月', value: t.rangeLabel, strong: true },
      { label: '締めの日', value: `${v.closedThrough ?? '（まだ締めていない）'} → ${t.to}`, strong: true },
      ...t.checks.map((c) => ({ label: c.label, value: `${CLOSE_STATE_LABELS[c.state]}：${c.text}` })),
    ],
    text: '締めると、この期間の取引は、足すことも直すこともできなくなります。解除は、会計の「月の締め」で、最後に締めた分からできます。',
    warnings: stale ? [] : left.map((c) => `${c.label}（${CLOSE_STATE_LABELS[c.state]}）：${c.text}`),
    blocked: stale ? `締めの日は、${CHANGED_BOOKS}` : !v.canEdit ? '会計の「会計の確定」の権限が要ります。' : !t.ready ? `${t.rangeLabel}は、まだ締められません。会計の「月の締め」で、残っていることを確かめてください。` : null,
    says: `${left.length > 0 ? `注意 ${left.length} 件を確認したうえで、` : ''}${t.rangeLabel}を締めます`,
    press: `${t.rangeShortLabel}を締める`,
  };
}

/** Each claim with whom and how much, and the day and the account the money left by. `approved`: 返金待ち now. */
export function shownPayback(b: McpPaybackProposal, approved: ClaimView[], accounts: Pick<AccountView, 'id' | 'title'>[], refunds: Record<string, Pick<RefundSummary, 'setByYou'>>, today: string): ShownProposal {
  const claims = b.claims.map((asked) => approved.find((c) => c.id === asked.id && c.version === asked.expectedVersion) ?? null);
  const here = claims.filter((c) => c !== null);
  const total = here.reduce((n, c) => n + c.amountYen, 0);
  const people = new Set(here.map((c) => c.claimantId)).size;
  const money = accounts.find((a) => a.id === b.moneyAccountId);
  return {
    rows: [
      { label: '合計', value: `${yen(total)}（${here.length} 件・${people} 人）`, strong: true },
      { label: '返金した日', value: b.paidOn, strong: true },
      { label: '返金した口座', value: money?.title ?? '（見つかりません）', strong: true },
      ...here.map((c) => ({ label: `${c.claimantName}（${c.number}）`, value: `${yen(c.amountYen)}（${c.purpose}）` })),
    ],
    text: '返金したことを帳簿に記録します。ここから、お金は動きません。振込や手渡しが済んでいることを確かめてください。',
    warnings: b.paidOn > today ? [`返金した日（${b.paidOn}）が、今日より後です。`] : [],
    blocked:
      here.length < claims.length
        ? `${claims.length - here.length} 件の申請は、${CHANGED_BOOKS}`
        : here.some((c) => c.mine)
          ? '自分の立替は、「会計の確定」の権限があるほかの人が返金済みにします。'
          : here.some((c) => refunds[c.claimantId]?.setByYou)
            ? '返金先を自分が代わりに登録した人の立替は、ほかの人が返金済みにします。'
            : money
              ? null
              : '返金した口座が見つかりません。会計の画面で行ってください。',
    says: `${yen(total)} を ${b.paidOn} に「${money?.title ?? ''}」から返金したことを確かめました。${here.length} 件を返金済みにします`,
    press: '返金済みにする',
  };
}

/** What changes, from what to what, and the transaction it changes. */
export function shownChange(b: Extract<McpTxProposal, { kind: 'tx_update' }>, { tx: t, link, closedThrough }: Pick<TxDetailResponse, 'tx' | 'link' | 'closedThrough'>, accounts: Pick<AccountView, 'id' | 'title'>[]): ShownProposal {
  const before = txDraftOf(t);
  const changed = TX_FIELDS.filter((f) => before[f.key] !== b.tx[f.key]);
  const say = (f: (typeof TX_FIELDS)[number], v: McpTxDraft): string => (f.account ? (accounts.find((a) => a.id === v[f.key])?.title ?? '（見つかりません）') : f.key === 'amountYen' ? yen(v.amountYen) : String(v[f.key] ?? '') || '（空）');
  const stale = t.version !== b.expectedVersion || t.voided || t.kind !== b.tx.kind;
  // The money's day alone may move out of a closed 発生日's way (ledger/write.ts): the route has the last word there.
  const closed = closedThrough !== null && (t.date <= closedThrough || b.tx.date <= closedThrough);
  return {
    rows: [
      { label: '取引', value: `${t.number}（${t.kindLabel}・${yen(t.amountYen)}）` },
      { label: '日付', value: t.date },
      ...(changed.some((f) => f.key === 'counterparty') ? [] : [{ label: '相手先', value: t.counterparty || '（なし）' }]),
      ...changed.map((f) => ({ label: `変える：${f.label}`, value: `${say(f, before)} → ${say(f, b.tx)}`, strong: true as const })),
      { label: '理由', value: b.reason, strong: true },
    ],
    text: t.memo || '（摘要なし）',
    warnings: [],
    blocked: stale ? `この取引は、${CHANGED_BOOKS}` : !t.editableHere ? (t.editElsewhere ?? 'この取引は、記帳した画面で直してください。') : link && changed.some((f) => f.money) ? '明細の行と結び付いているため、金額・日付・口座は変えられません。先に明細との結び付けを解除してください。' : closed ? `締めた期間（${closedThrough} まで）の取引です。` : null,
    says: `この取引の ${changed.map((f) => f.label).join('・')} を変えます。前の値は履歴に残ります`,
    press: '変更する',
  };
}

export function shownReopen(b: Extract<McpMonthProposal, { kind: 'month_reopen' }>, v: Pick<MonthCloseView, 'last' | 'closedThrough' | 'canEdit'>): ShownProposal {
  const l = v.last;
  const stale = v.closedThrough !== b.expected || l?.month !== b.month;
  return {
    rows: [
      { label: '解除する締め', value: l?.rangeLabel ?? '（なし）', strong: true },
      { label: '締めの日', value: `${v.closedThrough ?? '（なし）'} → ${l?.reopensTo ?? '（締めていない）'}`, strong: true },
      { label: '理由', value: b.reason, strong: true },
    ],
    text: '解除すると、この期間の取引を、また足したり直したりできるようになります。役員会に出した月の報告と、数字が変わることがあります。',
    warnings: [],
    blocked: stale ? `締めの日は、${CHANGED_BOOKS}` : !v.canEdit ? '会計の「会計の確定」の権限が要ります。' : null,
    says: `${l?.rangeLabel ?? ''}の締めを解除します`,
    press: '締めを解除する',
  };
}

const CHANGED_INVOICE = '用意されたあとに変わったか、もう済んでいます。中身は請求管理の画面で確かめてください。';

/** `live`: the organization's invoices that are not withdrawn. */
export function shownNewInvoice(b: McpNewInvoiceProposal, org: Pick<OrgView, 'name' | 'kind' | 'fiscalYear' | 'status' | 'amountYen'>, live: Pick<InvoiceView, 'number' | 'amountYen'>[]): ShownProposal {
  const v = b.invoice;
  const differs = org.amountYen !== null && org.amountYen !== v.amountYen;
  const has = live.map((i) => `${i.number}（${yen(i.amountYen)}）`).join('、');
  return {
    rows: [
      { label: '請求先', value: `${org.name}（${ORG_KIND_LABELS[org.kind]}・${org.fiscalYear}年度・${org.status}）`, strong: true },
      { label: '請求額', value: yen(v.amountYen), strong: true },
      { label: '請求日', value: v.issuedOn ?? '（まだ出していない）' },
      { label: '支払の期限', value: v.dueOn ?? '（なし）' },
      { label: '振込名義', value: v.payerKana || '（なし）' },
      { label: '請求番号', value: v.number || '（自動で付けます）' },
    ],
    text: v.memo || '（メモなし）',
    warnings: [...(differs ? [`団体の台帳の金額は ${yen(org.amountYen!)} です。`] : []), ...(has && b.another ? [`この団体には、もう請求 ${has} があります。2 つ目の請求になります。`] : [])],
    blocked: has && !b.another ? `この団体には、用意されたあとに請求 ${has} が作られました。` : null,
    says: `${org.name} への ${yen(v.amountYen)} の請求を、請求管理に作成します（請求書は送られません）`,
    press: '請求を作成',
  };
}

/** `others`: the organization's other invoices that are not withdrawn. */
export function shownInvoice(b: McpInvoiceProposal, i: InvoiceView, others: Pick<InvoiceView, 'number' | 'amountYen'>[]): ShownProposal {
  const stale = i.version !== b.expectedVersion || (b.kind === 'invoice_restore') !== (i.state === 'void');
  const head = [
    { label: '請求', value: `${i.number}（${INVOICE_STATE_LABELS[i.state]}）`, strong: true as const },
    { label: '請求先', value: i.orgName, strong: true as const },
  ];
  const money = { label: '請求額', value: yen(i.amountYen), strong: true as const };
  const blocked = stale ? `この請求は、${CHANGED_INVOICE}` : null;
  const text = i.memo || '（メモなし）';
  if (b.kind === 'invoice_void') {
    return {
      rows: [...head, money, { label: '理由', value: b.note, strong: true }],
      text,
      warnings: [],
      blocked: blocked ?? (i.paidYen > 0 ? `入金 ${yen(i.paidYen)} が充ててあります。先に請求管理の画面で、入金の確定を解除してください。` : null),
      says: `${i.orgName} への請求 ${i.number} を取り消します。あとで戻せます`,
      press: '請求を取り消す',
    };
  }
  if (b.kind === 'invoice_restore') {
    return {
      rows: [...head, money, { label: '取り消した理由', value: i.voidNote || '（なし）' }],
      text,
      warnings: others.length > 0 ? [`この団体には、ほかに請求 ${others.map((o) => `${o.number}（${yen(o.amountYen)}）`).join('、')} があります。`] : [],
      blocked,
      says: `${i.orgName} への請求 ${i.number} を、もう一度有効にします`,
      press: '取り消しを戻す',
    };
  }
  const before = invoiceDraftOf(i);
  const changed = INVOICE_FIELDS.filter((f) => before[f.key] !== b.invoice[f.key]);
  const say = (v: InvoiceInput, key: (typeof INVOICE_FIELDS)[number]['key']): string => (key === 'amountYen' ? yen(v.amountYen) : v[key] || '（空）');
  const amount = changed.some((f) => f.key === 'amountYen');
  return {
    rows: [...head, ...(amount ? [] : [{ label: '請求額', value: yen(i.amountYen) }]), ...changed.map((f) => ({ label: `変える：${f.label}`, value: `${say(before, f.key)} → ${say(b.invoice, f.key)}`, strong: true as const }))],
    text,
    warnings: amount && i.paidYen > 0 ? [`この請求には、入金 ${yen(i.paidYen)} が充ててあります。請求額を変えると、入金済みかどうかも変わることがあります。${i.shortAccepted ? '認めた不足の承認は外れます。' : ''}`] : [],
    blocked,
    says: `請求 ${i.number} の ${changed.map((f) => f.label).join('・')} を変えます。前の値は履歴に残ります`,
    press: '変更する',
  };
}

/** `txs`: what the books made of the deposit. */
export function shownUnreceive(b: McpUnreceiveProposal, i: InvoiceView, deposit: AllocationView | null, txs: InvoiceBookedTx[]): ShownProposal {
  const closed = b.voidBooked ? txs.filter((t) => t.closed) : [];
  const list = txs.map((t) => `${t.number}（${t.kind === 'income' ? '収入' : '支払手数料'} ${yen(t.amountYen)}・${t.date}）`).join('、');
  return {
    rows: [
      { label: '請求', value: `${i.number}（${INVOICE_STATE_LABELS[i.state]}）`, strong: true },
      { label: '請求先', value: i.orgName, strong: true },
      { label: '入金', value: deposit ? `${yen(deposit.amountYen)}（${deposit.bookedOn}）` : '（見つかりません）', strong: true },
      ...(txs.length > 0 ? [{ label: b.voidBooked ? '取り消す取引' : '残す取引', value: list, strong: true as const }] : []),
      { label: '理由', value: b.reason, strong: true },
    ],
    text: deposit?.description || '（摘要なし）',
    warnings: txs.length > 0 && !b.voidBooked ? ['帳簿には、この入金の取引が残ります。'] : [],
    blocked: i.version !== b.expectedVersion || !deposit ? `この請求は、${CHANGED_INVOICE}` : closed.length > 0 ? `${closed.map((t) => t.number).join('・')} は締めた期間の取引なので、取り消せません。` : null,
    says: `この入金を請求 ${i.number} から外し、請求を入金待ちに戻します${b.voidBooked ? '。帳簿の取引も取り消します' : ''}（受け取ったお金は動きません）`,
    press: '確定を解除する',
  };
}

/** What a 確認待ち about a line of the bank's statement is read with. */
export interface LineFacts {
  /** null: no longer there. */
  line: StatementLineView | null;
  accounts: Pick<AccountView, 'id' | 'title' | 'active'>[];
  /** What the screen offers for the line now (none once it is settled). */
  candidates: StatementCandidate[];
  invoice?: InvoiceView;
  approved?: ClaimView[];
  refunds?: Record<string, Pick<RefundSummary, 'setByYou'>>;
  /** The transactions the line is tied to. */
  txs?: Pick<TxDetailResponse, 'tx' | 'closedThrough'>[];
}

const CHANGED_LINE = '用意されたあとに変わったか、もう済んでいます。中身は「銀行明細」の画面で確かめてください。';

export function shownLine(b: McpLineProposal, f: LineFacts): ShownProposal {
  const l = f.line;
  const title = (id: string) => f.accounts.find((a) => a.id === id)?.title ?? '（見つかりません）';
  const usable = (id: string) => f.accounts.some((a) => a.id === id && a.active);
  const stale = !l || l.version !== b.line.expectedVersion || l.conflict !== null || l.state !== (b.kind === 'line_unlink' ? 'booked' : 'open') ? `この明細の行は、${CHANGED_LINE}` : null;
  const amount = l?.amountYen ?? 0;
  const rows: ShownProposal['rows'] = [
    { label: '銀行の行', value: l ? `${l.date} の${l.direction === 'in' ? '入金' : '出金'} ${yen(amount)}` : '（見つかりません）', strong: true },
    { label: '口座', value: title(b.line.accountId) },
  ];
  const text = l?.description || '（摘要なし）';
  switch (b.kind) {
    case 'line_invoice': {
      const i = f.invoice;
      const remaining = i ? i.amountYen - i.paidYen : 0;
      const less = remaining - amount;
      const gone = !i || i.version !== b.invoiceVersion || (i.state !== 'open' && i.state !== 'partial') ? `この請求は、${CHANGED_INVOICE}` : null;
      return {
        rows: [
          ...rows,
          { label: '請求', value: i ? `${i.number}（${i.orgName}・残り ${yen(remaining)}）` : '（見つかりません）', strong: true },
          ...(b.short ? [{ label: '差額', value: `${yen(less)}：${b.short.as === 'partial' ? '一部の入金として、残りは請求したままにする' : `不足を認めて、入金済みにする（${b.short.note}）`}`, strong: true as const }] : []),
          { label: '収入の科目', value: `${title(b.categoryId)}${b.short?.as === 'accepted' && b.short.fee ? '（差額は支払手数料に記帳）' : ''}`, strong: true },
        ],
        text,
        warnings: [],
        blocked: stale ?? gone ?? (less < 0 || (less > 0) !== (b.short !== null) ? '行の金額と、請求の残りが合いません。「銀行明細」の画面で確かめてください。' : !usable(b.categoryId) ? '科目が見つからないか、使われていません。' : null),
        says: `この入金を、${i?.orgName ?? ''} への請求 ${i?.number ?? ''} の入金として確定し、帳簿に記帳します`,
        press: '入金を確定して記帳する',
      };
    }
    case 'line_claims': {
      const claims = b.claims.map((asked) => (f.approved ?? []).find((c) => c.id === asked.id && c.version === asked.expectedVersion) ?? null);
      const here = claims.filter((c) => c !== null);
      const total = here.reduce((n, c) => n + c.amountYen, 0);
      return {
        rows: [...rows, { label: '立替の合計', value: `${yen(total)}（${here.length} 件）`, strong: true }, ...here.map((c) => ({ label: `${c.claimantName}（${c.number}）`, value: `${yen(c.amountYen)}（${c.purpose}）` }))],
        text,
        warnings: [],
        blocked:
          stale ??
          (here.length < claims.length
            ? `${claims.length - here.length} 件の申請は、${CHANGED_BOOKS}`
            : here.some((c) => c.mine)
              ? '自分の立替は、「会計の確定」の権限があるほかの人が返金済みにします。'
              : here.some((c) => f.refunds?.[c.claimantId]?.setByYou)
                ? '返金先を自分が代わりに登録した人の立替は、ほかの人が返金済みにします。'
                : total !== amount
                  ? '行の金額と、立替の合計が合いません。「銀行明細」の画面で確かめてください。'
                  : null),
        says: `この出金を、立替 ${here.length} 件の返金として結び付け、返金済みにします`,
        press: '返金済みにする',
      };
    }
    case 'line_item': {
      const c = f.candidates.find((x) => x.kind === 'item' && x.itemId === b.itemId && x.itemVersion === b.itemVersion);
      const kind = c?.kind === 'item' ? ITEM_KIND_LABELS[c.itemKind] : '未収・未払';
      return {
        rows: [...rows, ...(c?.kind === 'item' ? [{ label: kind, value: `${c.counterparty || '（相手先なし）'}・${c.memo || '（摘要なし）'}（残り ${yen(c.openYen)}）`, strong: true as const }, { label: '科目', value: c.categoryTitle }, { label: '発生日', value: c.accrualDate }] : [])],
        text,
        warnings: [],
        blocked: stale ?? (c ? null : `この未収・未払は、${CHANGED_LINE}`),
        says: `この行で、${kind}を清算済みにして、帳簿に記帳します`,
        press: '清算済みにする',
      };
    }
    case 'line_planned': {
      const c = f.candidates.find((x) => x.kind === 'planned' && x.tx.id === b.txId && x.txVersion === b.txVersion);
      const t = c?.kind === 'planned' ? c.tx : null;
      return {
        rows: [...rows, ...(t ? [{ label: '取引', value: `${t.number}（${t.title}・${t.counterparty || '相手先なし'}・${t.memo || '摘要なし'}）`, strong: true as const }, { label: '日付', value: `${t.date} → ${l?.date ?? ''}`, strong: true as const }] : [])],
        text,
        warnings: [],
        blocked: stale ?? (t ? null : `この取引は、${CHANGED_LINE}`),
        says: `取引 ${t?.number ?? ''} の日付を銀行の行の日に直して、結び付けます`,
        press: '結び付ける',
      };
    }
    case 'line_deposit': {
      const c = f.candidates.find((x) => x.kind === 'deposit' && x.depositId === b.depositId);
      const d = c?.kind === 'deposit' ? c : null;
      return {
        rows: [...rows, ...(d ? [{ label: '請求', value: `${d.invoiceNumber}（${d.orgName}）`, strong: true as const }] : []), { label: '収入の科目', value: title(b.categoryId), strong: true }, ...(b.fee && d?.feeYen ? [{ label: '支払手数料', value: yen(d.feeYen), strong: true as const }] : [])],
        text,
        warnings: d?.apart ? [`入金確認では、日付か摘要の違う入金（${d.apart.bookedOn}・${d.apart.description}）です。同じお金か確かめてください。`] : [],
        blocked: stale ?? (!d || (b.fee && d.feeYen === null) ? `この入金は、${CHANGED_LINE}` : !usable(b.categoryId) ? '科目が見つからないか、使われていません。' : null),
        says: `請求 ${d?.invoiceNumber ?? ''} の確定済みの入金を、この行として帳簿に記帳します`,
        press: '記帳する',
      };
    }
    case 'line_unlink': {
      const txs = f.txs ?? [];
      const made = txs.filter((d) => madeByLine(d.tx, b.line.lineId));
      const kept = txs.filter((d) => !made.includes(d));
      const closed = made.filter((d) => d.closedThrough !== null && d.tx.date <= d.closedThrough);
      const say = (d: (typeof txs)[number]) => `${d.tx.number}（${d.tx.kindLabel} ${yen(d.tx.amountYen)}・${d.tx.counterparty || '相手先なし'}）`;
      return {
        rows: [
          ...rows,
          ...(made.length > 0 ? [{ label: '取り消す取引', value: made.map(say).join('、'), strong: true as const }] : []),
          ...(kept.length > 0 ? [{ label: '残る取引', value: kept.map(say).join('、') }] : []),
          { label: '理由', value: b.reason, strong: true },
        ],
        text,
        warnings: txs.some((d) => d.tx.source === 'payments' || d.tx.source === 'claim') ? ['請求の入金の確定や、立替の返金済みは、そのまま残ります。それぞれの画面で、別に取り消します。'] : [],
        blocked: stale ?? (closed.length > 0 ? `${closed.map((d) => d.tx.number).join('・')} は締めた期間の取引なので、取り消せません。` : null),
        says: `この行の結び付けを解除して、未処理に戻します${made.length > 0 ? '。この行から作った取引も取り消します' : ''}`,
        press: '結び付けを解除する',
      };
    }
  }
}

const CHANGED_SETTINGS = '用意されたあとに、ほかの変更がありました。設定の画面で確かめるか、AI に用意し直すよう頼んでください。';
const ALREADY = 'もう、その状態です。変わるところがありません。';

export function shownAssignment(b: McpAssignmentProposal, a: AssignmentsResponse): ShownProposal {
  const p = a.people.find((x) => x.id === b.userId);
  const names = (ids: string[], list: { id: string; name: string }[]) => ids.map((id) => list.find((x) => x.id === id)?.name ?? '（見つかりません）').join('・') || 'なし';
  const change = (label: string, before: string, after: string) => (before === after ? { label, value: `${after}（変わりません）` } : { label, value: `${before} → ${after}`, strong: true as const });
  return {
    rows: [
      { label: '委員', value: p?.name ?? '（見つかりません）', strong: true },
      change('所属', names(p?.unitIds ?? [], a.units), names(b.unitIds, a.units)),
      change('役職', names(p?.positionIds ?? [], a.positions), names(b.positionIds, a.positions)),
    ],
    text: 'アプリの中の割り振りだけを変えます。Discord のロールと、ロールで決まる権限は変わりません。',
    warnings: [],
    blocked: !p ? 'この委員が見つかりません。' : a.version !== b.expectedVersion ? CHANGED_SETTINGS : null,
    says: `${p?.name ?? ''} さんの所属と役職を、この内容に変えます。変えたことは履歴に残ります`,
    press: '変更する',
  };
}

/** `deleted`: recordings the shorter days would remove; `messages`: mail a sender's domain hides or shows. */
export function shownSetting(b: McpSettingProposal, f: FeatureSettingsResponse, o: { deleted?: MinutesRetentionPreview['deleted']; sender?: RestrictedSenderPreview } = {}): ShownProposal {
  const c = b.change;
  const label = FEATURE_SETTINGS_ITEM_LABELS[c.item];
  const stale = f.version !== b.expectedVersion ? CHANGED_SETTINGS : !f.canEdit ? '機能の設定を変更できる権限がありません。' : null;
  const base = { text: '保存すると、すぐに効きます。変えたことは履歴に残ります。', press: '変更する' };
  const absent = 'この設定は、このサーバーでは使っていません。';
  const numbers = (now: { value: number; file: number } | undefined, value: number | null, unit: string, warnings: (after: number, before: number) => string[]): ShownProposal => {
    const after = value ?? now?.file ?? 0;
    return {
      ...base,
      rows: [{ label: '設定', value: label }, { label: '変更', value: `${now?.value.toLocaleString('ja-JP') ?? '？'} ${unit} → ${after.toLocaleString('ja-JP')} ${unit}${value === null ? '（サーバーの設定ファイルの値）' : ''}`, strong: true }],
      warnings: now && !stale ? warnings(after, now.value) : [],
      blocked: stale ?? (!now ? absent : now.value === after ? ALREADY : null),
      says: `${label}を、${after.toLocaleString('ja-JP')} ${unit}に変えます`,
    };
  };
  switch (c.item) {
    case 'lineMonthlyLimit':
      return numbers(f.line?.monthlyLimit, c.value, '通', (after) => (after > LINE_FREE_MONTHLY_MESSAGES ? [`LINE の無料の枠（月 ${LINE_FREE_MONTHLY_MESSAGES} 通）を超えて送れるようになります。契約の内容によっては、追加の料金がかかります。`] : []));
    case 'minutesAudioRetentionDays':
      return numbers(f.minutes?.retention, c.value, '日', (after, before) => (after < before ? [`残す日数を短くすると、確定から ${after} 日を過ぎた録音が、次の削除で消えます${o.deleted === undefined ? '' : `（いま ${o.deleted} 件）`}。消えた録音は戻せません。`] : []));
    case 'lineGroupSending': {
      const now = f.line?.groups.allowed;
      const word = (allowed: boolean) => (allowed ? '送れる' : '止めている');
      return {
        ...base,
        rows: [{ label: '設定', value: label }, { label: '変更', value: `${now === undefined ? '？' : word(now)} → ${word(!c.stopped)}`, strong: true }],
        warnings: !stale && !c.stopped ? ['グループへの送信は、参加している人数の分だけ、月の通数を使います。'] : [],
        blocked: stale ?? (now === undefined ? absent : now === !c.stopped ? ALREADY : null),
        says: c.stopped ? '公式LINE から、グループとトークルームへ送れないようにします' : '公式LINE から、グループとトークルームへ送れるようにします',
      };
    }
    case 'restrictedSenderDomains': {
      const listed = f.restrictedSenders.added.includes(c.domain);
      const count = o.sender ? `いま届いている ${o.sender.messages} 通` : '届いているメール';
      return {
        ...base,
        rows: [{ label: '設定', value: label }, { label: '送信元', value: c.domain, strong: true }, { label: '変更', value: c.add ? '一覧に足す' : '一覧から外す', strong: true }],
        warnings: stale ? [] : [c.add ? `${count}と、これから届くメールが、権限管理者のほかには見えなくなります。` : `${count}と、これから届くメールが、委員全員に見えるようになります。`],
        blocked: stale ?? (c.add === listed ? ALREADY : c.add ? (o.sender?.problem ?? null) : null),
        says: c.add ? `${c.domain} からのメールを、権限管理者だけに表示します` : `${c.domain} からのメールを、委員全員に表示します`,
      };
    }
  }
}

/** What there is of the part's permissions now, as its settings screen reads it. */
export type AccessNow = { part: 'books'; access: AccountingAccessResponse } | { part: 'mail' | 'line'; access: MailAccessResponse } | { part: 'items'; access: RentalAccessResponse };

const PART_LABELS: Record<AccessNow['part'], string> = { books: '会計', mail: 'メールの受信箱', line: '公式LINE', items: '物品貸出' };

/** `meaning`: what the permission lets one do, as its settings screen says it (settingsHelp.ts). */
export function shownPermission(b: McpPermissionProposal, now: AccessNow, meaning: string): ShownProposal {
  const c = b.change;
  const holder = c.part === 'items' ? { userId: c.userId } : c.holder;
  const person = 'userId' in holder ? now.access.people.find((p) => p.id === holder.userId) : undefined;
  const who = 'department' in holder ? `${holder.department}（部局）` : person ? `${person.displayName}（${person.roleLabel}）` : '（見つかりません）';
  const whose = 'department' in holder ? `${holder.department}の委員全員` : `${person?.displayName ?? ''} さん`;
  const head: ShownProposal['rows'] = [
    { label: '対象', value: who, strong: true },
    { label: '機能', value: PART_LABELS[c.part] },
  ];
  const lost = 'userId' in holder && !person ? 'この委員が見つかりません。' : null;
  const stale = (revision: number) => (revision !== ('revision' in now.access ? now.access.revision : revision) ? CHANGED_SETTINGS : null);
  if (c.part === 'items') {
    const before = now.part === 'items' ? RENTAL_LEVELS[rentalLevelOf(now.access.people.find((p) => p.id === c.userId)?.storedPermissions ?? [])].label : '？';
    const after = RENTAL_LEVELS[rentalLevelOf(c.permissions)].label;
    return {
      rows: [...head, { label: '権限', value: `${before} → ${after}`, strong: true }],
      text: meaning,
      warnings: now.part === 'items' && now.access.allMembersAdmin ? ['全員設定がオンの間は、個別の設定に関わらず、全員が物品管理者です。'] : [],
      blocked: lost ?? stale(c.expectedRevision) ?? (before === after ? ALREADY : null),
      says: `${whose}の物品貸出の権限を「${after}」に変えます`,
      press: '権限を変更する',
    };
  }
  const label = permissionLabel(c);
  const box = c.part === 'books' || now.part === 'books' || now.part === 'items' ? null : (now.access.mailboxes.find((m) => m.id === c.mailboxId) ?? null);
  const has =
    c.part === 'books'
      ? now.part === 'books' && ('userId' in holder ? (now.access.people.find((p) => p.id === holder.userId)?.stored.includes(c.permission) ?? false) : now.access.departmentGrants.some((g) => g.department === holder.department && g.permission === c.permission))
      : now.part !== 'books' && now.part !== 'items' && mailGrantOn(now.access, holder, c.mailboxId, c.permission);
  // The mark holds mail back; every other one lets its holder do more.
  const more = c.on === (c.permission !== 'approval');
  return {
    rows: [...head, ...(box ? [{ label: c.part === 'line' ? 'アカウント' : '受信箱', value: `${box.name}（${box.address}）`, strong: true as const }] : []), { label: '権限', value: label, strong: true }, { label: '変更', value: `${has ? 'あり' : 'なし'} → ${c.on ? 'あり' : 'なし'}`, strong: true }],
    text: meaning,
    warnings: [...('department' in holder && c.on ? [`${holder.department}の委員全員と、あとから入った人も、この権限を持ちます。`] : []), ...(more ? ['できることが増える変更です。相手と、権限の中身を確かめてください。'] : [])],
    blocked: lost ?? (c.part === 'books' ? stale(c.expectedRevision) : box ? null : 'この受信箱が見つかりません。') ?? (has === c.on ? ALREADY : null),
    says: `${whose}の${box ? `「${box.name}」の` : ''}「${label}」を${c.on ? '付けます' : '外します'}`,
    press: c.on ? '権限を付ける' : '権限を外す',
  };
}

function mailGrantOn(a: MailAccessResponse, holder: McpHolder, mailboxId: string, kind: McpMailGrant): boolean {
  if ('department' in holder) return a.departmentGrants.some((g) => g.department === holder.department && g.mailboxId === mailboxId && g.kind === kind);
  const list = { edit: a.grants, send: a.sendGrants, review: a.reviewGrants ?? [], approval: a.approvalRequired ?? [] }[kind];
  return list.some((g) => g.userId === holder.userId && g.mailboxId === mailboxId);
}
