import { formatJalaliDateTime } from '../src/lib/format/datetime';
import { formatMoney } from '../src/lib/format/money';
import { STRANGER } from '../src/test/return-fixtures';
import { expect, type Locator, type Page } from './expect';
import {
  test as base,
  type Portal,
  amountMinor,
  remainingMinor,
  walletPath,
  paymentPath,
  creditPath,
  detailPath,
  creditId,
  expectedTask,
  payment,
  otherPayment,
  queuePath,
  requeuePath,
  requeuedAt,
  refundJournalPostedAt,
} from './fixtures/refund-reconciliation';

// A signed token can contain the four-character prefix by chance. Match both
// the current task IDs and the older payment-based IDs.
const taskIdentifier = /PRT_(?:[0-9A-HJKMNP-TV-Z]{26}|PAY[-_])/;

const test = base.extend({
  page: async ({ page }, provide) => {
    // React keys are present in the server payload even when the DOM is clean.
    // Keep only the failing surface in diagnostics, never the URL or body.
    const checks: Promise<string | null>[] = [];
    let taskInUrl = false;
    const checkUrl = (url: string): void => {
      taskInUrl ||= taskIdentifier.test(decodeURIComponent(url));
    };
    page.on('request', (request) => checkUrl(request.url()));
    page.on('framenavigated', (frame) => checkUrl(frame.url()));
    // Check delivered responses. Navigating away can discard a speculative
    // prefetch from the browser's buffer, even after its headers arrived.
    page.on('requestfinished', (request) => {
      const response = request.existingResponse();
      if (!response) return;
      const type = response.headers()['content-type']?.split(';')[0];
      if (type !== 'text/html' && type !== 'text/x-component' && type !== 'application/json')
        return;
      const prefetch =
        type === 'text/x-component' && request.headers()['next-router-prefetch'] === '1';
      checks.push(
        response.text().then(
          (body) => (taskIdentifier.test(body) ? type : null),
          () => (prefetch ? null : `unreadable ${type}`),
        ),
      );
    });
    await provide(page);
    expect(taskInUrl).toBe(false);
    expect(checks.length).toBeGreaterThan(0);
    expect((await Promise.all(checks)).filter(Boolean)).toEqual([]);
  },
});

test.use({ locale: 'fa-IR', timezoneId: 'Asia/Tehran', trace: 'off' });

const queue = '/wallet/reconciliation';
const reason = 'بازبینی دوبارهٔ پاسخ آزمایشی';
const warning = 'ارجاع برای بررسی به معنی تکمیل بازپرداخت نیست.';
const stale = 'این صفحه از صف دیگر معتبر نیست';

function details(page: Page, id = payment): Locator {
  return page.getByRole('link', { name: `مشاهدهٔ جزئیات بازپرداخت ${id}`, exact: true });
}

function assertPrivate(content: string): void {
  expect(taskIdentifier.test(content)).toBe(false);
  expect(content.match(/private-[a-z]+|NOT_REACHED|PR[RQ]_[0-9]{26}/g) ?? []).toEqual([]);
  expect(content.includes(reason)).toBe(false);
}

function assertOpaqueSelection(token: string | null): asserts token is string {
  expect(/^[\w-]+\.[\w-]+$/.test(token ?? '')).toBe(true);
  const decoded = Buffer.from(token?.split('.')[0] ?? '', 'base64url').toString();
  assertPrivate(decoded);
  for (const value of [
    'PRT_',
    payment,
    otherPayment,
    creditId,
    amountMinor,
    refundJournalPostedAt,
  ]) {
    expect(decoded.includes(value)).toBe(false);
  }
}

async function openCase(page: Page): Promise<string> {
  await details(page).click();
  await expect(page.getByRole('textbox', { name: /دلیل بازگرداندن به صف/ })).toBeVisible();
  const selection = new URL(page.url()).searchParams.get('selection');
  const ticket = await page.locator('input[name=ticket]').inputValue();
  assertOpaqueSelection(selection);
  assertOpaqueSelection(ticket);
  assertPrivate(decodeURIComponent(page.url()));
  expect(page.url().includes('PRT_')).toBe(false);
  expect((await page.locator('body').innerText()).includes('PRT_')).toBe(false);
  expect(page.url().includes(payment)).toBe(false);
  assertPrivate(await page.content());
  return selection;
}

async function send(page: Page): Promise<void> {
  await page.getByRole('textbox', { name: /دلیل بازگرداندن به صف/ }).fill(reason);
  await page.locator('input[name=confirm]').check();
  await page.getByRole('button', { name: 'بازگرداندن به صف بررسی', exact: true }).click();
}

function expectOnlyRequeue(portal: Portal): void {
  expect(portal.writes).toHaveLength(1);
  expect([...portal.committed]).toEqual([[portal.writes[0]?.key, reason]]);
}

async function loseRequeueReply(page: Page, portal: Portal): Promise<void> {
  const submission = page.locator('input[name=submission]');
  const key = await submission.inputValue();
  expect(key).toBeTruthy();
  const command = { path: requeuePath, key, body: { reason, ...expectedTask } };
  await send(page);
  // This session has no named operator to match a personal receipt against.
  await expect(page.getByRole('main').getByRole('alert')).toContainText('نتیجه همچنان نامشخص است');
  expect(portal.writes).toEqual([command]);
  expectOnlyRequeue(portal);
  const locked = page.getByRole('textbox', { name: /دلیل بازگرداندن به صف/ });
  await expect(locked).toHaveValue(reason);
  await expect(locked).not.toBeEditable();
  await expect(submission).toHaveValue(key);
  await expect(page.locator('input[name=confirm]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toHaveCount(0);
  assertNoReversal(await page.content());
}

test('administrator checks a lost reply without resubmitting and sees only the requeue time on renewed escalation', async ({
  page,
  portal,
}) => {
  await portal.signIn('admin');
  await page.goto(portal.origin + '/wallet');
  await page.getByRole('link', { name: 'صف رسیدگی به بازپرداخت‌ها' }).click();
  await expect(page.getByRole('table')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByText(warning)).toBeVisible();
  await expect(page.getByText(/حالت نمایشی/).first()).toBeVisible();
  await openCase(page);
  await page.reload();
  await expect(page.getByText('پیشنهاد رد شده')).toBeVisible();
  await expect(page.getByText('برای این مورد بازگشتی به صف ثبت نشده است.')).toBeVisible();
  assertPrivate(await page.content());
  await loseRequeueReply(page, portal);
  const check = page.getByRole('button', { name: 'بررسی وضعیت بدون ارسال دوباره', exact: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && new URL(response.url()).pathname === queue,
      ),
      check.click(),
    ]);
    await expect(check).toBeEnabled();
    await expect(page.getByRole('main').getByRole('alert')).toContainText(
      'نتیجه همچنان نامشخص است',
    );
    expectOnlyRequeue(portal);
  }

  await page.goto(portal.origin + queue);
  await expect(details(page, otherPayment)).toBeVisible();
  await expect(details(page)).toHaveCount(0);
  portal.reopen();
  await page.reload();
  await openCase(page);
  await expect(page.getByText(/۱ بار به صف بررسی بازگشته است/)).toBeVisible();
  await expect(page.locator(`li time[datetime="${requeuedAt}"]`)).toHaveCount(1);
  await expect(page.getByText('پیشنهاد رد شده')).toHaveCount(0);
  await page.reload();
  assertPrivate(await page.content());
});

test('a stale row cannot redirect a command to its replacement', async ({ page, portal }) => {
  await portal.signIn('admin');
  await page.goto(portal.origin + queue);
  await openCase(page);
  const mark = portal.reads.length;
  portal.removeSelected();
  await send(page);
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    'وضعیت یا اعتبار انتخاب تغییر کرده است',
  );
  expect(portal.reads.slice(mark)).toEqual([queuePath]);
  await page.reload();
  await expect(page.getByText(stale)).toBeVisible();
  await expect(page.locator('input[name=ticket]')).toHaveCount(0);
  await page.goto(portal.origin + queue);
  await expect(details(page, otherPayment)).toBeVisible();
  await expect(details(page)).toHaveCount(0);
  expect(portal.writes).toEqual([]);
});

// Change the actual FormData after React has synchronized its controlled inputs.
async function sendWithCsrf(page: Page, csrf: string): Promise<void> {
  await page.getByRole('form', { name: 'بازگرداندن به صف بررسی' }).evaluate((form, token) => {
    form.addEventListener('formdata', (event) => {
      (event as FormDataEvent).formData.set('csrf', token);
    });
  }, csrf);
  await send(page);
}

test('invalid CSRF stops an administrator command before reconciliation reads', async ({
  page,
  portal,
}) => {
  await portal.signIn('admin');
  await page.goto(portal.origin + queue);
  await openCase(page);
  const mark = portal.reads.length;
  await sendWithCsrf(page, 'invalid');
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    'اعتبار فرم پایان یافته است.',
  );
  expect(portal.reads.slice(mark)).toEqual([]);
  expect(portal.writes).toEqual([]);
});

for (const [actor, refusal, denial] of [
  ['member', 'اجازهٔ بازگرداندن این مورد به صف را ندارید.', 'دسترسی ندارید'],
  ['outsider', 'وضعیت یا اعتبار انتخاب تغییر کرده است', stale],
] as const) {
  test(`${actor} cannot submit another session’s ticket or read its signed selection`, async ({
    page,
    portal,
  }) => {
    await portal.signIn('admin');
    await page.goto(portal.origin + queue);
    await openCase(page);
    const mark = portal.reads.length;
    const csrf = await portal.signIn(actor);
    await sendWithCsrf(page, csrf);
    await expect(page.getByRole('main').getByRole('alert')).toContainText(refusal);
    // Reload the signed selection under the new session, even with a detail fragment.
    await page.reload();
    await expect(page.getByText(denial, { exact: false })).toBeVisible();
    await expect(page.locator('input[name=ticket]')).toHaveCount(0);
    const html = await page.content();
    assertPrivate(html);
    expect(html.includes('PRT_')).toBe(false);
    expect(html.includes(payment)).toBe(false);
    expect(html.includes(otherPayment)).toBe(false);
    expect(portal.reads.slice(mark)).toEqual([]);
    expect(portal.writes).toEqual([]);
  });
}

const posted = 'افزایش موجودی کیف پول بابت این پرداخت ثبت شد.';
const originalCredit = 'مشاهدهٔ تراکنش اصلی افزایش موجودی';
const reversalPosted = 'سند برگشت این پرداخت در دفتر کل ثبت شد.';
const openReversal = 'مشاهدهٔ سند برگشت';
const completed = 'بازپرداخت تکمیل شد';
const completionTime = /زمان تکمیل بازپرداخت/;

async function expectOriginalCreditLink(
  page: Page,
  { refundCase, refundSelection }: { refundCase?: string; refundSelection?: string } = {},
): Promise<Locator> {
  const detail = page
    .getByRole('heading', { name: 'آخرین وضعیت پرداخت شبیه‌سازی‌شده', exact: true })
    .locator('..');
  await expect(detail).toHaveAttribute('dir', 'rtl');
  const { searchParams } = new URL(page.url());
  expect(searchParams.get('refundCase') === (refundCase ?? null)).toBe(true);
  expect(searchParams.get('refundSelection') === (refundSelection ?? null)).toBe(true);
  if (refundCase || refundSelection) {
    expect(searchParams.has('paymentId')).toBe(false);
    expect(page.url().includes(payment)).toBe(false);
  } else {
    expect(searchParams.get('paymentId')).toBe(payment);
  }
  const context = searchParams.get('ctx');
  expect(context).toBeTruthy();
  assertPrivate(page.url());
  expect(page.url().includes(creditId)).toBe(false);
  const link = detail.getByRole('link', { name: originalCredit, exact: true });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  const href = (await link.getAttribute('href')) ?? '';
  const ticket = new URL(href, page.url()).searchParams.get('paymentReturn');
  assertOpaqueSelection(ticket);
  expect(
    href === `/transactions/${creditId}?from=wallet&paymentReturn=${ticket}&ctx=${context}`,
  ).toBe(true);
  await expect(page.locator('a[href^="/transactions/"]')).toHaveCount(1);
  const html = await page.content();
  assertPrivate(html);
  // On document loads Next.js also serializes this exact href for hydration.
  const serializedHref = String.raw`\"href\":\"${href.replaceAll('&', '\\u0026')}\"`;
  const hydrated = await page
    .locator('script')
    .evaluateAll(
      (scripts, value) =>
        scripts.some(
          ({ textContent }) =>
            textContent?.startsWith('self.__next_f.push(') && textContent.includes(value),
        ),
      serializedHref,
    );
  expect(html.split(creditId).length - 1).toBe(hydrated ? 2 : 1);
  return link;
}

function assertNoReversal(html: string): void {
  for (const claim of [
    completed,
    reversalPosted,
    openReversal,
    'بستن جزئیات سند برگشت',
    'زمان ثبت سند برگشت',
    'id="payment-reversal"',
    refundJournalPostedAt,
    formatJalaliDateTime(refundJournalPostedAt),
  ]) {
    expect(html.includes(claim)).toBe(false);
  }
  expect(completionTime.test(html)).toBe(false);
}

function assertNoCreditEvidence(html: string): void {
  assertPrivate(html);
  assertNoReversal(html);
  for (const value of [posted, originalCredit, creditId]) {
    expect(html.includes(value)).toBe(false);
  }
}

async function expectBalances(page: Page, held: bigint): Promise<void> {
  const available = BigInt(remainingMinor);
  for (const [label, value] of [
    ['قابل برداشت', available],
    ['در وثیقه', held],
    ['مجموع', available + held],
  ] as const) {
    await expect(page.getByText(label, { exact: true }).locator('+ span')).toHaveText(
      formatMoney(value),
    );
  }
}

async function expectConfirmedRefund(page: Page): Promise<void> {
  await expect(page.getByRole('status').filter({ hasText: completed })).toBeVisible();
  const row = page.getByRole('row').filter({ hasText: payment });
  await expect(row).toHaveCount(1);
  await expect(row.getByText(formatMoney(amountMinor), { exact: true })).toBeVisible();
  await expect(row.getByText(completed)).toBeVisible();
  await expect(page.getByText(completionTime)).toHaveCount(1);
  await expect(page.getByText(posted)).toHaveCount(1);
  await expect(page.getByText(reversalPosted, { exact: true })).toBeVisible();
  await expectBalances(page, 0n);
}

async function expectReversal(page: Page): Promise<void> {
  const reversal = page.getByRole('region', { name: 'سند برگشت افزایش موجودی' });
  await expect(reversal).toHaveCount(1);
  await expect(reversal.getByText(formatJalaliDateTime(refundJournalPostedAt))).toBeVisible();
  await expect(reversal.getByText(formatMoney(amountMinor), { exact: true })).toBeVisible();
}

async function expectReportedRefund(page: Page): Promise<void> {
  const reported = 'بازپرداخت در سامانه گزارش شده است';
  await expect(page.getByRole('status').filter({ hasText: reported })).toBeVisible();
  const row = page.getByRole('row').filter({ hasText: payment });
  await expect(row.getByText(reported)).toBeVisible();
  await expect(page.getByText(posted)).toBeVisible();
  await expect(
    page.getByText('ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.'),
  ).toBeVisible();
  await expect(page.getByText(/زمان اعلام‌شده برای بازپرداخت/)).toBeVisible();
  assertNoReversal(await page.content());
}

test('delayed payment recovers and repeated status checks verify one reconciled refund', async ({
  page,
  portal,
}) => {
  test.slow();
  await portal.signIn('admin');
  portal.pinPayment('delayed');
  await page.goto(portal.origin + '/wallet');
  await page.getByRole('link', { name: `مشاهدهٔ پرداخت ${payment}`, exact: true }).click();
  await expect(page.getByText('وضعیت فعلی پرداخت دریافت نشد')).toBeVisible();
  expect(portal.paymentReads).toContain(paymentPath);
  expect(portal.paymentReads.includes(creditPath)).toBe(false);
  assertNoCreditEvidence(await page.content());

  portal.pinPayment('unknown');
  const retry = page.getByRole('button', { name: 'تلاش دوباره برای دریافت وضعیت پرداخت' });
  await retry.click();
  const status = page.getByRole('status');
  await expect(status.filter({ hasText: 'نتیجهٔ بازپرداخت هنوز مشخص نیست' })).toBeVisible();
  await expect(page.getByText(posted)).toBeVisible();
  await expectBalances(page, BigInt(amountMinor));
  await expect(page.getByText(completionTime)).toHaveCount(0);
  const paymentUrl = page.url();
  await expectOriginalCreditLink(page);
  assertNoReversal(await page.content());

  await page.goto(portal.origin + queue);
  await openCase(page);
  await loseRequeueReply(page, portal);
  portal.pinPayment('reversing');
  await page.goto(paymentUrl);
  await expect(
    status.filter({ hasText: 'بازپرداخت تأیید شد، در انتظار ثبت سند برگشت در دفتر کل' }),
  ).toBeVisible();
  await expectBalances(page, BigInt(amountMinor));
  await expectOriginalCreditLink(page);
  assertNoReversal(await page.content());

  const refresh = page.getByRole('button', { name: 'به‌روزرسانی وضعیت', exact: true });
  const selection = new URL(paymentUrl);
  selection.searchParams.delete('paymentRefresh');
  portal.pinPayment('refunded');
  for (const action of ['refresh', 'refresh', 'reload']) {
    const mark = portal.paymentReads.length;
    if (action === 'reload') {
      const before = page.url();
      await page.reload();
      expect(page.url() === before).toBe(true);
    } else {
      await refresh.click();
    }
    await expectConfirmedRefund(page);
    const updated = new URL(page.url());
    updated.searchParams.delete('paymentRefresh');
    expect(updated.href === selection.href).toBe(true);
    expect(portal.paymentReads.slice(mark)).toEqual([walletPath, paymentPath, creditPath]);
    await expect(page.getByRole('link', { name: openReversal, exact: true })).toBeVisible();
    await expectOriginalCreditLink(page);
    expectOnlyRequeue(portal);
  }

  // The list still reports a refund while the selected detail is unavailable.
  portal.pinPayment('refundedDelayed');
  const failed = portal.paymentReads.length;
  await refresh.click();
  await expect(page.getByText('وضعیت فعلی پرداخت دریافت نشد')).toBeVisible();
  expect(portal.paymentReads.slice(failed)).toEqual([walletPath, paymentPath]);
  assertNoCreditEvidence(await page.content());

  portal.pinPayment('refunded');
  const recovered = portal.paymentReads.length;
  await retry.click();
  await expectConfirmedRefund(page);
  await expectOriginalCreditLink(page);
  expect(portal.paymentReads.slice(recovered)).toEqual([walletPath, paymentPath, creditPath]);
  const receipt = portal.paymentReads.length;
  await page.getByRole('link', { name: openReversal, exact: true }).click();
  await expectConfirmedRefund(page);
  await expectReversal(page);
  await expectOriginalCreditLink(page);
  expect(portal.paymentReads.slice(receipt)).toEqual([walletPath, paymentPath, creditPath]);
  expectOnlyRequeue(portal);

  await portal.signIn('outsider');
  const mark = portal.paymentReads.length;
  await page.reload();
  await expect(page.getByText('دسترسی ندارید', { exact: true }).first()).toBeVisible();
  expect(portal.paymentReads.slice(mark)).toEqual([walletPath]);
  await expect(page.getByText('مجموع', { exact: true })).toHaveCount(0);
  assertNoPaymentEvidence(await page.content());
  expectOnlyRequeue(portal);
});

const returnToPayment = 'بازگشت به همین پرداخت';
const settled = 'تسویه‌شده';

// A closed case is not proof of a reversal. Only a separate read of this wallet's
// payment may supply the posting. Only its opaque link belongs on the case;
// the transaction, reversal region and monetary controls stay in the wallet.
async function expectCasePosting(page: Page, portal: Portal, mark: number): Promise<void> {
  const journal = page.locator('dd').filter({ hasText: reversalPosted });
  await expect(journal).toHaveCount(1);
  await expect(journal).toBeVisible();
  const instant = journal.locator('time');
  await expect(instant).toHaveAttribute('datetime', refundJournalPostedAt);
  await expect(instant).toHaveText(formatJalaliDateTime(refundJournalPostedAt));
  expect(portal.paymentReads.slice(mark)).toEqual([walletPath, paymentPath, creditPath]);
  const html = await page.content();
  assertPrivate(html);
  for (const forbidden of [
    completed,
    posted,
    originalCredit,
    creditId,
    'بستن جزئیات سند برگشت',
    'زمان ثبت سند برگشت',
    'id="payment-reversal"',
  ]) {
    expect(html.includes(forbidden)).toBe(false);
  }
  expect(completionTime.test(html)).toBe(false);
  await expect(page.locator('input[name=ticket]')).toHaveCount(0);

  const link = page.getByRole('link', { name: openReversal, exact: true });
  await expect(link).toHaveCount(1);
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  const here = new URL(page.url());
  const current = here.searchParams.get('refundCase');
  assertOpaqueSelection(current);
  const context = here.searchParams.get('ctx');
  expect(context).toBeTruthy();
  const destination = new URL((await link.getAttribute('href')) ?? '', here);
  expect(destination.origin).toBe(here.origin);
  expect(destination.pathname).toBe('/wallet');
  expect(destination.hash).toBe('#payment-reversal');
  expect([...destination.searchParams.keys()].sort()).toEqual(['ctx', 'paymentView', 'refundCase']);
  expect(destination.searchParams.get('paymentView')).toBe('reversal');
  expect(destination.searchParams.get('ctx') === context).toBe(true);
  expect(destination.searchParams.get('refundCase') === current).toBe(true);
  expect(destination.href.includes(payment)).toBe(false);
  assertPrivate(destination.href);
}

async function openRefundCase(page: Page, portal: Portal): Promise<string> {
  await portal.signIn('admin');
  await page.goto(portal.origin + queue);
  await openCase(page);
  await loseRequeueReply(page, portal);
  portal.pinPayment('reversing');
  await page.getByRole('link', { name: 'بازگشت به کیف پول', exact: true }).click();
  await expectBalances(page, BigInt(amountMinor));
  assertNoReversal(await page.content());
  const mark = portal.reads.length;
  await page
    .getByRole('link', { name: `مشاهدهٔ پروندهٔ بازپرداخت ${payment}`, exact: true })
    .click();
  await expect(page.getByText('این پرونده فقط برای مشاهده است.')).toBeVisible();
  await expect(page.getByText(/در انتظار بررسی است\./)).toBeVisible();
  const refundCase = new URL(page.url()).searchParams.get('refundCase');
  assertOpaqueSelection(refundCase);
  expect(page.url().includes(payment)).toBe(false);
  await expect(page.locator('input[name=ticket]')).toHaveCount(0);
  assertNoCreditEvidence(await page.content());

  const missingRead = portal.paymentReads.length;
  portal.pinPayment('refundedWithoutJournal');
  await page.getByRole('button', { name: 'به‌روزرسانی وضعیت پرونده' }).click();
  await expect(page.getByText('بسته شدن پرونده به معنی تأیید تسویه نیست.')).toBeVisible();
  await expect(
    page.getByText('ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.'),
  ).toBeVisible();
  expect(portal.reads.slice(mark)).toEqual([detailPath, detailPath]);
  expect(portal.paymentReads.slice(missingRead)).toEqual([walletPath, paymentPath, creditPath]);
  assertNoCreditEvidence(await page.content());

  const freshRead = portal.paymentReads.length;
  portal.pinPayment('refunded');
  await page.getByRole('button', { name: 'به‌روزرسانی وضعیت پرداخت', exact: true }).click();
  await expectCasePosting(page, portal, freshRead);
  expect(new URL(page.url()).searchParams.get('refundCase')).toBe(refundCase);
  await page.getByRole('link', { name: 'بازگشت به کیف پول', exact: true }).click();
  await expectConfirmedRefund(page);
  expect(portal.reads.slice(mark)).toEqual([detailPath, detailPath, detailPath, detailPath]);
  return refundCase;
}

async function expectPostedTransaction(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'جزئیات تراکنش', exact: true })).toBeVisible();
  await expect(page.getByText(/پلتفرم به هیچ بانک/)).toBeVisible();
  for (const [label, value] of [
    ['شناسهٔ تراکنش', creditId],
    ['نوع', 'افزایش موجودی'],
    ['وضعیت', settled],
    ['مبلغ کل', formatMoney(amountMinor)],
    ['کارمزد', formatMoney('0')],
    ['مبلغ خالص', formatMoney(amountMinor)],
  ] as const) {
    await expect(page.getByText(label, { exact: true }).locator('+ dd')).toHaveText(value);
  }
  await expect(page.getByText('مرجع', { exact: true }).locator('+ dd')).toContainText(payment);
  const html = await page.content();
  assertPrivate(html);
  // The settled original credit is not itself proof of a refund.
  assertNoReversal(html);
}

async function expectNoTransaction(page: Page): Promise<void> {
  await expect(page.getByRole('link', { name: returnToPayment, exact: true })).toHaveCount(0);
  const html = await page.content();
  assertPrivate(html);
  for (const value of [payment, amountMinor, formatMoney(amountMinor), settled]) {
    expect(html.includes(value)).toBe(false);
  }
  assertNoPaymentEvidence(await page.locator('body').innerText());
}

test('an open queue case retains its selection through the credit and rejects a replaced row', async ({
  page,
  portal,
}) => {
  test.slow();
  await portal.signIn('admin');
  portal.pinPayment('unknown');
  await page.goto(portal.origin + queue);
  const refundSelection = await openCase(page);
  const viewPayment = page.getByRole('link', { name: 'مشاهدهٔ پرداخت در کیف پول', exact: true });
  await viewPayment.click();
  const credit = await expectOriginalCreditLink(page, { refundSelection });
  assertNoReversal(await page.content());
  await credit.click();
  await expectPostedTransaction(page);
  await page.getByRole('link', { name: returnToPayment, exact: true }).click();
  await expectOriginalCreditLink(page, { refundSelection });
  await expect(
    page.getByRole('status').filter({ hasText: 'نتیجهٔ بازپرداخت هنوز مشخص نیست' }),
  ).toBeVisible();
  await expectBalances(page, BigInt(amountMinor));
  assertNoReversal(await page.content());

  await page.getByRole('link', { name: 'بازگشت به پروندهٔ بازپرداخت', exact: true }).click();
  await expect(viewPayment).toBeVisible();
  expect(new URL(page.url()).searchParams.get('selection') === refundSelection).toBe(true);
  const mark = portal.paymentReads.length;
  const cases = portal.reads.length;
  portal.removeSelected();
  await viewPayment.click();
  await expect(page.getByText('اطلاعات پرداخت این پرونده در دسترس نیست.')).toBeVisible();
  expect(portal.reads.slice(cases)).toEqual([queuePath]);
  expect(portal.paymentReads.slice(mark)).toEqual([walletPath]);
  const html = await page.content();
  assertNoCreditEvidence(html);
  expect(html.includes(otherPayment)).toBe(false);
  expect(portal.writes).toEqual([]);
});

test('refund case returns through the posted credit and rechecks the same reversal on recovery', async ({
  page,
  portal,
}) => {
  test.slow();
  const refundCase = await openRefundCase(page, portal);
  await page.getByRole('link', { name: openReversal, exact: true }).click();
  await expectReversal(page);
  const selection = new URL(page.url());
  expect(selection.hash).toBe('#payment-reversal');
  expect(selection.searchParams.get('paymentView')).toBe('reversal');
  selection.searchParams.sort();

  for (const snapshot of ['refunded', 'refundedWithoutJournal'] as const) {
    const credit = await expectOriginalCreditLink(page, { refundCase });
    const mark = portal.paymentReads.length;
    const cases = portal.reads.length;
    await credit.click();
    await expectPostedTransaction(page);
    expect(portal.paymentReads.slice(mark)).toEqual([creditPath]);
    expect(portal.reads.slice(cases)).toEqual([]);
    const back = page.getByRole('link', { name: returnToPayment, exact: true });
    await expect(back).toHaveAttribute('referrerpolicy', 'no-referrer');
    portal.pinPayment(snapshot);
    await back.click();
    if (snapshot === 'refunded') {
      await expectConfirmedRefund(page);
      await expectReversal(page);
    } else {
      await expectReportedRefund(page);
    }
    const returned = new URL(page.url());
    returned.searchParams.sort();
    expect(returned.href === selection.href).toBe(true);
    expect(portal.reads.slice(cases)).toEqual([detailPath]);
    expect(portal.paymentReads.slice(mark)).toEqual([
      creditPath,
      walletPath,
      paymentPath,
      creditPath,
    ]);
  }

  portal.pinPayment('refunded');
  const recoveredCase = portal.reads.length;
  const recoveredPayment = portal.paymentReads.length;
  await page.reload();
  await expectConfirmedRefund(page);
  await expectReversal(page);
  await expectOriginalCreditLink(page, { refundCase });
  expect(portal.reads.slice(recoveredCase)).toEqual([detailPath]);
  expect(portal.paymentReads.slice(recoveredPayment)).toEqual([
    walletPath,
    paymentPath,
    creditPath,
  ]);
  const freshRead = portal.paymentReads.length;
  await page.getByRole('link', { name: 'بازگشت به پروندهٔ بازپرداخت', exact: true }).click();
  await expect(page.getByText('بسته شدن پرونده به معنی تأیید تسویه نیست.')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('refundCase') === refundCase).toBe(true);
  await expectCasePosting(page, portal, freshRead);
  // Follow the case's new shortcut too. The plain wallet link is used in openRefundCase.
  const start = portal.paymentReads.length;
  await page.getByRole('link', { name: openReversal, exact: true }).click();
  await expectReversal(page);
  await expectConfirmedRefund(page);
  expect(portal.paymentReads.slice(start)).toEqual([walletPath, paymentPath, creditPath]);
  await expectOriginalCreditLink(page, { refundCase });
  expectOnlyRequeue(portal);
});

test('a posted refund requires an authorized credit for this exact payment and amount', async ({
  page,
  portal,
}) => {
  test.slow();
  const refundCase = await openRefundCase(page, portal);
  await page.getByRole('link', { name: openReversal, exact: true }).click();
  await expectReversal(page);

  for (const mismatch of ['differentPayment', 'shortByOneRial', 'foreign', 'denied'] as const) {
    const mark = portal.paymentReads.length;
    portal.pinCredit(mismatch);
    await page.reload();
    await expect(
      page.getByText('ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.'),
    ).toBeVisible();
    expect(portal.paymentReads.slice(mark)).toEqual([walletPath, paymentPath, creditPath]);
    const html = await page.content();
    assertNoCreditEvidence(html);
    expect(html.includes(otherPayment)).toBe(false);
    expect(html.includes(STRANGER)).toBe(false);
  }

  portal.pinCredit('matching');
  await page.reload();
  await expectConfirmedRefund(page);
  await expectReversal(page);
  const credit = await expectOriginalCreditLink(page, { refundCase });
  const mark = portal.paymentReads.length;
  portal.pinCredit('denied');
  await credit.click();
  await expect(page.getByText('این تراکنش در اختیار شما نیست.')).toBeVisible();
  await expectNoTransaction(page);
  expect(portal.paymentReads.slice(mark)).toEqual([creditPath]);

  portal.pinCredit('matching');
  await portal.signIn('outsider');
  await page.reload();
  await expect(page.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
  await expectNoTransaction(page);
  expect(portal.paymentReads.slice(mark)).toEqual([creditPath]);
  expectOnlyRequeue(portal);
});

test('a refunded detail without journal proof reports the refund but cannot confirm it', async ({
  page,
  portal,
}) => {
  await portal.signIn('admin');
  await page.goto(portal.origin + queue);
  await openCase(page);
  await loseRequeueReply(page, portal);

  portal.pinPayment('refundedWithoutJournal');
  await page.goto(portal.origin + '/wallet');
  expect((await page.content()).includes(creditId)).toBe(false);
  for (const snapshot of ['refundedWithoutJournal', 'refundedWithoutPostingTime'] as const) {
    const mark = portal.paymentReads.length;
    if (snapshot === 'refundedWithoutJournal') {
      await page.getByRole('link', { name: `مشاهدهٔ پرداخت ${payment}`, exact: true }).click();
    } else {
      portal.pinPayment(snapshot);
      const request = new URL(page.url());
      request.searchParams.set('paymentView', 'reversal');
      await page.goto(request.href);
    }
    await expectReportedRefund(page);
    expect(portal.paymentReads.slice(mark)).toEqual([walletPath, paymentPath, creditPath]);
    await expectOriginalCreditLink(page);
  }
  expectOnlyRequeue(portal);
});

test('a captured intent without a verified journal cannot prove a wallet credit', async ({
  page,
  portal,
}) => {
  await portal.signIn('admin');
  portal.pinPayment('unknownWithoutCredit');
  await page.goto(portal.origin + '/wallet');
  const mark = portal.paymentReads.length;
  await page.getByRole('link', { name: `مشاهدهٔ پرداخت ${payment}`, exact: true }).click();
  await expect(page.getByText('ثبت مبلغ این پرداخت در کیف پول قابل تأیید نیست.')).toBeVisible();
  expect(portal.paymentReads.slice(mark)).toEqual([walletPath, paymentPath]);
  assertNoCreditEvidence(await page.content());
  expect(portal.writes).toEqual([]);
});

for (const access of ['denied', 'foreign'] as const) {
  test(`a ${access} transaction cannot substantiate the original wallet credit`, async ({
    page,
    portal,
  }) => {
    await portal.signIn('admin');
    portal.pinPayment('unknown');
    portal.pinCredit(access);
    await page.goto(portal.origin + '/wallet');
    const mark = portal.paymentReads.length;
    await page.getByRole('link', { name: `مشاهدهٔ پرداخت ${payment}`, exact: true }).click();
    await expect(page.getByText('ثبت مبلغ این پرداخت در کیف پول قابل تأیید نیست.')).toBeVisible();
    expect(portal.paymentReads.slice(mark)).toEqual([walletPath, paymentPath, creditPath]);
    const html = await page.content();
    assertNoCreditEvidence(html);
    expect(html.includes(STRANGER)).toBe(false);
    expect(portal.writes).toEqual([]);
  });
}

function assertNoPaymentEvidence(html: string): void {
  assertNoCreditEvidence(html);
  for (const value of [amountMinor, formatMoney(amountMinor), formatMoney(remainingMinor)]) {
    expect(html.includes(value)).toBe(false);
  }
}

test('a forbidden payment lookup cannot fetch or expose wallet credit evidence', async ({
  page,
  portal,
}) => {
  await portal.signIn('admin');
  portal.pinPayment('unknown');
  await page.goto(portal.origin + '/wallet');
  const href = await page
    .getByRole('link', { name: `مشاهدهٔ پرداخت ${payment}`, exact: true })
    .getAttribute('href');
  if (!href?.startsWith('/wallet?')) throw new Error('Missing local wallet selection');
  const mark = portal.paymentReads.length;
  portal.pinPayment('denied');
  await page.goto(portal.origin + href);
  await expect(page.getByText('اطلاعات این پرداخت در دسترس نیست.')).toBeVisible();
  expect(portal.paymentReads.slice(mark)).toEqual([walletPath, paymentPath]);
  assertNoPaymentEvidence(await page.content());
  expect(portal.writes).toEqual([]);
});
