import { setTimeout as delay } from 'node:timers/promises';
import { quotationSubmittedPayloadSchema, rfqIssuedPayloadSchema } from '@rasta/contracts';
import { expectNotDisclosed } from '@rasta/testing';
import request from 'supertest';
import {
  aggregationViewSchema,
  authenticatedDemandReceiptSchema,
  type AggregationView,
  type AuthenticatedDemandReceipt,
} from '../src/demand/dto';
import { demandIdsDigest } from '../src/events/events';
import { authenticatedQuotationReceiptSchema, quotationListSchema } from '../src/quotation/dto';
import { rfqViewSchema, type RfqView } from '../src/rfq/dto';
import { OpeningMemberships } from '../src/rfq/opening-memberships.client';
import { RfqEvidenceClient } from '../src/rfq/rfq-evidence.client';
import { actor, buyer, client, key } from './api-helpers';
import { newProductId } from './helpers';
import { AFTER_READY, HOUR, startRfqApi, T0, type RfqHarness } from './rfq-helpers';

const MIN_QUANTITY = 5;
const WINDOW_HOURS = 10;
const CLOSE = new Date(T0.getTime() + WINDOW_HOURS * HOUR);
const ISSUER = 'USR-ISSUER';
const CONFIRMER = 'USR-CONFIRMER';
const SUBMISSION_WINDOW_MS = 8_000;

describe('demand window through RFQ issuance (ADR-070 §§ 2–3)', () => {
  let h: RfqHarness;

  beforeAll(async () => {
    h = await startRfqApi({
      AUDIT_SERVICE_URL: 'http://audit.test',
      PROCUREMENT_RFQ_OPEN_FOUR_EYES: 'true',
      PROCUREMENT_AGGREGATION_MIN_QUANTITY: String(MIN_QUANTITY),
      PROCUREMENT_AGGREGATION_WINDOW_HOURS: String(WINDOW_HOURS),
      PROCUREMENT_AGGREGATION_SHORTFALL_POLICY: 'CLOSE',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    h?.clock.set(null);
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

  async function issueGroupedRfq(): Promise<{
    issued: RfqView;
    first: ReturnType<typeof client>;
    supplier: string;
    rival: string;
  }> {
    const { api, clock } = h;
    clock.set(null);
    const issueAt = new Date((await clock.now(api.prisma.client)).getTime() - HOUR);
    const timeToReady = AFTER_READY.getTime() - T0.getTime();
    const { organizationId, aggregation } = await h.readyAggregation(
      h.org(),
      new Date(issueAt.getTime() - timeToReady),
    );
    expect(aggregationViewSchema.parse(aggregation)).toMatchObject({
      organizationId,
      status: 'READY',
      demandCount: 2,
      totalQuantity: MIN_QUANTITY,
    });

    // Issue in the past, then use the database clock for both the receipts and the close.
    clock.set(null);
    const deadline = new Date(
      (await clock.now(api.prisma.client)).getTime() + SUBMISSION_WINDOW_MS,
    );
    clock.set(issueAt);
    const body = h.issueBody(aggregation, { quotationClosingAt: deadline.toISOString() });
    const supplier = body.invitedSupplierOrganizationIds[0]!;
    const rival = body.invitedSupplierOrganizationIds[1]!;
    const first = h.admin(organizationId, ISSUER);
    const issued = rfqViewSchema.parse(
      (await first.issueRfq(aggregation.id, body).expect(201)).body,
    );
    expect(issued).toMatchObject({
      organizationId,
      aggregationId: aggregation.id,
      productId: aggregation.productId,
      status: 'PUBLISHED',
      quotationClosingAt: deadline.toISOString(),
      totalQuantity: MIN_QUANTITY,
      invitedSupplierOrganizationIds: [supplier, rival].sort(),
    });
    clock.set(null);
    return { issued, first, supplier, rival };
  }

  it('opens the reinstated supplier’s sealed bid once, after a distinct confirmer regains authority', async () => {
    const { api, clock } = h;
    const { issued, first, supplier, rival } = await issueGroupedRfq();
    const { id, organizationId } = issued;
    const deadline = Date.parse(issued.quotationClosingAt);
    const person = { rastaUserId: 'USR-QUOTER' };
    const token = actor(supplier, ['SUPPLIER'], person);
    const revoked = actor(supplier, ['PROCUREMENT_USER'], person);
    const invitee = client(api, token);
    const invitation = await invitee.rfq(id).expect(200);
    expect(invitation.body).not.toHaveProperty('invitedSupplierOrganizationIds');
    expectNotDisclosed(invitation.body, [rival]);
    const content = {
      unitPriceMinor: '9007199254740993',
      answers: [
        { criterionCode: 'PRICE', answer: 'قیمت محرمانه قطعه' },
        { criterionCode: 'ISO', answer: 'گواهی محرمانه' },
      ],
      note: 'یادداشت محرمانه',
    };
    const confidential = [
      content.unitPriceMinor,
      ...content.answers.map((a) => a.answer),
      content.note,
    ];
    const put = (bearer: string, k = key(), expectedRevision?: number): request.Test =>
      request(api.app.getHttpServer())
        .put('/v1/rfqs/' + id + '/quotations/mine')
        .set('authorization', 'Bearer ' + bearer)
        .set('idempotency-key', k)
        .send({ content, expectedRevision });

    // Neither a missing role nor a suspension after invitation can consume the submission key.
    const k = key();
    const forbidden = await put(revoked, k).expect(403);
    h.supplier.set(supplier, 'SUSPENDED');
    const denied = await put(token, k).expect(422);
    expect(denied.body.details[0].code).toBe('SUPPLIER_NOT_ELIGIBLE');
    expect(await h.events(organizationId, 'QUOTATION_SUBMITTED')).toEqual([]);
    await first.quotations(id).expect(200, { rfqId: id, opened: false, count: 0, items: [] });

    h.supplier.set(supplier, 'ELIGIBLE');
    const accepted = await put(token, k).expect(200);
    const receipt = authenticatedQuotationReceiptSchema.parse(accepted.body);
    expect(receipt).toMatchObject({ rfqId: id, revision: 1, status: 'SUBMITTED' });
    expect(Date.parse(receipt.receivedAt)).toBeLessThan(deadline);
    await put(token, k).expect(200, accepted.body);
    const revokedReplay = await put(revoked, k).expect(403);
    const duplicate = await put(token).expect(409);
    const events = await h.events(organizationId, 'QUOTATION_SUBMITTED');
    expect(events).toHaveLength(1);
    const bid = quotationSubmittedPayloadSchema.parse(events[0]);
    expect(bid).toMatchObject({
      organizationId,
      rfqId: id,
      supplierOrganizationId: supplier,
      submittedBy: person.rastaUserId,
      quotationId: receipt.quotationId,
      revision: 1,
      receivedAt: receipt.receivedAt,
      receipt: receipt.receipt,
      contentCommitment: receipt.contentCommitment,
    });

    const sealed = { rfqId: id, opened: false, count: 1, items: [{ receivedAt: bid.receivedAt }] };
    await first.quotations(id).expect('Cache-Control', 'private, no-store').expect(200, sealed);
    const fetchChain = jest
      .spyOn(api.get(RfqEvidenceClient), 'fetchChain')
      .mockRejectedValue(new Error('Unexpected receipt lookup before close'));
    const early = await first.openQuotations(id, { expectedVersion: issued.version }).expect(409);
    expect(early.body).toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
    expect(fetchChain).not.toHaveBeenCalled();

    // PostgreSQL enforces the deadline even while the RFQ is still PUBLISHED.
    for (;;) {
      const remaining = deadline - (await clock.now(api.prisma.client)).getTime();
      if (remaining <= 0) break;
      await delay(remaining);
    }
    const late = await put(actor(rival, ['SUPPLIER'])).expect(422);
    expect(late.body.details[0].code).toBe('QUOTATION_WINDOW_CLOSED');
    const closed = rfqViewSchema.parse((await first.closeRfq(id).expect(200)).body);
    expect(closed).toMatchObject({ status: 'CLOSED', version: issued.version + 1 });
    const revision = await put(token, key(), receipt.revision).expect(422);
    expect(revision.body.details[0].code).toBe('QUOTATION_WINDOW_CLOSED');
    expect(await h.events(organizationId, 'QUOTATION_SUBMITTED')).toEqual(events);
    expect(await h.events(organizationId, 'QUOTATION_REVISED')).toEqual([]);

    // Supply only the actual outbox link to the audit client. Opening verifies it against the seal.
    fetchChain.mockResolvedValue({
      rfqId: id,
      genesis: bid.previousReceipt,
      head: bid.receipt,
      links: [
        {
          seq: 1,
          quotationId: bid.quotationId,
          revision: bid.revision,
          receivedAt: bid.receivedAt,
          contentCommitment: bid.contentCommitment,
          ciphertextSha256: bid.ciphertextSha256,
          previousReceipt: bid.previousReceipt,
          receipt: bid.receipt,
        },
      ],
    });
    const confirmer = h.admin(organizationId, CONFIRMER);
    await confirmer.quotations(id).expect(200, sealed);
    const proposal = await first
      .openQuotations(id, { expectedVersion: closed.version })
      .expect(202);
    expect(fetchChain).toHaveBeenCalledWith(organizationId, id);
    const confirmation = { expectedVersion: closed.version, proposal: proposal.body };
    const self = await first.openQuotations(id, confirmation).expect(403);
    await first.quotations(id).expect(200, sealed);
    expect(await h.events(organizationId, 'QUOTATIONS_OPENED')).toEqual([]);

    // Keep the bearer, signed proposal and key fixed. Only the confirmer's live role changes.
    const identity = api.get(OpeningMemberships);
    const read = identity.read.bind(identity);
    let revokedConfirmer = true;
    jest.spyOn(identity, 'read').mockImplementation(async (userId) => {
      const snapshot = await read(userId);
      if (userId !== CONFIRMER || !revokedConfirmer) return snapshot;
      return { ...snapshot, memberships: [{ organizationId, roles: ['PROCUREMENT_USER'] }] };
    });
    const confirmationKey = key();
    const confirm = (): request.Test => confirmer.openQuotations(id, confirmation, confirmationKey);
    fetchChain.mockClear();
    const deniedOpening = await confirm().expect(403);
    expect(deniedOpening.body.code).toBe('FORBIDDEN');
    expect(fetchChain).not.toHaveBeenCalled();
    await first.rfq(id).expect(200, closed);
    await first.quotations(id).expect('Cache-Control', 'private, no-store').expect(200, sealed);
    expect(await h.events(organizationId, 'QUOTATIONS_OPENED')).toEqual([]);
    const decisions = await h.events(organizationId, 'RFQ_OPENING');
    expect(decisions.filter((event) => event.actorId === CONFIRMER)).toEqual([
      {
        rfqId: id,
        organizationId,
        rfqVersion: closed.version,
        actorId: CONFIRMER,
        outcome: 'DENIED',
        refusalCode: 'FORBIDDEN',
      },
    ]);

    revokedConfirmer = false;
    const result = { rfqId: id, status: 'EVALUATING', version: closed.version + 1 };
    await confirm().expect(200, result);
    const evaluating = { ...closed, status: result.status, version: result.version };
    await first.rfq(id).expect(200, evaluating);
    const opened = await first
      .quotations(id)
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(quotationListSchema.parse(opened.body)).toEqual({
      rfqId: id,
      opened: true,
      count: 1,
      items: [
        {
          quotationId: bid.quotationId,
          supplierOrganizationId: supplier,
          receivedAt: bid.receivedAt,
          status: 'SUBMITTED',
          content,
        },
      ],
    });
    const opening = await h.events(organizationId, 'QUOTATIONS_OPENED');
    expect(opening).toEqual([
      {
        rfqId: id,
        organizationId,
        rfqVersion: closed.version + 1,
        quotationCount: 1,
        proposedBy: ISSUER,
        actorId: CONFIRMER,
        outcome: 'OPENED',
      },
    ]);

    // Revocation also blocks the cached confirmation and the now-readable bid.
    revokedConfirmer = true;
    const deniedReplay = await confirm().expect(403);
    expect(deniedReplay.body.code).toBe('FORBIDDEN');
    const deniedReview = await confirmer.quotations(id).expect(403);
    expect(deniedReview.body.code).toBe('FORBIDDEN');
    revokedConfirmer = false;
    await confirm().expect(200, result);
    const stale = await confirmer.openQuotations(id, confirmation).expect(409);
    expect(stale.body.code).toBe('OPTIMISTIC_LOCK_FAILED');
    await first.rfq(id).expect(200, evaluating);
    await confirmer
      .quotations(id)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, opened.body);
    expect(await h.events(organizationId, 'QUOTATIONS_OPENED')).toEqual(opening);
    const openingRefusals = [early, self, deniedOpening, deniedReplay, deniedReview, stale];
    expectNotDisclosed(
      [proposal.body, ...openingRefusals.map((response) => response.body)],
      [supplier, rival, bid.quotationId, ...confidential],
    );
    const reader = await client(api, buyer(organizationId)).quotations(id).expect(403);
    const other = await h.admin(h.org()).quotations(id).expect(404);
    const invited = await invitee.quotations(id).expect(404);
    const refusals = [
      forbidden,
      denied,
      revokedReplay,
      duplicate,
      late,
      revision,
      ...openingRefusals,
      reader,
      other,
      invited,
    ];
    expectNotDisclosed(
      refusals.map((response) => response.body),
      [receipt.receiptTag, receipt.receipt, receipt.contentCommitment, ...confidential],
    );
    expectNotDisclosed([accepted.body, events, opening], confidential);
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
