/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { base, key, proofs } from '../../../packages/contracts/testing/return-receipt.json';

type Operation = keyof typeof proofs;
const statuses = {
  REQUEST: 'REQUESTED',
  CANCEL: 'CANCELLED',
  AUTHORIZE: 'AUTHORIZED',
  REJECT: 'REJECTED',
};
const operations = Object.keys(proofs) as Operation[];
const profile = (modules: string[]): string => JSON.stringify({ provinceId: 'آزمایش', modules });
beforeAll(() => {
  Object.assign(process.env, {
    RASTA_PROVINCE_PROFILE: profile(['parts']),
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
  });
});

function receipt(op: Operation) {
  return {
    ...base,
    status: statuses[op],
    cancelledFrom: op === 'CANCEL' ? 'REQUESTED' : null,
    receiptProof: proofs[op],
  };
}
function submit(
  op: Operation,
  change: Record<string, unknown> = {},
  submission = key,
  status = op === 'REQUEST' ? 201 : 200,
) {
  const org =
    op === 'REQUEST' || op === 'CANCEL' ? base.buyerOrganizationId : base.supplierOrganizationId;
  const session = {
    subject: 'test-buyer',
    csrfToken: 'test-login',
    organizationId: org,
    accessToken: actingAccessToken(org),
  } as WebSession;
  const send = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(async () =>
    status === 204
      ? new Response(null, { status })
      : Response.json({ ...receipt(op), ...change }, { status }),
  );
  const run = async () => {
    const { issueReturnRequest, issueReturnCommand } = await import('@/server/returns');
    const body = {
      reason: base.reason,
      lines: base.lines.map(({ orderLineId, quantity }) => ({ orderLineId, quantity })),
    };
    return op === 'REQUEST'
      ? issueReturnRequest(session, base.orderId, body, submission, send)
      : issueReturnCommand(session, base.id, op, submission, send);
  };
  return { run, send };
}
const unknownOutcome = { kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) };
it.each(operations)(
  'accepts only the marketplace receipt for %s and its exact retry',
  async (op) => {
    const { run, send } = submit(op);
    const expected = {
      kind: 'CREATED',
      data: { id: base.id, status: statuses[op] },
      correlationId: expect.any(String),
    };
    await expect(run()).resolves.toEqual(expected);
    await expect(run()).resolves.toEqual(expected);
    expect(send).toHaveBeenCalledTimes(2);
    for (const change of [
      { receiptProof: undefined },
      { receiptProof: 'malformed' },
      { receiptProof: op === 'REJECT' ? proofs.AUTHORIZE : proofs.REJECT },
      { id: base.id.slice(0, -1) + 'C' },
      { orderId: base.orderId.slice(0, -1) + 'D' },
      { status: op === 'REJECT' ? 'AUTHORIZED' : 'REJECTED' },
      { buyerOrganizationId: 'ORG-DEH-0003' },
      { supplierOrganizationId: 'ORG-DEH-0003' },
      { cancelledFrom: 'AUTHORIZED' },
      { lines: base.lines.map((line) => ({ ...line, quantity: 4 })) },
      { reason: 'علت متفاوت برای مرجوعی' },
    ])
      await expect(submit(op, change).run()).resolves.toEqual(unknownOutcome);
    await expect(submit(op, {}, key + 'B').run()).resolves.toEqual(unknownOutcome);
    for (const status of [204, op === 'REQUEST' ? 200 : 201])
      await expect(submit(op, {}, key, status).run()).resolves.toEqual(unknownOutcome);
  },
);
it.each(['REQUEST', 'CANCEL'] as const)(
  'never confirms %s with a foreign rejected return',
  async (op) => {
    await expect(
      submit(op, { ...receipt('REJECT'), id: base.id.slice(0, -1) + 'E' }).run(),
    ).resolves.toEqual(unknownOutcome);
  },
);
it('keeps returns closed with only procurement and RFQ enabled', async () => {
  jest.resetModules();
  process.env.RASTA_PROVINCE_PROFILE = profile(['procurement', 'rfq']);
  for (const op of operations) {
    const { run, send } = submit(op);
    await expect(run()).resolves.toMatchObject({ kind: 'FORBIDDEN' });
    expect(send).not.toHaveBeenCalled();
  }
});
