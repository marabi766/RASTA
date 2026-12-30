/**
 * @jest-environment node
 */
import { createHmac } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrderDetailScreen } from '@/app/orders/[id]/OrderDetailScreen';
import { submitOrderCommand } from '@/app/orders/[id]/actions';
import { IDLE_ORDER_COMMAND_FORM } from '@/app/orders/[id]/form-state';
import { CSRF_FIELD } from './csrf';
import { currentSession } from './current-session';
import { mintSubmissionId, SUBMISSION_FIELD } from './submission';
import { GENERIC_FIELD_MESSAGE } from '@/lib/form-issues';
import { EMPTY_ORDER_COMMAND_FORM, type OrderCommandFormValues } from '@/lib/order-fields';

import {
  ORDER_COMMAND_TABLE,
  fetchOrder,
  fetchOrders,
  fetchReturnOrder,
  DISPUTE_FORM_STALE,
  RECEIPT_NOTE_REFUSAL,
  issueOrderCommand,
  orderCommandFormValues,
  parseOrderCommand,
  type OrderCommandRequest,
} from './orders';
import type { WebSession } from './session';
import { actingAccessToken } from '@/test/session-token';

jest.mock('./current-session', () => ({ currentSession: jest.fn() }));
jest.mock('./money-gate', () => ({ mayDispatch: async () => true }));

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG_BUYER');

/**
 * Reading orders and turning one form into one command's body.
 *
 * The cases that would be silent if wrong: an amount coerced to a `number`
 * and losing digits, a field posted to a command whose `.strict()` schema
 * refuses it, a blank optional field sent as `""`, and the money-releasing
 * command going through without the person saying they meant it.
 */

const SESSION: WebSession = {
  subject: 'USR_1',
  username: 'buyer',
  organizationId: 'ORG_BUYER',
  accessToken: ACCESS_TOKEN_VALUE,
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};

const ENV = {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
};

beforeEach(() => {
  Object.assign(process.env, ENV);
});

interface Seen {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: unknown;
}

function answering(body: unknown, status = 200) {
  const seen: Seen[] = [];
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(url),
      method: init?.method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { impl, seen };
}

function withFetch<T>(handler: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

/** Past 2^53: a `number` could not hold it, and would not say so. */
const HUGE = '18014398509482085';

const LINE = {
  offerId: 'OFR_1',
  productId: 'PRD_1',
  productName: 'فیلتر روغن',
  quantity: 2,
  unitPriceMinor: '50',
  lineTotalMinor: '100',
  currency: 'IRR',
  offerVersion: 3,
};

const ORDER = {
  id: 'ORD_1',
  status: 'AWAITING_RECEIPT_CONFIRMATION',
  buyerOrganizationId: 'ORG_BUYER',
  supplierOrganizationId: 'ORG_SUPPLIER',
  totalAmountMinor: HUGE,
  currency: 'IRR',
  lines: [
    LINE,
    {
      ...LINE,
      offerId: 'OFR_2',
      productId: 'PRD_2',
      productName: 'فیلتر هوا',
      quantity: 5,
      unitPriceMinor: '3602879701896397',
      lineTotalMinor: '18014398509481985',
    },
  ],
  confirmedAt: '2026-09-20T08:00:00.000Z',
  fulfilledAt: '2026-09-21T08:00:00.000Z',
  receiptConfirmedAt: null,
  completedAt: null,
  cancelledAt: null,
  cancellationReason: null,
  failureReason: null,
  createdAt: '2026-09-19T08:00:00.000Z',
  placedBy: 'USR_1',
  economicTransactionId: 'TX_1',
  economicSettlementId: 'STL_1',
  availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE', 'CANCEL'],
};

const values = (overrides: Partial<OrderCommandFormValues>): OrderCommandFormValues => ({
  ...EMPTY_ORDER_COMMAND_FORM,
  ...overrides,
});

// ---------------------------------------------------------------------------

describe('reading an order', () => {
  it.each([
    { trackingReference: '   ' },
    { trackingReference: 'x'.repeat(129) },
    { trackingReference: 'ABC\u202e123' },
    { trackingReference: 'ABC', fulfilledAt: null },
  ])('rejects invalid or premature shipment tracking %#', async (fields) => {
    const { impl } = answering({ ...ORDER, ...fields });
    expect(await withFetch(impl, () => fetchOrder(SESSION, ORDER.id))).toStrictEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('keeps an amount past 2^53 exactly, as the string it arrived as', async () => {
    const { impl } = answering(ORDER);
    const result = await withFetch(impl, () => fetchOrder(SESSION, 'ORD_1'));

    expect(result.kind === 'OK' && result.data.totalAmountMinor).toBe(HUGE);
    expect(typeof (result.kind === 'OK' && result.data.totalAmountMinor)).toBe('string');
  });

  const single = (line: Partial<typeof LINE>, total = LINE.lineTotalMinor) => ({
    lines: [{ ...LINE, ...line }],
    totalAmountMinor: total,
  });
  const overflow = '9223372036854775808';

  it('accepts the maximum quantity and signed 64-bit total without rounding', async () => {
    const totalAmountMinor = '9223372036854775807';
    const remainder = '9223372036853775807';
    const { impl } = answering({
      ...ORDER,
      lines: [
        { ...LINE, quantity: 1_000_000, unitPriceMinor: '1', lineTotalMinor: '1000000' },
        { ...ORDER.lines[1], quantity: 1, unitPriceMinor: remainder, lineTotalMinor: remainder },
      ],
      totalAmountMinor,
    });
    expect(await withFetch(impl, () => fetchOrder(SESSION, ORDER.id))).toMatchObject({
      kind: 'OK',
      data: { totalAmountMinor },
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['missing lines', { lines: undefined }],
    ['empty lines', { lines: [] }],
    ['too many lines', { lines: Array.from({ length: 51 }, () => LINE), totalAmountMinor: '5100' }],
    ['negative quantity', single({ quantity: -2, unitPriceMinor: '-50' })],
    ['zero quantity', single({ quantity: 0, lineTotalMinor: '0' }, '0')],
    ['fractional quantity', single({ quantity: 2.5, unitPriceMinor: '40' })],
    [
      'excess quantity',
      single({ quantity: 1_000_001, unitPriceMinor: '1', lineTotalMinor: '1000001' }, '1000001'),
    ],
    ['zero price', single({ unitPriceMinor: '0', lineTotalMinor: '0' }, '0')],
    ['negative amounts', single({ unitPriceMinor: '-50', lineTotalMinor: '-100' }, '-100')],
    ['fractional amount', { totalAmountMinor: '12.5' }],
    ['fractional price', single({ unitPriceMinor: '50.0' })],
    ['invalid line total', single({ lineTotalMinor: 'invalid' })],
    ['oversized decimal string', single({ unitPriceMinor: '9'.repeat(1000) })],
    ['non-decimal price', single({ unitPriceMinor: '0x32' })],
    ['numeric line total', { lines: [{ ...LINE, lineTotalMinor: 100 }], totalAmountMinor: '100' }],
    [
      'oversized amount',
      single({ quantity: 1, unitPriceMinor: overflow, lineTotalMinor: overflow }, overflow),
    ],
    ['unsupported currency', { ...single({ currency: 'XAU' }), currency: 'XAU' }],
    ['mixed currencies', { lines: [LINE, { ...ORDER.lines[1], currency: 'USD' }] }],
    ['wrong line with matching sum', single({ lineTotalMinor: '999' }, '999')],
    ['wrong order total', single({}, '999')],
    [
      'one rial lost in multiplication',
      {
        lines: [LINE, { ...ORDER.lines[1], lineTotalMinor: '18014398509481984' }],
        totalAmountMinor: '18014398509482084',
      },
    ],
    ['one rial lost in summation', { totalAmountMinor: '18014398509482084' }],
  ])('rejects %s on detail, return and the whole list page', async (_, patch) => {
    const invalid = { ...ORDER, ...patch };
    const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };
    const { impl } = answering(invalid);
    await withFetch(impl, async () => {
      expect(await fetchOrder(SESSION, ORDER.id)).toStrictEqual(malformed);
      expect(await fetchReturnOrder(SESSION, ORDER.id)).toStrictEqual(malformed);
    });
    const page = answering({ items: [{ ...ORDER, id: 'ORD_2' }, invalid], nextCursor: 'next' });
    expect(await withFetch(page.impl, () => fetchOrders(SESSION, { role: 'BUYER' }))).toStrictEqual(
      malformed,
    );
  });

  it('refuses a createdAt the date formatter would throw on, rather than rendering it', async () => {
    const { impl } = answering({ ...ORDER, createdAt: 'UPSTREAM_INVALID_TIMESTAMP' });
    const result = await withFetch(impl, () => fetchOrder(SESSION, 'ORD_1'));
    expect(result.kind).toBe('MALFORMED');
    expect(JSON.stringify(result)).not.toContain('UPSTREAM_INVALID');
  });

  it('keeps the available actions the service computed for this caller', async () => {
    const { impl } = answering(ORDER);
    const result = await withFetch(impl, () => fetchOrder(SESSION, 'ORD_1'));

    expect(result.kind === 'OK' && result.data.availableActions).toEqual([
      'CONFIRM_RECEIPT',
      'RAISE_DISPUTE',
      'CANCEL',
    ]);
  });

  it('drops an action it has no form for, rather than rendering an empty button', async () => {
    const { impl } = answering({ ...ORDER, availableActions: ['CONFIRM', 'TELEPORT'] });
    const result = await withFetch(impl, () => fetchOrder(SESSION, 'ORD_1'));
    expect(result.kind === 'OK' && result.data.availableActions).toEqual(['CONFIRM']);
  });

  it('offers nothing when an older service sends no actions at all', async () => {
    const older: Record<string, unknown> = { ...ORDER };
    delete older.availableActions;
    const { impl } = answering(older);
    const result = await withFetch(impl, () => fetchOrder(SESSION, 'ORD_1'));
    expect(result.kind === 'OK' && result.data.availableActions).toEqual([]);
  });

  it('keeps what the screens do not render out of the page', async () => {
    const { impl } = answering(ORDER);
    const result = await withFetch(impl, () => fetchOrder(SESSION, 'ORD_1'));
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain('TX_1');
    expect(serialised).not.toContain('placedBy');
  });

  it('renders a non-party order as absent — the service says 404, not 403', async () => {
    const { impl } = answering({ code: 'NOT_FOUND' }, 404);
    await expect(withFetch(impl, () => fetchOrder(SESSION, 'ORD_9'))).resolves.toEqual({
      kind: 'NOT_FOUND',
    });
  });
});

describe.each([
  { name: 'order list', read: () => fetchOrders(SESSION, { role: 'BUYER' }) },
  { name: 'order detail', read: () => fetchOrder(SESSION, ORDER.id) },
  { name: 'return order', read: () => fetchReturnOrder(SESSION, ORDER.id) },
])('$name gateway failures', ({ read }) => {
  it.each([
    [200, { kind: 'MALFORMED' }],
    [502, { kind: 'UNAVAILABLE', status: 502 }],
    [401, { kind: 'UNAVAILABLE', status: 401 }],
    [403, { kind: 'FORBIDDEN' }],
    [404, { kind: 'NOT_FOUND' }],
  ] as const)('handles unreadable JSON on HTTP %i', async (status, expected) => {
    const correlationIds: (string | null)[] = [];
    const result = await withFetch<unknown>(async (_url, init) => {
      correlationIds.push(new Headers(init?.headers).get('x-correlation-id'));
      return new Response('{"correlationId":"sample-untrusted-id","private":"sample', {
        status,
        headers: { 'content-type': 'application/json', 'x-correlation-id': 'sample-untrusted-id' },
      });
    }, read);
    expect(correlationIds).toEqual([expect.stringMatching(/\S/)]);
    expect(result).toStrictEqual(
      expected.kind === 'FORBIDDEN' || expected.kind === 'NOT_FOUND'
        ? expected
        : { ...expected, correlationId: correlationIds[0] },
    );
  });

  it('keeps transport failures retryable without exposing the cause', async () => {
    const result = await withFetch<unknown>(async () => {
      throw new TypeError('sample-private-transport-detail');
    }, read);
    expect(result).toStrictEqual({
      kind: 'UNAVAILABLE',
      status: 503,
      correlationId: expect.any(String),
    });
  });
});

describe('binding order reads to the selected organization', () => {
  // Refresh changed the token default, but the session is still pinned to the buyer.
  const buyer: WebSession = {
    ...SESSION,
    accessToken: actingAccessToken('ORG_SUPPLIER', [], {
      org_ids: ['ORG_BUYER', 'ORG_SUPPLIER'],
      org_roles: ['ORG_BUYER:ORGANIZATION_ADMIN', 'ORG_SUPPLIER:ORGANIZATION_ADMIN'],
    }),
  };
  const supplier: WebSession = { ...buyer, organizationId: 'ORG_SUPPLIER' };
  const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };
  const foreign = { ...ORDER, buyerOrganizationId: 'ORG_X', supplierOrganizationId: 'ORG_Y' };
  const reversed = {
    ...ORDER,
    buyerOrganizationId: ORDER.supplierOrganizationId,
    supplierOrganizationId: ORDER.buyerOrganizationId,
  };

  describe('platform detail access', () => {
    const disputed = {
      ...foreign,
      status: 'DISPUTED',
      openDisputeId: 'DSP_1',
      availableActions: ['RESOLVE_DISPUTE'],
    };
    const memberships = {
      org_ids: ['ORG_UNION', 'ORG_OTHER'],
      org_roles: ['ORG_UNION:UNION_ADMIN', 'ORG_OTHER:ORGANIZATION_ADMIN'],
    };
    const reviewer: WebSession = {
      ...SESSION,
      organizationId: 'ORG_UNION',
      accessToken: actingAccessToken('ORG_OTHER', [], memberships),
    };

    it('uses the pinned union for detail only and loses access on switching away', async () => {
      const { impl, seen } = answering(disputed);
      const switched = { ...reviewer, organizationId: 'ORG_OTHER' };
      await withFetch(impl, async () => {
        const detail = await fetchOrder(reviewer, ORDER.id);
        expect(detail).toMatchObject({
          kind: 'OK',
          data: { id: ORDER.id, openDisputeId: 'DSP_1', availableActions: ['RESOLVE_DISPUTE'] },
        });
        expect(JSON.stringify(detail)).not.toMatch(/economic|placedBy/);
        expect(await fetchOrder(switched, ORDER.id)).toStrictEqual(malformed);
        expect(await fetchOrder(reviewer, 'ORD_2')).toStrictEqual(malformed);
        expect(await fetchReturnOrder(reviewer, ORDER.id)).toStrictEqual(malformed);
      });
      expect(seen.map((call) => call.headers['x-organization-id'])).toEqual([
        'ORG_UNION',
        'ORG_OTHER',
        'ORG_UNION',
        'ORG_UNION',
      ]);
    });

    it('cannot borrow reviewer access from the token default after refresh', async () => {
      const outsider = {
        ...reviewer,
        organizationId: 'ORG_OTHER',
        accessToken: actingAccessToken('ORG_UNION', [], memberships),
      };
      const { impl } = answering(disputed);
      expect(await withFetch(impl, () => fetchOrder(outsider, ORDER.id))).toStrictEqual(malformed);
    });

    it.each([null, 'ORG_REMOVED'])(
      'refuses an unavailable pin (%s) before dispatch',
      async (organizationId) => {
        const { impl, seen } = answering(disputed);
        const session = { ...reviewer, organizationId };
        expect(await withFetch(impl, () => fetchOrder(session, ORDER.id))).toEqual({
          kind: 'FORBIDDEN',
        });
        expect(seen).toHaveLength(0);
      },
    );

    it('respects global system detail visibility without inventing actions', async () => {
      const admin = {
        ...SESSION,
        accessToken: actingAccessToken('ORG_BUYER', ['OPERATOR'], {
          realm_access: { roles: ['SYSTEM_ADMIN'] },
        }),
      };
      const { impl } = answering({ ...foreign, availableActions: [] });
      expect(await withFetch(impl, () => fetchOrder(admin, ORDER.id))).toMatchObject({
        kind: 'OK',
        data: { id: ORDER.id, availableActions: [] },
      });
    });

    it.each(['UNION_ADMIN', 'SYSTEM_ADMIN'])('denies AUDITOR mixed with %s', async (role) => {
      const auditor = {
        ...SESSION,
        accessToken: actingAccessToken('ORG_BUYER', [role, 'AUDITOR']),
      };
      const { impl, seen } = answering(disputed);
      await withFetch(impl, async () => {
        expect(await fetchOrder(auditor, ORDER.id)).toEqual({ kind: 'FORBIDDEN' });
        expect(await fetchReturnOrder(auditor, ORDER.id)).toEqual({ kind: 'FORBIDDEN' });
        expect(await fetchOrders(auditor, { role: 'BUYER' })).toEqual({ kind: 'FORBIDDEN' });
      });
      expect(seen).toHaveLength(0);
    });

    it.each(['BUYER', 'SUPPLIER'] as const)('keeps %s lists party-only', async (role) => {
      const { impl } = answering({ items: [disputed], nextCursor: 'private-cursor' });
      expect(await withFetch(impl, () => fetchOrders(reviewer, { role }))).toStrictEqual(malformed);
    });

    it.each([
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
    ] as const)('honours a service %i for a reviewer', async (status, kind) => {
      const { impl } = answering(disputed, status);
      expect(await withFetch(impl, () => fetchOrder(reviewer, ORDER.id))).toEqual({ kind });
    });
  });

  describe.each([fetchOrder, fetchReturnOrder])('%p', (readOrder) => {
    it('rejects a different order even for the same parties', async () => {
      const { impl } = answering(ORDER);
      expect(await withFetch(impl, () => readOrder(buyer, 'ORD_2'))).toStrictEqual(malformed);
    });

    it('rejects the requested ID when neither party matches', async () => {
      const { impl } = answering(foreign);
      expect(await withFetch(impl, () => readOrder(buyer, ORDER.id))).toStrictEqual(malformed);
    });

    it('stops disclosing a buyer order after switching to an unrelated organization', async () => {
      const { impl } = answering({ ...ORDER, supplierOrganizationId: 'ORG_X' });
      await withFetch(impl, async () => {
        expect((await readOrder(buyer, ORDER.id)).kind).toBe('OK');
        expect(await readOrder(supplier, ORDER.id)).toStrictEqual(malformed);
      });
    });
  });

  it('allows the supplier to read economic references only for return verification', async () => {
    const { impl } = answering(ORDER);
    await withFetch(impl, async () => {
      const detail = await fetchOrder(supplier, ORDER.id);
      if (detail.kind !== 'OK') throw new Error('expected supplier order');
      expect(detail.data).not.toHaveProperty('economicTransactionId');
      expect(detail.data).not.toHaveProperty('economicSettlementId');
      expect(await fetchReturnOrder(supplier, ORDER.id)).toMatchObject({
        kind: 'OK',
        data: {
          economicTransactionId: 'TX_1',
          economicSettlementId: 'STL_1',
          totalAmountMinor: HUGE,
          lines: [{ lineTotalMinor: '100' }, { lineTotalMinor: '18014398509481985' }],
        },
      });
    });
  });

  describe.each([
    { role: 'BUYER', session: buyer, switched: supplier },
    { role: 'SUPPLIER', session: supplier, switched: buyer },
  ] as const)('listing as $role', ({ role, session, switched }) => {
    it.each([foreign, reversed])(
      'rejects the entire page for a later row with buyer $buyerOrganizationId',
      async (invalid) => {
        const items = [ORDER, { ...invalid, id: 'ORD_2' }];
        const { impl } = answering({ items, nextCursor: 'private-cursor' });
        expect(await withFetch(impl, () => fetchOrders(session, { role }))).toStrictEqual(
          malformed,
        );
      },
    );

    it('releases the page and cursor only for the selected side', async () => {
      const { impl, seen } = answering({ items: [ORDER], nextCursor: 'next' });
      const result = await withFetch(impl, () => fetchOrders(session, { role }));
      expect(seen[0]!.url).toContain(`role=${role}`);
      expect(seen[0]!.headers['x-organization-id']).toBe(session.organizationId);
      expect(result).toMatchObject({
        kind: 'OK',
        data: { items: [{ id: ORDER.id, totalAmountMinor: HUGE }], nextCursor: 'next' },
      });
      expect(JSON.stringify(result)).not.toContain('economic');
      expect(await withFetch(impl, () => fetchOrders(switched, { role }))).toStrictEqual(malformed);
    });
  });
});

// ---------------------------------------------------------------------------

describe('one form into one command body', () => {
  it('refuses a command the portal does not know', () => {
    expect(parseOrderCommand(values({ command: 'DELETE' }))).toEqual({
      ok: false,
      command: null,
      fieldErrors: {},
    });
  });

  it('sends only the fields the command’s strict schema accepts', () => {
    // A dispute reason left in the posted form must not reach `fulfill`,
    // whose schema would refuse it as unknown.
    const parsed = parseOrderCommand(
      values({ command: 'FULFILL', trackingReference: 'TRK-9', reason: 'stale field' }),
    );
    expect(parsed).toEqual({
      ok: true,
      request: { command: 'FULFILL', body: { trackingReference: 'TRK-9' } },
    });
  });

  it('omits a blank optional field instead of sending an empty string', () => {
    const parsed = parseOrderCommand(values({ command: 'FULFILL' }));
    expect(parsed).toEqual({ ok: true, request: { command: 'FULFILL', body: {} } });
  });

  it('refuses a dispute reason shorter than the service accepts, in Persian', () => {
    const parsed = parseOrderCommand(values({ command: 'RAISE_DISPUTE', reason: 'بد بود' }));
    expect(parsed).toMatchObject({ ok: false, fieldErrors: { reason: expect.any(String) } });
  });

  it('writes the limit in its message in Persian digits (L5-09)', () => {
    const parsed = parseOrderCommand(values({ command: 'RAISE_DISPUTE', reason: 'بد بود' }));
    expect(parsed).toMatchObject({
      ok: false,
      fieldErrors: { reason: expect.stringContaining('دست‌کم در ۱۰ نویسه') },
    });
    if (!parsed.ok) expect(parsed.fieldErrors.reason).not.toMatch(/[0-9]/);
  });

  it('refuses a dispute reason longer than the service accepts', () => {
    const parsed = parseOrderCommand(
      values({ command: 'RAISE_DISPUTE', reason: 'ا'.repeat(1001) }),
    );
    expect(parsed).toMatchObject({ ok: false, fieldErrors: { reason: expect.any(String) } });
  });

  it('turns a rating into the integer the service expects, Persian digits included', () => {
    const form = new FormData();
    form.set('command', 'REVIEW');
    form.set('rating', '۴');
    const parsed = parseOrderCommand(orderCommandFormValues(form));
    expect(parsed).toEqual({ ok: true, request: { command: 'REVIEW', body: { rating: 4 } } });
  });

  it('requires the operator to state responsibility — never inferred from the outcome', () => {
    const parsed = parseOrderCommand(
      values({
        command: 'RESOLVE_DISPUTE',
        outcome: 'REFUND',
        resolution: 'کالا تحویل نشده بود و فروشنده پاسخ نداد.',
        acknowledge: 'yes',
      }),
    );
    expect(parsed).toMatchObject({
      ok: false,
      fieldErrors: { responsibility: expect.any(String) },
    });
  });
});

describe('an operator’s decision names the dispute the page showed (D-083)', () => {
  const DISPUTE = 'DSP_01JC0000000000000000000000';
  const decision = {
    command: 'RESOLVE_DISPUTE',
    outcome: 'SETTLE',
    resolution: 'فروشنده نشان داد کالا مطابق پیشنهاد است.',
    responsibility: 'BUYER',
    acknowledge: 'yes',
  } as const;

  it('sends the dispute id from the hidden field with the decision', () => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ ...decision, disputeId: DISPUTE })) {
      form.set(name, value);
    }
    expect(parseOrderCommand(orderCommandFormValues(form))).toEqual({
      ok: true,
      request: {
        command: 'RESOLVE_DISPUTE',
        body: {
          disputeId: DISPUTE,
          outcome: 'SETTLE',
          resolution: decision.resolution,
          responsibility: 'BUYER',
        },
      },
    });
  });

  it.each([
    ['missing', ''],
    ['not a dispute id', 'ORD_01JC0000000000000000000000'],
  ])('refuses a decision whose dispute id is %s, sending nothing', (_case, disputeId) => {
    const parsed = parseOrderCommand(values({ ...decision, disputeId }));
    expect(parsed).toMatchObject({
      ok: false,
      fieldErrors: { disputeId: DISPUTE_FORM_STALE },
    });
  });

  it('shows the stale-form sentence as written: declared, so not the generic message', () => {
    const parsed = parseOrderCommand(values({ ...decision, disputeId: '' }));
    expect(parsed).toMatchObject({ ok: false });
    if (parsed.ok) throw new Error('expected a refusal');
    expect(parsed.fieldErrors.disputeId).toBe(DISPUTE_FORM_STALE);
    expect(parsed.fieldErrors.disputeId).not.toBe(GENERIC_FIELD_MESSAGE);
  });

  // FU-134: a REFUND resolution is also the refund's reason, shorter than a
  // resolution; said before the post, in the service's own bounds.
  it.each([
    ['REFUND', 500, true],
    ['REFUND', 501, false],
    ['SETTLE', 1000, true],
    ['SETTLE', 1001, false],
  ] as const)('a %s resolution of %i characters: accepted %s', (outcome, length, accepted) => {
    const parsed = parseOrderCommand(
      values({ ...decision, disputeId: DISPUTE, outcome, resolution: 'ب'.repeat(length) }),
    );
    expect(parsed.ok).toBe(accepted);
    if (!parsed.ok) expect(parsed.fieldErrors.resolution).toEqual(expect.any(String));
  });

  it('names the REFUND bound in the refusal, as written: declared, so not the generic message', () => {
    const parsed = parseOrderCommand(
      values({ ...decision, disputeId: DISPUTE, outcome: 'REFUND', resolution: 'ب'.repeat(501) }),
    );
    if (parsed.ok) throw new Error('expected a refusal');
    expect(parsed.fieldErrors.resolution).toBe('شرح تصمیم بازگشت وجه نباید بیش از ۵۰۰ نویسه باشد');
  });

  it('shows the outcome sentence as written: declared, so not the generic message', () => {
    const parsed = parseOrderCommand(values({ ...decision, disputeId: DISPUTE, outcome: '' }));
    expect(parsed).toMatchObject({
      ok: false,
      fieldErrors: { outcome: 'نتیجه را انتخاب کنید' },
    });
  });

  it('shows the receipt note refusal as written: declared, so not a length message', () => {
    const parsed = parseOrderCommand(
      values({ command: 'CONFIRM_RECEIPT', acknowledge: 'yes', note: 'یادداشت' }),
    );
    expect(parsed).toMatchObject({ ok: false, fieldErrors: { note: RECEIPT_NOTE_REFUSAL } });
  });

  it('reads the open dispute off the order, and null when the service sends none', async () => {
    const { impl } = answering({ ...ORDER, status: 'DISPUTED', openDisputeId: DISPUTE });
    const withDispute = await withFetch(impl, () => fetchOrder(SESSION, 'ORD_1'));
    expect(withDispute).toMatchObject({ kind: 'OK', data: { openDisputeId: DISPUTE } });

    const { impl: older } = answering(ORDER);
    const without = await withFetch(older, () => fetchOrder(SESSION, 'ORD_1'));
    expect(without).toMatchObject({ kind: 'OK', data: { openDisputeId: null } });
  });

  it.each([
    [
      'DISPUTE_DECISION_STALE',
      409,
      'CONFLICT',
      'disputeId',
      'This decision is about a dispute the order no longer holds; reload the order',
      'دیگر روی سفارش باز نیست',
    ],
    [
      'DISPUTE_ORIGIN_UNKNOWN',
      422,
      'BUSINESS_RULE_VIOLATION',
      'outcome',
      'Where this dispute found the order is not recorded; it can be refunded, not settled',
      'فقط با بازگشت وجه',
    ],
  ])(
    'reports the service’s %s refusal in Persian',
    async (code, status, errorCode, path, message, persian) => {
      const { impl } = answering(
        { code: errorCode, message, details: [{ path, code, message }] },
        status,
      );
      const result = await withFetch(impl, () =>
        issueOrderCommand(
          SESSION,
          'ORD_1',
          { command: 'RESOLVE_DISPUTE', body: {} },
          'sub_aaaaaaaaaaaaaaaaaaaa',
        ),
      );
      expect(result.kind).toBe('INVALID');
      expect(JSON.stringify(result)).toContain(persian);
      expect(JSON.stringify(result)).not.toContain(message);
    },
  );
});

describe('the commands that cannot be walked back', () => {
  it('will not confirm receipt unless the person said they meant it', () => {
    // The only command that releases money to the supplier (ADR-038). A
    // checkbox's `required` is a browser convenience; this is the check.
    const parsed = parseOrderCommand(values({ command: 'CONFIRM_RECEIPT' }));
    expect(parsed).toMatchObject({ ok: false, fieldErrors: { acknowledge: expect.any(String) } });
  });

  it('confirms receipt once acknowledged, and never sends the acknowledgement on', () => {
    const parsed = parseOrderCommand(values({ command: 'CONFIRM_RECEIPT', acknowledge: 'yes' }));
    expect(parsed).toEqual({ ok: true, request: { command: 'CONFIRM_RECEIPT', body: {} } });
  });

  it.each(['CANCEL', 'RESOLVE_DISPUTE'] as const)('requires it for %s too', (command) => {
    const parsed = parseOrderCommand(values({ command }));
    expect(parsed).toMatchObject({ ok: false, fieldErrors: { acknowledge: expect.any(String) } });
  });

  it('does not ask for it on a command that can be followed by another', () => {
    const parsed = parseOrderCommand(values({ command: 'CONFIRM' }));
    expect(parsed).toEqual({ ok: true, request: { command: 'CONFIRM', body: {} } });
  });
});

describe('issuing a command', () => {
  const key = 'sub_aaaaaaaaaaaaaaaaaaaa';
  const buyer = {
    ...SESSION,
    accessToken: actingAccessToken('ORG_BUYER', ['PROCUREMENT_USER'], { sub: 'USR_BUYER' }),
  };
  const supplier = {
    ...SESSION,
    organizationId: ORDER.supplierOrganizationId,
    accessToken: actingAccessToken(ORDER.supplierOrganizationId, ['SUPPLIER'], {
      sub: 'subject',
      rasta_uid: 'USR_SELLER',
    }),
  };
  const operator = {
    ...SESSION,
    organizationId: 'ORG_UNION',
    accessToken: actingAccessToken('ORG_UNION', ['UNION_ADMIN'], {
      sub: 'subject',
      rasta_uid: 'USR_OPERATOR',
    }),
  };
  const disputeId = 'DSP_01JC0000000000000000000000';
  const reviewId = 'REV_01JC0000000000000000000000';
  function reviewReceipt(
    submission = key,
    order = ORDER.id,
    id = reviewId,
  ): {
    id: string;
    rating: number;
    receiptProof: string;
  } {
    return {
      id,
      rating: 4,
      receiptProof: createHmac('sha256', SESSION.accessToken)
        .update(
          JSON.stringify([
            'rasta:order-review:v2',
            SESSION.subject,
            ORDER.buyerOrganizationId,
            order,
            submission,
            id,
            4,
            null,
            null,
          ]),
        )
        .digest('base64url'),
    };
  }
  const review = reviewReceipt();
  const reason = 'قطعه با سفارش مطابق نیست';
  const decision = { disputeId, resolution: reason, responsibility: 'SUPPLIER' };
  const fulfilled = { ...ORDER, openDisputeId: null };
  const confirmed = { ...fulfilled, status: 'CONFIRMED', fulfilledAt: null };
  const held = { ...confirmed, status: 'FUNDS_HELD', confirmedAt: null };
  const received = {
    ...fulfilled,
    status: 'RECEIPT_CONFIRMED',
    receiptConfirmedAt: '2026-09-22T08:00:00.000Z',
  };
  const disputed = { ...fulfilled, status: 'DISPUTED', openDisputeId: disputeId };
  const cancelling = { ...fulfilled, status: 'CANCELLING', cancellationReason: reason };
  const confirm = { command: 'CONFIRM', body: {} } as const;
  const fulfill = { command: 'FULFILL', body: {} } as const;
  const receipt = { command: 'CONFIRM_RECEIPT', body: {} } as const;
  const raise = { command: 'RAISE_DISPUTE', body: { reason } } as const;
  const cancel = { command: 'CANCEL', body: { reason } } as const;
  const refund = { command: 'RESOLVE_DISPUTE', body: { ...decision, outcome: 'REFUND' } } as const;
  const settle = { command: 'RESOLVE_DISPUTE', body: { ...decision, outcome: 'SETTLE' } } as const;
  const rate = { command: 'REVIEW', body: { rating: review.rating } } as const;

  const delivery = { trackingReference: 'WAYBILL-1', note: 'تحویل به انبار' };
  const tracked = { command: 'FULFILL', body: delivery } as const;

  function commandReceipt<T extends { id: string; status: string }>(
    order: T,
    path: string,
    terms: readonly (string | null)[],
    submission = key,
  ): T & { commandProof: string } {
    const seller = path === 'confirm' || path === 'fulfill';
    const commandProof = createHmac('sha256', submission)
      .update(
        JSON.stringify([
          `POST /v1/orders/:id/${path}`,
          seller ? ORDER.supplierOrganizationId : ORDER.buyerOrganizationId,
          'USER',
          seller ? 'USR_SELLER' : 'USR_BUYER',
          null,
          order.id,
          ORDER.buyerOrganizationId,
          ORDER.supplierOrganizationId,
          order.status,
          ...terms,
        ]),
      )
      .digest('hex');
    return { ...order, commandProof };
  }

  function disputeReceipt<T extends { id: string; status: string }>(
    order: T,
    action: 'FILE' | 'SETTLE' | 'REFUND',
    submission = key,
  ): T & { disputeProof: string } {
    const scope =
      action === 'FILE'
        ? ['POST /v1/orders/:id/disputes', 'ORG_BUYER', 'USER', 'USR_BUYER', null]
        : ['POST /v1/orders/:id/disputes/resolve', 'ORG_UNION', 'USER', 'USR_OPERATOR', null];
    const terms = action === 'FILE' ? [disputeId, reason] : [disputeId, action, reason, 'SUPPLIER'];
    const disputeProof = createHmac('sha256', submission)
      .update(
        JSON.stringify([
          ...scope,
          order.id,
          ORDER.buyerOrganizationId,
          ORDER.supplierOrganizationId,
          order.status,
          ...terms,
        ]),
      )
      .digest('hex');
    return { ...order, disputeProof };
  }
  const filed = disputeReceipt(disputed, 'FILE');
  const settled = disputeReceipt(confirmed, 'SETTLE');
  const refunded = disputeReceipt(cancelling, 'REFUND');
  const otherKey = 'sub_bbbbbbbbbbbbbbbbbbbb';
  const otherDispute = 'DSP_01JC0000000000000000000001';
  const changedDecision = (change: Record<string, string>): OrderCommandRequest => ({
    command: 'RESOLVE_DISPUTE',
    body: { ...settle.body, ...change },
  });

  const accepted = commandReceipt(confirmed, 'confirm', []);
  const delivered = commandReceipt(fulfilled, 'fulfill', [null, null]);
  const shipped = commandReceipt(fulfilled, 'fulfill', [delivery.trackingReference, delivery.note]);
  const acknowledged = commandReceipt(received, 'confirm-receipt', [null]);
  const cancellation = commandReceipt(cancelling, 'cancel', [reason]);

  it('shows seller tracking on a fresh buyer detail after confirmation and fulfilment only', async () => {
    const load = (session: WebSession) => fetchOrder(session, ORDER.id);
    const before = await withFetch(answering(held).impl, () => load(buyer));
    expect(before).toMatchObject({ kind: 'OK', data: { status: 'FUNDS_HELD' } });
    expect(before).not.toHaveProperty('data.trackingReference');

    const dispatch = commandReceipt(
      fulfilled,
      'fulfill',
      [delivery.trackingReference, delivery.note],
      otherKey,
    );
    for (const [command, submission, response, path] of [
      [confirm, key, accepted, 'confirm'],
      [tracked, otherKey, dispatch, 'fulfill'],
    ] as const) {
      const { impl, seen } = answering(response);
      await expect(
        issueOrderCommand(supplier, ORDER.id, command, submission, impl),
      ).resolves.toMatchObject({
        kind: 'CREATED',
        data: { id: ORDER.id },
      });
      expect(seen).toMatchObject([
        {
          url: expect.stringContaining('/v1/orders/' + ORDER.id + '/' + path),
          method: 'POST',
          headers: { 'idempotency-key': submission },
          body: command.body,
        },
      ]);
    }

    const detail = answering({ ...fulfilled, ...delivery, availableActions: [] });
    const reload = await withFetch(detail.impl, () => load(buyer));
    expect(reload).toMatchObject({
      kind: 'OK',
      data: {
        status: 'AWAITING_RECEIPT_CONFIRMATION',
        receiptConfirmedAt: null,
        trackingReference: delivery.trackingReference,
        totalAmountMinor: HUGE,
      },
    });
    expect(reload).not.toHaveProperty('data.note');
    const html = renderToStaticMarkup(
      createElement(OrderDetailScreen, {
        result: reload,
        isBuyer: true,
        csrfToken: buyer.csrfToken,
        mintSubmissionId: () => mintSubmissionId(buyer),
        demoMode: 'SIMULATED',
      }),
    );
    expect(html).toContain('کد رهگیری ارسال');
    expect(html).toContain(delivery.trackingReference);
    expect(html).not.toContain(delivery.note);

    const outsider = {
      ...buyer,
      organizationId: 'ORG_OTHER',
      accessToken: actingAccessToken('ORG_OTHER', ['PROCUREMENT_USER'], { sub: 'USR_OTHER' }),
    };
    // Even an upstream that mistakenly returns the buyer's row cannot disclose it.
    expect(await withFetch(detail.impl, () => load(outsider))).toStrictEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it.each([
    [supplier, confirm, confirmed, 'confirm', []],
    [supplier, tracked, fulfilled, 'fulfill', [delivery.trackingReference, delivery.note]],
    [buyer, receipt, received, 'confirm-receipt', [null]],
    [buyer, cancel, cancelling, 'cancel', [reason]],
  ] as const)(
    'redirects only after verifying the matching submission %#',
    async (session, request, order, path, terms) => {
      const submission = mintSubmissionId(session);
      const response = commandReceipt(order, path, terms, submission);
      const { impl } = answering(response);
      const unknown = { kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) };
      const org = session.organizationId;
      const role = session === supplier ? 'SUPPLIER' : 'PROCUREMENT_USER';
      const actor = session === supplier ? 'USR_SELLER' : 'USR_BUYER';
      for (const token of [
        actingAccessToken(org, [role], { sub: 'USR_OTHER' }),
        actingAccessToken(org, [role]),
        actingAccessToken(org, ['OPERATOR'], { sub: actor }),
      ]) {
        await expect(
          issueOrderCommand(
            { ...session, accessToken: token },
            ORDER.id,
            request,
            submission,
            impl,
          ),
        ).resolves.toStrictEqual(unknown);
      }
      await expect(
        issueOrderCommand(session, ORDER.id, request, otherKey, impl),
      ).resolves.toStrictEqual(unknown);

      jest.mocked(currentSession).mockResolvedValue(session);
      const form = new FormData();
      form.set(CSRF_FIELD, session.csrfToken);
      form.set(SUBMISSION_FIELD, submission);
      form.set('command', request.command);
      form.set('acknowledge', 'yes');
      for (const [field, value] of Object.entries(request.body)) form.set(field, value);
      const crossed = answering(commandReceipt(order, path, terms, otherKey));
      const state = await withFetch(crossed.impl, () =>
        submitOrderCommand(ORDER.id, IDLE_ORDER_COMMAND_FORM, form),
      );
      expect(state.kind).toBe('UNCONFIRMED');
      if (request.command === 'CONFIRM_RECEIPT') {
        // A queued second click cannot send another receipt while the first outcome is unknown.
        expect(crossed.seen[0]?.headers['idempotency-key']).toBe(submission);
        expect(crossed.seen[0]?.body).toEqual(request.body);
        const blocked = answering(response);
        await expect(
          withFetch(blocked.impl, () => submitOrderCommand(ORDER.id, state, form)),
        ).resolves.toStrictEqual(state);
        expect(blocked.seen).toHaveLength(0);
        // A new initial submission with its own matching receipt still redirects.
        const fresh = mintSubmissionId(session);
        form.set(SUBMISSION_FIELD, fresh);
        const valid = answering(commandReceipt(order, path, terms, fresh));
        await expect(
          withFetch(valid.impl, () => submitOrderCommand(ORDER.id, IDLE_ORDER_COMMAND_FORM, form)),
        ).rejects.toThrow('NEXT_REDIRECT');
        expect(valid.seen).toHaveLength(1);
        expect(valid.seen[0]?.headers['idempotency-key']).toBe(fresh);
        expect(valid.seen[0]?.body).toEqual(request.body);
        return;
      }
      const retry = answering(response);
      await expect(
        withFetch(retry.impl, () => submitOrderCommand(ORDER.id, state, form)),
      ).rejects.toThrow('NEXT_REDIRECT');
      for (const call of [crossed, retry]) {
        expect(call.seen[0]?.headers['idempotency-key']).toBe(submission);
        expect(call.seen[0]?.body).toEqual(request.body);
      }
    },
  );

  it.each<[WebSession, OrderCommandRequest, { id: string }]>([
    [supplier, confirm, accepted],
    [supplier, fulfill, delivered],
    [supplier, tracked, shipped],
    [buyer, receipt, acknowledged],
    [buyer, raise, filed],
    [buyer, cancel, cancellation],
    [operator, refund, refunded],
    [operator, settle, disputeReceipt(held, 'SETTLE')],
    [operator, settle, settled],
    [operator, settle, disputeReceipt(fulfilled, 'SETTLE')],
    [operator, settle, disputeReceipt(received, 'SETTLE')],
    [SESSION, rate, review],
  ])(
    'returns only the verified id for a fresh and replayed response %#',
    async (session, request, response) => {
      const { impl, seen } = answering(response, request.command === 'REVIEW' ? 201 : 200);
      const send = () => issueOrderCommand(session, ORDER.id, request, key, impl);
      const expected = {
        kind: 'CREATED',
        data: { id: response.id },
        correlationId: expect.any(String),
      };
      await expect(send()).resolves.toStrictEqual(expected);
      await expect(send()).resolves.toStrictEqual(expected);
      expect(seen.map((call) => call.headers['idempotency-key'])).toEqual([key, key]);
      expect(seen.map((call) => call.body)).toEqual([request.body, request.body]);
    },
  );

  it.each<[string, WebSession, OrderCommandRequest, unknown]>([
    ['id alone', buyer, receipt, { id: ORDER.id }],
    ['another order', buyer, receipt, { ...acknowledged, id: 'ORD_2' }],
    [
      'proof for another order',
      buyer,
      receipt,
      { ...commandReceipt({ ...received, id: 'ORD_2' }, 'confirm-receipt', [null]), id: ORDER.id },
    ],
    ['proof for another command', supplier, confirm, commandReceipt(confirmed, 'fulfill', [])],
    [
      'same buyer in another organization',
      {
        ...buyer,
        organizationId: 'ORG_OTHER',
        accessToken: actingAccessToken('ORG_OTHER', ['PROCUREMENT_USER'], { sub: 'USR_BUYER' }),
      },
      receipt,
      { ...acknowledged, buyerOrganizationId: 'ORG_OTHER' },
    ],
    [
      'swapped counterparty',
      buyer,
      receipt,
      { ...acknowledged, supplierOrganizationId: 'ORG_OTHER' },
    ],
    ['empty id', buyer, receipt, { ...acknowledged, id: '' }],
    ['another buyer', buyer, receipt, { ...acknowledged, buyerOrganizationId: 'ORG_OTHER' }],
    ['another supplier', supplier, fulfill, { ...delivered, supplierOrganizationId: 'ORG_OTHER' }],
    ['buyer accepting as supplier', SESSION, confirm, accepted],
    ['confirmation as settlement', operator, settle, accepted],
    ['cancellation as refund', operator, refund, cancellation],
    ['settlement as confirmation', supplier, confirm, settled],
    ['refund as cancellation', buyer, cancel, refunded],
    [
      'changed tracking',
      supplier,
      { ...tracked, body: { ...delivery, trackingReference: 'WAYBILL-2' } },
      shipped,
    ],
    [
      'omitted note',
      supplier,
      { ...tracked, body: { trackingReference: delivery.trackingReference } },
      shipped,
    ],
    [
      'changed cancellation terms',
      buyer,
      cancel,
      commandReceipt(cancelling, 'cancel', ['علت دیگر']),
    ],
    ['missing command proof', supplier, confirm, confirmed],
    ['mixed proofs', supplier, confirm, { ...accepted, disputeProof: settled.disputeProof }],
    ['malformed proof', buyer, receipt, { ...acknowledged, commandProof: 'x'.repeat(64) }],
    ['missing filing proof', buyer, raise, disputed],
    ['short proof', operator, settle, { ...settled, disputeProof: 'aa' }],
    ['invalid proof', buyer, raise, { ...filed, disputeProof: 'z'.repeat(64) }],
    [
      'missing actor',
      { ...buyer, accessToken: actingAccessToken('ORG_BUYER', ['PROCUREMENT_USER']) },
      raise,
      filed,
    ],
    [
      'lost filing role',
      {
        ...buyer,
        accessToken: actingAccessToken('ORG_BUYER', ['OPERATOR'], { sub: 'USR_BUYER' }),
      },
      raise,
      filed,
    ],
    [
      'another filer',
      {
        ...buyer,
        accessToken: actingAccessToken('ORG_BUYER', ['PROCUREMENT_USER'], { sub: 'USR_OTHER' }),
      },
      raise,
      filed,
    ],
    [
      'another operator',
      {
        ...operator,
        accessToken: actingAccessToken('ORG_UNION', ['UNION_ADMIN'], { sub: 'USR_OTHER' }),
      },
      settle,
      settled,
    ],
    [
      'another acting organization',
      {
        ...operator,
        organizationId: 'ORG_OTHER',
        accessToken: actingAccessToken('ORG_OTHER', ['UNION_ADMIN'], { sub: 'USR_OPERATOR' }),
      },
      settle,
      settled,
    ],
    [
      'non-operator decision',
      {
        ...operator,
        accessToken: actingAccessToken('ORG_UNION', ['OPERATOR'], { sub: 'USR_OPERATOR' }),
      },
      settle,
      settled,
    ],
    ['another filing key', buyer, raise, disputeReceipt(disputed, 'FILE', otherKey)],
    [
      'another reason',
      buyer,
      { command: 'RAISE_DISPUTE', body: { reason: 'مغایرت در تعداد قطعات ارسال شده' } },
      filed,
    ],
    ['another filing', buyer, raise, { ...filed, openDisputeId: otherDispute }],
    ['another decision key', operator, settle, disputeReceipt(confirmed, 'SETTLE', otherKey)],
    ['another decision target', operator, changedDecision({ disputeId: otherDispute }), settled],
    [
      'another resolution',
      operator,
      changedDecision({ resolution: 'توضیح دیگری برای تصمیم' }),
      settled,
    ],
    ['another responsibility', operator, changedDecision({ responsibility: 'BUYER' }), settled],
    ['another outcome', operator, settle, disputeReceipt(confirmed, 'REFUND')],
    [
      'another order proof',
      operator,
      settle,
      { ...disputeReceipt({ ...confirmed, id: 'ORD_2' }, 'SETTLE'), id: ORDER.id },
    ],
    ['another decision buyer', operator, settle, { ...settled, buyerOrganizationId: 'ORG_OTHER' }],
    [
      'another decision supplier',
      operator,
      refund,
      { ...refunded, supplierOrganizationId: 'ORG_OTHER' },
    ],
    ['another resumed stage', operator, settle, { ...held, disputeProof: settled.disputeProof }],
    ['numeric money', buyer, receipt, { ...acknowledged, totalAmountMinor: 123 }],
    [
      'inconsistent total',
      buyer,
      receipt,
      { ...acknowledged, totalAmountMinor: '18014398509482084' },
    ],
    ['wrong status', buyer, receipt, commandReceipt(fulfilled, 'confirm-receipt', [null])],
    ['no receipt', buyer, receipt, { ...acknowledged, receiptConfirmedAt: null }],
    ['bad instant', buyer, receipt, { ...acknowledged, receiptConfirmedAt: '2026-02-31' }],
    ['missing confirmation', supplier, confirm, { ...accepted, confirmedAt: undefined }],
    ['missing fulfillment', supplier, fulfill, { ...delivered, fulfilledAt: null }],
    ['unexpected dispute', buyer, receipt, { ...acknowledged, openDisputeId: disputeId }],
    ['missing dispute', buyer, raise, { ...filed, openDisputeId: null }],
    ['invalid dispute', buyer, raise, { ...filed, openDisputeId: review.id }],
    ['different reason', buyer, cancel, { ...cancellation, cancellationReason: 'علت دیگری' }],
    ['already cancelled', buyer, cancel, { ...cancellation, status: 'CANCELLED' }],
    ['different resolution', operator, refund, { ...refunded, cancellationReason: 'تصمیم دیگری' }],
    ['refund resumed', operator, refund, disputeReceipt(received, 'REFUND')],
    ['settle refunded', operator, settle, disputeReceipt(cancelling, 'SETTLE')],
    ['dispute still open', operator, settle, { ...settled, openDisputeId: disputeId }],
    ['no closure evidence', operator, settle, disputeReceipt(ORDER, 'SETTLE')],
    [
      'settle without receipt',
      operator,
      settle,
      disputeReceipt({ ...received, receiptConfirmedAt: null }, 'SETTLE'),
    ],
    [
      'settled immediately',
      operator,
      settle,
      disputeReceipt({ ...received, status: 'SETTLING' }, 'SETTLE'),
    ],
    ['order as review', SESSION, rate, { ...received, rating: review.rating }],
    ['empty review id', SESSION, rate, reviewReceipt(key, ORDER.id, '')],
    ['malformed review id', SESSION, rate, reviewReceipt(key, ORDER.id, 'REV_wrong')],
    ['missing rating', SESSION, rate, { ...review, rating: undefined }],
    ['coerced rating', SESSION, rate, { ...review, rating: '4' }],
    ['different rating', SESSION, rate, { ...review, rating: 5 }],
    ['missing review proof', SESSION, rate, { id: review.id, rating: review.rating }],
    [
      'short review proof',
      SESSION,
      rate,
      { ...review, receiptProof: review.receiptProof.slice(2) },
    ],
    ['invalid review proof encoding', SESSION, rate, { ...review, receiptProof: '!'.repeat(43) }],
    ['wrong review proof', SESSION, rate, { ...review, receiptProof: 'x'.repeat(43) }],
    ['unexpected legacy proof', SESSION, rate, { ...review, reviewProof: 'x'.repeat(64) }],
    ['same rating, another submission', SESSION, rate, reviewReceipt('sub_bbbbbbbbbbbbbbbbbbbb')],
    ['same rating, another order', SESSION, rate, reviewReceipt(key, 'ORD_2')],
    ['same rating, another buyer', supplier, rate, review],
    ['swapped review id', SESSION, rate, { ...review, id: 'REV_01JC0000000000000000000001' }],
  ])('leaves %s unconfirmed on first send and replay', async (_, session, request, response) => {
    const { impl, seen } = answering(response, request.command === 'REVIEW' ? 201 : 200);
    const send = () => issueOrderCommand(session, ORDER.id, request, key, impl);
    const unknown = { kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) };
    await expect(send()).resolves.toStrictEqual(unknown);
    await expect(send()).resolves.toStrictEqual(unknown);
    expect(seen.map((call) => call.headers['idempotency-key'])).toEqual([key, key]);
  });

  it('posts to the command’s own path with the submission id as the idempotency key', async () => {
    const { impl, seen } = answering({ id: 'ORD_1' });

    await withFetch(impl, () =>
      issueOrderCommand(
        SESSION,
        'ORD_1',
        { command: 'CONFIRM_RECEIPT', body: {} },
        'sub_aaaaaaaaaaaaaaaaaaaa',
      ),
    );

    expect(seen[0]!.method).toBe('POST');
    expect(seen[0]!.url).toContain('/v1/orders/ORD_1/confirm-receipt');
    expect(seen[0]!.headers['idempotency-key']).toBe('sub_aaaaaaaaaaaaaaaaaaaa');
  });

  it('has a path for every command', () => {
    expect(ORDER_COMMAND_TABLE.map((row) => row.path)).toEqual([
      'confirm',
      'fulfill',
      'confirm-receipt',
      'disputes',
      'disputes/resolve',
      'cancel',
      'reviews',
    ]);
  });

  it('reports a command the other party overtook as a sentence, not a failure', async () => {
    // Both parties can have the page open; the supplier may act first. The
    // service answers with a business rule, and it arrives as a message.
    const { impl } = answering(
      { code: 'BUSINESS_RULE_VIOLATION', message: 'Order ORD_1 cannot move from DISPUTED' },
      422,
    );
    const result = await withFetch(impl, () =>
      issueOrderCommand(
        SESSION,
        'ORD_1',
        { command: 'CONFIRM', body: {} },
        'sub_aaaaaaaaaaaaaaaaaaaa',
      ),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      message: expect.stringContaining('وضعیت سفارش'),
    });
    expect(JSON.stringify(result)).not.toContain('ORD_1');
  });
});
