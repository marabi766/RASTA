import { withUtcSession } from '@rasta/config';
import { ulid } from 'ulid';
import { RastaError, runWithContext, runUnscoped, type RequestContext } from '@rasta/nest-common';
import { PrismaClient } from '../src/generated/prisma';
import { PrismaService } from '../src/prisma/prisma.service';
import { EventPublisher } from '../src/events/publisher';
import { IdempotencyStore } from '../src/shared/idempotency';
import { OrderRepository, type SagaStep } from '../src/order/order.repository';
import { OrderService } from '../src/order/order.service';
import type { ResolveDisputeDto } from '../src/order/dto';
import { ReturnRepository } from '../src/returns/return.repository';
import { ReturnService } from '../src/returns/return.service';
import type { ReturnGoodsOwner } from '../src/returns/return-goods';
import { CatalogueService } from '../src/offer/catalogue.service';
import type { HierarchyQuestion } from '../src/organization/organization-hierarchy';
import { loadMarketplaceEnv, type MarketplaceEnv } from '../src/config/env';
import type { DisputedObligation, SettledResult } from '../src/temporal/activities';

/**
 * Scaffolding for the integration tests.
 *
 * Deliberately thin. The point of these suites is that they touch a real
 * PostgreSQL — the row locks, the CHECK constraints and the partial unique
 * index exist only in the database, so anything that hides it behind a helper
 * defeats them.
 */

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL ?? process.env.DATABASE_URL_MARKETPLACE;
  if (!url) {
    throw new Error(
      'DATABASE_URL_MARKETPLACE is not set. These tests run against a real PostgreSQL; ' +
        'start it with `pnpm infra:up` and copy .env.example to .env.',
    );
  }
  return withUtcSession(url);
}

export function newPrisma(): PrismaService {
  return new PrismaService(databaseUrl());
}

/** `null` when no broker is configured, so a Kafka suite can skip rather than fail. */
export function brokers(): string[] | null {
  const raw = process.env.KAFKA_BROKERS;
  if (!raw) return null;
  return raw
    .split(',')
    .map((broker) => broker.trim())
    .filter(Boolean);
}

/** A ULID-suffixed identifier, unique per call. */
export function id(prefix: string): string {
  return `${prefix}_${ulid()}`;
}

/**
 * Polls `check` until it returns a truthy value, or throws on timeout.
 *
 * Used instead of a fixed sleep to read a real Kafka consumer's buffer: the
 * broker's delivery latency is not bounded tightly enough for a sleep to be
 * both fast and reliable.
 */
export async function waitFor<T>(
  description: string,
  check: () => Promise<T | null | undefined>,
  timeoutMs = 30_000,
  intervalMs = 250,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;

  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${description}` +
      (last ? `; last error: ${String(last)}` : ''),
  );
}

export function testEnv(): MarketplaceEnv {
  return loadMarketplaceEnv({
    ...process.env,
    DATABASE_URL: databaseUrl(),
    // The suites drive the services directly; no worker is started.
    MARKETPLACE_TEMPORAL_ENABLED: 'false',

    // These suites never verify a token: they call the domain services with an
    // explicit `RequestContext`, so no OIDC discovery and no internal token is
    // ever exchanged. The schema still demands them because the running
    // service needs them, and turbo passes only its declared env list through —
    // so without these the suite fails on configuration that has no bearing on
    // what it tests. Throwaway values, never used to sign or verify anything.
    OIDC_ISSUER_URL: process.env.OIDC_ISSUER_URL ?? 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI:
      process.env.OIDC_JWKS_URI ??
      'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
    OIDC_AUDIENCE: process.env.OIDC_AUDIENCE ?? 'rasta-api',
    INTERNAL_TOKEN_SECRET:
      process.env.INTERNAL_TOKEN_SECRET ?? 'integration_suite_unused_secret_32_chars',
  });
}

/**
 * The dispute an order holds now — what an operator's decision names
 * (`ResolveDisputeDto.disputeId`, D-083) — or, when it holds none, an
 * identifier of the right shape that names no dispute, so a decision on an
 * undisputed order reaches the refusal it is meant to meet.
 */
export async function openDisputeId(prisma: PrismaService, orderId: string): Promise<string> {
  const open = await runUnscoped('the suite reads the dispute an order holds', () =>
    prisma.client.orderDispute.findFirst({
      where: { orderId, status: 'OPEN' },
      orderBy: { raisedAt: 'desc' },
      select: { id: true },
    }),
  );
  return open?.id ?? NO_DISPUTE;
}

/** A dispute identifier of the right shape that no dispute has. */
export const NO_DISPUTE = 'DSP_00000000000000000000000000';

/**
 * `OrderService.resolveDispute`, naming the order's open dispute as the
 * operator's form does. Call it inside the operator's context.
 */
export async function resolveOpenDispute(
  wiring: Pick<Wiring, 'prisma' | 'orders'>,
  orderId: string,
  dto: Omit<ResolveDisputeDto, 'disputeId'>,
  record?: Parameters<OrderService['resolveDispute']>[2],
) {
  const disputeId = await openDisputeId(wiring.prisma, orderId);
  return wiring.orders.resolveDispute(orderId, { ...dto, disputeId }, record);
}

export interface Wiring {
  prisma: PrismaService;
  env: MarketplaceEnv;
  events: EventPublisher;
  idempotency: IdempotencyStore;
  repository: OrderRepository;
  orders: OrderService;
  returns: ReturnService;
  catalogue: CatalogueService;
}

/**
 * Wires the domain services by hand.
 *
 * Not through Nest: booting the container would start the outbox relay, which
 * drains every pending row platform-wide and makes the outbox assertions in
 * these suites depend on a timer. economic-service learned that one under
 * `--coverage`, where the relay emptied the table before the test could read it.
 */
/**
 * organization-service as no suite built here reaches it: a union administrator
 * deciding a dispute for another organization asks it and is refused 503, as
 * an unreachable owner would refuse it (docs/24 Q-136). The suites that decide
 * as a union administrator pass their own — `dispute-decision-authority.int-spec.ts`
 * asks a real HTTP stand-in.
 */
export const unreachableHierarchy: HierarchyQuestion = {
  withinVersion: () => Promise.reject(RastaError.upstreamUnavailable('organization-service')),
};

/**
 * inventory-service as the hand-wired suites meet it: it holds no shipment of any return, and
 * withdraws any reservation asked (Q-133 (9)). What it answers on a real port, and when it holds
 * one, is `api-return-reconciliation.int-spec.ts`'s, over `inventory-fake.ts`.
 */
export const noGoodsAnywhere: ReturnGoodsOwner = {
  shipmentOf: async () => null,
  withdraw: async () => ({ outcome: 'WITHDRAWN', withdrawnAt: new Date() }),
};

export function wire(
  prisma: PrismaService,
  overrides: Partial<MarketplaceEnv> = {},
  hierarchy: HierarchyQuestion = unreachableHierarchy,
  goods: ReturnGoodsOwner = noGoodsAnywhere,
): Wiring {
  const env = { ...testEnv(), ...overrides };
  const events = new EventPublisher(env);
  const idempotency = new IdempotencyStore(prisma, env);
  const repository = new OrderRepository(prisma);
  const orders = new OrderService(
    prisma,
    repository,
    events,
    env,
    hierarchy,
    {
      assertEligible: async () => undefined,
    },
    { assertSimulated: async () => undefined },
  );
  const returns = new ReturnService(prisma, new ReturnRepository(prisma), events, env, goods);
  const catalogue = new CatalogueService(prisma, events, { isEligible: async () => false });

  return { prisma, env, events, idempotency, repository, orders, returns, catalogue };
}

/**
 * Three organizations, generated fresh per run.
 *
 * Generated rather than fixed so a re-run cannot collide with rows an earlier
 * run left behind, and so the isolation tests prove isolation between tenants
 * that genuinely exist rather than between a tenant and an empty set.
 */
export function tenants() {
  const suffix = ulid().slice(-10);
  return {
    buyer: `ORG-ITEST-BUY-${suffix}`,
    supplier: `ORG-ITEST-SUP-${suffix}`,
    other: `ORG-ITEST-OTH-${suffix}`,
  };
}

export interface ActorOptions {
  organizationId: string;
  userId?: string;
  roles?: string[];
  authType?: 'USER' | 'SERVICE';
  callerService?: string;
  correlationId?: string;
}

/** Runs `fn` as a user (or service) acting for an organization. */
export function asActor<T>(options: ActorOptions, fn: () => Promise<T>): Promise<T> {
  const context: RequestContext = {
    requestId: ulid(),
    correlationId: options.correlationId ?? `itest-${ulid()}`,
    organizationId: options.organizationId,
    authType: options.authType ?? 'USER',
    roles: options.roles ?? ['ORGANIZATION_ADMIN'],
    organizationIds: [],
    startedAt: Date.now(),
    ...(options.userId ? { userId: options.userId } : { userId: 'USR-ITEST' }),
    ...(options.callerService ? { callerService: options.callerService } : {}),
  } as RequestContext;

  // Await lazy Prisma promises before leaving the tenant context.
  return runWithContext(context, async () => await fn());
}

/** A unique idempotency key per call site. */
export function key(prefix: string): string {
  return `${prefix}-${ulid()}`;
}

/**
 * A saga step of its own, as each separately scheduled activity has (D-053).
 * A Temporal retry is the same step again: keep the value and pass it twice.
 * `scheduledAt` is when the workflow scheduled it: now, unless the case needs
 * the gap a real saga leaves between two steps.
 */
export function sagaStep(scheduledAt: Date = scheduledNow()): SagaStep {
  return { key: `order-test/run-test/${ulid()}`, scheduledAt };
}

/**
 * Now, but later than any step this suite scheduled before, as Temporal
 * schedules one workflow's activities: a call record is owned by the command
 * scheduled last (#836 r1 R1), and two steps in one millisecond would be
 * neither older nor newer.
 */
let lastScheduledMs = 0;
function scheduledNow(): Date {
  lastScheduledMs = Math.max(Date.now(), lastScheduledMs + 1);
  return new Date(lastScheduledMs);
}

/**
 * Removes the return requests the named organizations wrote (RUN-005), the record of the
 * hold-deadline backfill (FU-234), and their order lines and offer price history (D-156, #1010
 * r1). The service never deletes one — each table's trigger refuses
 * it — so the suite's own removal goes through the **owner**
 * connection and lifts each guard for one transaction, never through the runtime client under
 * test, or the suites would teach the code to do it. Without the owner URL there is nothing it can
 * do, and a suite that wrote a return fails at the order delete that follows, saying why.
 */
async function purgeGuarded(orgs: readonly string[]): Promise<void> {
  const url = process.env.DATABASE_URL_MARKETPLACE_MIGRATOR;
  if (!url) return;
  const owner = new PrismaClient({ datasources: { db: { url: withUtcSession(url) } } });
  try {
    await owner.$transaction(async (tx) => {
      for (const [table, trigger, also = ''] of [
        // FU-234: the hold-deadline backfill's record, append-only, restricting its orders.
        ['order_hold_deadline_revocation', 'tg_order_hold_deadline_revocation_guard'],
        ['order_hold_deadline_backfill', 'tg_order_hold_deadline_backfill_guard'],
        ['return_dispatch_release', 'tg_return_dispatch_release_guard'],
        ['return_status_history', 'tg_return_status_history_guard'],
        ['return_line', 'tg_return_line_guard'],
        ['return_request', 'tg_return_request_guard'],
        // D-156: lines also of other buyers' orders to a named supplier, which that order's
        // delete below would cascade into; then the prices they named.
        [
          'order_line',
          'tg_order_line_price_guard',
          `OR "order_id" IN (SELECT "id" FROM "order" WHERE "supplier_organization_id" = ANY($1::text[]))`,
        ],
        ['offer_price_history', 'tg_offer_price_history_guard'],
      ] as const) {
        await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
        await tx.$executeRawUnsafe(
          `DELETE FROM "${table}" WHERE "organization_id" = ANY($1::text[]) ${also}`,
          [...orgs],
        );
        await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
      }
    });
  } finally {
    await owner.$disconnect();
  }
}

/** A settlement the case expects to have happened, not a dispute found instead. */
export function settledResult(result: SettledResult | DisputedObligation): SettledResult {
  if ('disputed' in result)
    throw new Error(`Expected a settlement, found a dispute: ${result.reason}`);
  return result;
}

/** Removes everything the named organizations wrote. */
export async function cleanup(
  prisma: PrismaService,
  organizationIds: readonly string[],
): Promise<void> {
  const orgs = [...organizationIds];
  const client = prisma.client;

  await purgeGuarded(orgs);

  await runUnscoped('the integration suite removes what it wrote, across tenants', async () => {
    await client.$executeRawUnsafe(
      `DELETE FROM review WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
    await client.$executeRawUnsafe(
      `DELETE FROM order_dispute WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
    await client.$executeRawUnsafe(
      `DELETE FROM order_status_history WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
    await client.$executeRawUnsafe(
      `DELETE FROM saga_step WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
    await client.$executeRawUnsafe(
      `DELETE FROM fulfillment WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
    await client.$executeRawUnsafe(
      `DELETE FROM "order" WHERE organization_id = ANY($1::text[])
         OR supplier_organization_id = ANY($1::text[])`,
      orgs,
    );
    await client.$executeRawUnsafe(
      `DELETE FROM offer WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
    await client.$executeRawUnsafe(
      `DELETE FROM product WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
    await client.$executeRawUnsafe(
      `DELETE FROM idempotency_key WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
    await client.$executeRawUnsafe(
      `DELETE FROM outbox_message WHERE organization_id = ANY($1::text[])`,
      orgs,
    );
  });
}

/** Reads the outbox for one organization, in the order rows were written. */
export function outboxFor(prisma: PrismaService, organizationId: string) {
  return runUnscoped('the outbox audit reads platform plumbing', () =>
    prisma.client.outboxMessage.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
    }),
  );
}

/** Read both preconditions together after an order has changed stock. */
export async function sellerSnapshot(
  prisma: PrismaService,
  organizationId: string,
  offerId: string,
): Promise<{ expectedVersion: number; expectedRevision: string }> {
  return asActor({ organizationId, roles: ['SUPPLIER'] }, async () => {
    const row = await prisma.client.offer.findUniqueOrThrow({
      where: { id: offerId, organizationId },
      select: { version: true, updatedAt: true },
    });
    return { expectedVersion: row.version, expectedRevision: row.updatedAt.toISOString() };
  });
}

/**
 * A product and a published offer, ready to order.
 *
 * The catalogue entry is defined by the supplier here; nothing in the domain
 * requires that, and a buyer-defined product would work the same way.
 */
export async function publishOffer(
  wiring: Wiring,
  supplierOrganizationId: string,
  options: {
    unitPriceMinor?: string;
    availableQuantity?: number;
    minimumQuantity?: number;
    leadTimeDays?: number;
    name?: string;
  } = {},
): Promise<{ productId: string; offerId: string; revision: string }> {
  return asActor(
    { organizationId: supplierOrganizationId, roles: ['SUPPLIER'], userId: 'USR-ITEST-SUP' },
    async () => {
      const product = await wiring.catalogue.createProduct({
        sku: `SKU-${ulid().slice(-10)}`,
        name: options.name ?? 'بیل مکانیکی — قطعه یدکی',
        category: 'PARTS',
        kind: 'GOOD',
        unit: 'عدد',
      });

      const offer = await wiring.catalogue.createOffer({
        productId: product.id,
        unitPriceMinor: options.unitPriceMinor ?? '250000',
        currency: 'IRR',
        availableQuantity: options.availableQuantity ?? 10,
        leadTimeDays: options.leadTimeDays ?? 3,
        minimumQuantity: options.minimumQuantity ?? 1,
        publish: true,
      });

      return { productId: product.id, offerId: offer.id, revision: offer.revision };
    },
  );
}
