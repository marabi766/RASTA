import { Inject, Injectable } from '@nestjs/common';
import { RastaError, getContext, getOrganizationId } from '@rasta/nest-common';
import type { CursorPage } from '@rasta/contracts';
import { PrismaService } from '../prisma/prisma.service';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import {
  orderEligibilityOrganization,
  assertCallerIsConstructionService,
  assertCallerMayReadStandingOf,
  assertCanBrowseDirectory,
  assertCanRegisterSupplier,
  assertSupplierReadable,
  mayReadReviewerNote,
} from '../access/access';
import { transactionNow } from '../shared/clock';
import { isUniqueViolation } from '../shared/prisma-errors';
import { SupplierRepository } from './supplier.repository';
import { toDetailView, toDirectoryView, type SupplierRow } from './views';
import type {
  ListQualifiedForQuery,
  RegisterSupplierDto,
  RegistrationLookupDto,
  RegistrationReceipt,
  SearchSuppliersQuery,
  OrderEligibility,
  StandingOf,
  StandingSnapshotPage,
  StandingSnapshotQuery,
  SupplierDetailView,
  SupplierDirectoryView,
} from './dto';
import { suppliersRegisteredTotal, directoryQueriesTotal } from '../observability/metrics';
import { SERVICE_NAME, type SupplierEnv } from '../config/env';
import {
  assertPartsEnabled,
  assertStandingEnabled,
  assertSuppliersEnabled,
} from '../config/province-profile';
import { ENV } from '../tokens';

/**
 * RegisterSupplier, GetSupplier, SearchSuppliers, ListQualifiedFor.
 *
 * The profile half of the service. Qualification decisions and suspension are
 * separate services, because they are decided by a different population and
 * mixing them in one class makes it easy for one of them to reach a helper that
 * was written for the other (AGENTS.md A-10 keeps the controller thin; this
 * keeps the two authorities apart).
 */
@Injectable()
export class SupplierService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: SupplierRepository,
    private readonly events: EventPublisher,
    @Inject(ENV) private readonly env: Pick<SupplierEnv, 'RASTA_PROVINCE_PROFILE'>,
  ) {}

  /**
   * Registers this organization's supplier profile.
   *
   * The organization comes from the verified token and from nowhere else: the
   * DTO is `.strict()` and has no `organizationId` field, so there is nothing
   * for a caller to substitute.
   *
   * The profile row, its capabilities and `SUPPLIER_REGISTERED` are written in
   * **one transaction** (A-08). A profile without its event would leave
   * analytics and audit blind to a supplier that exists; an event without its
   * profile would point every consumer at a row that is not there.
   */
  async register(dto: RegisterSupplierDto): Promise<SupplierDetailView> {
    assertCanRegisterSupplier();
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);

    const organizationId = getOrganizationId();
    const context = getContext();
    const actor = requireActor();

    const supplierId = newId(ID_PREFIX.supplier);

    try {
      await this.prisma.transaction(async (tx) => {
        // D-5: one instant, from the database, for the row and the event alike.
        const registeredAt = await transactionNow(tx);

        await this.repository.createSupplier(tx, {
          id: supplierId,
          organizationId,
          registeredAt,
          displayName: dto.displayName,
          registeredBy: actor,
          registeredCorrelationId: context.correlationId,
          capabilities: dto.capabilities.map((capability) => ({
            id: newId(ID_PREFIX.capability),
            capability,
          })),
        });

        await this.events.enqueue(tx, {
          eventName: 'SUPPLIER_REGISTERED',
          aggregateId: supplierId,
          organizationId,
          payload: {
            supplierId,
            organizationId,
            displayName: dto.displayName,
            capabilities: [...dto.capabilities].sort(),
            registeredBy: actor,
            registeredAt: registeredAt.toISOString(),
          },
          occurredAt: registeredAt,
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        // `supplier_organization_id_key`. A 409 rather than returning the
        // existing profile: the caller asked to create something, and quietly
        // handing back a row somebody else in their organization created would
        // hide that the second registration did nothing.
        throw RastaError.alreadyExists('Supplier', organizationId);
      }
      throw error;
    }

    suppliersRegisteredTotal.inc({ service: SERVICE_NAME });

    const created = await this.repository.findSupplier(supplierId);
    if (!created) {
      throw RastaError.internal('The supplier profile disappeared immediately after creation');
    }

    // The registering organization is the supplier, so never a reviewer — and a
    // new profile has no decision to carry a note anyway.
    return toDetailView(created as unknown as SupplierRow, {
      reviewer: mayReadReviewerNote(created),
    });
  }

  /** Recover the original registration even if the supplier's standing has changed. */
  async lookupRegistration({ correlationId }: RegistrationLookupDto): Promise<RegistrationReceipt> {
    assertCanRegisterSupplier();
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const organizationId = getOrganizationId();
    const actor = requireActor();
    const row = await this.repository.findRegistration({
      organizationId,
      registeredBy: actor,
      registeredCorrelationId: correlationId,
    });
    if (
      !row ||
      row.organizationId !== organizationId ||
      row.registeredBy !== actor ||
      row.registeredCorrelationId !== correlationId
    ) {
      throw RastaError.notFound('Supplier');
    }

    assertSupplierReadable(row);
    return {
      supplierId: row.id,
      registeredAt: row.registeredAt.toISOString(),
      supplierStatus: row.status,
    };
  }

  /**
   * GetSupplier — the private record.
   *
   * Located unscoped and checked immediately, so another tenant gets `404`
   * rather than an answer that distinguishes "missing" from "not yours".
   */
  async get(id: string): Promise<SupplierDetailView> {
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const supplier = await this.repository.findSupplier(id);
    if (!supplier) {
      // The same shape a cross-tenant read produces, so the two are
      // indistinguishable from outside.
      throw RastaError.notFound('Supplier', id);
    }

    assertSupplierReadable(supplier);

    return toDetailView(supplier as unknown as SupplierRow, {
      reviewer: mayReadReviewerNote(supplier),
    });
  }

  /**
   * SearchSuppliers — the public directory.
   *
   * The cross-tenant read this service makes on purpose (`docs/04` § 4.10: an
   * open list). Contained by two independent controls: `assertCanBrowseDirectory`
   * decides who, and `toDirectoryView` decides what — no evidence identifier, no
   * decision note, no actor, no suspension narrative.
   */
  async search(query: SearchSuppliersQuery): Promise<CursorPage<SupplierDirectoryView>> {
    assertCanBrowseDirectory();
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);
    directoryQueriesTotal.inc({ service: SERVICE_NAME, query: 'search' });

    const rows = await this.repository.searchDirectory({
      ...(query.capability ? { capability: query.capability } : {}),
      ...(query.qualifiedFor ? { qualifiedFor: query.qualifiedFor } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.organizationId ? { organizationIds: query.organizationId } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit,
    });

    return page(rows as unknown as SupplierRow[], query.limit, toDirectoryView);
  }

  /**
   * ListQualifiedFor — who may be referred work of this kind, right now.
   *
   * A narrower search rather than a different one: same authorization, same
   * projection, and the filter is applied in SQL so that a suspended supplier is
   * excluded before pagination. Filtering the page afterwards would return short
   * pages and, past the first, drop rows that should have appeared.
   *
   * This is the query `maintenance-service`'s `WorkshopDirectory` port and
   * `marketplace-service`'s `SupplierQualificationPort` will eventually call.
   * Neither calls it today — no service access is granted in this phase — and
   * ADR-041 continues to require marketplace to report `UNAVAILABLE` until the
   * integration is made deliberately.
   */
  async listQualifiedFor(query: ListQualifiedForQuery): Promise<CursorPage<SupplierDirectoryView>> {
    assertCanBrowseDirectory();
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);
    directoryQueriesTotal.inc({ service: SERVICE_NAME, query: 'qualified-for' });

    const rows = await this.repository.searchDirectory({
      qualifiedFor: query.capability,
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit,
    });

    return page(rows as unknown as SupplierRow[], query.limit, toDirectoryView);
  }

  async orderEligibility(): Promise<OrderEligibility> {
    const organizationId = orderEligibilityOrganization();
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return { organizationId, eligible: await this.repository.isEligibleForOrder(organizationId) };
  }

  /**
   * One organization's standing **now** (ADR-061 § 4): what construction-service asks
   * at the moment it decides a bid, and procurement-service at an RFQ invitation or a
   * quotation (ADR-070 § 7, with the GOODS_SUPPLY approval). Authoritative where the
   * read model construction-service builds
   * from events and the snapshot is only advisory: a suspension committed here and
   * not yet relayed, or one whose event expired while construction-service was
   * down longer than the log keeps, is in this answer.
   */
  async standingOf(organizationId: string): Promise<StandingOf> {
    assertCallerMayReadStandingOf();
    assertStandingEnabled(this.env.RASTA_PROVINCE_PROFILE, getContext().callerService);

    const { asOf, row, goodsSupplyApprovedAt } =
      await this.repository.findStandingOf(organizationId);
    return {
      organizationId,
      contractingApprovedAt: row?.qualifications[0]?.decidedAt?.toISOString() ?? null,
      suspensions: (row?.suspensions ?? []).map((episode) => ({
        suspensionId: episode.id,
        suspendedAt: episode.suspendedAt.toISOString(),
        reinstatedAt: episode.reinstatedAt?.toISOString() ?? null,
      })),
      goodsSupplyApprovedAt: goodsSupplyApprovedAt?.toISOString() ?? null,
      asOf: asOf.toISOString(),
    };
  }

  /**
   * One page of the standing snapshot construction-service loads before it answers
   * "may this contractor bid" (CON-002 PR 5, ADR-061 § 4): per supplier
   * organization, when its CONTRACTING qualification was approved and its
   * suspension episodes by id. Service-authenticated, construction-service only,
   * and nothing a person typed.
   *
   * The events on `rasta.supplier.v1` keep it current afterwards; this is the
   * state they apply to, which a consumer group starting at the end of a
   * seven-day log can never learn from the log itself.
   */
  async standingSnapshot(query: StandingSnapshotQuery): Promise<StandingSnapshotPage> {
    assertCallerIsConstructionService();
    assertStandingEnabled(this.env.RASTA_PROVINCE_PROFILE, getContext().callerService);

    const snapshotAt = await this.repository.databaseInstant();
    const rows = await this.repository.listStandingSnapshot({
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit,
    });
    return toStandingSnapshotPage(rows, query.limit, snapshotAt);
  }
}

export function toStandingSnapshotPage(
  rows: Awaited<ReturnType<SupplierRepository['listStandingSnapshot']>>,
  limit: number,
  snapshotAt: Date,
): StandingSnapshotPage {
  const hasMore = rows.length > limit;
  const visible = hasMore ? rows.slice(0, limit) : rows;

  return {
    items: visible.map((row) => ({
      organizationId: row.organizationId,
      contractingApprovedAt: row.qualifications[0]?.decidedAt?.toISOString() ?? null,
      suspensions: row.suspensions.map((episode) => ({
        suspensionId: episode.id,
        suspendedAt: episode.suspendedAt.toISOString(),
        reinstatedAt: episode.reinstatedAt?.toISOString() ?? null,
      })),
    })),
    nextCursor: hasMore ? (visible[visible.length - 1]?.id ?? null) : null,
    hasMore,
    snapshotAt: snapshotAt.toISOString(),
  };
}

/**
 * The authenticated user id, or a refusal.
 *
 * Every mutation records an actor (AGENTS.md S-06) and the database refuses a
 * blank one, so a request that cannot name a human is refused here with an
 * explanation rather than at the constraint with a driver error.
 */
export function requireActor(): string {
  const userId = getContext().userId;
  if (!userId) {
    throw RastaError.forbidden('This operation records an actor and the request names none');
  }
  return userId;
}

/**
 * Turns `limit + 1` rows into a page and its cursor.
 *
 * The extra row is how `hasMore` is known without a second `count` query, which
 * on a growing table is the expensive half of a listing.
 */
export function page<TRow extends { id: string }, TView>(
  rows: TRow[],
  limit: number,
  project: (row: TRow) => TView,
): CursorPage<TView> {
  const hasMore = rows.length > limit;
  const visible = hasMore ? rows.slice(0, limit) : rows;

  return {
    items: visible.map(project),
    nextCursor: hasMore ? (visible[visible.length - 1]?.id ?? null) : null,
    hasMore,
  };
}
