import { setTimeout as delay } from 'node:timers/promises';
import {
  quotationRevisedPayloadSchema,
  quotationSubmittedPayloadSchema,
  type QuotationSubmittedPayload,
} from '@rasta/contracts';
import { expectNotDisclosed } from '@rasta/testing';
import request from 'supertest';
import { aggregationViewSchema } from '../src/demand/dto';
import {
  demandAggregatedPayload,
  demandIdsDigest,
  demandSubmittedPayload,
} from '../src/events/events';
import { quotationListSchema } from '../src/quotation/dto';
import { rfqViewSchema } from '../src/rfq/dto';
import { RfqEvidenceClient } from '../src/rfq/rfq-evidence.client';
import { actor, client, key } from './api-helpers';
import { newOrganizationId } from './helpers';
import { HOUR, startRfqApi, type RfqHarness } from './rfq-helpers';

const MIN_QUANTITY = 5;
const SUBMISSION_WINDOW_MS = 8_000;
export const unitPriceMinor = '9007199254740993';
export const answer = 'پاسخ محرمانه';
const previousPrice = '9007199254741193';
const previousAnswer = 'پاسخ اولیه';
const rivalPrice = '9007199254740893';
const rivalAnswer = 'پاسخ رقیب';
export const confidential = [
  unitPriceMinor,
  answer,
  previousPrice,
  previousAnswer,
  rivalPrice,
  rivalAnswer,
];

export function startCompetitiveRfqApi(): Promise<RfqHarness> {
  return startRfqApi({
    AUDIT_SERVICE_URL: 'http://audit.test',
    PROCUREMENT_RFQ_OPEN_FOUR_EYES: 'true',
    PROCUREMENT_COI_RULES: 'SELECTOR_NOT_EVALUATOR',
    PROCUREMENT_AGGREGATION_MIN_QUANTITY: String(MIN_QUANTITY),
    PROCUREMENT_AGGREGATION_SHORTFALL_POLICY: 'CLOSE',
  });
}

interface Stage {
  organizationId: string;
  id: string;
  version: number;
  bid: QuotationSubmittedPayload;
}

interface ContractChecks {
  response(response: request.Response): void;
  sealed(stage: Stage): Promise<void>;
  confirm(stage: Stage, send: () => Promise<request.Response>): Promise<request.Response>;
  scoring(stage: Stage): Promise<void>;
}

export async function competitiveRfq(
  h: RfqHarness,
  suppliers: string[],
  checks?: ContractChecks,
): Promise<{
  organizationId: string;
  id: string;
  original: QuotationSubmittedPayload;
  rival: QuotationSubmittedPayload;
  evaluatorToken: string;
  rfqQuantity: number;
  selection: { quotationId: string; expectedRevision: number; expectedVersion: number };
}> {
  const { api, clock } = h;
  clock.set(null);
  const now = await clock.now(api.prisma.client);
  // Keep the buyer's guarded history in the disposable database. The approval FK
  // prevents the RFQ harness from deleting its quotation at teardown.
  const { organizationId, aggregation } = await h.readyAggregation(
    newOrganizationId(),
    new Date(now.getTime() - 13 * HOUR),
  );
  const grouped = {
    organizationId,
    productId: aggregation.productId,
    demandCount: 2,
    totalQuantity: MIN_QUANTITY,
  };
  expect(aggregationViewSchema.parse(aggregation)).toMatchObject({
    ...grouped,
    setting: { minQuantity: MIN_QUANTITY },
    status: 'READY',
    rfqId: null,
  });
  const demands = (await h.events(organizationId, 'DEMAND_SUBMITTED'))
    .map((payload) => demandSubmittedPayload.parse(payload))
    .filter((demand) => demand.aggregationId === aggregation.id);
  expect(demands).toMatchObject([
    { quantity: 2, aggregationOpened: true },
    { quantity: 3, aggregationOpened: false },
  ]);
  expect(
    (await h.events(organizationId, 'DEMAND_AGGREGATED')).map((payload) =>
      demandAggregatedPayload.parse(payload),
    ),
  ).toMatchObject([
    {
      ...grouped,
      aggregationId: aggregation.id,
      demandIdsSha256: demandIdsDigest(demands.map((demand) => demand.demandId)),
    },
  ]);

  clock.set(null);
  const deadline = new Date((await clock.now(api.prisma.client)).getTime() + SUBMISSION_WINDOW_MS);
  clock.set(new Date(now.getTime() - HOUR));
  const body = h.issueBody(aggregation, {
    quotationClosingAt: deadline.toISOString(),
    criteria: [
      { code: 'FIT', label: 'تناسب', scoringMethod: 'MANUAL_SCORE', weightBp: 10000, maxScore: 10 },
    ],
  });
  suppliers.push(...body.invitedSupplierOrganizationIds);
  const first = h.admin(organizationId, 'U1');
  const issued = rfqViewSchema.parse((await first.issueRfq(aggregation.id, body).expect(201)).body);
  expect(issued).toMatchObject({
    organizationId,
    aggregationId: aggregation.id,
    productId: aggregation.productId,
    status: 'PUBLISHED',
    totalQuantity: MIN_QUANTITY,
  });
  const { id } = issued;
  clock.set(null);
  expect(suppliers).toHaveLength(2);
  const submit = (token: string, price: string, text: string, expectedRevision?: number) =>
    request(api.app.getHttpServer())
      .put('/v1/rfqs/' + id + '/quotations/mine')
      .set('authorization', 'Bearer ' + token)
      .set('idempotency-key', key())
      .send({
        expectedRevision,
        content: { unitPriceMinor: price, answers: [{ criterionCode: 'FIT', answer: text }] },
      })
      .expect(200);
  const winner = actor(suppliers[1]!, ['SUPPLIER']);
  await submit(actor(suppliers[0]!, ['SUPPLIER']), rivalPrice, rivalAnswer);
  await submit(winner, previousPrice, previousAnswer);
  const submitted = (await h.events(organizationId, 'QUOTATION_SUBMITTED')).map((event) =>
    quotationSubmittedPayloadSchema.parse(event),
  );
  expect(submitted).toMatchObject(
    suppliers.map((supplierOrganizationId) => ({ supplierOrganizationId, revision: 1 })),
  );
  const rival = submitted[0]!;
  const original = submitted[1]!;

  // The buyer has the current version and both bids, but suppliers can still revise.
  const fetchChain = jest
    .spyOn(api.get(RfqEvidenceClient), 'fetchChain')
    .mockRejectedValue(new Error('Unexpected receipt lookup before close'));
  const early = await first.openQuotations(id, { expectedVersion: issued.version }).expect(409);
  expect(early.body).toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
  await submit(winner, unitPriceMinor, answer, original.revision);
  const revised = quotationRevisedPayloadSchema.parse(
    (await h.events(organizationId, 'QUOTATION_REVISED'))[0],
  );
  expect(revised).toMatchObject({
    quotationId: original.quotationId,
    supplierOrganizationId: original.supplierOrganizationId,
    revision: 2,
  });
  expect(Date.parse(revised.receivedAt)).toBeLessThan(deadline.getTime());
  expect(await h.events(organizationId, 'RFQ_OPENING')).toStrictEqual([
    {
      rfqId: id,
      organizationId,
      rfqVersion: issued.version,
      actorId: 'U1',
      outcome: 'DENIED',
      refusalCode: 'INVALID_STATE_TRANSITION',
    },
  ]);
  expect(await h.events(organizationId, 'QUOTATIONS_OPENED')).toStrictEqual([]);
  const published = await first
    .quotations(id)
    .expect('Cache-Control', 'private, no-store')
    .expect(200);
  expect(fetchChain).not.toHaveBeenCalled();
  fetchChain.mockResolvedValue({
    rfqId: id,
    genesis: rival.previousReceipt,
    head: revised.receipt,
    links: [...submitted, revised].map((bid, index) => ({
      seq: index + 1,
      quotationId: bid.quotationId,
      revision: bid.revision,
      receivedAt: bid.receivedAt,
      contentCommitment: bid.contentCommitment,
      ciphertextSha256: bid.ciphertextSha256,
      previousReceipt: bid.previousReceipt,
      receipt: bid.receipt,
    })),
  });

  // PostgreSQL independently enforces the closing time.
  while ((await clock.now(api.prisma.client)) < deadline) await delay(50);
  const closed = rfqViewSchema.parse((await first.closeRfq(id).expect(200)).body);
  const stage = { organizationId, id, version: closed.version, bid: rival };
  await checks?.sealed(stage);
  const proposal = await first.openQuotations(id, { expectedVersion: closed.version }).expect(202);
  checks?.response(proposal);
  const confirmation = { expectedVersion: closed.version, proposal: proposal.body };
  const self = await first.openQuotations(id, confirmation).expect(403);
  const sealed = await first
    .quotations(id)
    .expect('Cache-Control', 'private, no-store')
    .expect(200);
  expect(published.body).toStrictEqual(sealed.body);
  expect(sealed.body).toStrictEqual({
    rfqId: id,
    opened: false,
    count: 2,
    items: [{ receivedAt: expect.any(String) }, { receivedAt: expect.any(String) }],
  });
  expectNotDisclosed(
    [early.body, proposal.body, self.body, sealed.body],
    [...suppliers, original.quotationId, rival.quotationId, ...confidential],
  );
  const confirm = async () =>
    h
      .admin(organizationId, 'U2')
      .openQuotations(id, confirmation)
      .expect(200, {
        rfqId: id,
        status: 'EVALUATING',
        version: closed.version + 1,
      });
  const confirmed = checks ? await checks.confirm(stage, confirm) : await confirm();
  checks?.response(confirmed);
  const opened = await first
    .quotations(id)
    .expect('Cache-Control', 'private, no-store')
    .expect(200);
  checks?.response(sealed);
  checks?.response(opened);
  const reviewed = quotationListSchema.parse(opened.body);
  expect(reviewed).toMatchObject({ rfqId: id, opened: true, count: 2 });
  expect(reviewed.items).toHaveLength(2);
  for (const [bid, price, text] of [
    [rival, rivalPrice, rivalAnswer],
    [revised, unitPriceMinor, answer],
  ] as const) {
    expect(reviewed.items).toContainEqual(
      expect.objectContaining({
        quotationId: bid.quotationId,
        supplierOrganizationId: bid.supplierOrganizationId,
        content: { unitPriceMinor: price, answers: [{ criterionCode: 'FIT', answer: text }] },
      }),
    );
  }
  const evaluatorToken = actor(organizationId, ['ORGANIZATION_ADMIN'], { rastaUserId: 'U3' });
  const evaluator = client(api, evaluatorToken);
  await checks?.scoring({ ...stage, version: closed.version + 1 });
  for (const { quotationId } of submitted) {
    const qualified = await evaluator
      .recordEvaluation(id, { kind: 'QUALIFICATION', quotationId, qualified: true })
      .expect(201);
    checks?.response(qualified);
    const scored = await evaluator
      .recordEvaluation(id, {
        kind: 'SCORE',
        quotationId,
        criterionCode: 'FIT',
        scoreScaled: quotationId === revised.quotationId ? 100 : 50,
      })
      .expect(201);
    checks?.response(scored);
  }
  const final = await evaluator.evaluate(id, { expectedVersion: closed.version + 1 }).expect(200);
  checks?.response(final);
  const evaluated = rfqViewSchema.parse(final.body);
  expect(evaluated).toMatchObject({
    id,
    aggregationId: aggregation.id,
    status: 'EVALUATED',
    totalQuantity: MIN_QUANTITY,
  });
  const matrix = await evaluator
    .evaluation(id)
    .expect('Cache-Control', 'private, no-store')
    .expect(200, {
      rfqId: id,
      ready: true,
      readinessBlockedBy: null,
      ownScoring: [],
      rows: [
        { quotationId: revised.quotationId, totalScaled: '1000000', rank: 1, tied: false },
        { quotationId: rival.quotationId, totalScaled: '500000', rank: 2, tied: false },
      ],
    });
  checks?.response(matrix);
  return {
    organizationId,
    id,
    original,
    rival,
    evaluatorToken,
    rfqQuantity: evaluated.totalQuantity,
    selection: {
      quotationId: revised.quotationId,
      expectedRevision: revised.revision,
      expectedVersion: evaluated.version,
    },
  };
}
