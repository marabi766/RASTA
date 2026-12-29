/**
 * @jest-environment node
 */
import { signedPlacement } from '@/test/order-placement';
import { CSRF_FIELD } from '@/server/csrf';
import { SUBMISSION_FIELD, mintSubmissionId } from '@/server/submission';
import { signPayload } from '@/server/signed-payload';
import { drawnOffer, stampOffer } from '@/server/offer-stamp';
import { offerStampField } from '@/lib/place-order-fields';
import type * as OrderWrites from '@/server/place-order';
import type { WebSession } from '@/server/session';

import type * as OrderActions from './place-order-actions';
import { IDLE_PLACE_ORDER_FORM } from './place-order-form-state';
import { actingAccessToken } from '@/test/session-token';
import { landing } from '@/test/landing';

/**
 * The place-order form's one write path — the same order-of-checks suite as
 * `wallet/actions.spec.ts`: session, CSRF, submission id, each proven to call
 * nothing on its own, then what the service's answers become.
 */

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const currentSession = jest.fn();
const placeOrder = jest.fn();
const redirect = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

const missingSessionReason = jest.fn();
jest.mock('@/server/current-session', () => ({
  currentSession: () => currentSession(),
  missingSessionReason: () => missingSessionReason(),
}));
jest.mock('next/navigation', () => ({ redirect: (url: string) => redirect(url) }));
const fetchDemoMode = jest.fn();
jest.mock('@/server/demo-mode', () => ({
  fetchDemoMode: (...args: unknown[]) => fetchDemoMode(...args),
}));
jest.mock('@/server/place-order', () => {
  const actual = jest.requireActual('@/server/place-order');
  return { ...actual, placeOrder: (...args: unknown[]) => placeOrder(...args) };
});

const actions =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('./place-order-actions') as typeof OrderActions;
const { submitPlaceOrder } = actions;

const SESSION = {
  subject: 'user-1',
  username: 'buyer',
  organizationId: 'ORG-DEH-0001',
  accessToken: actingAccessToken('ORG-DEH-0001'),
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf-token-for-this-session',
  issuedAt: 1_900_000_000,
} satisfies WebSession;

/** The version the page drew for the offer: what the body names, whatever the form says. */
const DRAWN = 4;
const TERMS = {
  productId: 'PRD_TEST',
  supplierOrganizationId: 'ORG-TEST-SUPPLIER',
  unitPriceMinor: '100',
  currency: 'IRR',
};
const GOOD = {
  offerId: 'OFR_SEED_AGGREGATE_D2',
  quantity: '3',
  offerStamp: stampOffer(SESSION, { ...TERMS, id: 'OFR_SEED_AGGREGATE_D2', version: DRAWN }),
};

function formData(
  fields: Record<string, string>,
  options: { csrf?: string | null; submission?: string | null } = {},
): FormData {
  const form = new FormData();
  // A stamp is posted under its offer's own name, as the page draws it.
  for (const [key, value] of Object.entries(fields))
    form.set(key === 'offerStamp' ? offerStampField(fields.offerId ?? '') : key, value);
  const csrf = options.csrf === undefined ? SESSION.csrfToken : options.csrf;
  if (csrf !== null) form.set(CSRF_FIELD, csrf);
  const submission =
    options.submission === undefined ? mintSubmissionId(SESSION) : options.submission;
  if (submission !== null) form.set(SUBMISSION_FIELD, submission);
  return form;
}

beforeEach(() => {
  currentSession.mockResolvedValue(SESSION);
  missingSessionReason.mockReset();
  missingSessionReason.mockResolvedValue('NO_SESSION');
  fetchDemoMode.mockReset().mockResolvedValue('SIMULATED');
  placeOrder.mockReset();
  placeOrder.mockResolvedValue({
    kind: 'CREATED',
    data: { id: 'ORD_1' },
    correlationId: 'corr-sample',
  });
  redirect.mockClear();
});

describe('placing an order — the full order of checks', () => {
  it('refuses a post with no session, and calls nothing', async () => {
    currentSession.mockResolvedValue(null);
    expect(await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD))).toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('refuses a post whose session is only unavailable as SESSION_UNAVAILABLE, not "ended"', async () => {
    currentSession.mockResolvedValue(null);
    missingSessionReason.mockResolvedValue('SESSION_UNAVAILABLE');
    expect(await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD))).toEqual({
      kind: 'REFUSED',
      reason: 'SESSION_UNAVAILABLE',
    });
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('refuses a post with no CSRF token, and calls nothing', async () => {
    expect(await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { csrf: null }))).toEqual({
      kind: 'REFUSED',
      reason: 'CSRF',
    });
    expect(fetchDemoMode).not.toHaveBeenCalled();
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('refuses a submission id this server did not mint, and calls nothing', async () => {
    const notMinted = [
      'chosen-by-the-client',
      `sub_${'A'.repeat(38)}`,
      mintSubmissionId({ ...SESSION, subject: 'someone-else' }),
      mintSubmissionId({ ...SESSION, csrfToken: 'the-token-before-re-login' }),
    ];
    for (const submission of notMinted) {
      expect(await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }))).toEqual(
        { kind: 'REFUSED', reason: 'SUBMISSION' },
      );
    }
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it('checks CSRF before the submission id', async () => {
    const state = await submitPlaceOrder(
      IDLE_PLACE_ORDER_FORM,
      formData(GOOD, { csrf: 'wrong', submission: 'also-wrong' }),
    );
    expect(state).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
  });

  it('does not call the service for a form that fails its own rules', async () => {
    const state = await submitPlaceOrder(
      IDLE_PLACE_ORDER_FORM,
      formData({ offerId: '', quantity: '0' }),
    );
    expect(state).toMatchObject({
      kind: 'INVALID',
      fieldErrors: { offerId: expect.any(String), quantity: expect.any(String) },
    });
    expect(placeOrder).not.toHaveBeenCalled();
  });
});

describe('pilot order placement', () => {
  it.each(['REAL', 'UNKNOWN', 'OUTAGE'] as const)(
    'ignores client claims of simulation when disclosure changes to %s',
    async (mode) => {
      const form = formData({ ...GOOD, demoMode: 'SIMULATED', simulated: 'true' });
      if (mode === 'OUTAGE') fetchDemoMode.mockRejectedValueOnce(new Error('offline'));
      else fetchDemoMode.mockResolvedValueOnce(mode);

      const state = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, form);

      expect(fetchDemoMode).toHaveBeenCalledTimes(1);
      expect(fetchDemoMode).toHaveBeenCalledWith(SESSION);
      expect(placeOrder).not.toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
      if (mode === 'REAL') {
        expect(state).toMatchObject({
          kind: 'INVALID',
          message: expect.stringContaining('فقط با پرداخت شبیه‌سازی‌شده'),
        });
      } else {
        expect(state).toEqual({ kind: 'REFUSED', reason: 'PROVIDER_UNKNOWN' });
      }
    },
  );

  it.each(['REAL', 'UNKNOWN'] as const)(
    'keeps the original unconfirmed order without resending when disclosure becomes %s',
    async (mode) => {
      const form = formData(GOOD);
      placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_FIRST' });
      const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, form);
      expect(first.kind).toBe('UNCONFIRMED');
      fetchDemoMode.mockResolvedValueOnce(mode);

      expect(await submitPlaceOrder(first, form)).toEqual({ ...first, retryRefused: true });
      expect(fetchDemoMode).toHaveBeenCalledTimes(2);
      expect(placeOrder).toHaveBeenCalledTimes(1);
      expect(redirect).not.toHaveBeenCalled();
    },
  );
});

describe('placing an order — what the service answers', () => {
  it('sends the one-line body under the submission id the form carried, then goes to the order', async () => {
    const submission = mintSubmissionId(SESSION);
    await expect(
      submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission })),
    ).rejects.toThrow(/NEXT_REDIRECT/);

    expect(fetchDemoMode).toHaveBeenCalledTimes(1);
    expect(fetchDemoMode).toHaveBeenCalledWith(SESSION);
    expect(placeOrder).toHaveBeenCalledTimes(1);
    expect(placeOrder).toHaveBeenCalledWith(
      SESSION,
      { lines: [{ offerId: 'OFR_SEED_AGGREGATE_D2', offerVersion: DRAWN, quantity: 3 }] },
      submission,
      drawnOffer(SESSION, GOOD.offerStamp, GOOD.offerId),
    );
    expect(landing(redirect.mock.calls[0]![0] as string, SESSION, 'ORD_1', ['PLACED'])).toEqual({
      path: '/orders/ORD_1',
      query: {},
      bound: true,
      confirmed: 'PLACED',
    });
  });

  it('sends a double submit under one key — the double-submit case', async () => {
    const submission = mintSubmissionId(SESSION);
    for (let i = 0; i < 2; i += 1) {
      await expect(
        submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission })),
      ).rejects.toThrow(/NEXT_REDIRECT/);
    }
    expect(placeOrder.mock.calls.map((args) => args[2])).toEqual([submission, submission]);
  });

  it('encodes the order id it was handed into the redirect', async () => {
    placeOrder.mockResolvedValue({ kind: 'CREATED', data: { id: 'a/b?c' }, correlationId: 'c' });
    await expect(submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD))).rejects.toThrow(
      /NEXT_REDIRECT/,
    );
    expect(landing(redirect.mock.calls[0]![0] as string, SESSION, 'a/b?c', ['PLACED'])).toEqual({
      path: '/orders/a%2Fb%3Fc',
      query: {},
      bound: true,
      confirmed: 'PLACED',
    });
  });

  it('keeps what was typed when the service refuses it, under the same submission id', async () => {
    placeOrder.mockResolvedValue({
      kind: 'INVALID',
      fieldErrors: {},
      message: 'سفارش با شرایط کنونی این پیشنهاد جور نیست',
      correlationId: 'c',
    });
    const submission = mintSubmissionId(SESSION);
    const state = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
    expect(state).toMatchObject({
      kind: 'INVALID',
      submissionId: submission,
      values: { offerId: GOOD.offerId, quantity: '3', offerStamp: GOOD.offerStamp },
      message: 'سفارش با شرایط کنونی این پیشنهاد جور نیست',
    });
    expect(redirect).not.toHaveBeenCalled();
  });

  it('answers an offer that is gone as its own outcome and keeps the choice', async () => {
    placeOrder.mockResolvedValue({ kind: 'NOT_FOUND', correlationId: 'c' });
    expect(await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD))).toMatchObject({
      kind: 'NOT_FOUND',
      values: { offerId: GOOD.offerId },
    });
  });

  it('carries the correlation id of a forbidden attempt', async () => {
    placeOrder.mockResolvedValue({ kind: 'FORBIDDEN', correlationId: 'COR_1' });
    expect(await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD))).toEqual({
      kind: 'FORBIDDEN',
      correlationId: 'COR_1',
    });
  });

  it.each(['UNKNOWN_OUTCOME', 'IN_PROGRESS'])(
    'never says nothing was ordered after %s, and keeps the values and the submission id',
    async (kind) => {
      placeOrder.mockResolvedValue({ kind, retryAfterSeconds: 1, correlationId: 'COR_3' });
      const submission = mintSubmissionId(SESSION);
      expect(await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }))).toEqual(
        {
          kind: 'UNCONFIRMED',
          correlationId: 'COR_3',
          submissionId: submission,
          values: GOOD,
        },
      );
    },
  );

  // F2: the quantity kept for a retry is the count that was sent, not the text typed.
  it.each([
    ['leading zeros', '00000000000000003'],
    ['Persian digits', '۰۰۳'],
    ['padding', ' 3 '],
  ])('keeps the quantity that was sent, not the text typed (%s)', async (_name, typed) => {
    placeOrder.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_Z' });
    const submission = mintSubmissionId(SESSION);
    const state = await submitPlaceOrder(
      IDLE_PLACE_ORDER_FORM,
      formData({ ...GOOD, quantity: typed }, { submission }),
    );

    expect(placeOrder.mock.calls[0]?.[1]).toEqual({
      lines: [{ offerId: GOOD.offerId, offerVersion: DRAWN, quantity: 3 }],
    });
    expect(state).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: 'COR_Z',
      submissionId: submission,
      values: { offerId: GOOD.offerId, quantity: '3', offerStamp: GOOD.offerStamp },
    });
  });

  it('keeps the original key on a crossed receipt for identical terms and redirects only on genuine replay', async () => {
    const submission = mintSubmissionId(SESSION);
    const orderId = 'ORD_00000000000000000000000001';
    const request = { lines: [{ offerId: GOOD.offerId, offerVersion: DRAWN, quantity: 3 }] };
    const receipt = (id: string, key: string): Response =>
      Response.json(
        signedPlacement(SESSION, key, request, {
          id,
          status: 'PENDING',
          buyerOrganizationId: SESSION.organizationId,
          supplierOrganizationId: TERMS.supplierOrganizationId,
          currency: TERMS.currency,
          totalAmountMinor: '300',
          lines: [
            {
              ...TERMS,
              id: 'OLN_00000000000000000000000001',
              offerId: GOOD.offerId,
              offerVersion: DRAWN,
              productName: 'واشر',
              quantity: 3,
              lineTotalMinor: '300',
            },
          ],
        }),
        { status: 201 },
      );
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(receipt('ORD_00000000000000000000000002', mintSubmissionId(SESSION)))
      .mockResolvedValueOnce(receipt(orderId, submission));
    const { placeOrder: write } = jest.requireActual<typeof OrderWrites>('@/server/place-order');
    placeOrder.mockImplementation((session, request, key, drawn) =>
      write(session, request, key, drawn, fetchImpl),
    );
    const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
    await expect(placeOrder.mock.results[0]?.value).resolves.toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: expect.any(String),
    });
    expect(first).toMatchObject({ kind: 'UNCONFIRMED', submissionId: submission });
    expect(redirect).not.toHaveBeenCalled();
    if (first.kind !== 'UNCONFIRMED') return;

    // The retry posts exactly what the state kept: the form's hidden fields.
    const retry = formData(first.values, { submission: first.submissionId });
    await expect(submitPlaceOrder(first, retry)).rejects.toThrow(/NEXT_REDIRECT/);

    expect(placeOrder).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = placeOrder.mock.calls as [unknown[], unknown[]];
    expect(secondCall[1]).toEqual(firstCall[1]);
    expect(secondCall[2]).toBe(submission);
    expect(firstCall[2]).toBe(submission);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init.headers).toMatchObject({ 'idempotency-key': submission });
      expect(JSON.parse(String(init.body))).toEqual(firstCall[1]);
    }
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(
      landing(redirect.mock.calls[0]![0] as string, SESSION, orderId, ['PLACED']),
    ).toMatchObject({
      path: `/orders/${orderId}`,
      bound: true,
      confirmed: 'PLACED',
    });
  });

  it.each(['submission', 'quantity', 'offer', 'version'] as const)(
    'does not dispatch a retry with a different valid %s',
    async (change) => {
      const submission = mintSubmissionId(SESSION);
      placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_FIRST' });
      const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
      const offerId = change === 'offer' ? 'OFR_OTHER' : GOOD.offerId;
      const retry = formData(
        {
          offerId,
          quantity: change === 'quantity' ? '4' : GOOD.quantity,
          offerStamp:
            change === 'version' || change === 'offer'
              ? stampOffer(SESSION, {
                  ...TERMS,
                  id: offerId,
                  version: change === 'version' ? DRAWN + 1 : DRAWN,
                })
              : GOOD.offerStamp,
        },
        { submission: change === 'submission' ? mintSubmissionId(SESSION) : submission },
      );
      expect(await submitPlaceOrder(first, retry)).toEqual({ ...first, retryRefused: true });
      expect(placeOrder).toHaveBeenCalledTimes(1);
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  it.each(['viewOnly', 'sessionEnded'] as const)('never resends a %s order', async (reason) => {
    const submission = mintSubmissionId(SESSION);
    const previous = {
      kind: 'UNCONFIRMED',
      submissionId: submission,
      correlationId: 'COR_FIRST',
      values: GOOD,
      [reason]: true,
    } as const;
    expect(await submitPlaceOrder(previous, formData(GOOD, { submission }))).toEqual(previous);
    expect(placeOrder).not.toHaveBeenCalled();
  });

  // Order commits, the response is lost (UNCONFIRMED), then the
  // record expires and the offer is withdrawn: pricing refuses the retry before
  // the order-key check. A refusal proves nothing about the first request.
  it.each([
    ['NOT_FOUND', { kind: 'NOT_FOUND' }],
    ['a 409 refusal', { kind: 'INVALID', fieldErrors: {}, message: 'CONFLICT' }],
    ['a 422 refusal', { kind: 'INVALID', fieldErrors: { quantity: 'x' }, message: 'm' }],
    ['FORBIDDEN', { kind: 'FORBIDDEN' }],
  ])('keeps an unconfirmed order unconfirmed when its retry gets %s', async (_name, answer) => {
    const submission = mintSubmissionId(SESSION);
    placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_5' });
    const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
    if (first.kind !== 'UNCONFIRMED') throw new Error('expected UNCONFIRMED');

    placeOrder.mockResolvedValueOnce({ ...answer, correlationId: 'COR_6' });
    const retry = await submitPlaceOrder(first, formData(first.values, { submission }));

    expect(retry).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: 'COR_5',
      submissionId: submission,
      values: GOOD,
      retryRefused: true,
    });
    // And it stays so through a second refused retry.
    placeOrder.mockResolvedValueOnce({ kind: 'NOT_FOUND', correlationId: 'COR_7' });
    expect(await submitPlaceOrder(retry, formData(first.values, { submission }))).toEqual(retry);
  });

  it('keeps an unconfirmed order unconfirmed when the retry is refused before the service', async () => {
    const submission = mintSubmissionId(SESSION);
    placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_5' });
    const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
    if (first.kind !== 'UNCONFIRMED') throw new Error('expected UNCONFIRMED');
    const form = formData(first.values, { submission, csrf: 'not-the-token' });

    expect(await submitPlaceOrder(first, form)).toEqual({ ...first, retryRefused: true });
    expect(placeOrder).toHaveBeenCalledTimes(1);
  });

  describe('a retry that finds no session', () => {
    async function unconfirmed() {
      const submission = mintSubmissionId(SESSION);
      placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_6' });
      const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
      if (first.kind !== 'UNCONFIRMED') throw new Error('expected UNCONFIRMED');
      currentSession.mockResolvedValue(null);
      return { first, form: formData(first.values, { submission }) };
    }

    it('says the session ended — authoritatively — when it has (NO_SESSION)', async () => {
      const { first, form } = await unconfirmed();
      missingSessionReason.mockResolvedValue('NO_SESSION');
      expect(await submitPlaceOrder(first, form)).toEqual({ ...first, sessionEnded: true });
      expect(placeOrder).toHaveBeenCalledTimes(1);
    });

    it('stays unknown, with its retry, when the refresh is only unavailable (SESSION_UNAVAILABLE)', async () => {
      const { first, form } = await unconfirmed();
      missingSessionReason.mockResolvedValue('SESSION_UNAVAILABLE');
      const state = await submitPlaceOrder(first, form);
      expect(state).toEqual({ ...first, retryUnknown: true });
      expect(state).not.toHaveProperty('sessionEnded');
      expect(placeOrder).toHaveBeenCalledTimes(1);
    });
  });

  // The gateway answers these before the service acts. The portal cannot tell
  // them from "maybe" (`placeOrder`: every UNAVAILABLE is unconfirmed), and
  // whichever it is, the retry's own correlation id must not replace the
  // original request's — that is the id the person is told to quote.
  it.each([401, 405, 429])(
    'keeps the original correlation id, key and values when the retry is answered %i',
    async (status) => {
      const submission = mintSubmissionId(SESSION);
      placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_FIRST' });
      const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
      if (first.kind !== 'UNCONFIRMED') throw new Error('expected UNCONFIRMED');

      const realPlaceOrder = jest.requireActual('@/server/place-order').placeOrder;
      placeOrder.mockImplementation(realPlaceOrder);
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ code: 'REFUSED' }), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
      try {
        const retry = await submitPlaceOrder(first, formData(first.values, { submission }));

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(retry).toEqual({
          kind: 'UNCONFIRMED',
          correlationId: 'COR_FIRST',
          submissionId: submission,
          values: GOOD,
          retryUnknown: true,
        });
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it('shows only the latest note after a second retry, never both', async () => {
    const submission = mintSubmissionId(SESSION);
    placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_FIRST' });
    const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
    if (first.kind !== 'UNCONFIRMED') throw new Error('expected UNCONFIRMED');

    placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_2' });
    const unknown = await submitPlaceOrder(first, formData(first.values, { submission }));
    expect(unknown).toMatchObject({ correlationId: 'COR_FIRST', retryUnknown: true });

    placeOrder.mockResolvedValueOnce({ kind: 'NOT_FOUND', correlationId: 'COR_3' });
    const refused = await submitPlaceOrder(unknown, formData(first.values, { submission }));
    expect(refused).toEqual({ ...first, retryRefused: true });
    expect(refused).not.toHaveProperty('retryUnknown');
  });

  it('lets a successful retry replace the unconfirmed state', async () => {
    const submission = mintSubmissionId(SESSION);
    placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_5' });
    const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
    if (first.kind !== 'UNCONFIRMED') throw new Error('expected UNCONFIRMED');
    await expect(submitPlaceOrder(first, formData(first.values, { submission }))).rejects.toThrow(
      /NEXT_REDIRECT/,
    );
  });
});

describe('the offer version is the one the page drew (D-156)', () => {
  it('sends the stamp’s version, whatever version or bare stamp the form also posts', async () => {
    const form = formData(GOOD);
    form.set('offerVersion', '1');
    form.set('offerStamp', stampOffer(SESSION, { ...TERMS, id: GOOD.offerId, version: 1 }));
    await expect(submitPlaceOrder(IDLE_PLACE_ORDER_FORM, form)).rejects.toThrow(/NEXT_REDIRECT/);
    expect(placeOrder).toHaveBeenCalledWith(
      SESSION,
      { lines: [{ offerId: GOOD.offerId, offerVersion: DRAWN, quantity: 3 }] },
      expect.any(String),
      drawnOffer(SESSION, GOOD.offerStamp, GOOD.offerId),
    );
  });

  it.each([
    ['no stamp', () => ({ offerId: GOOD.offerId, quantity: '3' })],
    ['an empty stamp', () => ({ ...GOOD, offerStamp: '' })],
    [
      'the stamp of another offer the page drew',
      () => ({
        ...GOOD,
        offerStamp: stampOffer(SESSION, { ...TERMS, id: 'OFR_OTHER', version: DRAWN }),
      }),
    ],
    [
      'a stamp drawn for another login',
      () => ({
        ...GOOD,
        offerStamp: stampOffer(
          { ...SESSION, csrfToken: 'another-login' },
          { ...TERMS, id: GOOD.offerId, version: DRAWN },
        ),
      }),
    ],
    [
      'a correctly signed legacy price digest',
      () => ({
        ...GOOD,
        offerStamp: signPayload(
          SESSION,
          'place-order-offer-version',
          {
            offerId: GOOD.offerId,
            version: DRAWN,
            termsDigest: 'A'.repeat(43),
          },
          3600,
        ),
      }),
    ],
    ['a stamp that is not one', () => ({ ...GOOD, offerStamp: 'x.y' })],
  ])('sends nothing for %s', async (_label, fields) => {
    expect(await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(fields()))).toEqual({
      kind: 'REFUSED',
      reason: 'SUBMISSION',
    });
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it.each(['3', '۳', '003'])(
    'returns only the canonical review quantity after a definite reprice (%s)',
    async (quantity) => {
      placeOrder.mockResolvedValueOnce({ kind: 'OFFER_CHANGED', correlationId: 'COR_STALE' });
      expect(
        await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData({ ...GOOD, quantity })),
      ).toEqual({
        kind: 'OFFER_CHANGED',
        correlationId: 'COR_STALE',
        reviewQuantity: '3',
      });
      expect(placeOrder).toHaveBeenCalledTimes(1);
    },
  );

  it('retries an unconfirmed order at the version the first send carried', async () => {
    const submission = mintSubmissionId(SESSION);
    placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_1' });
    const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
    if (first.kind !== 'UNCONFIRMED') throw new Error('expected UNCONFIRMED');
    expect(first.values.offerStamp).toBe(GOOD.offerStamp);

    await expect(submitPlaceOrder(first, formData(first.values, { submission }))).rejects.toThrow(
      /NEXT_REDIRECT/,
    );
    expect(placeOrder).toHaveBeenNthCalledWith(
      2,
      SESSION,
      { lines: [{ offerId: GOOD.offerId, offerVersion: DRAWN, quantity: 3 }] },
      submission,
      drawnOffer(SESSION, GOOD.offerStamp, GOOD.offerId),
    );
  });

  it('keeps an unconfirmed order unconfirmed when its retry is told the offer changed', async () => {
    const submission = mintSubmissionId(SESSION);
    placeOrder.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'COR_1' });
    const first = await submitPlaceOrder(IDLE_PLACE_ORDER_FORM, formData(GOOD, { submission }));
    if (first.kind !== 'UNCONFIRMED') throw new Error('expected UNCONFIRMED');
    // A refusal of the retry says nothing about the first send, which may have committed.
    placeOrder.mockResolvedValueOnce({ kind: 'OFFER_CHANGED', correlationId: 'COR_2' });
    expect(await submitPlaceOrder(first, formData(first.values, { submission }))).toEqual({
      ...first,
      retryRefused: true,
    });
  });
});
