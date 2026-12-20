import { randomUUID } from 'node:crypto';

import { test, type APIRequestContext, type Page } from './expect';
import { expect } from './expect';

import { fundPortalWallet, seedPortalHistory } from './economic-fixture';
import { installLiveSession } from './live-session';
import { withContext } from '../src/lib/page-context';

/**
 * `/transactions/[id]` and its dispute through the real stack: a real token,
 * the real gateway, a real economic-service on a real PostgreSQL.
 *
 * ## The data
 *
 * The payer tops up through the gateway. The economic test harness reconstructs
 * historical holds. The browser then disputes and resolves a grouped purchase.
 *
 * - **own** — ORG-DEH-0001 pays ORG-DEH-0002, funds held. Both are parties.
 * - **third** — ORG-DEH-0001 pays `ORG-E2E-THIRD`. ORG-DEH-0002 is **not** a
 *   party (the same stand-in third organization as the settlement scenarios).
 * - **order** — a `MARKETPLACE_ORDER` ORG-DEH-0001 owes ORG-DEH-0002, under a
 *   source type of the test's own: `ORDER` is recorded only by
 *   marketplace-service (#334), and no saga runs in this stack.
 *
 * Money moves nowhere: the payment provider is the mock one, and nothing here
 * settles.
 *
 * ## Who does what
 *
 * The payer's administrator opens the dispute; the payee's administrator sees
 * it and is offered no form (economic-service refuses it 403); the system
 * administrator — the platform operator — resolves it, which returns the
 * transaction to where its settlement authority stands — here the escrow, as
 * nothing authorised it (D-083) — and settles nothing. Not the
 * union's administrator: it acts for another organization only within its
 * union's subtree (docs/24 Q-136), and the seeded union does not hold the
 * payer.
 */

const GROSS_SHOWN = '۳٬۴۵۶٬۷۸۹';
const THIRD_ORGANIZATION = 'ORG-E2E-THIRD';
const MISSING_TRANSACTION = 'TXN_01JZZZZZZZZZZZZZZZZZZZZZZZ';
const REASON = `کالا تحویل نشده و پاسخی نیامده است — آزمون ${randomUUID().slice(0, 8)}`;
const RESOLUTION = `تحویل با رسید تأیید شد؛ اعتراض برطرف است — آزمون ${randomUUID().slice(0, 8)}`;

function gatewayUrl(path: string): string {
  const base = process.env.API_GATEWAY_URL;
  if (!base) throw new Error('The live portal browser test requires API_GATEWAY_URL');
  return `${base.replace(/\/+$/, '')}${path}`;
}

async function call<T>(
  request: APIRequestContext,
  token: string,
  method: 'get' | 'post',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const response = await request[method](gatewayUrl(path), {
    headers: {
      authorization: `Bearer ${token}`,
      ...(method === 'post' ? { 'idempotency-key': `e2e-transactions-${randomUUID()}` } : {}),
    },
    ...(body === undefined ? {} : { data: body }),
  });
  return { status: response.status(), body: (await response.json()) as T };
}

async function mainText(page: Page): Promise<string> {
  return (await page.locator('main').innerText()).trim();
}

test.describe('transaction disputes through the live stack', () => {
  test.skip(
    process.env.WEB_LIVE_STACK_E2E !== 'true',
    'needs the live stack the Portal in a browser job starts',
  );
  test.describe.configure({ mode: 'serial' });

  let ownId = '';
  let thirdId = '';
  let orderTransactionId = '';

  test.beforeAll(async ({ browser, newApiContext }) => {
    const context = await browser.newContext();
    const session = await installLiveSession(context, 'orgAdmin');
    await context.close();

    const request = await newApiContext();
    try {
      await fundPortalWallet(request, session.accessToken);
      [ownId, thirdId, orderTransactionId] = seedPortalHistory('transactions');
    } finally {
      await request.dispose();
    }
  });

  test('the payer reaches the transaction from the wallet and opens a dispute', async ({
    context,
    page,
    request,
  }) => {
    const session = await installLiveSession(context, 'orgAdmin');
    await page.goto('/wallet');
    await expect(page.locator(`a[href="/transactions/${ownId}"]`)).toBeVisible();

    await page.goto(`/transactions/${ownId}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('جزئیات تراکنش');
    const before = await mainText(page);
    expect(before).toContain(GROSS_SHOWN);
    expect(before).toContain('اعتراضی ثبت نشده است');
    expect(before).toContain('به هیچ بانک یا درگاه واقعی متصل نیست');

    // The forms are drawn once the browser has been asked for an unresolved
    // submission on this transaction (there is none).
    const form = page.getByRole('form', { name: 'ثبت اعتراض' });
    await expect(form).toBeVisible();
    // An organization administrator is never offered the resolution.
    await expect(page.getByRole('form', { name: 'رسیدگی به اعتراض' })).toHaveCount(0);

    await form.getByLabel('دلیل اعتراض').fill(REASON);
    await form.getByRole('button', { name: 'ثبت اعتراض' }).click();

    // The confirmation is a signed token, shown once and taken out of the address.
    await expect(page.getByText(/اعتراض شما ثبت شد/)).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.has('flash')).toBe(false);
    expect(new URL(page.url()).pathname).toBe(`/transactions/${ownId}`);
    const after = await mainText(page);
    expect(after).toContain('تسویهٔ آن متوقف است');
    expect(after).toContain(REASON);
    await expect(page.getByRole('form', { name: 'ثبت اعتراض' })).toHaveCount(0);

    // A reload shows the record, not the confirmation; a typed flag confirms nothing.
    await page.reload();
    await expect(page.getByText(REASON)).toBeVisible();
    await expect(page.getByText(/اعتراض شما ثبت شد/)).toHaveCount(0);
    // Bound to this session's organization, so it is the flash itself that is refused.
    await page.goto(withContext(session.context, `/transactions/${ownId}?flash=DISPUTE`));
    await expect(page.getByText(REASON)).toBeVisible();
    await expect(page.getByText(/اعتراض شما ثبت شد/)).toHaveCount(0);

    // The record agrees with the screen.
    const read = await call<{ status: string; disputeReason: string | null }>(
      request,
      session.accessToken,
      'get',
      `/v1/transactions/${ownId}`,
    );
    expect(read.status).toBe(200);
    expect(read.body.status).toBe('DISPUTED');
    expect(read.body.disputeReason).toBe(REASON);
  });

  test('the payee sees the dispute and is offered no form', async ({ context, page }) => {
    await installLiveSession(context, 'orgAdminB');
    await page.goto(`/transactions/${ownId}`);

    const text = await mainText(page);
    expect(text).toContain('تسویهٔ آن متوقف است');
    expect(text).toContain(REASON);
    expect(text).toContain('ORG-DEH-0001');
    await expect(page.locator('main form')).toHaveCount(0);
  });

  test('another tenant’s transaction is answered exactly as a missing one', async ({
    context,
    page,
    request,
  }) => {
    const session = await installLiveSession(context, 'orgAdminB');

    // The service: same status, same code. (The message may name the id asked
    // for, so it is compared with that id taken out.)
    const theirs = await call<{ code?: string; message?: string }>(
      request,
      session.accessToken,
      'get',
      `/v1/transactions/${thirdId}`,
    );
    const missing = await call<{ code?: string; message?: string }>(
      request,
      session.accessToken,
      'get',
      `/v1/transactions/${MISSING_TRANSACTION}`,
    );
    expect(theirs.status).toBe(404);
    expect(theirs.status).toBe(missing.status);
    expect(theirs.body.code).toBe(missing.body.code);
    expect((theirs.body.message ?? '').replace(thirdId, '<id>')).toBe(
      (missing.body.message ?? '').replace(MISSING_TRANSACTION, '<id>'),
    );

    // And a dispute aimed at it is refused the same way, changing nothing.
    const disputed = await call<{ code?: string }>(
      request,
      session.accessToken,
      'post',
      `/v1/transactions/${thirdId}/dispute`,
      { reason: 'دلیلی برای آزمون جداسازی مستأجر' },
    );
    expect(disputed.status).toBe(404);

    // The screen: the same words, and nothing that admits the transaction exists.
    await page.goto(`/transactions/${thirdId}`);
    const shownForTheirs = await mainText(page);
    await page.goto(`/transactions/${MISSING_TRANSACTION}`);
    const shownForMissing = await mainText(page);

    expect(shownForTheirs).toBe(shownForMissing);
    expect(shownForTheirs).toContain('تراکنشی یافت نشد');
    expect(shownForTheirs).not.toContain(GROSS_SHOWN);
    expect(shownForTheirs).not.toContain(THIRD_ORGANIZATION);
  });

  test('a platform operator resolves it back to the escrow it was disputed from, authorising and settling nothing (D-083)', async ({
    context,
    page,
    request,
  }) => {
    const session = await installLiveSession(context, 'systemAdmin');
    await page.goto(`/transactions/${ownId}`);

    const form = page.getByRole('form', { name: 'رسیدگی به اعتراض' });
    await expect(form).toContainText('تسویه نمی‌کند');
    await form.getByLabel('شرح تصمیم').fill(RESOLUTION);
    await form.getByRole('button', { name: 'رسیدگی به اعتراض' }).click();

    await expect(page.getByText(/رسیدگی شما ثبت شد/)).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.has('flash')).toBe(false);
    // Held, and never authorised: a resolution lifts the dispute and returns
    // the transaction to where its settlement authority stands — the escrow,
    // not the settlement queue (D-083).
    const text = await mainText(page);
    expect(text).toContain('در وثیقه');
    expect(text).not.toContain('در انتظار تسویه');
    expect(text).toContain('اعتراض ثبت شده بود');

    const read = await call<{ status: string; settlement: unknown }>(
      request,
      session.accessToken,
      'get',
      `/v1/transactions/${ownId}`,
    );
    expect(read.status).toBe(200);
    expect(read.body.status).toBe('HELD');
    expect(read.body.settlement).toBeNull();
  });

  test('a marketplace dispute must go through its order (Q-138)', async ({
    context,
    page,
    request,
  }) => {
    const session = await installLiveSession(context, 'orgAdmin');
    await page.goto(`/transactions/${orderTransactionId}`);

    // Not under `ORDER`, so no order id to link to: the order list. The
    // link to one order is `transactions.spec.tsx`'s, from an ORDER row.
    const link = page.getByRole('link', { name: 'رفتن به فهرست سفارش‌ها' });
    await expect(link).toHaveAttribute('href', '/orders');
    expect(await mainText(page)).toContain('فقط از صفحهٔ همان سفارش');
    await expect(page.locator('main form')).toHaveCount(0);
    await expect(page.locator('main textarea')).toHaveCount(0);

    const path = `/v1/transactions/${orderTransactionId}`;
    const refused = await call<{ code: string }>(
      request,
      session.accessToken,
      'post',
      path + '/dispute',
      { reason: REASON },
    );
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('BUSINESS_RULE_VIOLATION');
    const unchanged = await call<{ status: string }>(request, session.accessToken, 'get', path);
    expect(unchanged.status).toBe(200);
    expect(unchanged.body.status).toBe('HELD');
  });
});

test.describe('transaction creation boundaries', () => {
  test.skip(process.env.WEB_LIVE_STACK_E2E !== 'true', 'needs the live portal stack');

  for (const sourceType of ['ORDER', 'E2E_ORDER']) {
    test(`the payer cannot originate a marketplace obligation with ${sourceType}`, async ({
      context,
      request,
    }) => {
      // Review of #334 round 1, F1: recorded first, a pending order's key made
      // the saga's own obligation 409, and the saga then settled this one.
      const session = await installLiveSession(context, 'orgAdmin');
      const refused = await call<{ code: string; details: unknown[] }>(
        request,
        session.accessToken,
        'post',
        '/v1/transactions',
        {
          transactionType: 'MARKETPLACE_ORDER',
          counterpartyOrganizationId: THIRD_ORGANIZATION,
          grossAmountMinor: '1',
          currency: 'IRR',
          sourceType,
          sourceReference: `ORD_E2E_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
          holdFunds: true,
        },
      );
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('VALIDATION_FAILED');
      expect(refused.body.details).toEqual([
        {
          path: 'sourceType',
          code: 'custom',
          message: 'This source type is recorded only from its owning service',
        },
      ]);
    });
  }

  for (const [transactionType, sourceType] of [
    ['MAINTENANCE_SERVICE', 'E2E'],
    ['PROCUREMENT_ORDER', 'PURCHASE_ORDER'],
  ] as const) {
    test(`the payer cannot originate ${transactionType}`, async ({ context, request }) => {
      const session = await installLiveSession(context, 'orgAdmin');
      const refused = await call<{ code: string }>(
        request,
        session.accessToken,
        'post',
        '/v1/transactions',
        {
          transactionType,
          counterpartyOrganizationId: THIRD_ORGANIZATION,
          grossAmountMinor: '1',
          currency: 'IRR',
          sourceType,
          sourceReference: randomUUID(),
          holdFunds: true,
        },
      );
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('FORBIDDEN');
    });
  }
});
