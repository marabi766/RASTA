import { rfqIssuedPayloadSchema } from '@rasta/contracts';
import {
  aggregationViewSchema,
  authenticatedDemandReceiptSchema,
  type AggregationView,
  type AuthenticatedDemandReceipt,
} from '../src/demand/dto';
import { demandIdsDigest } from '../src/events/events';
import { rfqViewSchema } from '../src/rfq/dto';
import { buyer, client, key } from './api-helpers';
import { newProductId } from './helpers';
import { HOUR, startRfqApi, T0, type RfqHarness } from './rfq-helpers';

const MIN_QUANTITY = 5;
const WINDOW_HOURS = 10;
const CLOSE = new Date(T0.getTime() + WINDOW_HOURS * HOUR);
const ISSUER = 'USR-ISSUER';

describe('demand window through RFQ issuance (ADR-070 §§ 2–3)', () => {
  let h: RfqHarness;

  beforeAll(async () => {
    h = await startRfqApi({
      PROCUREMENT_AGGREGATION_MIN_QUANTITY: String(MIN_QUANTITY),
      PROCUREMENT_AGGREGATION_WINDOW_HOURS: String(WINDOW_HOURS),
      PROCUREMENT_AGGREGATION_SHORTFALL_POLICY: 'CLOSE',
    });
  });

  afterAll(async () => {
    await h?.close();
  });

  async function submit(
    organizationId: string,
    productId: string,
    quantity: number,
  ): Promise<AuthenticatedDemandReceipt> {
    const response = await client(h.api, buyer(organizationId))
      .submit({ productId, quantity })
      .expect(201);
    const receipt = authenticatedDemandReceiptSchema.parse(response.body);
    expect(receipt).toMatchObject({ organizationId, productId, quantity, status: 'SUBMITTED' });
    return receipt;
  }

  async function read(demand: AuthenticatedDemandReceipt): Promise<AggregationView> {
    const response = await client(h.api, buyer(demand.organizationId))
      .aggregation(demand.aggregationId)
      .expect(200);
    const window = aggregationViewSchema.parse(response.body);
    expect(window).toMatchObject({
      id: demand.aggregationId,
      organizationId: demand.organizationId,
      productId: demand.productId,
    });
    return window;
  }

  async function refuseIssue(window: AggregationView): Promise<void> {
    const refusal = await h
      .admin(window.organizationId)
      .issueRfq(window.id, h.issueBody(window))
      .expect(422);
    expect(refusal.body.details[0].code).toBe('AGGREGATION_NOT_READY');
  }

  function rows(
    organizationId: string,
  ): Promise<{ id: string; aggregationId: string; total: number }[]> {
    return h.api.prisma.client.$queryRaw`
      SELECT id, aggregation_id AS "aggregationId", total_quantity AS total
      FROM rfq WHERE organization_id = ${organizationId}`;
  }

  it('freezes only timely local demands and recovers the committed RFQ after losing the reply', async () => {
    const organizationId = h.org();
    const other = h.org();
    const productId = newProductId();
    h.clock.set(T0);
    const first = await submit(organizationId, productId, 2);
    const foreign = await submit(other, productId, 9);
    expect(foreign.aggregationId).not.toBe(first.aggregationId);
    expect(await read(first)).toMatchObject({
      status: 'OPEN',
      closesAt: CLOSE.toISOString(),
      setting: { minQuantity: MIN_QUANTITY },
      demandCount: 1,
      totalQuantity: 2,
    });

    h.clock.set(new Date(CLOSE.getTime() - 1));
    const last = await submit(organizationId, productId, 3);
    expect(last.aggregationId).toBe(first.aggregationId);
    const eligible = { demandCount: 2, totalQuantity: MIN_QUANTITY };
    const open = await read(first);
    expect(open).toMatchObject({ ...eligible, status: 'OPEN', rfqId: null });
    await refuseIssue(open);

    h.clock.set(CLOSE);
    const late = await submit(organizationId, productId, 7);
    expect(late.aggregationId).not.toBe(first.aggregationId);
    const next = await read(late);
    expect(next).toMatchObject({ status: 'OPEN', demandCount: 1, totalQuantity: 7 });
    await refuseIssue(next);
    const ready = await read(first);
    expect(ready).toMatchObject({
      ...eligible,
      status: 'READY',
      closedAt: CLOSE.toISOString(),
      rfqId: null,
    });
    expect(await h.events(organizationId, 'DEMAND_AGGREGATED')).toMatchObject([
      {
        ...eligible,
        aggregationId: ready.id,
        demandIdsSha256: demandIdsDigest([first.id, last.id]),
      },
    ]);

    const admin = h.admin(organizationId, ISSUER);
    const body = h.issueBody(ready);
    const k = key();
    const requester = client(h.api, buyer(organizationId));
    await requester.issueRfq(ready.id, body).expect(403);
    await h.admin(other).issueRfq(ready.id, body).expect(404);
    expect(await rows(organizationId)).toEqual([]);
    expect(await h.events(organizationId, 'RFQ_ISSUED')).toEqual([]);

    // Drop the reply at the client parser. The first request must commit before retrying,
    // and no id or other field from its body is available to the caller.
    const lost = new Error('RFQ response lost');
    const issue = () => admin.issueRfq(ready.id, body, k);
    await expect(
      issue()
        .buffer(true)
        .parse((stream, done) => {
          stream.on('data', () => undefined);
          stream.once('end', () => {
            done(stream.statusCode === 201 ? lost : new Error('Unexpected issue status'), null);
          });
        }),
    ).rejects.toBe(lost);
    const committed = await read(first);
    expect(committed).toMatchObject({
      ...eligible,
      status: 'RFQ_ISSUED',
      rfqId: expect.stringMatching(/^RFQ_/),
      version: ready.version + 1,
    });
    const persisted = [{ id: committed.rfqId, aggregationId: ready.id, total: MIN_QUANTITY }];
    expect(await rows(organizationId)).toEqual(persisted);
    const events = await h.events(organizationId, 'RFQ_ISSUED');
    expect(events).toHaveLength(1);
    expect(rfqIssuedPayloadSchema.parse(events[0])).toMatchObject({
      organizationId,
      aggregationId: ready.id,
      productId,
      totalQuantity: MIN_QUANTITY,
      rfqId: committed.rfqId,
      issuedBy: ISSUER,
    });

    await requester.issueRfq(ready.id, body, k).expect(403);
    await h.admin(other).issueRfq(ready.id, body, k).expect(404);
    const retry = rfqViewSchema.parse((await issue().expect(201)).body);
    expect(retry).toMatchObject({
      id: committed.rfqId,
      organizationId,
      aggregationId: ready.id,
      productId,
      totalQuantity: MIN_QUANTITY,
      status: 'PUBLISHED',
      invitedSupplierOrganizationIds: [...body.invitedSupplierOrganizationIds].sort(),
    });
    await admin.rfq(retry.id).expect(200, retry);
    expect(await read(first)).toEqual(committed);
    expect(await read(late)).toEqual(next);
    expect(await rows(organizationId)).toEqual(persisted);
    expect(await h.events(organizationId, 'RFQ_ISSUED')).toEqual(events);
    expect(await rows(other)).toEqual([]);
  });

  it('lapses a window one unit short even when foreign or late demand would fill the gap', async () => {
    const organizationId = h.org();
    const productId = newProductId();
    h.clock.set(T0);
    const first = await submit(organizationId, productId, MIN_QUANTITY - 1);
    const foreign = await submit(h.org(), productId, 1);
    expect(foreign.aggregationId).not.toBe(first.aggregationId);
    await refuseIssue(await read(first));

    h.clock.set(CLOSE);
    const late = await submit(organizationId, productId, 1);
    expect(late.aggregationId).not.toBe(first.aggregationId);
    const lapsed = await read(first);
    expect(lapsed).toMatchObject({
      status: 'LAPSED',
      totalQuantity: MIN_QUANTITY - 1,
      demandCount: 1,
      rfqId: null,
    });
    await refuseIssue(lapsed);
    for (const demand of [late, foreign]) {
      const separate = await read(demand);
      expect(separate).toMatchObject({
        status: 'OPEN',
        demandCount: 1,
        totalQuantity: 1,
        rfqId: null,
      });
      await refuseIssue(separate);
    }
    expect(await h.events(organizationId, 'AGGREGATION_LAPSED')).toMatchObject([
      { aggregationId: lapsed.id, demandCount: 1, demandIdsSha256: demandIdsDigest([first.id]) },
    ]);
    for (const id of [organizationId, foreign.organizationId]) {
      expect(await h.events(id, 'DEMAND_AGGREGATED')).toEqual([]);
      expect(await h.events(id, 'RFQ_ISSUED')).toEqual([]);
      expect(await rows(id)).toEqual([]);
    }
  });
});
