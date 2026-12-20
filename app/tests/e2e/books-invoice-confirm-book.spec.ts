import type { APIRequestContext, Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 記帳テスト C-1 (2026-12-20), on a PC (1280×800), the single-entry book (版 '2') with 銀行明細 on, as in the test:
// - a sponsor's payment with the bank's fee taken off (請求 61,230円・入金 60,790円・差額 440円), only 入金確認 has it
//   (移行前の未照合の入金): chosen on 請求の詳細 and, in one press, confirmed and booked as 収入 61,230円 and 支払手数料
//   440円 (the defaults: 完済として確定, 普通預金, 協賛金, 分ける); before it, the answer of a press whose books failed
//   after the confirmation (409, details.confirmed, made by page.route) is said as a warning and the invoice read again;
// - 請求書を印刷: the sheet (請求書・番号・御中・件名・金額・お支払期限・お振込先), what is not set said on the detail and the
//   print screen, then 会計設定 › 請求書の発行者と振込先 filled and the sheet carrying it. window.print is replaced (the
//   dialog is not opened); the paper copy is checked with the print media, and printed to a PDF of one A4 page;
// - 消費税の書き方 (2026-12-21): the default sheet as above, then 税込で内訳を出す chosen on the print screen;
// - B-6: the line above 請求管理 for a bill to pay, with 領収書・証憑 on, and its link to that screen.
// The books are shared by the specs of a worker: every organization, invoice and deposit is this run's own (RUN, amounts
// no other spec uses), and each is taken back at the end. Synthetic only.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';
const INVOICE_YEN = 61_230;
const DEPOSIT_YEN = 60_790;

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function setFeature(ctx: APIRequestContext, key: string, enabled: boolean): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  const was = f.features.find((x: { key: string; enabled: boolean }) => x.key === key)?.enabled === true;
  if (was !== enabled) expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key, enabled } })).ok()).toBe(true);
  return was;
}

/** 請求書の発行者と振込先 put back to empty (the lines of another run are not left). */
async function clearIssuer(ctx: APIRequestContext) {
  const now = (await (await ctx.get('/api/books/invoice-issuer')).json()).issuer;
  if (now.issuer || now.bank || now.note) expect((await ctx.put('/api/books/invoice-issuer', { data: { expectedVersion: now.version, issuer: { issuer: '', bank: '', note: '' } } })).ok()).toBe(true);
}

/** This run's sponsor, its invoice, and 入金確認's deposit of it (by hand, no balance: no statement line has it). */
async function sponsorWithDeposit(editor: APIRequestContext, tag: string) {
  const year = await bookYear(editor);
  const { day, slash } = daysOf(year);
  const name = `合成食品工業 ${tag}${RUN}`;
  const org = await editor.post('/api/organizations', { data: { kind: 'sponsor', fiscalYear: year, name, department: '渉外課', ownerId: null, contactId: null, status: '請求済み', amountYen: INVOICE_YEN, content: '', nextAction: '', nextDue: null, notes: '' } });
  expect(org.ok(), await org.text()).toBe(true);
  const orgId = (await org.json()).org.id as string;
  const payer = `ｺﾞｳｾｲｼｮｸﾋﾝ${tag}${RUN}`;
  const made = await editor.post('/api/payments/invoices', {
    data: { clientToken: `invoice-book-${tag}-${RUN}`, invoice: { orgId, number: '', amountYen: INVOICE_YEN, issuedOn: day('12-01'), dueOn: day('12-28'), payerKana: payer, memo: '' } },
  });
  expect(made.status(), await made.text()).toBe(201);
  const invoice = (await made.json()).invoice as { id: string; number: string; orgName: string };
  const rows = [{ line: 2, date: slash('12-14'), description: `ﾌﾘｺﾐ ${payer}`, deposit: String(DEPOSIT_YEN), withdrawal: '', balance: '' }];
  const preview = await (await editor.post('/api/payments/statements/import', { data: { dryRun: true, rows } })).json();
  expect((await editor.post('/api/payments/statements/import', { data: { dryRun: false, label: `合成の明細 ${RUN}`, rows, planToken: preview.planToken } })).ok()).toBe(true);
  const detail = await (await editor.get(`/api/payments/invoices/${invoice.id}`)).json();
  const deposit = (detail.candidates as { deposit: { id: string; description: string } }[]).find((c) => c.deposit.description.includes(`${tag}${RUN}`))!.deposit;
  return { invoice, deposit, name };
}

/** The end of a test: the confirmation taken back with its transactions, the deposit set aside, the invoice withdrawn. */
async function cleanUp(editor: APIRequestContext, invoiceId: string, depositId: string) {
  const latest = await (await editor.get(`/api/payments/invoices/${invoiceId}`)).json();
  if (latest.allocations.length > 0) {
    const undo = await editor.post('/api/books/ledger/invoices/unconfirm', { data: { invoiceId, expectedVersion: latest.invoice.version, depositIds: [depositId], voidBooked: true, reason: `試験の片付け ${RUN}` } });
    expect(undo.ok(), await undo.text()).toBe(true);
  }
  expect((await editor.post(`/api/payments/deposits/${depositId}/exclude`, { data: { excluded: true, note: `試験の片付け ${RUN}` } })).ok()).toBe(true);
  const open = await (await editor.get(`/api/payments/invoices/${invoiceId}`)).json();
  expect((await editor.post(`/api/payments/invoices/${invoiceId}/void`, { data: { expectedVersion: open.invoice.version, note: `試験の片付け ${RUN}` } })).ok()).toBe(true);
}

async function openInvoice(page: Page, number: string) {
  await openTab(page, 'books');
  await openBooksSection(page, 'payments');
  await page.getByRole('list', { name: '未入金の請求' }).getByRole('button', { name: new RegExp(number) }).click();
  await expect(page.getByTestId('accounting-invoice')).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('請求の詳細: a payment with the fee taken off is confirmed and booked as 収入 and 支払手数料 in one press', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const prevStatements = await setFeature(editor, 'statements', true);
  try {
    const { invoice, deposit } = await sponsorWithDeposit(editor, 'A');
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginAs(page, 'u-editor-c');
    await openInvoice(page, invoice.number);
    const pane = page.getByTestId('accounting-invoice');
    // 移行前の未照合の入金 (only 入金確認 has it): chosen there, and the rest asked in the same place.
    const legacy = pane.getByTestId('accounting-legacy-candidates');
    await expect(legacy).toContainText('［確定して帳簿に記帳する］');
    await legacy.getByRole('checkbox', { name: /60,790円/ }).check();
    await expect(pane.getByTestId('accounting-book-mode')).toHaveValue('short');
    await expect(pane.getByText('請求の扱い（差額 440円）')).toBeVisible();
    await expect(pane.getByTestId('accounting-book-note')).toHaveValue('振込手数料差し引き');
    await expect(pane.getByTestId('accounting-book-money').locator('option:checked')).toHaveText('普通預金');
    await expect(pane.getByTestId('accounting-book-category').locator('option:checked')).toHaveText('協賛金');
    await expect(pane.getByText('帳簿への記帳のしかた（差額 440円・振込手数料を引かれた分）')).toBeVisible();
    await expect(pane.getByTestId('accounting-book-fee')).toBeChecked();
    // The bar says what will be written before it is.
    await expect(pane.getByTestId('accounting-book-preview')).toContainText('普通預金に収入 61,230円（協賛金）と支払手数料 440円を登録・請求は入金済み（差額 440円 を認める）');
    // 入金確認's own 確定 stays, folded (for a payment booked elsewhere).
    await expect(pane.getByTestId('accounting-confirm-only')).toContainText('帳簿に記帳せずに確定する（弥生で記帳済みのときなど）');
    await expect(pane.getByTestId('accounting-confirm')).toBeHidden();
    await pane.getByTestId('accounting-book-fields').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/invoice-book-1-ask.png`, fullPage: false });

    await page.route(
      '**/api/books/ledger/invoices/confirm-and-book',
      (route) =>
        route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'conflict', message: `請求 ${invoice.number} の入金を確定しましたが、帳簿への記帳はできませんでした（合成の障害）。確定はできています。帳簿は「未記帳の入金（移行回収）」から記帳できます。`, details: { confirmed: true } }),
        }),
      { times: 1 },
    );
    await pane.getByTestId('accounting-confirm-book').click();
    const warned = pane.locator('.status.warning').filter({ hasText: '確定はできています。帳簿は「未記帳の入金（移行回収）」から記帳できます。' });
    await expect(warned).toBeVisible();
    await expect(warned).not.toContainText('最新の内容を読み込みました');
    await expect(legacy.getByRole('checkbox', { name: /60,790円/ })).not.toBeChecked();
    await page.screenshot({ path: `${SHOTS}/invoice-book-1b-books-failed.png`, fullPage: false });
    await page.unrouteAll({ behavior: 'wait' });
    // Then the real press.
    await legacy.getByRole('checkbox', { name: /60,790円/ }).check();
    await pane.getByTestId('accounting-confirm-book').click();
    const done = pane.getByRole('status').filter({ hasText: `請求 ${invoice.number} を入金済みにし、帳簿に収入 T-` });
    await expect(done).toBeVisible();
    await expect(done).toContainText('（61,230円）と支払手数料 T-');
    await expect(done).toContainText('（440円）を登録しました。');
    await expect(pane.locator('.pane-head')).toContainText('入金済み');
    // The deposit on the invoice shows the transactions the books made.
    await expect(pane).toContainText('帳簿 T-');
    await page.screenshot({ path: `${SHOTS}/invoice-book-2-done.png`, fullPage: false });

    const booked = (await (await editor.get(`/api/books/ledger/invoices/${invoice.id}/booked`)).json()).deposits as { depositId: string; txs: { kind: string; amountYen: number }[] }[];
    expect(booked.map((b) => b.depositId)).toEqual([deposit.id]);
    expect(booked[0]!.txs.map((t) => [t.kind, t.amountYen])).toEqual([
      ['income', INVOICE_YEN],
      ['expense', 440],
    ]);
    const after = await (await editor.get(`/api/payments/invoices/${invoice.id}`)).json();
    expect(after.invoice).toMatchObject({ state: 'paid', shortAccepted: true, shortNote: '振込手数料差し引き' });
    // 未記帳の入金（移行回収） does not wait for it.
    const deposits = await (await editor.get('/api/books/ledger/deposits')).json();
    expect((deposits.toBook as { depositId: string }[]).map((x) => x.depositId)).not.toContain(deposit.id);

    await cleanUp(editor, invoice.id, deposit.id);
  } finally {
    await setFeature(editor, 'statements', prevStatements);
    await editor.dispose();
  }
});

test('請求書を印刷: the sheet, what is not set said, then 振込先 set in 会計設定 and printed', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await clearIssuer(editor);
  const { invoice, deposit, name } = await sponsorWithDeposit(editor, 'P');
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, 'u-editor-c');
  await openInvoice(page, invoice.number);
  const pane = page.getByTestId('accounting-invoice');
  await expect(pane.getByTestId('accounting-invoice-bank-missing')).toHaveText('振込先が未設定です（会計設定 › 請求書の発行者と振込先）。');

  await pane.getByTestId('accounting-invoice-print').click();
  const screen = page.getByTestId('invoice-print');
  await expect(screen).toContainText('［印刷する］でブラウザの印刷の画面が開きます。送り先で「PDF に保存」を選ぶと PDF にできます。');
  const notes = screen.getByTestId('invoice-print-notes');
  await expect(notes).toContainText('振込先が未設定です（会計設定 › 請求書の発行者と振込先）。');
  await expect(notes).toContainText('発行者が未設定です');
  await expect(notes).toContainText('件名は団体の種類から付けました');
  const sheet = screen.getByTestId('invoice-print-sheet');
  await expect(sheet.getByRole('heading', { name: '請求書' })).toBeVisible();
  await expect(sheet).toContainText(`請求番号${invoice.number}`);
  await expect(sheet).toContainText(`${name} 御中`);
  await expect(sheet).toContainText('件名：協賛金（');
  await expect(sheet).toContainText('ご請求金額61,230円');
  await expect(sheet).toContainText('12月28日');
  await expect(sheet).toContainText('お振込先');
  await page.screenshot({ path: `${SHOTS}/invoice-print-1-unset.png`, fullPage: false });
  // 印刷する opens the browser's dialog (replaced here); on paper only the sheet is printed.
  await page.evaluate(() => {
    (window as unknown as { printed: number }).printed = 0;
    window.print = () => {
      (window as unknown as { printed: number }).printed += 1;
    };
  });
  await screen.getByTestId('invoice-print-run').click();
  expect(await page.evaluate(() => (window as unknown as { printed: number }).printed)).toBe(1);
  await expect(page.getByTestId('invoice-print-paper')).toBeHidden();
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByTestId('invoice-print-paper')).toBeVisible();
  await expect(page.getByTestId('invoice-print-paper')).toContainText(`${name} 御中`);
  await expect(page.getByTestId('accounting')).toBeHidden();
  await page.emulateMedia({ media: null });
  await screen.getByTestId('invoice-print-close').click();

  // 会計設定 › 請求書の発行者と振込先: filled, then the sheet carries it.
  await openBooksSection(page, 'settings');
  await page.getByTestId('books-settings-cat-invoice').click();
  const block = page.getByTestId('invoice-issuer');
  await expect(block.getByTestId('invoice-issuer-bank')).toHaveText('未設定');
  await block.getByTestId('invoice-issuer-edit').click();
  await block.getByTestId('invoice-issuer-issuer-input').fill(`合成学園祭実行委員会 ${RUN}\n〒000-0000 合成県合成市1-1`);
  await block.getByTestId('invoice-issuer-bank-input').fill('合成銀行 本店営業部\n普通預金 0000000\n口座名義 ｺﾞｳｾｲｶﾞｸｴﾝｻｲ');
  await block.getByTestId('invoice-issuer-note-input').fill('合成の備考：お問い合わせは委員会まで');
  await page.screenshot({ path: `${SHOTS}/invoice-print-2-settings.png`, fullPage: false });
  await block.getByTestId('invoice-issuer-save').click();
  await expect(block.getByRole('status').filter({ hasText: '保存しました' })).toHaveText('請求書の発行者と振込先を保存しました。');
  await expect(block.getByTestId('invoice-issuer-bank')).toContainText('普通預金 0000000');

  await openInvoice(page, invoice.number);
  await expect(page.getByTestId('accounting-invoice-bank-missing')).toHaveCount(0);
  await page.getByTestId('accounting-invoice-print').click();
  const filled = page.getByTestId('invoice-print-sheet');
  await expect(filled).toContainText(`合成学園祭実行委員会 ${RUN}`);
  await expect(filled).toContainText('普通預金 0000000');
  await expect(filled).toContainText('合成の備考：お問い合わせは委員会まで');
  await expect(page.getByTestId('invoice-print-notes')).not.toContainText('振込先が未設定です');
  await filled.screenshot({ path: `${SHOTS}/invoice-print-3-sheet.png` });
  // page.pdf prints with the print media (emulateMedia was put back above).
  const pdf = await PDFDocument.load(await page.pdf({ path: `${SHOTS}/invoice-print-4.pdf`, preferCSSPageSize: true }));
  expect(pdf.getPageCount()).toBe(1);
  const size = pdf.getPage(0).getSize();
  // A4 portrait in points (210 × 297 mm).
  expect([Math.round(size.width), Math.round(size.height)]).toEqual([595, 842]);

  await clearIssuer(editor);
  await cleanUp(editor, invoice.id, deposit.id);
  await editor.dispose();
});

/** 消費税の書き方の既定 put back to 表示しない (another run's is not left). */
async function taxDefaultNone(ctx: APIRequestContext) {
  const now = (await (await ctx.get('/api/books/invoice-issuer')).json()).issuer;
  if (now.taxDefault !== 'none') expect((await ctx.put('/api/books/invoice-issuer', { data: { expectedVersion: now.version, issuer: { issuer: now.issuer, bank: now.bank, note: now.note, taxDefault: 'none' } } })).ok()).toBe(true);
}

// 消費税の書き方 (2026-12-21): the sheet of the default is the one of #360 (one line, 合計 only, no tax); 「税込で内訳を出す」
// chosen on the print screen puts （税込） by the amount and 小計（税抜）・消費税（10%）・合計 on the sheet and the paper,
// is kept, and leaves the invoice's amount; 会計設定's default applies to an invoice set back to it; 会計を見る sees the
// words only. 61,230 × 10 ÷ 110 = 5,566.36…: 消費税 5,566円, 小計（税抜）55,664円.
test('消費税の書き方: as before by default; 税込で内訳を出す puts 小計・消費税・合計 on the sheet and the paper', async ({ page, playwright, baseURL }) => {
  test.setTimeout(150_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await clearIssuer(editor);
  await taxDefaultNone(editor);
  const { invoice, deposit } = await sponsorWithDeposit(editor, 'T');
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginAs(page, 'u-editor-c');
    await openInvoice(page, invoice.number);
    await page.getByTestId('accounting-invoice-print').click();
    const screen = page.getByTestId('invoice-print');
    const tax = screen.getByTestId('invoice-print-tax');
    const choice = tax.getByTestId('invoice-print-tax-choice');
    await expect(choice).toHaveValue('default');
    await expect(choice.locator('option:checked')).toHaveText('会計設定の既定（表示しない）');
    await expect(tax).toContainText('登録番号は載せません（委員会はインボイスの登録をしていません）。消費税を載せるかは、会計課で決めてください。');
    await expect(tax).not.toContainText('切り捨て');
    const sheet = screen.getByTestId('invoice-print-sheet');
    const paper = page.getByTestId('invoice-print-paper');
    // The default: the sheet of #360, on the screen and on the paper.
    for (const s of [sheet, paper]) {
      await expect(s.locator('.inv-sheet-total')).toHaveText('ご請求金額61,230円');
      await expect(s.locator('thead tr')).toHaveText('内容金額');
      await expect(s.locator('tbody tr')).toHaveText(/^協賛金（\d{4}年度）61,230円$/);
      await expect(s.locator('tfoot tr')).toHaveText(['合計61,230円']);
      await expect(s).not.toContainText('税');
    }
    await page.screenshot({ path: `${SHOTS}/invoice-tax-1-default.png`, fullPage: false });

    await choice.selectOption('included');
    await expect(tax.getByTestId('invoice-print-tax-message')).toHaveText('消費税の書き方を「税込で内訳を出す」に変更しました。');
    await expect(choice).toHaveValue('included');
    await expect(tax).toContainText('消費税は、ご請求金額（税込）× 10 ÷ 110 の 1 円未満を切り捨てた額です。小計（税抜）は、ご請求金額から消費税を引いた額です。');
    for (const s of [sheet, paper]) {
      await expect(s.locator('.inv-sheet-total')).toHaveText('ご請求金額61,230円（税込）');
      await expect(s.locator('thead tr')).toHaveText('内容金額（税抜）');
      await expect(s.locator('tbody tr')).toHaveText(/^協賛金（\d{4}年度）55,664円$/);
      await expect(s.locator('tfoot tr')).toHaveText(['小計（税抜）55,664円', '消費税（10%）5,566円', '合計61,230円']);
      await expect(s).not.toContainText('登録番号');
    }
    await sheet.screenshot({ path: `${SHOTS}/invoice-tax-2-included.png` });
    // On paper: the sheet with the lines, without the choice above it; still one A4 page.
    await page.emulateMedia({ media: 'print' });
    await expect(paper).toBeVisible();
    await expect(paper).toContainText('消費税（10%）5,566円');
    await expect(tax).toBeHidden();
    await page.emulateMedia({ media: null });
    const pdf = await PDFDocument.load(await page.pdf({ path: `${SHOTS}/invoice-tax-3.pdf`, preferCSSPageSize: true }));
    expect(pdf.getPageCount()).toBe(1);

    // Kept: closed and opened again. 入金確認's amount is the same (the total, tax included).
    await screen.getByTestId('invoice-print-close').click();
    await page.getByTestId('accounting-invoice-print').click();
    await expect(page.getByTestId('invoice-print-tax-choice')).toHaveValue('included');
    await expect(page.getByTestId('invoice-print-sheet').locator('tfoot tr')).toHaveText(['小計（税抜）55,664円', '消費税（10%）5,566円', '合計61,230円']);
    const detail = await (await editor.get(`/api/payments/invoices/${invoice.id}`)).json();
    expect(detail.invoice.amountYen).toBe(INVOICE_YEN);
    await page.getByTestId('invoice-print-close').click();

    // 会計設定 › 請求書の発行者と振込先: the default set to 税込で内訳を出す, then the invoice set back to the default.
    await openBooksSection(page, 'settings');
    await page.getByTestId('books-settings-cat-invoice').click();
    const block = page.getByTestId('invoice-issuer');
    await expect(block.getByTestId('invoice-issuer-tax-default')).toHaveText('表示しない');
    await block.getByTestId('invoice-issuer-edit').click();
    await expect(block.getByTestId('invoice-issuer-tax-default-input')).toHaveValue('none');
    await block.getByTestId('invoice-issuer-tax-default-input').selectOption('included');
    await block.getByTestId('invoice-issuer-save').click();
    await expect(block.getByRole('status').filter({ hasText: '保存しました' })).toHaveText('請求書の発行者と振込先を保存しました。');
    await expect(block.getByTestId('invoice-issuer-tax-default')).toHaveText('税込で内訳を出す');
    await openInvoice(page, invoice.number);
    await page.getByTestId('accounting-invoice-print').click();
    const again = page.getByTestId('invoice-print-tax-choice');
    await again.selectOption('default');
    await expect(page.getByTestId('invoice-print-tax-message')).toHaveText('消費税の書き方を「会計設定の既定（税込で内訳を出す）」に変更しました。');
    await expect(again.locator('option:checked')).toHaveText('会計設定の既定（税込で内訳を出す）');
    await expect(page.getByTestId('invoice-print-sheet').locator('tfoot tr')).toHaveText(['小計（税抜）55,664円', '消費税（10%）5,566円', '合計61,230円']);

    // 会計を見る: the words, no choice.
    await loginAs(page, 'u-viewer-b');
    await openInvoice(page, invoice.number);
    await page.getByTestId('accounting-invoice-print').click();
    const viewer = page.getByTestId('invoice-print-tax');
    await expect(viewer.getByTestId('invoice-print-tax-shown')).toHaveText('消費税の書き方：税込で内訳を出す（会計設定の既定）');
    await expect(viewer.getByTestId('invoice-print-tax-choice')).toHaveCount(0);
    await expect(viewer).toContainText('消費税の書き方を変更できるのは「会計の確定」の権限がある人です。');
    await expect(page.getByTestId('invoice-print-sheet')).toContainText('消費税（10%）5,566円');
  } finally {
    await taxDefaultNone(editor);
    await clearIssuer(editor);
    await cleanUp(editor, invoice.id, deposit.id);
    await editor.dispose();
  }
});

test('B-6: 請求管理 says that a bill to pay is entered in 領収書・証憑, and its link opens that screen', async ({ page, playwright, baseURL }) => {
  test.setTimeout(60_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const prevStatements = await setFeature(editor, 'statements', true);
  const prevFilebox = await setFeature(editor, 'filebox', true);
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'payments');
    const line = page.getByTestId('accounting-filebox-link');
    await expect(line).toHaveText('業者などから届いた請求書（払うもの）は、「領収書・証憑」から登録します ›');
    await expect(line.getByRole('link')).toHaveAttribute('href', '#/books/filebox');
    await page.getByTestId('accounting').locator('.pay-head').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/invoice-b6-line.png`, fullPage: false });
    await line.getByRole('link').click();
    await expect(page.getByTestId('filebox')).toBeVisible();
    // With 領収書・証憑 off, the line is not there (it would lead nowhere).
    await setFeature(editor, 'filebox', false);
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'payments');
    await expect(page.getByTestId('accounting')).toBeVisible();
    await expect(page.getByTestId('accounting-filebox-link')).toHaveCount(0);
  } finally {
    await setFeature(editor, 'filebox', prevFilebox);
    await setFeature(editor, 'statements', prevStatements);
    await editor.dispose();
  }
});
