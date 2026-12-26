import { ulid } from 'ulid';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { AssetRepository } from '../src/asset/asset.repository';
import { INSURANCE_EVENTS } from '../src/asset/events';
import { AssetService } from '../src/asset/asset.service';
import { InsuranceService } from '../src/insurance/insurance.service';
import { INSURANCE_COVERAGES, type TransferInsurancePolicy } from '../src/insurance/ownership';
import {
  InsurancePolicyStandingService,
  type NotificationPolicyStanding,
} from '../src/insurance/policy-standing';
import { PrismaService } from '../src/prisma/prisma.service';
import { asActor, newPrisma, ownerDatabaseUrl, tenants } from './helpers';
import { clearingOwners } from './transfer-clearance.fake';

/**
 * The internal read fleet-service verifies every `INSURANCE_RECORDED` against
 * (ADR-061 § 4, #240 r6), against PostgreSQL: whether a policy counts for the
 * asset's CURRENT owner under the CURRENT following rule, and the window and
 * generation it holds now. Tenant from the signed token only.
 *
 * The fleet client needs the window. The notification resolver may only
 * confirm a policy for the signed tenant and compare ownership generations.
 */
describe('insurance policy standing (internal)', () => {
  const org = tenants();
  const third = `ORG-ITEST-C-${ulid().slice(-10)}`;
  const day = 86_400_000;
  const everything: TransferInsurancePolicy = { coveragesFollowingVehicle: INSURANCE_COVERAGES };
  const onlyThirdParty: TransferInsurancePolicy = { coveragesFollowingVehicle: ['THIRD_PARTY'] };

  let prisma: PrismaService;
  let owner: PrismaService;
  let repository: AssetRepository;
  let assets: AssetService;
  let insurance: InsuranceService;
  let standing: InsurancePolicyStandingService;
  let narrowed: InsurancePolicyStandingService;

  function asService<T>(
    fn: () => Promise<T>,
    overrides: Partial<RequestContext> & { organizationId?: string | undefined } = {},
  ): Promise<T> {
    const context: RequestContext = {
      correlationId: `itest-${ulid()}`,
      requestId: `itest-${ulid()}`,
      organizationId: org.a,
      roles: [],
      organizationIds: [],
      authType: 'SERVICE',
      callerService: 'fleet-service',
      startedAt: Date.now(),
      ...overrides,
    };
    return runWithContext(context, async () => fn());
  }

  const admin = (organizationId: string) => ({
    organizationId,
    roles: ['ORGANIZATION_ADMIN'],
    userId: `USR-ADMIN-${organizationId.slice(-4)}`,
  });
  const manager = (organizationId: string) => ({ organizationId, roles: ['FLEET_MANAGER'] });

  async function machine(organizationId: string): Promise<string> {
    const created = await asActor(manager(organizationId), () =>
      assets.create({
        name: 'لودر بیمه',
        type: 'LOADER',
        assetTag: `TAG-${ulid().slice(-6)}`,
        specifications: {},
      } as never),
    );
    await prisma.client.$executeRawUnsafe(
      `UPDATE asset SET status = 'ACTIVE'::"OperationalStatus" WHERE id = $1 AND organization_id = $2`,
      created.id,
      organizationId,
    );
    return created.id;
  }

  const record = async (
    organizationId: string,
    assetId: string,
    coverage: string,
    validDays = 100,
  ) => {
    const created = await asActor(manager(organizationId), () =>
      insurance.recordPolicy(assetId, {
        policyNumber: `POL-${ulid().slice(-8)}`,
        insurerName: 'بیمه نمونه',
        coverage: coverage as never,
        validFrom: new Date(Date.now() - day).toISOString(),
        validTo: new Date(Date.now() + validDays * day).toISOString(),
      }),
    );
    const [row] = await owner.client.$queryRawUnsafe<{ valid_from: Date; valid_to: Date }[]>(
      `SELECT valid_from, valid_to FROM insurance_policy WHERE id = $1 AND organization_id = $2`,
      created.id,
      organizationId,
    );
    return { id: created.id, validFrom: row!.valid_from, validTo: row!.valid_to };
  };

  const transfer = (assetId: string, from: string, to: string) =>
    asActor(admin(from), () => assets.transfer(assetId, { toOrganizationId: to, reason: 'آزمون' }));

  function forNotification(
    organizationId: string,
    assetId: string,
    policyId: string,
    authority = standing,
  ): Promise<NotificationPolicyStanding> {
    return asService(() => authority.notificationStanding(assetId, policyId), {
      callerService: 'notification-service',
      organizationId,
    });
  }

  const generationOf = async (assetId: string) =>
    (
      await owner.client.$queryRawUnsafe<{ ownership_generation: number }[]>(
        `SELECT ownership_generation FROM asset WHERE id = $1`,
        assetId,
      )
    )[0]!.ownership_generation;

  beforeAll(async () => {
    prisma = newPrisma();
    await prisma.onModuleInit();
    owner = new PrismaService(ownerDatabaseUrl());
    repository = new AssetRepository(prisma);
    assets = new AssetService(repository, undefined, clearingOwners());
    insurance = new InsuranceService(repository, assets, 30, {
      provinceId: 'test',
      modules: ['insurance'],
    });
    standing = new InsurancePolicyStandingService(repository, insurance, everything);
    narrowed = new InsurancePolicyStandingService(repository, insurance, onlyThirdParty);

    for (const organizationId of [org.a, org.b, third]) {
      await repository.upsertOrganizationRef({
        id: organizationId,
        name: 'سازمان آزمون',
        type: 'DEHYARI',
        status: 'ACTIVE',
        sourceEvent: 'itest',
      });
    }
  });

  afterAll(async () => {
    const orgs = [org.a, org.b, third];
    await owner.client.$executeRawUnsafe(
      `DELETE FROM outbox_message WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
    for (const table of ['asset_timeline_entry', 'insurance_policy', 'asset_transfer', 'asset']) {
      await owner.client.$executeRawUnsafe(
        `DELETE FROM ${table} WHERE organization_id = ANY($1::text[])`,
        orgs,
      );
    }
    await owner.client.$executeRawUnsafe(
      `DELETE FROM organization_ref WHERE id = ANY($1::text[])`,
      orgs,
    );
    await owner.stop();
    await prisma.stop();
  });

  it('returns only the current tenure to notifications, including after A → B → A', async () => {
    const assetId = await machine(org.a);
    const { id: policyId } = await record(org.a, assetId, 'COMPREHENSIVE');
    const eligible = { transferred: false, counts: true, assetId, policyId };
    const denied = { transferred: false, counts: false };

    await expect(forNotification(org.a, assetId, policyId)).resolves.toEqual({
      ...eligible,
      organizationId: org.a,
      ownershipGeneration: 0,
    });
    await expect(forNotification(third, assetId, policyId)).resolves.toEqual(denied);
    await expect(forNotification(org.a, await machine(org.a), policyId)).resolves.toEqual(denied);
    await expect(forNotification(org.a, assetId, `INS_${ulid()}`)).resolves.toEqual(denied);

    await transfer(assetId, org.a, org.b);
    await expect(forNotification(org.a, assetId, policyId)).resolves.toEqual(denied);
    await expect(forNotification(org.b, assetId, policyId, narrowed)).resolves.toEqual(denied);
    await expect(forNotification(org.b, assetId, policyId)).resolves.toEqual({
      ...eligible,
      organizationId: org.b,
      ownershipGeneration: 1,
    });

    await transfer(assetId, org.b, org.a);
    await expect(forNotification(org.a, assetId, policyId, narrowed)).resolves.toEqual(denied);
    await expect(forNotification(org.a, assetId, policyId)).resolves.toEqual({
      ...eligible,
      organizationId: org.a,
      ownershipGeneration: 2,
    });
  });

  it('cannot confirm either tenant if the policy and asset disagree about ownership', async () => {
    const assetId = await machine(org.a);
    const policy = await record(org.a, assetId, 'THIRD_PARTY');
    // The policy FK names only the asset id. A stale tenant stamp must fail closed.
    await owner.client.$executeRaw`
      UPDATE insurance_policy SET organization_id = ${org.b}
       WHERE organization_id = ${org.a} AND id = ${policy.id}`;
    for (const tenant of [org.a, org.b]) {
      await expect(forNotification(tenant, assetId, policy.id)).resolves.toEqual({
        transferred: false,
        counts: false,
      });
    }
  });

  it('withholds notification evidence for ended policies before the expiry sweep and for deleted rows', async () => {
    const assetId = await machine(org.a);
    const ended = await record(org.a, assetId, 'THIRD_PARTY');
    const deleted = await record(org.a, assetId, 'COMPREHENSIVE');
    const denied = { transferred: false, counts: false };
    await owner.client.$executeRaw`
      UPDATE insurance_policy SET valid_to = ${new Date()}
       WHERE organization_id = ${org.a} AND id = ${ended.id}`;
    await owner.client.$executeRaw`
      UPDATE insurance_policy SET deleted_at = ${new Date()}
       WHERE organization_id = ${org.a} AND id = ${deleted.id}`;
    await expect(forNotification(org.a, assetId, ended.id)).resolves.toEqual(denied);
    await expect(forNotification(org.a, assetId, deleted.id)).resolves.toEqual(denied);

    const otherAsset = await machine(org.a);
    const active = await record(org.a, otherAsset, 'THIRD_PARTY');
    await owner.client.$executeRaw`
      UPDATE asset SET deleted_at = ${new Date()}
       WHERE organization_id = ${org.a} AND id = ${otherAsset}`;
    await expect(forNotification(org.a, otherAsset, active.id)).resolves.toEqual(denied);
  });

  it('tells the current owner a counting policy’s window and the current generation', async () => {
    const assetId = await machine(org.a);
    const policy = await record(org.a, assetId, 'COMPREHENSIVE');

    const answer = await asService(() => standing.standing(assetId, policy.id));

    expect(answer).toEqual({
      transferred: false,
      assetId,
      policyId: policy.id,
      organizationId: org.a,
      counts: true,
      coverage: 'COMPREHENSIVE',
      validFrom: policy.validFrom.toISOString(),
      validUntil: policy.validTo.toISOString(),
      ownershipGeneration: await generationOf(assetId),
    });
  });

  it('rechecks transfer and cancellation before warning, then addresses only the new owner', async () => {
    const assetId = await machine(org.a);
    const moving = await record(org.a, assetId, 'THIRD_PARTY', 10);
    const cancelled = await record(org.a, await machine(org.a), 'THIRD_PARTY', 10);
    const warnings = () => owner.client.$queryRaw<
      { organization_id: string; aggregate_id: string; payload: unknown }[]
    >`
      SELECT organization_id, aggregate_id, payload FROM outbox_message
      WHERE organization_id IN (${org.a}, ${org.b})
        AND aggregate_id IN (${moving.id}, ${cancelled.id})
        AND event_name = ${INSURANCE_EVENTS.INSURANCE_EXPIRING}`;

    // Commit both changes after the real scan, before the first warning transaction.
    const transaction = repository.transaction.bind(repository);
    const intercept = jest
      .spyOn(repository, 'transaction')
      .mockImplementationOnce(async (fn, options) => {
        await transfer(assetId, org.a, org.b);
        expect(
          await owner.client.$executeRaw`
        UPDATE insurance_policy SET status = 'CANCELLED'
        WHERE id = ${cancelled.id} AND organization_id = ${org.a}`,
        ).toBe(1);
        return transaction(fn, options);
      });
    try {
      await insurance.runExpirySweep();
      expect(await warnings()).toEqual([]);
    } finally {
      intercept.mockRestore();
    }

    await insurance.runExpirySweep();
    expect(await warnings()).toMatchObject([
      {
        aggregate_id: moving.id,
        organization_id: org.b,
        payload: { tenantId: org.b, payload: { organizationId: org.b, policyId: moving.id } },
      },
    ]);
  });

  it('says a cancelled policy does not count', async () => {
    const assetId = await machine(org.a);
    const policy = await record(org.a, assetId, 'THIRD_PARTY');
    await owner.client.$executeRaw`
      UPDATE insurance_policy SET status = 'CANCELLED'
       WHERE organization_id = ${org.a} AND id = ${policy.id}`;

    await expect(forNotification(org.a, assetId, policy.id)).resolves.toEqual({
      transferred: false,
      counts: false,
    });

    await expect(asService(() => standing.standing(assetId, policy.id))).resolves.toEqual({
      transferred: false,
      assetId,
      policyId: policy.id,
      organizationId: org.a,
      counts: false,
      reason: 'NOT_ACTIVE',
    });
  });

  it('applies the CURRENT following rule: a list narrowed since the event takes a coverage out', async () => {
    const assetId = await machine(org.a);
    const comprehensive = await record(org.a, assetId, 'COMPREHENSIVE');
    const thirdParty = await record(org.a, assetId, 'THIRD_PARTY');
    await transfer(assetId, org.a, org.b);

    // Under the rule in force when the policy was recorded, both follow.
    await expect(
      asService(() => standing.standing(assetId, comprehensive.id), { organizationId: org.b }),
    ).resolves.toMatchObject({ counts: true });

    // Under the narrowed rule only the third-party policy still counts for the new owner.
    await expect(
      asService(() => narrowed.standing(assetId, comprehensive.id), { organizationId: org.b }),
    ).resolves.toMatchObject({ counts: false, reason: 'NOT_FOLLOWING_VEHICLE' });
    await expect(
      asService(() => narrowed.standing(assetId, thirdParty.id), { organizationId: org.b }),
    ).resolves.toMatchObject({ counts: true, ownershipGeneration: await generationOf(assetId) });
  });

  it('A→B→A: a policy of A’s first tenure does not count for A’s second; one recorded in it does', async () => {
    const assetId = await machine(org.a);
    const firstTenure = await record(org.a, assetId, 'COMPREHENSIVE');
    await transfer(assetId, org.a, org.b);
    await asActor(admin(org.b), () =>
      assets.transfer(assetId, { toOrganizationId: org.a, reason: 'بازگشت' }),
    );
    const secondTenure = await record(org.a, assetId, 'COMPREHENSIVE');

    await expect(
      asService(() => narrowed.standing(assetId, firstTenure.id)),
    ).resolves.toMatchObject({ counts: false, reason: 'NOT_FOLLOWING_VEHICLE' });
    await expect(
      asService(() => narrowed.standing(assetId, secondTenure.id)),
    ).resolves.toMatchObject({ counts: true, ownershipGeneration: await generationOf(assetId) });
  });

  it('tells a previous owner only NOT_CURRENT_OWNER: no organization id, nothing of the policy', async () => {
    const assetId = await machine(org.a);
    const policy = await record(org.a, assetId, 'COMPREHENSIVE');
    await transfer(assetId, org.a, org.b);

    const seen = await asService(() => standing.standing(assetId, policy.id));

    expect(seen).toEqual({
      transferred: false,
      assetId,
      policyId: policy.id,
      counts: false,
      reason: 'NOT_CURRENT_OWNER',
    });
    expect(JSON.stringify(seen)).not.toContain(org.b);
  });

  it('gives a tenant that never owned the machine the same NOT_CURRENT_OWNER, naming no owner', async () => {
    const assetId = await machine(org.a);
    const policy = await record(org.a, assetId, 'THIRD_PARTY');

    for (const organizationId of [third, org.b]) {
      const seen = await asService(() => standing.standing(assetId, policy.id), { organizationId });
      expect(seen).toEqual({
        transferred: false,
        assetId,
        policyId: policy.id,
        counts: false,
        reason: 'NOT_CURRENT_OWNER',
      });
    }
  });

  it('establishes the policy belongs to the asset FIRST: a foreign policy is a 404 for the former owner too, and no owner is named', async () => {
    const assetId = await machine(org.a);
    await record(org.a, assetId, 'THIRD_PARTY');
    const other = await machine(org.a);
    const otherPolicy = await record(org.a, other, 'THIRD_PARTY');
    await transfer(assetId, org.a, org.b);

    // org.a owned `assetId` and has transferred it; the policy is another asset's.
    const refusal = await asService(() => standing.standing(assetId, otherPolicy.id)).catch(
      (error: unknown) => error,
    );

    expect(refusal).toMatchObject({ code: 'NOT_FOUND' });
    expect(JSON.stringify(refusal)).not.toContain(org.b);
  });

  it('gives an unknown asset, an unknown policy and another asset’s policy the same 404', async () => {
    const assetId = await machine(org.a);
    const policy = await record(org.a, assetId, 'THIRD_PARTY');
    const other = await machine(org.a);

    const refusals = await Promise.all(
      [
        asService(() => standing.standing(`AST_${ulid()}`, policy.id)),
        asService(() => standing.standing(other, policy.id)),
        asService(() => standing.standing(assetId, `INS_${ulid()}`)),
        asService(() => standing.standing(assetId, `INS_${ulid()}`), { organizationId: third }),
      ].map((call) => call.catch((error: unknown) => error)),
    );

    for (const refusal of refusals) {
      expect(refusal).toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  it('is closed to user tokens, to other services, and to a token with no organization', async () => {
    const assetId = await machine(org.a);
    const policy = await record(org.a, assetId, 'THIRD_PARTY');

    await expect(
      asService(() => standing.standing(assetId, policy.id), { authType: 'USER' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const callerService of [
      'maintenance-service',
      'economic-service',
      'notification-service',
      undefined,
    ]) {
      await expect(
        asService(() => standing.standing(assetId, policy.id), { callerService }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(
      asService(() => standing.standing(assetId, policy.id), { organizationId: undefined }),
    ).rejects.toMatchObject({ code: 'SERVICE_TENANT_CONTEXT_INVALID' });

    const verify = (): ReturnType<typeof standing.notificationStanding> =>
      standing.notificationStanding(assetId, policy.id);
    await expect(asService(verify)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      asService(verify, { authType: 'USER', callerService: 'notification-service' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      asService(verify, { callerService: 'notification-service', organizationId: undefined }),
    ).rejects.toMatchObject({ code: 'SERVICE_TENANT_CONTEXT_INVALID' });
  });
});
