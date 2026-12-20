import { Injectable } from '@nestjs/common';
import { RastaError, runUnscoped } from '@rasta/nest-common';
import type { Rfq, RfqCriterion, RfqInvitation } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqStateName } from './rfq.state-machine';
import type { Criterion } from './dto';

type InvitationScope = Pick<RfqInvitation, 'organizationId' | 'rfqId' | 'supplierOrganizationId'>;

function isInvitationFor(invitation: InvitationScope, supplierOrganizationId: string): boolean {
  return (
    invitation.supplierOrganizationId === supplierOrganizationId &&
    invitation.organizationId !== supplierOrganizationId &&
    !!invitation.organizationId?.trim() &&
    !!invitation.rfqId?.trim()
  );
}

function matchesInvitation(rfq: Rfq, invitation: InvitationScope): boolean {
  return rfq.organizationId === invitation.organizationId && rfq.id === invitation.rfqId;
}

/** An RFQ with what it was issued with: its criteria in order, and — buyer side — its invitations. */
export interface RfqRecord {
  readonly rfq: Rfq;
  readonly criteria: readonly RfqCriterion[];
  readonly invitations?: readonly RfqInvitation[];
}

export interface RfqPageFilter {
  readonly status?: RfqStateName;
  readonly cursor?: string;
  readonly limit: number;
}

/** What the issue writes (ADR-070 § 3): the RFQ row, its criteria and its invitations. */
export interface NewRfq {
  id: string;
  organizationId: string;
  aggregationId: string;
  productId: string;
  totalQuantity: number;
  procurementNature: string;
  quotationClosingAt: Date;
  criteria: readonly Criterion[];
  criteriaDigest: string;
  invitedSupplierOrganizationIds: readonly string[];
  key: {
    keyId: string;
    publicKeyPem: string;
    kekId: string;
    nonce: Buffer;
    ciphertext: Buffer;
    tag: Buffer;
  };
  issuedAt: Date;
  issuedBy: string;
  issuedCorrelationId: string;
}

/** One RFQ the close sweeper holds the claim on: the fence is what every later write names. */
export interface ClaimedRfq {
  id: string;
  organizationId: string;
  fence: string;
}

export interface RfqCloseBacklog {
  /** PUBLISHED RFQs past their deadline. */
  due: number;
  /** How long the oldest has been past it, in seconds; 0 when none. */
  oldestDueAgeSeconds: number;
}

/**
 * The RFQ tables (ADR-070 § 3, § 10; plan PR 6).
 *
 * **Buyer side** — every read and write names the buyer's organization and goes through the tenant
 * guard (`TENANT_SCOPED_MODELS`); a lock is raw SQL (`SELECT … FOR UPDATE`, the organization in the
 * predicate), and every change a compare-and-set on the organization, the id, the status and the
 * version it read. The lock order is the aggregation, then its RFQ.
 *
 * **Supplier side** — an invited supplier is another tenant, so its reads cross the guard with
 * `runUnscoped` and a written reason, and the predicate is always the invitation of the
 * organization the token names: no invitation, no row.
 *
 * **The close sweeper's queue** spans tenants too (claiming, the backlog); each RFQ it claims is
 * then closed under its own organization (`RfqCloseService`).
 */
@Injectable()
export class RfqRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The issue's rows, in the issue's transaction (the aggregation locked first). */
  async insertRfq(tx: ExtendedPrismaClient, input: NewRfq): Promise<void> {
    await tx.rfq.create({
      data: {
        id: input.id,
        organizationId: input.organizationId,
        aggregationId: input.aggregationId,
        productId: input.productId,
        totalQuantity: input.totalQuantity,
        procurementNature: input.procurementNature,
        status: 'PUBLISHED',
        quotationClosingAt: input.quotationClosingAt,
        criteriaCount: input.criteria.length,
        criteriaDigest: input.criteriaDigest,
        invitationCount: input.invitedSupplierOrganizationIds.length,
        keyId: input.key.keyId,
        publicKeyPem: input.key.publicKeyPem,
        kekId: input.key.kekId,
        wrapNonce: new Uint8Array(input.key.nonce),
        wrappedPrivateKey: new Uint8Array(input.key.ciphertext),
        wrapTag: new Uint8Array(input.key.tag),
        issuedAt: input.issuedAt,
        issuedBy: input.issuedBy,
        issuedCorrelationId: input.issuedCorrelationId,
        createdAt: input.issuedAt,
        updatedAt: input.issuedAt,
      },
    });
    await tx.rfqCriterion.createMany({
      data: input.criteria.map((criterion, index) => ({
        organizationId: input.organizationId,
        rfqId: input.id,
        position: index + 1,
        code: criterion.code,
        label: criterion.label,
        weightBp: criterion.weightBp,
        scoringMethod: criterion.scoringMethod,
        maxScore: criterion.maxScore,
      })),
    });
    await tx.rfqInvitation.createMany({
      data: input.invitedSupplierOrganizationIds.map((supplierOrganizationId) => ({
        organizationId: input.organizationId,
        rfqId: input.id,
        supplierOrganizationId,
        invitedAt: input.issuedAt,
      })),
    });
  }

  /** One RFQ of the caller's organization (the tenant guard's), or null. */
  findRfq(id: string, tx: ExtendedPrismaClient = this.prisma.client): Promise<Rfq | null> {
    return tx.rfq.findFirst({ where: { id } });
  }

  /** One RFQ, locked for the rest of the transaction, or null when it is not the caller's. */
  async lockRfq(tx: ExtendedPrismaClient, organizationId: string, id: string): Promise<Rfq | null> {
    const rows = await tx.$queryRaw<Pick<Rfq, 'id' | 'organizationId'>[]>`
      SELECT id, organization_id AS "organizationId" FROM rfq
       WHERE organization_id = ${organizationId} AND id = ${id} FOR UPDATE`;
    // A later read could see a newly inserted row that this transaction never locked.
    if (rows.length === 0) return null;
    const [locked] = rows;
    if (rows.length !== 1 || locked?.organizationId !== organizationId || locked.id !== id)
      throw RastaError.internal('RFQ lock result is inconsistent');
    return tx.rfq.findFirst({ where: { organizationId, id } });
  }

  /** The RFQ as the buyer reads it: with its criteria and invitations. */
  async buyerRecord(rfq: Rfq, tx: ExtendedPrismaClient = this.prisma.client): Promise<RfqRecord> {
    const [criteria, invitations] = await Promise.all([
      tx.rfqCriterion.findMany({
        where: { organizationId: rfq.organizationId, rfqId: rfq.id },
        orderBy: { position: 'asc' },
      }),
      tx.rfqInvitation.findMany({
        where: { organizationId: rfq.organizationId, rfqId: rfq.id },
        orderBy: { supplierOrganizationId: 'asc' },
      }),
    ]);
    return { rfq, criteria, invitations };
  }

  /** The caller organization's RFQs, newest first. */
  listRfqs(filter: RfqPageFilter): Promise<Rfq[]> {
    return this.prisma.client.rfq.findMany({
      where: {
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.cursor ? { id: { lt: filter.cursor } } : {}),
      },
      orderBy: { id: 'desc' },
      take: filter.limit + 1,
    });
  }

  /** The criteria of each RFQ of a page, by RFQ id. */
  criteriaOf(rfqs: readonly Rfq[], unscoped: boolean): Promise<Map<string, RfqCriterion[]>> {
    return unscoped
      ? runUnscoped(
          'an invited supplier reads the criteria of the RFQs it is invited to (ADR-070 § 10): each named by its buyer and id, both read from an invitation of the caller organization',
          () => this.loadCriteria(rfqs),
        )
      : this.loadCriteria(rfqs);
  }

  private async loadCriteria(rfqs: readonly Rfq[]): Promise<Map<string, RfqCriterion[]>> {
    const byRfq = new Map<string, RfqCriterion[]>(rfqs.map((rfq) => [rfq.id, []]));
    if (rfqs.length === 0) return byRfq;
    const buyers = new Map(rfqs.map((rfq) => [rfq.id, rfq.organizationId]));
    const rows = await this.prisma.client.rfqCriterion.findMany({
      where: {
        OR: rfqs.map((rfq) => ({ organizationId: rfq.organizationId, rfqId: rfq.id })),
      },
      orderBy: [{ rfqId: 'asc' }, { position: 'asc' }],
    });
    for (const row of rows) {
      const criteria = byRfq.get(row.rfqId);
      if (!criteria || buyers.get(row.rfqId) !== row.organizationId) {
        throw RastaError.internal('RFQ criteria are inconsistent');
      }
      criteria.push(row);
    }
    return byRfq;
  }

  /** The invitations of each RFQ of the caller organization's page, by RFQ id. */
  async invitationsOf(rfqs: readonly Rfq[]): Promise<Map<string, RfqInvitation[]>> {
    const byRfq = new Map<string, RfqInvitation[]>(rfqs.map((rfq) => [rfq.id, []]));
    if (rfqs.length === 0) return byRfq;
    const rows = await this.prisma.client.rfqInvitation.findMany({
      where: { rfqId: { in: rfqs.map((rfq) => rfq.id) } },
      orderBy: [{ rfqId: 'asc' }, { supplierOrganizationId: 'asc' }],
    });
    for (const row of rows) byRfq.get(row.rfqId)?.push(row);
    return byRfq;
  }

  /**
   * One RFQ as an invited supplier reads it, or null when it does not invite `supplierOrganizationId`
   * — the organization the token names. Crosses the tenant guard: the RFQ is its buyer's.
   */
  async invitedRecord(supplierOrganizationId: string, id: string): Promise<RfqRecord | null> {
    return runUnscoped(
      'an invited supplier reads an RFQ it is invited to (ADR-070 § 10); the predicate is its own invitation, from the organization the token names',
      async () => {
        const invitation = await this.prisma.client.rfqInvitation.findFirst({
          where: { rfqId: id, supplierOrganizationId },
        });
        if (
          !invitation ||
          !isInvitationFor(invitation, supplierOrganizationId) ||
          invitation.rfqId !== id
        ) {
          return null;
        }
        const rfq = await this.prisma.client.rfq.findFirst({
          where: { organizationId: invitation.organizationId, id },
        });
        if (!rfq || !matchesInvitation(rfq, invitation)) return null;
        const criteria = await this.loadCriteria([rfq]);
        return { rfq, criteria: criteria.get(id) ?? [] };
      },
    );
  }

  /** The RFQs that invite `supplierOrganizationId`, newest first. Crosses the tenant guard. */
  async listInvited(supplierOrganizationId: string, filter: RfqPageFilter): Promise<Rfq[]> {
    return runUnscoped(
      'an invited supplier lists the RFQs it is invited to (ADR-070 § 10); the predicate is its own invitations, from the organization the token names',
      async () => {
        const take = filter.limit + 1;
        const invitations = await this.prisma.client.$queryRaw<InvitationScope[]>`
          SELECT i.organization_id AS "organizationId", i.rfq_id AS "rfqId",
                 i.supplier_organization_id AS "supplierOrganizationId"
            FROM rfq_invitation i
            JOIN rfq r ON r.organization_id = i.organization_id AND r.id = i.rfq_id
           WHERE i.supplier_organization_id = ${supplierOrganizationId}
             AND (${filter.status ?? null}::text IS NULL OR r.status = ${filter.status ?? null}::text)
             AND (${filter.cursor ?? null}::text IS NULL OR r.id < ${filter.cursor ?? null}::text)
           ORDER BY r.id DESC
           LIMIT ${take}`;
        if (invitations.length === 0) return [];
        const inconsistent = (): RastaError =>
          RastaError.internal('RFQ invitations are inconsistent');
        if (invitations.length > take) throw inconsistent();
        let upperBound = filter.cursor;
        for (const row of invitations) {
          if (
            !isInvitationFor(row, supplierOrganizationId) ||
            (upperBound !== undefined && row.rfqId >= upperBound)
          ) {
            throw inconsistent();
          }
          upperBound = row.rfqId;
        }
        const rows = await this.prisma.client.rfq.findMany({
          where: {
            ...(filter.status !== undefined ? { status: filter.status } : {}),
            OR: invitations.map(({ organizationId, rfqId }) => ({ organizationId, id: rfqId })),
          },
        });
        // RFQ IDs are globally unique. Match every invitation once, including the lookahead.
        const byId = new Map(rows.map((row) => [row.id, row]));
        if (rows.length !== invitations.length || byId.size !== rows.length) throw inconsistent();
        return invitations.map((invitation) => {
          const rfq = byId.get(invitation.rfqId);
          if (
            !rfq ||
            !matchesInvitation(rfq, invitation) ||
            (filter.status !== undefined && rfq.status !== filter.status)
          ) {
            throw inconsistent();
          }
          return rfq;
        });
      },
    );
  }

  /**
   * The one compare-and-set every RFQ change goes through: the organization, the id, the status and
   * the version it read in the predicate, the version moved by one.
   */
  async moveRfq(
    tx: ExtendedPrismaClient,
    rfq: Rfq,
    to: RfqStateName,
    change: {
      closedAt?: Date;
      closedBy?: string | null;
      cancelledAt?: Date;
      cancelledBy?: string;
      cancelReasonCode?: string;
      cancelReason?: string | null;
      updatedAt: Date;
    },
  ): Promise<Rfq> {
    const { count } = await tx.rfq.updateMany({
      where: {
        organizationId: rfq.organizationId,
        id: rfq.id,
        status: rfq.status,
        version: rfq.version,
      },
      data: { ...change, status: to, version: rfq.version + 1 },
    });
    if (count !== 1) throw RastaError.optimisticLockFailed('Rfq', rfq.id);
    const after = await tx.rfq.findFirst({
      where: { organizationId: rfq.organizationId, id: rfq.id },
    });
    if (!after) throw new Error(`rfq ${rfq.id} vanished inside its own transaction`);
    return after;
  }

  /** ADR-070 § 5 includes withdrawn bids. Verify every bid's scope before deduplicating suppliers. */
  async bidderIds(
    rfq: Rfq | { organizationId: string; ids: string[] },
    tx: ExtendedPrismaClient = this.prisma.client,
  ): Promise<Set<string>> {
    const { organizationId } = rfq;
    const requestedIds = new Set('ids' in rfq ? rfq.ids : [rfq.id]);
    const rows = await tx.quotation.findMany({
      where: { organizationId, rfqId: 'ids' in rfq ? { in: rfq.ids } : rfq.id },
      select: { organizationId: true, rfqId: true, supplierOrganizationId: true },
    });
    for (const row of rows) {
      if (row.organizationId !== organizationId || !requestedIds.has(row.rfqId))
        throw RastaError.internal('RFQ bidder scope is inconsistent');
    }
    return new Set(rows.map((row) => row.supplierOrganizationId));
  }

  /** The quotations standing on the buyer's RFQ — SUBMITTED, not withdrawn (plan PR 8). */
  countStandingQuotations(tx: ExtendedPrismaClient, rfq: Rfq): Promise<number> {
    return tx.quotation.count({
      where: { organizationId: rfq.organizationId, rfqId: rfq.id, status: 'SUBMITTED' },
    });
  }

  // ---- the close sweeper's queue --------------------------------------------------------------

  /**
   * Claims up to `limit` PUBLISHED RFQs past `quotation_closing_at` on the database's clock, not
   * under a live lease nor in a failed attempt's backoff, earliest deadline first, in one statement
   * (`FOR UPDATE SKIP LOCKED`: two sweepers never queue on the same rows, and an RFQ a command holds
   * locked is claimed on the next sweep). A first cut, not the decision: the deadline is judged
   * again after the RFQ is locked.
   */
  claimDue(limit: number, leaseSeconds: number, fence: string): Promise<ClaimedRfq[]> {
    return runUnscoped(
      'the RFQ close sweeper claims PUBLISHED RFQs past their deadline of every tenant; each is then closed in its own tenant (ADR-070 § 3)',
      () =>
        this.prisma.transaction((tx) =>
          tx.$queryRawUnsafe<ClaimedRfq[]>(
            `WITH picked AS MATERIALIZED (
                  SELECT "id" AS picked_id FROM "rfq"
                   WHERE "status" = 'PUBLISHED' AND "quotation_closing_at" <= clock_timestamp()
                     AND ("sweep_lease_until" IS NULL OR "sweep_lease_until" <= clock_timestamp())
                     AND ("sweep_next_attempt_at" IS NULL OR "sweep_next_attempt_at" <= clock_timestamp())
                   ORDER BY "quotation_closing_at", "id"
                   LIMIT $1
                     FOR UPDATE SKIP LOCKED)
            UPDATE "rfq"
              SET "sweep_lease_until" = clock_timestamp() + ($2::int * interval '1 second'),
                  "sweep_fence" = $3
             FROM picked
            WHERE "rfq"."id" = picked.picked_id
        RETURNING "id", "organization_id" AS "organizationId", "sweep_fence" AS "fence"`,
            limit,
            leaseSeconds,
            fence,
          ),
        ),
    );
  }

  /** The locked claim must be released in the same transaction as the close and its event. */
  async release(
    tx: ExtendedPrismaClient,
    rfq: { organizationId: string; id: string },
    fence: string,
  ): Promise<void> {
    const changed = await tx.$executeRaw`
      UPDATE rfq
         SET sweep_lease_until = NULL, sweep_fence = NULL, sweep_attempts = 0,
             sweep_next_attempt_at = NULL
       WHERE organization_id = ${rfq.organizationId} AND id = ${rfq.id} AND sweep_fence = ${fence}`;
    if (changed !== 1) throw RastaError.optimisticLockFailed('Rfq', rfq.id);
  }

  /**
   * A failed attempt: counted, the claim given back, and the next try pushed out by
   * `min(maxSeconds, baseSeconds × 2^attempts)` on the database's clock. Only the holder's fence.
   */
  async recordFailure(
    tx: ExtendedPrismaClient,
    input: {
      organizationId: string;
      id: string;
      fence: string;
      baseSeconds: number;
      maxSeconds: number;
    },
  ): Promise<void> {
    await tx.$executeRaw`
      UPDATE rfq
         SET sweep_attempts = sweep_attempts + 1,
             sweep_next_attempt_at = clock_timestamp() + interval '1 second'
                 * LEAST(${input.maxSeconds}::double precision,
                         ${input.baseSeconds}::double precision * power(2, LEAST(sweep_attempts, 30))),
             sweep_lease_until = NULL,
             sweep_fence = NULL
       WHERE organization_id = ${input.organizationId} AND id = ${input.id}
         AND sweep_fence = ${input.fence}`;
  }

  /** Sampled for the gauges: how many RFQs are past their deadline and still PUBLISHED, for how long. */
  async closeBacklog(): Promise<RfqCloseBacklog> {
    const rows = await runUnscoped(
      'the RFQ close gauges count the PUBLISHED RFQs past their deadline of every tenant (ADR-070 § 3)',
      () =>
        this.prisma.client.$queryRawUnsafe<{ due: bigint; oldest: number | null }[]>(
          `SELECT count(*) AS due,
                  extract(epoch FROM clock_timestamp() - min("quotation_closing_at")) AS oldest
             FROM "rfq"
            WHERE "status" = 'PUBLISHED' AND "quotation_closing_at" <= clock_timestamp()`,
        ),
    );
    const row = rows[0];
    return {
      due: Number(row?.due ?? 0),
      oldestDueAgeSeconds: Math.max(0, Number(row?.oldest ?? 0)),
    };
  }
}
