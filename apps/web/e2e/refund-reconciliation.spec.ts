import { expect, type Locator, type Page } from './expect';
import {
  test,
  payment,
  otherPayment,
  queuePath,
  requeuePath,
  requeuedAt,
} from './fixtures/refund-reconciliation';

test.use({ locale: 'fa-IR', timezoneId: 'Asia/Tehran', trace: 'off' });

const queue = '/wallet/reconciliation';
const reason = 'بازبینی دوبارهٔ پاسخ آزمایشی';
const warning = 'ارجاع برای بررسی به معنی تکمیل بازپرداخت نیست.';
const stale = 'این صفحه از صف دیگر معتبر نیست';

function details(page: Page, id = payment): Locator {
  return page.getByRole('link', { name: `مشاهدهٔ جزئیات بازپرداخت ${id}`, exact: true });
}

function assertPrivate(content: string): void {
  expect(content.match(/private-[a-z]+|NOT_REACHED|PR[RQ]_[0-9]{26}/g) ?? []).toEqual([]);
  expect(content.includes(reason)).toBe(false);
}

async function openCase(page: Page): Promise<void> {
  await details(page).click();
  await expect(page.getByRole('textbox', { name: /دلیل بازگرداندن به صف/ })).toBeVisible();
  const selection = new URL(page.url()).searchParams.get('selection');
  const ticket = await page.locator('input[name=ticket]').inputValue();
  for (const token of [selection, ticket]) {
    expect(token).toBeTruthy();
    const decoded = Buffer.from(token?.split('.')[0] ?? '', 'base64url').toString();
    assertPrivate(decoded);
    expect(decoded.includes('PRT_')).toBe(false);
    expect(decoded.includes(payment)).toBe(false);
  }
  assertPrivate(decodeURIComponent(page.url()));
  expect(page.url().includes('PRT_')).toBe(false);
  expect((await page.locator('body').innerText()).includes('PRT_')).toBe(false);
  expect(page.url().includes(payment)).toBe(false);
  assertPrivate(await page.content());
}

async function send(page: Page, retry = false): Promise<void> {
  if (!retry) await page.getByRole('textbox', { name: /دلیل بازگرداندن به صف/ }).fill(reason);
  await page.locator('input[name=confirm]').check();
  await page
    .getByRole('button', {
      name: retry ? 'ارسال دوبارهٔ همین درخواست' : 'بازگرداندن به صف بررسی',
      exact: true,
    })
    .click();
}

test('administrator retries a lost reply once and sees only the requeue time on renewed escalation', async ({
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
  const submission = page.locator('input[name=submission]');
  const key = await submission.inputValue();
  expect(key).toBeTruthy();
  const command = { path: requeuePath, key, body: { reason } };
  await send(page);
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    'نتیجهٔ درخواست مشخص نیست.',
  );
  expect(portal.writes).toEqual([command]);
  expect(portal.committed.size).toBe(1);
  const locked = page.getByRole('textbox', { name: /دلیل بازگرداندن به صف/ });
  await expect(locked).toHaveValue(reason);
  await expect(locked).not.toBeEditable();
  await expect(submission).toHaveValue(key);
  await send(page, true);
  await expect(
    page.getByRole('status').filter({ hasText: 'درخواست بررسی دوباره ثبت شد.' }),
  ).toContainText('این به معنی تکمیل بازپرداخت نیست.');
  await expect(submission).toHaveCount(0);
  expect(portal.writes).toEqual([command, command]);
  expect(portal.committed.size).toBe(1);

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
