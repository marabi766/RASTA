import { RastaError } from '@rasta/nest-common';
import request from 'supertest';
import { ulid } from 'ulid';
import { OpeningMemberships } from '../src/rfq/opening-memberships.client';
import { RfqEvidenceClient } from '../src/rfq/rfq-evidence.client';
import { actor, client, key } from './api-helpers';
import { activatePolicy } from './buyer-policy';
import { competitiveRfq, startCompetitiveRfqApi } from './competitive-rfq';
import { cleanup } from './helpers';

type Recorder = (method: string, path: string, response: request.Response) => request.Response;

/** Exercise the published RFQ review surface against an independent buyer and two
 * real sealed bids. Substitute only the external providers, never a controller,
 * repository, response or error filter. */
export async function exerciseCompetitiveRoutes(record: Recorder): Promise<void> {
  const h = await startCompetitiveRfqApi();
  const suppliers: string[] = [];
  const { api, supplier } = h;
  const identity = api.get(OpeningMemberships);
  const read = identity.read.bind(identity);
  const memberships = jest.spyOn(identity, 'read');
  const absent = 'RFQ_' + ulid();
  function observe(r: request.Response): void {
    const { method, url } = r.request;
    const pathname = new URL(url, 'http://apitest.invalid').pathname;
    expect(pathname).toMatch(/^\/v1\/rfqs\/[^/]+\//);
    record(method.toUpperCase(), pathname.replace(/^(\/v1\/rfqs\/)[^/]+/, '$1{id}'), r);
  }
  async function check(call: request.Test, status: number) {
    const result = await call.expect(status);
    observe(result);
    return result;
  }

  // Input, identity, visibility and verification are distinct refusals. Use a real
  // RFQ the caller owns to reach the role and provider checks.
  async function boundaries(org: string, id: string, path: string, body?: object) {
    const as = h.admin(org, 'U3');
    const unlinked = client(api, actor(org, ['ORGANIZATION_ADMIN'], { rastaUserId: null }));
    const url = (target: string) => '/v1/rfqs/' + target + '/' + path;
    const call = (asUser: typeof as, target = id) =>
      body ? asUser.post(url(target), body) : asUser.get(url(target));
    const http = request(api.app.getHttpServer());
    await check(call(as, 'invalid'), 400);
    await check(
      body ? http.post(url(id)).set('Idempotency-Key', key()).send(body) : http.get(url(id)),
      401,
    );
    await check(call(unlinked), 403);
    await check(call(as, absent), 404);
    memberships.mockRejectedValueOnce(RastaError.upstreamTimeout('identity-service', 1000));
    const unavailable = await check(call(as), 503);
    expect(unavailable.body.code).toBe('UPSTREAM_UNAVAILABLE');
  }
  function incomplete(id: string, genesis: string) {
    // Locally the two quotations and revision are present. This otherwise well
    // formed empty audit snapshot cannot prove them.
    jest.mocked(api.get(RfqEvidenceClient).fetchChain).mockResolvedValueOnce({
      rfqId: id,
      genesis,
      head: genesis,
      links: [],
    });
  }
  try {
    const result = await competitiveRfq(h, suppliers, {
      response: observe,
      async sealed({ organizationId: org, id, version, bid }) {
        const buyer = h.admin(org, 'U3');
        const open = { expectedVersion: version };
        const qualify = { kind: 'QUALIFICATION', quotationId: bid.quotationId, qualified: true };
        await boundaries(org, id, 'open-quotations', open);
        await boundaries(org, id, 'quotations');
        await boundaries(org, id, 'evaluation');
        await boundaries(org, id, 'evaluations', qualify);
        await boundaries(org, id, 'evaluate', open);
        await check(buyer.openQuotations(id, { expectedVersion: version - 1 }), 409);
        jest
          .mocked(api.get(RfqEvidenceClient).fetchChain)
          .mockRejectedValueOnce(RastaError.upstreamTimeout('audit-service', 1000));
        const unavailable = await check(buyer.openQuotations(id, open), 503);
        expect(unavailable.body.code).toBe('UPSTREAM_UNAVAILABLE');
        incomplete(id, bid.previousReceipt);
        await check(buyer.openQuotations(id, open), 422);
        // The matrix and all scoring remain unavailable until confirmation.
        await check(buyer.evaluation(id), 409);
        await check(buyer.recordEvaluation(id, qualify), 409);
        await check(buyer.evaluate(id, open), 409);
      },
      async confirm({ organizationId: org, id }, send) {
        // The close snapshot changes while buyer membership is being read. Do
        // the actual confirmation here; the original review must refuse to mix
        // a sealed snapshot with the now-opened rows.
        let confirmed: request.Response | undefined;
        memberships.mockImplementationOnce(async (userId) => {
          const live = await read(userId);
          confirmed = await send();
          return live;
        });
        await check(h.admin(org, 'U1').quotations(id), 409);
        if (!confirmed) throw new Error('Confirmation did not run');
        return confirmed;
      },
      async scoring({ organizationId: org, id, version, bid }) {
        const evaluator = h.admin(org, 'U3');
        incomplete(id, bid.previousReceipt);
        await check(evaluator.quotations(id), 422);
        await check(evaluator.evaluate(id, { expectedVersion: version }), 422);
        const company = bid.supplierOrganizationId;
        try {
          for (const [state, status] of [
            ['SUSPENDED', 422],
            ['SLOW', 504],
          ] as const) {
            supplier.set(company, state);
            await check(
              evaluator.recordEvaluation(id, {
                kind: 'QUALIFICATION',
                quotationId: bid.quotationId,
                qualified: true,
              }),
              status,
            );
          }
        } finally {
          supplier.set(company, 'ELIGIBLE');
        }
      },
    });
    const { organizationId: org, id, selection, original } = result;
    const buyer = h.admin(org, 'USR_SELECTOR');
    const path = 'purchase-order/approval-preview';
    const { quotationId, expectedVersion } = selection;
    const choice = { quotationId, expectedVersion };
    const preview = (body: object = choice) => buyer.post('/v1/rfqs/' + id + '/' + path, body);
    await boundaries(org, id, path, choice);
    await check(preview({ ...choice, expectedVersion: expectedVersion - 1 }), 409);
    await check(preview(), 422);
    await activatePolicy(h, org);
    try {
      supplier.set(original.supplierOrganizationId, 'SLOW');
      await check(preview(), 504);
    } finally {
      supplier.set(original.supplierOrganizationId, 'ELIGIBLE');
    }
    const view = await check(preview(), 200);
    expect(view.headers['cache-control']).toContain('no-store');
  } finally {
    memberships.mockRestore();
    jest.mocked(api.get(RfqEvidenceClient).fetchChain).mockRestore?.();
    try {
      await cleanup(suppliers);
    } finally {
      await h.close();
    }
  }
}
