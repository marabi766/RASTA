/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { WebSession } from '@/server/session';
import { AUTHORIZED, CANCELLED, REJECTED, REQUESTED, commandProof } from '@/test/return-fixtures';
import { receiptProof, requestProof } from '@/test/return-receipt';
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

const actor = 'test-buyer';
const requestBody = {
  reason: base.reason,
  lines: base.lines.map(({ orderLineId, quantity }) => ({ orderLineId, quantity })),
};
const snapshots = {
  REQUEST: REQUESTED,
  AUTHORIZE: AUTHORIZED,
  REJECT: REJECTED,
  CANCEL: { ...CANCELLED, version: 2, authorizedAt: null, cancelledFrom: 'REQUESTED' },
};
function receipt(op: Operation) {
  return {
    ...snapshots[op],
    ...base,
    status: statuses[op],
    returnProof:
      op === 'REQUEST'
        ? requestProof(key, actor, base.lines[0]!.quantity)
        : commandProof(key, actor, op, statuses[op]),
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
  const role = org === base.buyerOrganizationId ? 'PROCUREMENT_USER' : 'SUPPLIER';
  const token = actingAccessToken(org, [role], { sub: actor });
  const session = {
    subject: actor,
    csrfToken: 'test-login',
    organizationId: org,
    accessToken: refreshed ? token.replace(/signature$/, 'refreshed') : token,
  } as WebSession;
  const view = receipt(op);
  const proof = receiptProof(session, key, op, view);
  const send = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(async () =>
    status === 204
      ? new Response(null, { status })
      : Response.json({ ...view, receiptProof: proof, ...change }, { status }),
  );
  const run = async () => {
    const { issueReturnRequest, issueReturnCommand } = await import('@/server/returns');
    return op === 'REQUEST'
      ? issueReturnRequest(session, base.orderId, requestBody, submission, send)
      : issueReturnCommand(session, base.id, op, submission, send);
  };
  return { run, send, session, proof };
}
const unknownOutcome = { kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) };
// Shared gateway vectors deliberately use an organization-only token. Exercise them
// at the wire boundary, then test actor and role checks with a complete session below.
it.each(operations)(
  'delivers both %s proofs to the response schema for the original and refreshed token',
  async (op) => {
    const { RETURN_COMMAND_REQUESTS } = await import('@/server/returns');
    const { writeThroughGateway } = await import('@/server/write');
    const { session } = submit(op);
    const token = actingAccessToken(session.organizationId);
    const view = receipt(op);
    const request =
      op === 'REQUEST'
        ? { path: `/v1/orders/${base.orderId}/returns`, body: requestBody }
        : {
            path: `/v1/returns/${base.id}/${RETURN_COMMAND_REQUESTS[op].path}`,
            body: RETURN_COMMAND_REQUESTS[op].body,
          };
    for (const [accessToken, proof] of [
      [token, proofs[op]],
      [token.replace(/signature$/, 'refreshed'), refreshedProofs[op]],
    ] as const) {
      const result = await writeThroughGateway(
        { ...session, accessToken },
        {
          ...request,
          submissionId: key,
          schema: z.object({
            returnProof: z.literal(view.returnProof),
            receiptProof: z.literal(proof),
          }),
          mapping: { paths: {} },
          fetchImpl: async () =>
            Response.json(
              { ...view, receiptProof: proof },
              { status: op === 'REQUEST' ? 201 : 200 },
            ),
        },
      );
      expect(result).toMatchObject({
        kind: 'CREATED',
        data: { returnProof: view.returnProof, receiptProof: proof },
      });
    }
  },
);

it.each(operations)(
  'requires the current gateway proof alongside the parts proof for %s',
  async (op) => {
    const original = submit(op);
    const expected = {
      kind: 'CREATED',
      data: { id: base.id, status: statuses[op] },
      correlationId: expect.any(String),
    };
    await expect(original.run()).resolves.toEqual(expected);
    const retry = (change: Record<string, unknown>) =>
      submit(op, change, key, undefined, true).run();
    await expect(retry({})).resolves.toEqual(expected);
    await expect(retry({ receiptProof: original.proof })).resolves.toEqual(unknownOutcome);
    await expect(retry({ receiptProof: undefined })).resolves.toEqual(unknownOutcome);
    await expect(retry({ receiptProof: receipt(op).returnProof })).resolves.toEqual(unknownOutcome);
    await expect(retry({ returnProof: undefined })).resolves.toEqual(unknownOutcome);
    await expect(retry({ returnProof: 'a'.repeat(64) })).resolves.toEqual(unknownOutcome);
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
