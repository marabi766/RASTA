import { runUnscoped } from '@rasta/nest-common';
import { AssetController } from '../src/asset/asset.controller';
import { IdempotencyStore } from '../src/asset/idempotency';
import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import { InsuranceService } from '../src/insurance/insurance.service';
import { ClaimService } from '../src/insurance/claim.service';
import { INSURANCE_EVENTS } from '../src/asset/events';
import type { PrismaService } from '../src/prisma/prisma.service';
import { asActor, id, newPrisma, tenants } from './helpers';

/**
 * Insurance claims against a real PostgreSQL.
 *
 * Four things only the database can show:
 *
 *   1. **Tenant isolation.** Every read and every transition goes through the
 *      scoped client; a mock returns what it is told. Only rows that actually
 *      belong to a neighbouring organization can prove they stay invisible —
 *      and that "invisible" is a 404, not a 403 that confirms the row exists.
 *   2. **The CHECK constraints.** They live in the migration, not in Prisma's
 *      schema, so nothing but the database can prove they refuse the shapes
 *      they were written to refuse.
 *   3. **The race.** Two decisions on the same claim at once. The guard is the
 *      status predicate in the UPDATE, and whether it holds under real
 *      concurrent transactions is a property of PostgreSQL's row locking, not
 *      of any TypeScript.
 *   4. **The outbox.** Four transitions, one stream keyed by the claim id,
 *      sequence dense from 1 (ADR-051 B3).
 */
describe('insurance claims', () => {
  const org = tenants();
  const day = 86_400_000;

  let prisma: PrismaService;
  let assets: AssetService;
  let insurance: InsuranceService;
  let claims: ClaimService;

  let assetA: string;
  let assetA2: string;
  let assetB: string;
  let retryAssetB: string;
  let retryPolicyB: string;
  let policyA: string;
  let policyA2: string;
  let policyB: string;

  const fleetManager = (organizationId: string) => ({ organizationId, roles: ['FLEET_MANAGER'] });
  const admin = (organizationId: string) => ({
    organizationId,
    roles: ['ORGANIZATION_ADMIN'],
    userId: `USR-ADMIN-${organizationId.slice(-4)}`,
  });

  const incidentAt = new Date(Date.now() - 5 * day).toISOString();

  async function machine(organizationId: string, name: string): Promise<string> {
    const created = await asActor(fleetManager(organizationId), () =>
      assets.create({ name, type: 'LOADER', specifications: {} } as never),
    );
    return created.id;
  }

  async function policy(organizationId: string, assetId: string): Promise<string> {
    const created = await asActor(fleetManager(organizationId), () =>
      insurance.recordPolicy(assetId, {
        policyNumber: `POL-${id('P').slice(-8)}`,
        insurerName: 'بیمه نمونه',
        coverage: 'COMPREHENSIVE',
        validFrom: new Date(Date.now() - 100 * day).toISOString(),
        validTo: new Date(Date.now() + 200 * day).toISOString(),
      }),
    );
    return created.id;
  }

  const submit = (organizationId: string, assetId: string, policyId: string) =>
    asActor(fleetManager(organizationId), () =>
      claims.submitClaim(assetId, {
        policyId,
        description: 'برخورد با مانع در جاده روستایی، آسیب به بدنه',
        incidentAt,
        claimedAmountMinor: '120000000',
      }),
    );

  const outboxFor = (aggregateId: string) =>
    runUnscoped('the outbox audit reads platform plumbing', () =>
      prisma.client.outboxMessage.findMany({
        where: { aggregateId },
        orderBy: { createdAt: 'asc' },
      }),
    );

  beforeAll(async () => {
    prisma = newPrisma();
    await prisma.onModuleInit();
    await prisma.client.$queryRawUnsafe('SELECT 1');

    const repository = new AssetRepository(prisma);
    assets = new AssetService(repository);
    insurance = new InsuranceService(repository, assets, 30, {
      provinceId: 'test',
      modules: ['insurance'],
    });
    claims = new ClaimService(repository, assets, insurance, {
      decisionRoles: ['ORGANIZATION_ADMIN'],
      approvalCeilingMinor: null,
    });

    assetA = await machine(org.a, 'لودر الف');
    assetA2 = await machine(org.a, 'لودر الف-۲');
    assetB = await machine(org.b, 'لودر ب');
    policyA = await policy(org.a, assetA);
    policyA2 = await policy(org.a, assetA2);
    policyB = await policy(org.b, assetB);
    // Keep the receipt replay fixture independent of the exact tenant listing below.
    retryAssetB = await machine(org.b, 'لودر ب-۲');
    retryPolicyB = await policy(org.b, retryAssetB);
  });

  afterAll(async () => {
    const orgs = [org.a, org.b];
    const claimIds = await runUnscoped('test cleanup', () =>
      prisma.client.insuranceClaim.findMany({
        where: { organizationId: { in: orgs } },
        select: { id: true },
      }),
    );
    const assetIds = [assetA, assetA2, assetB, retryAssetB];

    await prisma.client.$executeRawUnsafe(
      `DELETE FROM outbox_message WHERE aggregate_id = ANY($1::text[])`,
      [...claimIds.map((c) => c.id), policyA, policyA2, policyB, retryPolicyB, ...assetIds],
    );
    for (const table of [
      'idempotency_key',
      'asset_timeline_entry',
      'insurance_claim',
      'insurance_policy',
      'asset_location',
      'asset',
    ]) {
      await prisma.client.$executeRawUnsafe(
        `DELETE FROM ${table} WHERE organization_id = ANY($1::text[])`,
        orgs,
      );
    }
    await prisma.stop();
  });

  describe('filing receipts', () => {
    const userId = 'USR-CLAIM-TEST';
    const controllerFor = () => {
      const store = new IdempotencyStore(prisma, {
        ASSET_IDEMPOTENCY_TTL_HOURS: 24,
        ASSET_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
      });
      return { store, controller: new AssetController(assets, insurance, claims, store) };
    };

    it('commits one filing per tenant across overlapping requests and a lost response', async () => {
      const { controller } = controllerFor();
      const key = id('claim-retry');
      const file = (organizationId: string, assetId: string, policyId: string) =>
        asActor({ ...fleetManager(organizationId), userId }, () =>
          controller.submitClaim(
            assetId,
            {
              policyId,
              incidentAt,
              description: 'خسارت بدنه در حین کار',
              claimedAmountMinor: '9007199254740993',
            },
            key,
          ),
        );
      const retry = () => file(org.a, assetA, policyA);
      const [first, second] = await Promise.all([retry(), retry()]);
      expect(second).toEqual(first);
      expect(await retry()).toEqual(first);
      expect((await file(org.b, retryAssetB, retryPolicyB)).id).not.toBe(first.id);
      const detail = await asActor({ ...fleetManager(org.a), userId }, () =>
        claims.getClaim(assetA, first.id),
      );
      expect(detail.history.map((entry) => entry.status)).toEqual(['SUBMITTED']);
      expect((await outboxFor(first.id)).map((event) => event.eventName)).toEqual([
        INSURANCE_EVENTS.INSURANCE_CLAIM_OPENED,
      ]);
    });

    it('rolls back the filing when receipt completion fails and releases the key', async () => {
      const { controller, store } = controllerFor();
      const key = id('claim-rollback');
      const actor = { ...fleetManager(org.a), userId };
      const dto = { policyId: policyA, incidentAt, description: 'شکستگی شیشه در محل کار' };
      const file = () => asActor(actor, () => controller.submitClaim(assetA, dto, key));
      const count = () =>
        asActor(actor, () =>
          prisma.client.insuranceClaim.count({
            where: { organizationId: org.a, assetId: assetA, description: dto.description },
          }),
        );
      jest.spyOn(store, 'storeResponse').mockRejectedValueOnce(new Error('receipt failed'));
      await expect(file()).rejects.toThrow('receipt failed');
      expect(await count()).toBe(0);
      await expect(file()).resolves.toMatchObject({ status: 'SUBMITTED' });
      expect(await count()).toBe(1);
    });
  });

  it('walks a claim from filed to settled, writing one row, four events and four dossier lines', async () => {
    const filed = await submit(org.a, assetA, policyA);
    expect(filed.status).toBe('SUBMITTED');
    expect(filed.claimedAmountMinor).toBe('120000000');

    const reviewed = await asActor(fleetManager(org.a), () =>
      claims.startReview(assetA, filed.id, { notes: 'در دست بررسی' }),
    );
    expect(reviewed.status).toBe('UNDER_REVIEW');

    const decided = await asActor(admin(org.a), () =>
      claims.decide(assetA, filed.id, {
        decision: 'APPROVED',
        approvedAmountMinor: '100000000',
        notes: 'مطابق ارزیابی کارشناس',
      }),
    );
    expect(decided.status).toBe('APPROVED');
    expect(decided.approvedAmountMinor).toBe('100000000');
    expect(decided.decidedBy).toBe(admin(org.a).userId);

    const settled = await asActor(admin(org.a), () =>
      claims.recordSettlement(assetA, filed.id, { settlementReference: 'INSURER-PAY-42' }),
    );
    expect(settled.status).toBe('SETTLED');
    expect(settled.settlementReference).toBe('INSURER-PAY-42');

    // The row, as the database holds it: bigint, not a float, not a string.
    const row = await asActor(fleetManager(org.a), () =>
      prisma.client.insuranceClaim.findFirst({ where: { id: filed.id } }),
    );
    expect(row?.approvedAmountMinor).toBe(100_000_000n);
    expect(row?.decidedAt).not.toBeNull();
    expect(row?.settledAt).not.toBeNull();

    // One stream per claim, dense from 1, in the order the transitions happened.
    const events = await outboxFor(filed.id);
    expect(events.map((e) => e.eventName)).toEqual([
      INSURANCE_EVENTS.INSURANCE_CLAIM_OPENED,
      INSURANCE_EVENTS.INSURANCE_CLAIM_REVIEW_STARTED,
      INSURANCE_EVENTS.INSURANCE_CLAIM_DECIDED,
      INSURANCE_EVENTS.INSURANCE_CLAIM_SETTLEMENT_RECORDED,
    ]);
    for (const event of events) {
      expect(event.topic).toBe('rasta.insurance.v1');
      expect(event.partitionKey).toBe(filed.id);
      expect(event.organizationId).toBe(org.a);
    }
    expect(events.map((e) => Number(e.streamSeq))).toEqual([1, 2, 3, 4]);

    // The decision event carries what economic-service will need, as strings.
    const decision = events[2]?.payload as { payload?: Record<string, unknown> };
    expect(decision.payload).toMatchObject({
      decision: 'APPROVED',
      approvedAmountMinor: '100000000',
      decidedBy: admin(org.a).userId,
    });

    // And the dossier tells the same story, oldest first.
    const detail = await asActor(fleetManager(org.a), () => claims.getClaim(assetA, filed.id));
    expect(detail.history.map((h) => h.status)).toEqual([
      'SUBMITTED',
      'UNDER_REVIEW',
      'APPROVED',
      'SETTLED',
    ]);
    expect(detail.history[2]).toMatchObject({
      actor: admin(org.a).userId,
      notes: 'مطابق ارزیابی کارشناس',
    });
  });

  it('rolls back a different persisted amount on decision and settlement, then retries once', async () => {
    const filed = await submit(org.a, assetA, policyA);
    await asActor(admin(org.a), () => claims.startReview(assetA, filed.id, {}));
    const read = () => asActor(admin(org.a), () => claims.getClaim(assetA, filed.id));
    const decide = () =>
      asActor(admin(org.a), () =>
        claims.decide(assetA, filed.id, { decision: 'APPROVED', approvedAmountMinor: '100' }),
      );
    const settle = () =>
      asActor(admin(org.a), () =>
        claims.recordSettlement(assetA, filed.id, { settlementReference: 'REF-1' }),
      );

    // Change the actual write so a failed rollback is visible on the next read.
    const altered = prisma.client.$extends({
      query: {
        insuranceClaim: {
          updateMany({ args, query }) {
            return query({ ...args, data: { ...args.data, approvedAmountMinor: 900n } });
          },
        },
      },
    });
    for (const command of [decide, settle]) {
      const before = await read();
      const events = await outboxFor(filed.id);
      const replacement = jest.replaceProperty(prisma, 'client', altered);
      try {
        await expect(command()).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          message: 'Insurance claim transition could not be verified',
        });
      } finally {
        replacement.restore();
      }
      expect(await read()).toEqual(before);
      expect(await outboxFor(filed.id)).toEqual(events);
      await expect(command()).resolves.toMatchObject({
        policyId: policyA,
        approvedAmountMinor: '100',
      });
      expect(await outboxFor(filed.id)).toHaveLength(events.length + 1);
      expect((await read()).history).toHaveLength(before.history.length + 1);
    }
  });

  describe('tenant isolation', () => {
    let claimA: string;

    beforeAll(async () => {
      claimA = (await submit(org.a, assetA2, policyA2)).id;
    });

    it('does not list, read or transition a neighbouring organization’s claim', async () => {
      // The asset itself is invisible, so every route under it answers 404.
      await expect(
        asActor(fleetManager(org.b), () => claims.listClaims(assetA2)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        asActor(fleetManager(org.b), () => claims.getClaim(assetA2, claimA)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        asActor(admin(org.b), () => claims.startReview(assetA2, claimA, {})),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      // And the claim id alone, under the neighbour's own asset, is 404 too —
      // a 403 here would confirm the claim exists.
      await expect(
        asActor(fleetManager(org.b), () => claims.getClaim(assetB, claimA)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      // At the row level: the scoped client returns nothing for the id.
      const seenByB = await asActor(fleetManager(org.b), () =>
        prisma.client.insuranceClaim.findFirst({ where: { id: claimA } }),
      );
      expect(seenByB).toBeNull();

      // Nothing moved.
      const row = await asActor(fleetManager(org.a), () =>
        prisma.client.insuranceClaim.findFirst({ where: { id: claimA } }),
      );
      expect(row?.status).toBe('SUBMITTED');
    });

    it('keeps each organization’s list to its own claims', async () => {
      const claimB = (await submit(org.b, assetB, policyB)).id;

      const listA = await asActor(fleetManager(org.a), () => claims.listClaims(assetA2));
      const listB = await asActor(fleetManager(org.b), () => claims.listClaims(assetB));

      expect(listA.map((c) => c.id)).toEqual([claimA]);
      expect(listB.map((c) => c.id)).toEqual([claimB]);
    });

    it('refuses a policy that belongs to another machine in the same organization, as 404', async () => {
      await expect(
        asActor(fleetManager(org.a), () =>
          claims.submitClaim(assetA, {
            policyId: policyA2,
            description: 'خسارت با بیمه‌نامهٔ دستگاه دیگر',
            incidentAt,
          }),
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('the database refuses the shapes the state machine forbids', () => {
    let claimId: string;

    beforeAll(async () => {
      claimId = (await submit(org.a, assetA2, policyA2)).id;
    });

    it('a decided status without a decision record', async () => {
      await expect(
        prisma.client.$executeRawUnsafe(
          `UPDATE insurance_claim SET status = 'APPROVED'::"ClaimStatus" WHERE id = $1`,
          claimId,
        ),
      ).rejects.toThrow(/ck_claim_decided_iff_decision_recorded/);
    });

    it('a rejection carrying an approved amount', async () => {
      await expect(
        prisma.client.$executeRawUnsafe(
          `UPDATE insurance_claim
              SET status = 'REJECTED'::"ClaimStatus", decided_at = now(), decided_by = 'x',
                  approved_amount_minor = 1
            WHERE id = $1`,
          claimId,
        ),
      ).rejects.toThrow(/ck_claim_rejected_has_no_approved_amount/);
    });

    it('a settled status without a settlement record', async () => {
      await expect(
        prisma.client.$executeRawUnsafe(
          `UPDATE insurance_claim
              SET status = 'SETTLED'::"ClaimStatus", decided_at = now(), decided_by = 'x'
            WHERE id = $1`,
          claimId,
        ),
      ).rejects.toThrow(/ck_claim_settled_iff_settlement_recorded/);
    });
  });

  it('lets exactly one of two simultaneous decisions win', async () => {
    const filed = await submit(org.a, assetA2, policyA2);
    await asActor(fleetManager(org.a), () => claims.startReview(assetA2, filed.id, {}));

    const first = admin(org.a);
    const second = { ...admin(org.a), userId: 'USR-ADMIN-SECOND' };

    const outcomes = await Promise.allSettled([
      asActor(first, () =>
        claims.decide(assetA2, filed.id, {
          decision: 'APPROVED',
          approvedAmountMinor: '90000000',
          notes: 'تأیید اول',
        }),
      ),
      asActor(second, () =>
        claims.decide(assetA2, filed.id, { decision: 'REJECTED', notes: 'رد دوم' }),
      ),
    ]);

    const won = outcomes.filter((o) => o.status === 'fulfilled');
    const lost = outcomes.filter((o) => o.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });

    // The row holds one decision, the outbox one DECIDED event, the dossier
    // one decision line — the loser left no trace.
    const row = await asActor(fleetManager(org.a), () =>
      prisma.client.insuranceClaim.findFirst({ where: { id: filed.id } }),
    );
    const winner = (won[0] as PromiseFulfilledResult<{ status: string; decidedBy: string | null }>)
      .value;
    expect(row?.status).toBe(winner.status);
    expect(row?.decidedBy).toBe(winner.decidedBy);

    const decided = (await outboxFor(filed.id)).filter(
      (e) => e.eventName === INSURANCE_EVENTS.INSURANCE_CLAIM_DECIDED,
    );
    expect(decided).toHaveLength(1);

    const lines = await asActor(fleetManager(org.a), () =>
      prisma.client.assetTimelineEntry.findMany({
        where: { sourceEventId: { in: [`${filed.id}:APPROVED`, `${filed.id}:REJECTED`] } },
      }),
    );
    expect(lines).toHaveLength(1);
  });
});
