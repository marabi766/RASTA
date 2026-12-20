/**
 * @jest-environment node
 */
import { createHmac } from 'node:crypto';
import { RETURN_REFUSAL_TEXT } from '@/lib/return-fields';
import {
  AUTHORIZED,
  BUYER,
  INSPECTED_SHIPMENT,
  CANCELLED,
  COMPLETED_ORDER,
  LINE_A,
  LINE_B,
  ORDER_ID,
  REJECTED,
  REQUESTED,
  RETURN_ID,
  STRANGER,
  SUPPLIER,
  accessToken,
  commandProof,
} from '@/test/return-fixtures';
import { receiptProof } from '@/test/return-receipt';

import {
  assessShipments,
  cancelNotInPortal,
  isShipmentOfRequest,
  canReadReturns,
  canRequestReturn,
  fetchReturn,
  fetchReturnShipments,
  fetchReturns,
  fetchReturnsOfOrder,
  issueReturnCommand,
  issueReturnRequest,
  portalSendsCancel,
  returnCallerOf,
  returnCommandsFor,
  returnableLines,
  sideOf,
} from './returns';
import type { WebSession } from './session';
import type { ReturnRequest, ReturnShipment } from './returns';
import { pinnedTokens } from '@/test/session-token';
import { actingAccessToken } from '@/test/session-token';

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG-DEH-0001');

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const SESSION = {
  subject: 'user-1',
  username: 'buyer',
  organizationId: BUYER,
  accessToken: ACCESS_TOKEN_VALUE,
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
} satisfies WebSession;

const caller = (organizationId: string | null, roles: readonly string[]) =>
  returnCallerOf(pinnedTokens(accessToken(organizationId, roles)));

describe('who may ask for a return (mirrors POST /v1/orders/:id/returns)', () => {
  it('the buyer’s purchasing roles, of a completed order', () => {
    for (const role of ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'UNION_ADMIN', 'SYSTEM_ADMIN']) {
      expect([role, canRequestReturn(caller(BUYER, [role]), COMPLETED_ORDER)]).toEqual([
        role,
        true,
      ]);
    }
  });

  it('never the supplier, a stranger, a role that does not buy, or the auditor', () => {
    expect(canRequestReturn(caller(SUPPLIER, ['ORGANIZATION_ADMIN']), COMPLETED_ORDER)).toBe(false);
    expect(canRequestReturn(caller(STRANGER, ['ORGANIZATION_ADMIN']), COMPLETED_ORDER)).toBe(false);
    expect(canRequestReturn(caller(BUYER, ['SUPPLIER']), COMPLETED_ORDER)).toBe(false);
    expect(canRequestReturn(caller(BUYER, ['FLEET_MANAGER']), COMPLETED_ORDER)).toBe(false);
    expect(
      canRequestReturn(caller(BUYER, ['ORGANIZATION_ADMIN', 'AUDITOR']), COMPLETED_ORDER),
    ).toBe(false);
    // A token that acts for no organization is offered no write.
    expect(canRequestReturn(caller(null, ['SYSTEM_ADMIN']), COMPLETED_ORDER)).toBe(false);
  });

  it('never of an order that is not completed, or whose lines carry no id', () => {
    const buyer = caller(BUYER, ['ORGANIZATION_ADMIN']);
    for (const status of ['PENDING', 'FUNDS_HELD', 'FULFILLED', 'RECEIPT_CONFIRMED', 'CANCELLED']) {
      expect(canRequestReturn(buyer, { ...COMPLETED_ORDER, status })).toBe(false);
    }
    expect(canRequestReturn(buyer, { ...COMPLETED_ORDER, completedAt: null })).toBe(false);
    expect(
      canRequestReturn(buyer, {
        ...COMPLETED_ORDER,
        lines: COMPLETED_ORDER.lines.map((line) => ({ ...line, id: null })),
      }),
    ).toBe(false);
  });
});

describe('what may be done to a request (mirrors return-access.ts and the transitions)', () => {
  it('the supplier authorizes or rejects a REQUESTED one, and nothing after', () => {
    for (const role of ['SUPPLIER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN']) {
      expect(returnCommandsFor(caller(SUPPLIER, [role]), REQUESTED)).toEqual([
        'AUTHORIZE',
        'REJECT',
      ]);
    }
    for (const request of [AUTHORIZED, REJECTED, CANCELLED]) {
      expect(returnCommandsFor(caller(SUPPLIER, ['SUPPLIER']), request)).toEqual([]);
    }
    expect(returnCommandsFor(caller(SUPPLIER, ['PROCUREMENT_USER']), REQUESTED)).toEqual([]);
  });

  it('the buyer withdraws a REQUESTED one, and never decides', () => {
    const buyer = caller(BUYER, ['PROCUREMENT_USER']);
    expect(returnCommandsFor(buyer, REQUESTED)).toEqual(['CANCEL']);
    expect(returnCommandsFor(buyer, AUTHORIZED)).toEqual([]);
    expect(returnCommandsFor(buyer, REJECTED)).toEqual([]);
    expect(returnCommandsFor(buyer, CANCELLED)).toEqual([]);
    expect(returnCommandsFor(caller(BUYER, ['SUPPLIER']), REQUESTED)).toEqual([]);
  });

  it('nothing for a third organization, the auditor, or a token with no organization', () => {
    expect(returnCommandsFor(caller(STRANGER, ['ORGANIZATION_ADMIN']), REQUESTED)).toEqual([]);
    expect(
      returnCommandsFor(caller(SUPPLIER, ['ORGANIZATION_ADMIN', 'AUDITOR']), REQUESTED),
    ).toEqual([]);
    expect(returnCommandsFor(caller(null, ['SYSTEM_ADMIN']), REQUESTED)).toEqual([]);
  });

  it('a side is the organization’s place in the order, nothing else', () => {
    expect(sideOf(caller(BUYER, ['ORGANIZATION_ADMIN']), COMPLETED_ORDER)).toBe('BUYER');
    expect(sideOf(caller(SUPPLIER, ['SUPPLIER']), COMPLETED_ORDER)).toBe('SUPPLIER');
    expect(sideOf(caller(STRANGER, ['SYSTEM_ADMIN']), COMPLETED_ORDER)).toBeNull();
  });

  it('the Returns link: every reading role, never the auditor or unreadable roles', () => {
    expect(canReadReturns(['SUPPLIER'])).toBe(true);
    expect(canReadReturns(['PROCUREMENT_USER'])).toBe(true);
    expect(canReadReturns(['FLEET_MANAGER'])).toBe(false);
    expect(canReadReturns(['ORGANIZATION_ADMIN', 'AUDITOR'])).toBe(false);
    expect(canReadReturns(null)).toBe(false);
  });
});

describe('what each line still allows', () => {
  const all = (items: ReturnRequest[]) => ({ items, complete: true });

  it('sold, less what requests still holding units take; a refused or withdrawn one takes nothing', () => {
    expect(
      returnableLines(COMPLETED_ORDER, all([REQUESTED, { ...AUTHORIZED, id: 'RET_2' }])),
    ).toEqual([
      { orderLineId: LINE_A, available: 4 },
      { orderLineId: LINE_B, available: 20 },
    ]);
    expect(returnableLines(COMPLETED_ORDER, all([REJECTED, CANCELLED]))).toEqual([
      { orderLineId: LINE_A, available: 10 },
      { orderLineId: LINE_B, available: 20 },
    ]);
  });

  it('goods on the road, received or resolved were returned: their units are not returnable again', () => {
    for (const status of ['IN_TRANSIT', 'RECEIVED', 'INSPECTED', 'RESOLVED', 'SOMETHING_NEW']) {
      expect(returnableLines(COMPLETED_ORDER, all([{ ...AUTHORIZED, status }]))[0]).toEqual({
        orderLineId: LINE_A,
        available: 7,
      });
    }
  });

  it('unknown when the requests could not be read, or not all of them', () => {
    expect(returnableLines(COMPLETED_ORDER, null).map((line) => line.available)).toEqual([
      null,
      null,
    ]);
    expect(
      returnableLines(COMPLETED_ORDER, { items: [REQUESTED], complete: false }).map(
        (line) => line.available,
      ),
    ).toEqual([null, null]);
  });
});

describe('through the gateway', () => {
  let calls: { url: string; init: RequestInit }[];
  let answer: () => Response;
  // The token still defaults to the buyer after the session switches organizations.
  const buyer = {
    ...SESSION,
    accessToken: actingAccessToken(BUYER, [], {
      sub: SESSION.subject,
      rasta_uid: 'USR_TEST',
      org_ids: [BUYER, SUPPLIER, STRANGER],
      org_roles: [BUYER, SUPPLIER, STRANGER].map((id) => `${id}:ORGANIZATION_ADMIN`),
    }),
  };
  const supplier = { ...buyer, organizationId: SUPPLIER };
  const switched = { ...buyer, organizationId: STRANGER };
  const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-1' },
    });

  const problem = (status: number, code: string, message: string, details?: unknown[]) =>
    json(status, { code, message, correlationId: 'corr-1', ...(details ? { details } : {}) });

  beforeEach(() => {
    calls = [];
    answer = () => json(200, { items: [], nextCursor: null });
    jest.spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer();
    }) as unknown as typeof fetch);
  });

  afterEach(() => jest.restoreAllMocks());

  it('lists the pinned supplier’s side by status and keeps no person', async () => {
    answer = () =>
      json(200, {
        items: [{ ...REQUESTED, requestedBy: 'USR-1', authorizedBy: null }],
        nextCursor: null,
      });
    const result = await fetchReturns(supplier, { side: 'SUPPLIER', status: 'REQUESTED' });
    expect(new URL(calls[0]!.url).search).toBe('?role=SUPPLIER&limit=20&status=REQUESTED');
    expect(result.kind === 'OK' && result.data.items[0]).toEqual(REQUESTED);
    expect(JSON.stringify(result)).not.toContain('USR-1');
  });

  it.each([
    { side: 'BUYER', session: buyer, field: 'buyerOrganizationId' },
    { side: 'SUPPLIER', session: supplier, field: 'supplierOrganizationId' },
  ] as const)(
    'rejects mixed or repeated rows without retrying a broader $side query',
    async ({ side, session, field }) => {
      const query = { side, orderId: ORDER_ID, status: 'REQUESTED', cursor: 'NEXT' } as const;
      const another = { ...REQUESTED, id: 'RET_01J0000000000000000000000C' };
      const invalid = [
        { ...another, orderId: 'ORD_01J0000000000000000000000D' },
        { ...another, [field]: STRANGER },
        { ...another, status: 'AUTHORIZED' },
        { ...another, orderId: null },
        REQUESTED,
      ];
      for (const row of invalid) {
        answer = () => json(200, { items: [REQUESTED, row], nextCursor: 'private-cursor' });
        expect(await fetchReturns(session, query)).toStrictEqual(malformed);
      }
      expect(calls.map(({ url }) => new URL(url).search)).toEqual(
        invalid.map(
          () => `?role=${side}&limit=20&status=REQUESTED&orderId=${ORDER_ID}&cursor=NEXT`,
        ),
      );
    },
  );

  it.each([
    { orderId: 'ORD_invalid' },
    { id: 'RET_invalid' },
    { status: 'UNKNOWN' },
    { id: 'RET_01J0000000000000000000000C' },
  ])('rejects malformed or repeated rows even without filters %#', async (change) => {
    answer = () => json(200, { items: [{ ...REQUESTED, ...change }], nextCursor: null });
    expect(
      await fetchReturns(buyer, { side: 'BUYER', cursor: 'RET_01J0000000000000000000000C' }),
    ).toStrictEqual(malformed);
  });

  it('only releases the requested detail and reason to the two parties', async () => {
    answer = () => json(200, REQUESTED);
    for (const session of [buyer, supplier]) {
      expect(await fetchReturn(session, RETURN_ID)).toStrictEqual({ kind: 'OK', data: REQUESTED });
      expect(await fetchReturn(session, 'RET_OTHER')).toStrictEqual(malformed);
    }
    expect(await fetchReturn(switched, RETURN_ID)).toStrictEqual(malformed);
  });

  it.each([
    { side: 'BUYER', session: buyer },
    { side: 'SUPPLIER', session: supplier },
  ] as const)(
    'rejects a mixed $side page including its cursor after one wrong-side row',
    async ({ side, session }) => {
      const reversed = {
        ...REQUESTED,
        id: 'RET_01J0000000000000000000000C',
        buyerOrganizationId: SUPPLIER,
        supplierOrganizationId: BUYER,
      };
      answer = () => json(200, { items: [REQUESTED, reversed], nextCursor: 'private-cursor' });
      expect(await fetchReturns(session, { side })).toStrictEqual(malformed);
    },
  );

  it('rejects the previous buyer’s page after a tenant switch', async () => {
    answer = () => json(200, { items: [REQUESTED], nextCursor: 'private-cursor' });
    expect(await fetchReturns(switched, { side: 'BUYER' })).toStrictEqual(malformed);
  });

  it('a request of a third organization is the same absence as one that does not exist', async () => {
    answer = () => problem(404, 'NOT_FOUND', 'ReturnRequest not found');
    expect(await fetchReturn(SESSION, RETURN_ID)).toEqual({ kind: 'NOT_FOUND' });
  });

  it('the goods’ side: by return request, and a refusal is only about that side', async () => {
    answer = () => json(200, { items: [], nextCursor: null });
    await fetchReturnShipments(SESSION, RETURN_ID);
    expect(calls[0]!.url).toBe(
      `http://gateway.test:3000/v1/return-shipments?returnRequestId=${RETURN_ID}&limit=50`,
    );
    answer = () => problem(403, 'INSUFFICIENT_ROLE', 'Insufficient role');
    expect(await fetchReturnShipments(SESSION, RETURN_ID)).toEqual({ kind: 'FORBIDDEN' });
  });

  const submission = 'sub_KEYKEYKEYKEY';
  function proofFor(
    key: string,
    buyerId = BUYER,
    orderId = ORDER_ID,
    lines = [
      [LINE_A, 3],
      [LINE_B, 1],
    ],
  ): string {
    return createHmac('sha256', key)
      .update(
        JSON.stringify([
          'POST /v1/orders/:id/returns',
          buyerId,
          'USER',
          'USR_TEST',
          null,
          orderId,
          RETURN_ID,
          SUPPLIER,
          REQUESTED.reason,
          lines,
        ]),
      )
      .digest('hex');
  }
  const confirmed = {
    ...REQUESTED,
    receiptProof: receiptProof(buyer, submission, 'REQUEST', REQUESTED),
    returnProof: proofFor(submission, BUYER, ORDER_ID, [[LINE_A, 3]]),
  };

  it('asks with exactly the body the DTO takes, under the submission id', async () => {
    answer = () => json(201, confirmed);
    const body = { reason: REQUESTED.reason, lines: [{ orderLineId: LINE_A, quantity: 3 }] };
    const result = await issueReturnRequest(buyer, ORDER_ID, body, submission);
    expect(result).toEqual({
      kind: 'CREATED',
      data: { id: RETURN_ID, status: 'REQUESTED' },
      correlationId: expect.any(String),
    });
    expect(calls[0]!.url).toBe(`http://gateway.test:3000/v1/orders/${ORDER_ID}/returns`);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
    expect(new Headers(calls[0]!.init.headers).get('idempotency-key')).toBe('sub_KEYKEYKEYKEY');
  });

  it('keeps the original request key until the gateway supplies the bound return proof', async () => {
    const body = { reason: REQUESTED.reason, lines: [{ orderLineId: LINE_A, quantity: 3 }] };
    answer = () => json(201, { ...REQUESTED, returnProof: confirmed.returnProof });
    expect(await issueReturnRequest(buyer, ORDER_ID, body, submission)).toMatchObject({
      kind: 'UNKNOWN_OUTCOME',
    });
    answer = () => json(201, confirmed);
    expect(await issueReturnRequest(buyer, ORDER_ID, body, submission)).toMatchObject({
      kind: 'CREATED',
    });
    expect(calls.map(({ init }) => new Headers(init.headers).get('idempotency-key'))).toEqual([
      submission,
      submission,
    ]);
  });

  const withdrawn = { ...CANCELLED, cancelledFrom: 'REQUESTED', authorizedAt: null, version: 2 };
  describe('mismatched confirmations', () => {
    const unknown = { kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) };
    it.each([
      ['AUTHORIZE', supplier, AUTHORIZED],
      ['REJECT', supplier, REJECTED],
      ['CANCEL', buyer, withdrawn],
    ] as const)(
      'only confirms %s for the original key, actor, parties and command',
      async (command, actor, snapshot) => {
        const returnProof = commandProof(submission, 'USR_TEST', command, snapshot.status);
        const receipt = {
          ...snapshot,
          returnProof,
          receiptProof: receiptProof(actor, submission, command, snapshot),
        };
        answer = () => json(200, receipt);
        const confirmed = {
          kind: 'CREATED',
          data: { id: RETURN_ID, status: snapshot.status },
          correlationId: expect.any(String),
        };
        expect(await issueReturnCommand(actor, RETURN_ID, command, submission)).toEqual(confirmed);
        expect(await issueReturnCommand(actor, RETURN_ID, command, 'sub_OTHEROTHER')).toEqual(
          unknown,
        );
        const other = {
          ...actor,
          accessToken: actingAccessToken(actor.organizationId, ['ORGANIZATION_ADMIN'], {
            sub: SESSION.subject,
            rasta_uid: 'USR_OTHER',
          }),
        };
        const otherProof = receiptProof(other, submission, command, snapshot);
        answer = () => json(200, { ...receipt, receiptProof: otherProof });
        expect(await issueReturnCommand(other, RETURN_ID, command, submission)).toEqual(unknown);
        answer = () => json(200, receipt);
        expect(await issueReturnCommand(actor, RETURN_ID, command, submission)).toEqual(confirmed);

        const party = command === 'CANCEL' ? 'buyerOrganizationId' : 'supplierOrganizationId';
        const changedParty = { ...receipt, [party]: STRANGER };
        changedParty.receiptProof = receiptProof(switched, submission, command, changedParty);
        answer = () => json(200, changedParty);
        expect(await issueReturnCommand(switched, RETURN_ID, command, submission)).toEqual(unknown);
        const changedId = { ...receipt, id: 'RET_01J0000000000000000000000C' };
        changedId.receiptProof = receiptProof(actor, submission, command, changedId);
        answer = () => json(200, changedId);
        expect(await issueReturnCommand(actor, changedId.id, command, submission)).toEqual(unknown);
        for (const reply of [
          snapshot,
          { ...receipt, receiptProof: undefined },
          { ...receipt, returnProof: undefined },
          {
            ...receipt,
            returnProof: commandProof('sub_OTHEROTHER', 'USR_TEST', command, snapshot.status),
          },
          { ...receipt, returnProof: 'malformed' },
          { ...receipt, orderId: 'ORD_OTHER' },
          {
            ...receipt,
            returnProof: commandProof(
              submission,
              'USR_TEST',
              command,
              snapshot.status,
              'AUTHORIZED',
            ),
          },
          {
            ...receipt,
            returnProof: commandProof(
              submission,
              'USR_TEST',
              command === 'AUTHORIZE' ? 'REJECT' : 'AUTHORIZE',
              snapshot.status,
            ),
          },
        ]) {
          answer = () => json(200, reply);
          expect(await issueReturnCommand(actor, RETURN_ID, command, submission)).toEqual(unknown);
        }
      },
    );

    it.each([
      ['CANCEL', buyer, { ...withdrawn, id: 'RET_OTHER' }],
      ['CANCEL', buyer, REJECTED],
      ['CANCEL', supplier, withdrawn],
      ['CANCEL', SESSION, withdrawn],
      ['CANCEL', buyer, CANCELLED],
      ['AUTHORIZE', supplier, { ...AUTHORIZED, id: 'RET_OTHER' }],
      ['AUTHORIZE', supplier, REJECTED],
      [
        'AUTHORIZE',
        {
          ...supplier,
          accessToken: actingAccessToken(SUPPLIER, ['SUPPLIER', 'AUDITOR'], {
            sub: SESSION.subject,
            rasta_uid: 'USR_TEST',
          }),
        },
        AUTHORIZED,
      ],
      ['AUTHORIZE', buyer, AUTHORIZED],
      ['REJECT', supplier, AUTHORIZED],
      ['REJECT', switched, REJECTED],
      ['REJECT', supplier, { id: RETURN_ID, status: 'REJECTED' }],
    ] as const)('leaves %s unconfirmed (case %#)', async (command, actor, reply) => {
      // Start with a signed, valid result before changing the reply or the caller.
      const original = { CANCEL: withdrawn, AUTHORIZE: AUTHORIZED, REJECT: REJECTED }[command];
      const organizationId = command === 'CANCEL' ? BUYER : SUPPLIER;
      const proof = receiptProof({ ...actor, organizationId }, submission, command, original);
      answer = () =>
        json(200, {
          ...reply,
          receiptProof: proof,
          returnProof: commandProof(submission, 'USR_TEST', command, reply.status),
        });
      expect(await issueReturnCommand(actor, RETURN_ID, command, submission)).toEqual(unknown);
    });

    const a = REQUESTED.lines[0]!;
    const b = { orderLineId: LINE_B, productId: 'PRD_B', quantity: 1 };
    const body = {
      reason: REQUESTED.reason,
      lines: [a, b].map(({ orderLineId, quantity }) => ({ orderLineId, quantity })),
    };
    const snapshot = { ...REQUESTED, lines: [a, b] };
    const request = {
      ...snapshot,
      returnProof: proofFor(submission),
      receiptProof: receiptProof(buyer, submission, 'REQUEST', snapshot, body),
    };
    it.each([
      ['proof for identical terms under another key', { returnProof: proofFor('sub_OTHEROTHER') }],
      ['proof for another order', { returnProof: proofFor(submission, BUYER, 'ORD_OTHER') }],
      ['proof for another buyer', { returnProof: proofFor(submission, STRANGER) }],
      [
        'legacy proof without actor or terms',
        {
          returnProof: createHmac('sha256', submission)
            .update(JSON.stringify(['POST /v1/orders/:id/returns', BUYER, ORDER_ID, RETURN_ID]))
            .digest('hex'),
        },
      ],
      ['altered return id with original proof', { id: 'RET_OTHER' }],
      ['missing proof', { returnProof: undefined }],
      ['actor proof substituted for gateway proof', { receiptProof: request.returnProof }],
      [
        'gateway proof for another key',
        { receiptProof: receiptProof(buyer, 'sub_OTHEROTHER', 'REQUEST', snapshot, body) },
      ],
      ['short proof', { returnProof: request.returnProof.slice(2) }],
      ['non-hex proof', { returnProof: 'x'.repeat(64) }],
      ['uppercase proof', { returnProof: request.returnProof.toUpperCase() }],
      ['unsafe redirect id', { id: '../other' }],
      ['order', { orderId: 'ORD_OTHER' }],
      ['buyer', { buyerOrganizationId: STRANGER }],
      ['changed supplier with original proof', { supplierOrganizationId: STRANGER }],
      ['same organization on both sides', { supplierOrganizationId: BUYER }],
      ['status', { status: 'AUTHORIZED' }],
      ['reason', { reason: 'موضوع دیگری' }],
      ['missing line', { lines: [a] }],
      ['extra line', { lines: [a, b, { ...b, orderLineId: 'OLN_OTHER' }] }],
      ['replaced line', { lines: [a, { ...b, orderLineId: 'OLN_OTHER' }] }],
      ['duplicate line', { lines: [a, a] }],
      [
        'swapped quantities',
        {
          lines: [
            { ...a, quantity: b.quantity },
            { ...b, quantity: a.quantity },
          ],
        },
      ],
    ] as const)('leaves a creation unconfirmed for %s', async (_, patch) => {
      answer = () => json(201, { ...request, ...patch });
      expect(await issueReturnRequest(buyer, ORDER_ID, body, submission)).toEqual(unknown);
    });

    it.each([
      ['reason', { reason: 'موضوع دیگری' }],
      ['quantity', { lines: [a, { ...b, quantity: 5 }] }],
      ['reason and quantity', { reason: 'موضوع دیگری', lines: [a, { ...b, quantity: 5 }] }],
      ['line identity', { lines: [a, { ...b, orderLineId: 'OLN_OTHER' }] }],
      ['line count', { lines: [a] }],
      [
        'quantity assignment',
        {
          lines: [
            { ...a, quantity: 1 },
            { ...b, quantity: 3 },
          ],
        },
      ],
    ] as const)(
      'rejects the original proof when both submission and reply change %s',
      async (_, patch) => {
        const altered = { ...request, ...patch };
        const terms = {
          reason: altered.reason,
          lines: altered.lines.map(({ orderLineId, quantity }) => ({ orderLineId, quantity })),
        };
        const proof = receiptProof(buyer, submission, 'REQUEST', altered, terms);
        answer = () => json(201, { ...altered, receiptProof: proof });
        expect(await issueReturnRequest(buyer, ORDER_ID, terms, submission)).toEqual(unknown);
      },
    );

    it.each([
      ['another platform actor', { sub: SESSION.subject, rasta_uid: 'USR_OTHER' }],
      ['a different subject', { sub: 'other-user' }],
      ['no actor', {}],
    ] as const)('withholds the same buyer proof for %s', async (_, claims) => {
      const accessToken = actingAccessToken(BUYER, ['ORGANIZATION_ADMIN'], claims);
      const actor = { ...buyer, accessToken };
      const proof = receiptProof(actor, submission, 'REQUEST', snapshot, body);
      answer = () => json(201, { ...request, receiptProof: proof });
      expect(await issueReturnRequest(actor, ORDER_ID, body, submission)).toEqual(unknown);
    });

    it('requires a buyer role in the pinned organization', async () => {
      const accessToken = actingAccessToken(BUYER, ['OPERATOR'], {
        sub: SESSION.subject,
        rasta_uid: 'USR_TEST',
      });
      const actor = { ...buyer, accessToken };
      const proof = receiptProof(actor, submission, 'REQUEST', snapshot, body);
      answer = () => json(201, { ...request, receiptProof: proof });
      expect(await issueReturnRequest(actor, ORDER_ID, body, submission)).toEqual(unknown);
    });

    it('accepts each requested line exactly once in any order', async () => {
      const reordered = { ...request, lines: [b, a] };
      answer = () =>
        json(201, {
          ...reordered,
          receiptProof: receiptProof(buyer, submission, 'REQUEST', reordered, body),
        });
      expect(await issueReturnRequest(buyer, ORDER_ID, body, 'sub_KEYKEYKEYKEY')).toMatchObject({
        kind: 'CREATED',
      });
      const reversed = { ...body, lines: [...body.lines].reverse() };
      answer = () =>
        json(201, {
          ...request,
          receiptProof: receiptProof(buyer, submission, 'REQUEST', snapshot, reversed),
        });
      expect(await issueReturnRequest(buyer, ORDER_ID, reversed, submission)).toMatchObject({
        kind: 'CREATED',
      });
      expect(reversed.lines).toEqual([...body.lines].reverse());
    });
  });

  it('decides with one word and withdraws naming the status it saw', async () => {
    answer = () =>
      json(200, {
        ...REJECTED,
        receiptProof: receiptProof(supplier, submission, 'REJECT', REJECTED),
        returnProof: commandProof(submission, 'USR_TEST', 'REJECT', 'REJECTED'),
      });
    expect(await issueReturnCommand(supplier, RETURN_ID, 'REJECT', 'sub_KEYKEYKEYKEY')).toEqual({
      kind: 'CREATED',
      data: { id: RETURN_ID, status: 'REJECTED' },
      correlationId: expect.any(String),
    });
    answer = () =>
      json(200, {
        ...withdrawn,
        receiptProof: receiptProof(buyer, submission, 'CANCEL', withdrawn),
        returnProof: commandProof(submission, 'USR_TEST', 'CANCEL', 'CANCELLED'),
      });
    expect(await issueReturnCommand(buyer, RETURN_ID, 'CANCEL', 'sub_KEYKEYKEYKEY')).toEqual({
      kind: 'CREATED',
      data: { id: RETURN_ID, status: 'CANCELLED' },
      correlationId: expect.any(String),
    });
    expect(calls.map((call) => [call.url, JSON.parse(String(call.init.body))])).toEqual([
      [`http://gateway.test:3000/v1/returns/${RETURN_ID}/decisions`, { decision: 'REJECT' }],
      [
        `http://gateway.test:3000/v1/returns/${RETURN_ID}/cancellation`,
        { expectedStatus: 'REQUESTED' },
      ],
    ]);
  });

  it('says each refusal in fixed words — window not configured (Q-132), elapsed, wrong state', async () => {
    const body = { reason: 'سه کیسه خیس رسید.', lines: [{ orderLineId: LINE_A, quantity: 3 }] };
    const cases: [string, string][] = [
      [
        'Returns are not open: no return window is configured (open question Q-132)',
        RETURN_REFUSAL_TEXT.WINDOW_NOT_CONFIGURED,
      ],
      [
        `The 30-day return window for order ${ORDER_ID} has elapsed`,
        RETURN_REFUSAL_TEXT.WINDOW_ELAPSED,
      ],
      [
        `Order line ${LINE_A} has 2 unit(s) left to return, 3 asked`,
        RETURN_REFUSAL_TEXT.QUANTITY_EXCEEDS,
      ],
    ];
    for (const [sentence, text] of cases) {
      answer = () => problem(422, 'BUSINESS_RULE_VIOLATION', sentence);
      const result = await issueReturnRequest(SESSION, ORDER_ID, body, 'sub_KEYKEYKEYKEY');
      expect(result).toMatchObject({ kind: 'INVALID', message: text });
      expect(JSON.stringify(result)).not.toContain(sentence);
    }
    answer = () =>
      problem(
        422,
        'BUSINESS_RULE_VIOLATION',
        `Return request ${RETURN_ID} is already CANCELLED and cannot change further`,
      );
    expect(
      await issueReturnCommand(SESSION, RETURN_ID, 'AUTHORIZE', 'sub_KEYKEYKEYKEY'),
    ).toMatchObject({ kind: 'INVALID', message: RETURN_REFUSAL_TEXT.WRONG_STATE });
  });

  it('puts a refused quantity on its line’s field', async () => {
    answer = () =>
      problem(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: 'lines.1.quantity', code: 'too_big', message: 'Number must be less than …' },
      ]);
    const result = await issueReturnRequest(
      SESSION,
      ORDER_ID,
      {
        reason: 'سه کیسه خیس رسید.',
        lines: [
          { orderLineId: LINE_A, quantity: 3 },
          { orderLineId: LINE_B, quantity: 9 },
        ],
      },
      'sub_KEYKEYKEYKEY',
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      fieldErrors: { [`quantity.${LINE_B}`]: RETURN_REFUSAL_TEXT.VALIDATION },
    });
  });

  it('a 5xx after sending is unconfirmed, never "nothing happened"', async () => {
    answer = () => problem(503, 'UPSTREAM_UNAVAILABLE', 'down');
    expect(await issueReturnCommand(SESSION, RETURN_ID, 'AUTHORIZE', 'sub_KEYKEYKEYKEY')).toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: expect.any(String),
    });
  });
});

/**
 * PR 336 review 1, finding 1: inventory-service lists any shipment that names
 * this request's id, whoever recorded it. Only one borne out by the request —
 * its supplier recorded it, from its buyer, for its order and its lines — is
 * the request's progress.
 */
describe('which listed shipments are this request’s goods', () => {
  const listed = (
    items: ReturnShipment[],
    complete = true,
  ): Parameters<typeof assessShipments>[1] => ({ kind: 'OK', data: { items, complete } });

  it('the supplier’s shipment of every authorized line is verified', () => {
    expect(isShipmentOfRequest(INSPECTED_SHIPMENT, AUTHORIZED)).toBe(true);
    expect(assessShipments(AUTHORIZED, listed([INSPECTED_SHIPMENT]))).toEqual({
      kind: 'KNOWN',
      verified: [INSPECTED_SHIPMENT],
      unverified: 0,
    });
  });

  it('a third organization’s shipment naming the buyer and the return id is not — and never shown as progress', () => {
    const forged: ReturnShipment = {
      ...INSPECTED_SHIPMENT,
      id: 'RSP_01JFORGEDAAAAAAAAAAAAAAAA',
      organizationId: STRANGER,
      carrierName: 'باربری جعلی',
    };
    expect(isShipmentOfRequest(forged, AUTHORIZED)).toBe(false);
    expect(assessShipments(AUTHORIZED, listed([forged]))).toEqual({
      kind: 'KNOWN',
      verified: [],
      unverified: 1,
    });
  });

  it.each<[string, Partial<ReturnShipment>]>([
    ['another buyer named as the sender', { buyerOrganizationId: STRANGER }],
    ['another order', { orderId: 'ORD_01JOTHERAAAAAAAAAAAAAAAAA' }],
    ['another request', { returnRequestId: 'RET_01JOTHERAAAAAAAAAAAAAAAA' }],
    [
      'a line the request does not return',
      {
        lines: [
          { orderLineId: LINE_B, productId: 'PRD_B', expectedQuantity: 3, receivedQuantity: null },
        ],
      },
    ],
    [
      'another product on the request’s line',
      {
        lines: [
          { orderLineId: LINE_A, productId: 'PRD_B', expectedQuantity: 3, receivedQuantity: null },
        ],
      },
    ],
    [
      'more than was authorized',
      {
        lines: [
          { orderLineId: LINE_A, productId: 'PRD_A', expectedQuantity: 4, receivedQuantity: null },
        ],
      },
    ],
    [
      'less than was authorized, with nothing mirrored (partial dispatch cannot be known allowed)',
      {
        lines: [
          { orderLineId: LINE_A, productId: 'PRD_A', expectedQuantity: 2, receivedQuantity: null },
        ],
      },
    ],
    [
      'more received than dispatched',
      {
        lines: [
          { orderLineId: LINE_A, productId: 'PRD_A', expectedQuantity: 3, receivedQuantity: 4 },
        ],
      },
    ],
    [
      'a disposition of a line it does not carry',
      { dispositions: [{ orderLineId: LINE_B, disposition: 'SCRAP', quantity: 1 }] },
    ],
    [
      'more disposed of than received',
      { dispositions: [{ orderLineId: LINE_A, disposition: 'SCRAP', quantity: 4 }] },
    ],
  ])('not verified: %s', (_name, change) => {
    expect(isShipmentOfRequest({ ...INSPECTED_SHIPMENT, ...change }, AUTHORIZED)).toBe(false);
  });

  it('never for a request that was not authorized, or was withdrawn or refused', () => {
    for (const request of [REQUESTED, REJECTED, CANCELLED]) {
      expect(isShipmentOfRequest(INSPECTED_SHIPMENT, request)).toBe(false);
    }
  });

  it('once marketplace mirrored a shipment, only that one — and a partial one it checked is accepted', () => {
    const mirrored = {
      ...AUTHORIZED,
      status: 'RECEIVED',
      returnShipmentId: INSPECTED_SHIPMENT.id,
      lines: [...AUTHORIZED.lines, { orderLineId: LINE_B, productId: 'PRD_B', quantity: 5 }],
    };
    expect(isShipmentOfRequest(INSPECTED_SHIPMENT, mirrored)).toBe(true);
    expect(
      isShipmentOfRequest({ ...INSPECTED_SHIPMENT, id: 'RSP_01JOTHERAAAAAAAAAAAAAAAA' }, mirrored),
    ).toBe(false);
  });

  it('a refusal, a failure, or pages not read to their end is unknown, never "none"', () => {
    expect(assessShipments(AUTHORIZED, { kind: 'FORBIDDEN' })).toEqual({
      kind: 'UNKNOWN',
      reason: 'FORBIDDEN',
    });
    expect(
      assessShipments(AUTHORIZED, { kind: 'UNAVAILABLE', status: 503, correlationId: 'COR' }),
    ).toEqual({ kind: 'UNKNOWN', reason: 'UNAVAILABLE', correlationId: 'COR' });
    expect(assessShipments(AUTHORIZED, listed([], false))).toEqual({
      kind: 'UNKNOWN',
      reason: 'INCOMPLETE',
    });
  });
});

/**
 * PR 336 review 2, finding 2 and the PM ruling: the portal cannot prove that
 * no goods of an authorized request have left, so it does not withdraw one.
 */
describe('the withdrawal of an authorized request, not in the portal', () => {
  const buyer = caller(BUYER, ['ORGANIZATION_ADMIN']);

  it('not offered, and the buyer is told why — whatever the goods did or did not do', () => {
    for (const request of [
      AUTHORIZED,
      { ...AUTHORIZED, returnShipmentId: null, inTransitAt: null },
      { ...AUTHORIZED, returnShipmentId: INSPECTED_SHIPMENT.id },
    ]) {
      expect(returnCommandsFor(buyer, request)).toEqual([]);
      expect(cancelNotInPortal(buyer, request)).toBe(true);
    }
  });

  it('a requested one stays withdrawable, and nothing is said about it', () => {
    expect(returnCommandsFor(buyer, REQUESTED)).toEqual(['CANCEL']);
    expect(cancelNotInPortal(buyer, REQUESTED)).toBe(false);
  });

  it('nothing is said to someone who could not withdraw it anyway, or after the service would not', () => {
    expect(cancelNotInPortal(caller(SUPPLIER, ['SUPPLIER']), AUTHORIZED)).toBe(false);
    expect(cancelNotInPortal(caller(STRANGER, ['ORGANIZATION_ADMIN']), AUTHORIZED)).toBe(false);
    expect(cancelNotInPortal(caller(BUYER, ['AUDITOR']), AUTHORIZED)).toBe(false);
    for (const request of [
      REJECTED,
      CANCELLED,
      { ...AUTHORIZED, status: 'IN_TRANSIT', inTransitAt: '2026-10-08T08:00:00.000Z' },
    ]) {
      expect(cancelNotInPortal(buyer, request)).toBe(false);
    }
  });

  it('the action sends a withdrawal only of a requested one — or the replay of one already made', () => {
    expect(portalSendsCancel(REQUESTED)).toBe(true);
    expect(portalSendsCancel(CANCELLED)).toBe(true);
    for (const status of [
      'AUTHORIZED',
      'REJECTED',
      'IN_TRANSIT',
      'RECEIVED',
      'INSPECTED',
      'RESOLVED',
      'SOMETHING_NEW',
    ]) {
      expect(portalSendsCancel({ ...AUTHORIZED, status })).toBe(false);
    }
  });
});

/** PR 336 review 1, findings 1 and 3: every page is followed before anything is concluded. */
describe('reading every page', () => {
  let urls: URL[];
  let pages: Record<string, unknown>;

  beforeEach(() => {
    urls = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
      const parsed = new URL(url);
      urls.push(parsed);
      const body = pages[parsed.searchParams.get('cursor') ?? 'first'];
      return new Response(JSON.stringify(body ?? { items: [], nextCursor: null }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr' },
      });
    }) as unknown as typeof fetch);
  });

  afterEach(() => jest.restoreAllMocks());

  const oneUnit = (index: number): ReturnRequest => ({
    ...REQUESTED,
    id: `RET_${String(index).padStart(26, '0')}`,
    lines: [{ orderLineId: LINE_A, productId: 'PRD_A', quantity: 1 }],
  });

  it.each([
    { mismatch: 'order', row: { ...oneUnit(2), orderId: 'ORD_OTHER' } },
    { mismatch: 'buyer', row: { ...oneUnit(2), buyerOrganizationId: STRANGER } },
  ])('discards all pages on a later $mismatch mismatch before counting units', async ({ row }) => {
    pages = {
      first: { items: [oneUnit(1)], nextCursor: 'NEXT' },
      NEXT: { items: [row], nextCursor: 'private-cursor' },
    };
    const result = await fetchReturnsOfOrder(SESSION, ORDER_ID, 'BUYER');
    expect(result).toStrictEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
    expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual([null, 'NEXT']);
    expect(urls.map((url) => url.searchParams.get('orderId'))).toEqual([ORDER_ID, ORDER_ID]);
    const lines = returnableLines(COMPLETED_ORDER, result.kind === 'OK' ? result.data : null);
    expect(lines.map((line) => line.available)).toEqual([null, null]);
  });

  it('200 sold, 101 open one-unit requests over two pages: 99 left, not 100', async () => {
    const requests = Array.from({ length: 101 }, (_, index) => oneUnit(index));
    pages = {
      first: { items: requests.slice(0, 100), nextCursor: requests[99]!.id },
      [requests[99]!.id]: { items: requests.slice(100), nextCursor: null },
    };
    const order = {
      ...COMPLETED_ORDER,
      lines: [{ ...COMPLETED_ORDER.lines[0]!, quantity: 200, lineTotalMinor: '1780000000' }],
    };
    const result = await fetchReturnsOfOrder(SESSION, ORDER_ID, 'BUYER');
    expect(result).toMatchObject({ kind: 'OK', data: { complete: true } });
    expect(result.kind === 'OK' && result.data.items).toHaveLength(101);
    expect(urls.map((url) => url.searchParams.get('cursor'))).toEqual([null, requests[99]!.id]);
    expect(returnableLines(order, result.kind === 'OK' ? result.data : null)).toEqual([
      { orderLineId: LINE_A, available: 99 },
    ]);
  });

  it('a page that fails is the whole answer; pages past the bound are not a count', async () => {
    pages = { first: { items: [oneUnit(1)], nextCursor: 'NEXT' }, NEXT: { nope: true } };
    expect(await fetchReturnsOfOrder(SESSION, ORDER_ID, 'BUYER')).toMatchObject({
      kind: 'MALFORMED',
    });
    pages = { first: { items: [oneUnit(1)], nextCursor: 'first' } };
    const bounded = await fetchReturnsOfOrder(SESSION, ORDER_ID, 'BUYER', 3);
    expect(bounded).toMatchObject({ kind: 'OK', data: { complete: false } });
    expect(urls).toHaveLength(5);
    expect(
      returnableLines(COMPLETED_ORDER, bounded.kind === 'OK' ? bounded.data : null).every(
        (line) => line.available === null,
      ),
    ).toBe(true);
  });

  it('the verified shipment on a later page is found, the forged one on the first is not taken for it', async () => {
    const forged = {
      ...INSPECTED_SHIPMENT,
      id: 'RSP_01JFORGEDAAAAAAAAAAAAAAAA',
      organizationId: STRANGER,
    };
    pages = {
      first: { items: [forged], nextCursor: forged.id, hasMore: true },
      [forged.id]: { items: [INSPECTED_SHIPMENT], nextCursor: null, hasMore: false },
    };
    const listed = await fetchReturnShipments(SESSION, RETURN_ID);
    expect(urls.map((url) => url.searchParams.get('returnRequestId'))).toEqual([
      RETURN_ID,
      RETURN_ID,
    ]);
    expect(assessShipments(AUTHORIZED, listed)).toEqual({
      kind: 'KNOWN',
      verified: [INSPECTED_SHIPMENT],
      unverified: 1,
    });
  });
});
