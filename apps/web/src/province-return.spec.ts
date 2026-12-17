/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import {
  base,
  key,
  proofs,
  refreshedProofs,
} from '../../../packages/contracts/testing/return-receipt.json';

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
  refreshed = false,
) {
  const org =
    op === 'REQUEST' || op === 'CANCEL' ? base.buyerOrganizationId : base.supplierOrganizationId;
  const token = actingAccessToken(org);
  const session = {
    subject: 'test-buyer',
    csrfToken: 'test-login',
    organizationId: org,
    accessToken: refreshed ? token.replace(/signature$/, 'refreshed') : token,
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
  return { run, send, session };
}
const unknownOutcome = { kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) };
it.each(['CANCEL', 'AUTHORIZE', 'REJECT'] as const)(
  'delivers both %s proofs to the response schema without stripping the parts field',
  async (op) => {
    const { RETURN_COMMAND_REQUESTS } = await import('@/server/returns');
    const { writeThroughGateway } = await import('@/server/write');
    const { path, body } = RETURN_COMMAND_REQUESTS[op];
    const returnProof = 'b'.repeat(64);
    const { session, send } = submit(op, { returnProof });
    const result = await writeThroughGateway(session, {
      path: `/v1/returns/${base.id}/${path}`,
      body,
      submissionId: key,
      schema: z.object({
        returnProof: z.literal(returnProof),
        receiptProof: z.literal(proofs[op]),
      }),
      mapping: { paths: {} },
      fetchImpl: send,
    });
    expect(result).toMatchObject({
      kind: 'CREATED',
      data: { returnProof, receiptProof: proofs[op] },
    });
  },
);

it.each(operations)(
  'requires the current gateway proof alongside the parts proof for %s',
  async (op) => {
    const returnProof = 'a'.repeat(64);
    const expected = {
      kind: 'CREATED',
      data: { id: base.id, status: statuses[op] },
      correlationId: expect.any(String),
    };
    await expect(submit(op, { returnProof }).run()).resolves.toEqual(expected);
    const retry = (receiptProof: string | undefined) =>
      submit(op, { returnProof, receiptProof }, key, undefined, true).run();
    await expect(retry(refreshedProofs[op])).resolves.toEqual(expected);
    await expect(retry(proofs[op])).resolves.toEqual(unknownOutcome);
    await expect(retry(undefined)).resolves.toEqual(unknownOutcome);
    await expect(retry(returnProof)).resolves.toEqual(unknownOutcome);
  },
);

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
