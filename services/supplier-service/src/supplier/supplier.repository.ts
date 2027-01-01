import { Injectable } from '@nestjs/common';
import { runUnscoped } from '@rasta/nest-common';
import type { Prisma, Qualification, Supplier, Suspension } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { transactionNow } from '../shared/clock';
import type { SupplierCapability } from './capabilities';
import type { QualificationStateName } from './qualification.state-machine';
import type { SupplierStatusName } from './suspension.state-machine';
import {
  currentlyQualifiedFor,
  hasValidOrderStanding,
  type DirectoryRow,
  type QualificationRow,
} from './views';

/**
 * Every read and write of this service's own tables.
 *
 * ## Where the tenant guard is crossed, and why
 *
 * Each crossing carries a written reason, and they fall into four kinds:
 *
 *   **id lookups.** A row has to be located *before* anybody can decide whether
 *   the caller may see it. A scoped read would return `null` for another
 *   tenant's supplier, which sounds safe and is subtly wrong: the service could
 *   then never distinguish "does not exist" from "belongs to someone else", and
 *   the object-level check in `access.ts` would have nothing to check. So the
 *   row is located unscoped and handed straight to a check that answers `404`
 *   either way (AGENTS.md A-04's written-reason exception).
 *
 *   **the directory.** `SearchSuppliers` and `ListQualifiedFor` cross tenants by
 *   design — an open list is the point (`docs/04` § 4.10) — and the review queue
 *   crosses them because a platform reviewer has no tenant of the supplier's.
 *   These are contained by the projection (`views.ts`) and by the role checks in
 *   `access.ts`, not by the query.
 *
 *   **decision receipts.** Only the original reviewer with current decision
 *   authority can recover a receipt. The query binds the supplier tenant to
 *   both rows and matches the exact decision before reading current standing.
 *
 *   **the three decision writes.** `recordDecision`, `openSuspension` and
 *   `closeSuspension` are the only writes in this service made by somebody from
 *   another organization, and they are that by rule rather than by accident:
 *   `assertCanDecideAbout` refuses a platform operator who belongs to the
 *   supplier's own organization, so on every path that reaches them the row's
 *   `organizationId` is guaranteed **not** to be the caller's. Left scoped, the
 *   guard would rewrite each predicate with the deciding operator's tenant and
 *   match nothing — every approval and every suspension would answer "somebody
 *   else decided this first", and a `SYSTEM_ADMIN` acting platform-wide, who has
 *   no tenant at all, would get a 500 from `getOrganizationId()` instead.
 *   `supplier.repository.spec.ts` holds each of these open.
 *
 *   All three require `assertCanDecideAbout` on the located supplier. A
 *   qualification decision also binds the write to that supplier and its
 *   organization and excludes the submitter even after membership ends.
 *
 * Nothing else crosses. The supplier-side writes — registration, capability
 * declaration, a qualification submission and its evidence — stay scoped, so the
 * guard both stamps them with the registering organization and refuses one
 * written for anybody else's.
 */

/**
 * Private detail only. The directory has its own narrow selection below.
 *
 * `satisfies` rather than `as const`: the latter makes the `orderBy` arrays
 * readonly, and Prisma's generated input types require mutable ones. This still
 * narrows `'asc'` to `SortOrder` and still fails compilation on a field name
 * that does not exist.
 *
 * Every list is ordered by a tiebreaker as well as its timestamp. `submittedAt`
 * alone is not a total order — it is `timestamp(3)`, and two submissions in one
 * millisecond would render in an arbitrary order that changes between reads.
 */
const SUPPLIER_INCLUDE = {
  capabilities: { select: { organizationId: true, capability: true } },
  qualifications: {
    orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
    include: {
      evidence: {
        orderBy: [{ attachedAt: 'asc' }, { id: 'asc' }],
        select: { organizationId: true, documentId: true, label: true },
      },
    },
  },
  suspensions: { orderBy: [{ suspendedAt: 'desc' }, { id: 'desc' }] },
} satisfies Prisma.SupplierInclude;

const DIRECTORY_SELECT = {
  id: true,
  organizationId: true,
  displayName: true,
  status: true,
  registeredAt: true,
  capabilities: { select: { organizationId: true, capability: true } },
  qualifications: {
    where: { state: 'APPROVED' },
    select: {
      organizationId: true,
      capability: true,
      state: true,
      submittedAt: true,
      decidedAt: true,
    },
  },
  suspensions: {
    select: { organizationId: true, suspendedAt: true, reinstatedAt: true },
  },
} satisfies Prisma.SupplierSelect;

// These relations join on the supplier/qualification id alone. Only the
// seller's own organization can supply its claims and standing evidence.
function belongsTo(organizationId: string): (row: { organizationId: string }) => boolean {
  return (row) => row.organizationId === organizationId;
}

export interface CreateSupplierInput {
  id: string;
  organizationId: string;
  displayName: string;
  registeredBy: string;
  registeredCorrelationId: string;
  /**
   * The database's own instant for this transaction (D-5).
   *
   * Passed explicitly rather than left to `@default(now())` so the caller holds
   * the same value it puts in the event. The default would produce the same
   * instant — `now()` is transaction start either way — but the service could
   * not then name it, and would go back to reading its own clock to fill the
   * payload.
   */
  registeredAt: Date;
  capabilities: { id: string; capability: SupplierCapability }[];
}

export interface CreateQualificationInput {
  id: string;
  supplierId: string;
  organizationId: string;
  capability: SupplierCapability;
  statement: string | null;
  submittedBy: string;
  submittedCorrelationId: string;
  evidence: { id: string; documentId: string; label: string | null }[];
}

export type QualificationScope = Pick<
  CreateQualificationInput,
  'supplierId' | 'organizationId' | 'capability'
>;
type SubmissionSupplier = Pick<Supplier, 'id' | 'organizationId' | 'status'>;

type RegistrationKey = Pick<
  Supplier,
  'organizationId' | 'registeredBy' | 'registeredCorrelationId'
>;
type RegistrationReceiptRow = RegistrationKey & Pick<Supplier, 'id' | 'registeredAt' | 'status'>;

type SubmissionKey = Pick<
  Qualification,
  'supplierId' | 'organizationId' | 'submittedBy' | 'submittedCorrelationId'
>;
type SubmissionReceiptRow = SubmissionKey &
  Pick<Qualification, 'id' | 'capability' | 'state' | 'submittedAt'> & {
    supplier: SubmissionSupplier;
  };
// Correlation ids can be reused. A second row is enough to rule out a unique match.
const RECEIPT_MATCH_LIMIT = 2;

type SuspensionKey = Pick<Suspension, 'supplierId' | 'organizationId'> &
  (
    | Pick<Suspension, 'suspendedBy' | 'suspendedCorrelationId'>
    | {
        reinstatedBy: string;
        reinstatedCorrelationId: string;
      }
  );
type SuspensionReceiptRow = Pick<
  Suspension,
  'id' | 'supplierId' | 'organizationId' | 'suspendedAt'
> &
  Partial<
    Pick<
      Suspension,
      | 'suspendedBy'
      | 'suspendedCorrelationId'
      | 'reinstatedBy'
      | 'reinstatedCorrelationId'
      | 'reinstatedAt'
    >
  > & { supplier: SubmissionSupplier };

type DecisionKey = Pick<Qualification, 'id' | 'supplierId' | 'organizationId'> & {
  decidedBy: string;
  decidedCorrelationId: string;
};
type DecisionReceiptRow = Pick<
  Qualification,
  keyof DecisionKey | 'submittedBy' | 'capability' | 'state' | 'decidedAt'
> & { supplier: SubmissionSupplier };

/**
 * What a suspension write did. Anything but `WRITTEN` has written something the
 * caller must roll back (the status flip), so the caller throws inside its
 * transaction:
 *
 *   NOT_IN_STATE      the supplier was not in the status the command needs —
 *                     somebody else got there first.
 *   EPISODE_CHANGED   the status was right, but the suspension history is not
 *                     the one the caller read: another episode is open, or a
 *                     newer one was opened and closed since.
 */
export type SuspensionWrite =
  | { readonly outcome: 'WRITTEN'; readonly suspensionId: string }
  | { readonly outcome: 'NOT_IN_STATE' }
  | { readonly outcome: 'EPISODE_CHANGED' };

export interface DirectoryFilter {
  capability?: SupplierCapability;
  qualifiedFor?: SupplierCapability;
  status?: SupplierStatusName;
  /** Only these organizations' profiles (FU-019). Absent = no narrowing. */
  organizationIds?: readonly string[];
  cursor?: string;
  limit: number;
}

export interface ReviewQueueFilter {
  state: QualificationStateName;
  capability?: SupplierCapability;
  exclude?: { organizationIds: string[]; submitters: [string, ...string[]] };
  cursor?: string;
  limit: number;
}

@Injectable()
export class SupplierRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Read only the seller's standing dates, all at the same database instant. */
  async isEligibleForOrder(organizationId: string): Promise<boolean> {
    return this.prisma.client.$transaction(
      async (tx) => {
        const asOf = await transactionNow(tx);
        const row = await tx.supplier.findFirst({
          where: { organizationId, status: 'ACTIVE' },
          select: {
            organizationId: true,
            registeredAt: true,
            qualifications: {
              where: { organizationId, capability: 'GOODS_SUPPLY', state: 'APPROVED' },
              select: { submittedAt: true, decidedAt: true },
            },
            suspensions: {
              where: { organizationId },
              orderBy: [{ suspendedAt: 'asc' }, { reinstatedAt: 'asc' }],
              select: { suspendedAt: true, reinstatedAt: true },
            },
          },
        });
        return row?.organizationId === organizationId && hasValidOrderStanding(row, asOf);
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  // -- writes ---------------------------------------------------------------

  /**
   * Creates the profile and its claimed capabilities together.
   *
   * `createMany` for the capabilities rather than a nested create, so the unique
   * index refuses a duplicate as one statement rather than N.
   */
  async createSupplier(tx: ExtendedPrismaClient, input: CreateSupplierInput): Promise<void> {
    await tx.supplier.create({
      data: {
        id: input.id,
        organizationId: input.organizationId,
        displayName: input.displayName,
        registeredBy: input.registeredBy,
        registeredAt: input.registeredAt,
        registeredCorrelationId: input.registeredCorrelationId,
      },
    });

    await tx.supplierCapability.createMany({
      data: input.capabilities.map((row) => ({
        id: row.id,
        supplierId: input.id,
        organizationId: input.organizationId,
        capability: row.capability,
        declaredBy: input.registeredBy,
        // The same instant as the profile it belongs to. A capability declared
        // "later" than the registration that declared it is not a fact anybody
        // meant to record.
        declaredAt: input.registeredAt,
      })),
    });
  }

  async createQualification(
    tx: ExtendedPrismaClient,
    input: CreateQualificationInput,
  ): Promise<QualificationRow> {
    const qualification = await tx.qualification.create({
      data: {
        id: input.id,
        supplierId: input.supplierId,
        organizationId: input.organizationId,
        capability: input.capability,
        statement: input.statement,
        submittedBy: input.submittedBy,
        submittedCorrelationId: input.submittedCorrelationId,
      },
    });

    if (input.evidence.length > 0) {
      await tx.qualificationEvidence.createMany({
        data: input.evidence.map((row) => ({
          id: row.id,
          qualificationId: input.id,
          organizationId: input.organizationId,
          documentId: row.documentId,
          label: row.label,
          attachedBy: input.submittedBy,
        })),
      });
    }

    // Both writes succeeded in this transaction. Avoid an unscoped read after commit.
    return {
      ...qualification,
      evidence: input.evidence.map(({ documentId, label }) => ({ documentId, label })),
    };
  }

  /**
   * Records a decision, exactly once.
   *
   * The `state: 'SUBMITTED'` predicate is the concurrency control: two reviewers
   * deciding the same submission race here, and the loser updates zero rows. The
   * caller turns that into a refusal, which rolls the whole transaction back
   * including its event — so a lost race publishes nothing.
   *
   * Returns the number of rows changed rather than the row, because "did I win"
   * is the only question the caller has at this point.
   *
   * Bind the write to the supplier and organization checked by
   * `assertCanDecideAbout`. The operator may have no active tenant. Compare the
   * persisted submitter with the actor being recorded in the same update.
   */
  async recordDecision(
    tx: ExtendedPrismaClient,
    input: {
      qualificationId: string;
      supplierId: string;
      organizationId: string;
      state: Exclude<QualificationStateName, 'SUBMITTED'>;
      decidedBy: string;
      /** Only for matching submissions recorded under a subject. Never persisted. */
      decidedSubject: string | null;
      decidedAt: Date;
      decidedCorrelationId: string;
      decisionNote: string | null;
      /** The supplier-visible reason; a rejection's only, null for an approval. */
      rejectionReason: string | null;
    },
  ): Promise<number> {
    const changed = await runUnscoped(
      'a qualification is decided by a platform operator from another organization, ' +
        'after assertCanDecideAbout has checked the caller against the supplier that owns it',
      () =>
        tx.qualification.updateMany({
          where: {
            id: input.qualificationId,
            supplierId: input.supplierId,
            organizationId: input.organizationId,
            state: 'SUBMITTED',
            submittedBy: input.decidedSubject
              ? { notIn: [input.decidedBy, input.decidedSubject] }
              : { not: input.decidedBy },
          },
          data: {
            state: input.state,
            decidedBy: input.decidedBy,
            decidedAt: input.decidedAt,
            decidedCorrelationId: input.decidedCorrelationId,
            decisionNote: input.decisionNote,
            rejectionReason: input.rejectionReason,
          },
        }),
    );

    return changed.count;
  }

  /**
   * Opens a suspension episode and flips the denormalised status together —
   * **if** the supplier's suspension history is still the one the caller read.
   *
   * The `status: 'ACTIVE'` predicate makes the pair atomic against a concurrent
   * suspension: only one caller can move the supplier out of `ACTIVE`, so only
   * one episode is ever opened. `ux_suspension_open` is the backstop underneath.
   *
   * `expectedLatestSuspensionId` is the newest episode the caller saw (null for
   * none), and it is compared **after** the status flip, which has locked the
   * supplier row: every write that opens or closes an episode flips the status
   * first, so no episode can be opened or closed between this comparison and
   * the commit. A form read before somebody else suspended and reinstated the
   * supplier names an older episode than the latest, and opens nothing (Codex
   * review of PR 366, finding 2 — the suspend half of it).
   *
   * Unscoped for every statement, and the episode is stamped with the
   * **supplier's** organization rather than the operator's — a suspension is the
   * supplier's own record, and a guard acting for the caller would either match
   * no supplier or refuse the episode outright as an implicit cross-tenant
   * write.
   *
   * The caller throws on anything but `OPENED`, inside its transaction, so the
   * status flip rolls back with it.
   */
  async openSuspension(
    tx: ExtendedPrismaClient,
    input: {
      id: string;
      supplierId: string;
      organizationId: string;
      reason: string;
      suspendedBy: string;
      /** The database's instant for this transaction (D-5). */
      suspendedAt: Date;
      suspendedCorrelationId: string;
      expectedLatestSuspensionId: string | null;
    },
  ): Promise<SuspensionWrite> {
    const reason =
      'a supplier is suspended by a platform operator from another organization, ' +
      'after assertCanDecideAbout has checked the caller against this supplier';

    const changed = await runUnscoped(reason, () =>
      tx.supplier.updateMany({
        where: { id: input.supplierId, status: 'ACTIVE' },
        data: { status: 'SUSPENDED' },
      }),
    );

    if (changed.count === 0) return { outcome: 'NOT_IN_STATE' };

    const latest = await runUnscoped(reason, () =>
      tx.suspension.findFirst({
        where: { supplierId: input.supplierId },
        orderBy: [{ suspendedAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      }),
    );

    if ((latest?.id ?? null) !== input.expectedLatestSuspensionId) {
      return { outcome: 'EPISODE_CHANGED' };
    }

    await runUnscoped(reason, () =>
      tx.suspension.create({
        data: {
          id: input.id,
          supplierId: input.supplierId,
          organizationId: input.organizationId,
          reason: input.reason,
          suspendedBy: input.suspendedBy,
          suspendedAt: input.suspendedAt,
          suspendedCorrelationId: input.suspendedCorrelationId,
        },
      }),
    );

    return { outcome: 'WRITTEN', suspensionId: input.id };
  }

  /**
   * Closes **the named** open episode and returns the supplier to `ACTIVE`.
   *
   * The episode is **stamped, never deleted**: "no destructive cascade may erase
   * suspension history" applies to the ordinary path too, and a reinstatement
   * that removed the row would erase exactly the record somebody will later ask
   * about.
   *
   * `expectedSuspensionId` is the episode the caller decided to lift. It used to
   * be "whichever episode is open now", so a form read during episode A and sent
   * after A was lifted and B opened lifted B with A's explanation (Codex review
   * of PR 366, finding 2). It is compared after the status flip has locked the
   * supplier row, exactly as in {@link openSuspension}, so the open episode
   * cannot change between the comparison and the commit.
   *
   * Unscoped for the same reason `openSuspension` is: the operator lifting the
   * suspension belongs to another organization by rule, and the episode being
   * closed is the supplier's.
   */
  async closeSuspension(
    tx: ExtendedPrismaClient,
    input: {
      supplierId: string;
      expectedSuspensionId: string;
      reinstatedBy: string;
      reinstatedAt: Date;
      reinstatedCorrelationId: string;
      reinstatementNote: string;
    },
  ): Promise<SuspensionWrite> {
    const reason =
      'a suspension is lifted by a platform operator from another organization, ' +
      'after assertCanDecideAbout has checked the caller against this supplier';

    const changed = await runUnscoped(reason, () =>
      tx.supplier.updateMany({
        where: { id: input.supplierId, status: 'SUSPENDED' },
        data: { status: 'ACTIVE' },
      }),
    );

    if (changed.count === 0) return { outcome: 'NOT_IN_STATE' };

    const open = await runUnscoped(reason, () =>
      tx.suspension.findFirst({
        where: { supplierId: input.supplierId, reinstatedAt: null },
        orderBy: { suspendedAt: 'desc' },
        select: { id: true },
      }),
    );

    if (!open) return { outcome: 'NOT_IN_STATE' };
    if (open.id !== input.expectedSuspensionId) return { outcome: 'EPISODE_CHANGED' };

    await runUnscoped(reason, () =>
      tx.suspension.updateMany({
        where: { id: open.id, reinstatedAt: null },
        data: {
          reinstatedBy: input.reinstatedBy,
          reinstatedAt: input.reinstatedAt,
          reinstatedCorrelationId: input.reinstatedCorrelationId,
          reinstatementNote: input.reinstatementNote,
        },
      }),
    );

    return { outcome: 'WRITTEN', suspensionId: open.id };
  }

  // -- reads ----------------------------------------------------------------

  /**
   * Locates a supplier by id, without a tenant scope.
   *
   * The caller checks ownership immediately, and that check answers `404` for
   * another tenant's profile — so a stranger cannot learn that an id exists.
   * Locating it scoped instead would collapse "missing" and "somebody else's"
   * into one answer before anybody could tell them apart.
   */
  async findSupplier(id: string) {
    return runUnscoped('a supplier is located before its owner is checked', () =>
      this.prisma.client.$transaction(
        async (tx) => {
          const asOf = await transactionNow(tx);
          const row = await tx.supplier.findUnique({ where: { id }, include: SUPPLIER_INCLUDE });
          if (!row) return null;
          const owned = belongsTo(row.organizationId);
          return {
            ...row,
            asOf,
            capabilities: row.capabilities.filter(owned),
            qualifications: row.qualifications.filter(owned).map((qualification) => ({
              ...qualification,
              evidence: qualification.evidence.filter(owned),
            })),
            suspensions: row.suspensions.filter(owned),
          };
        },
        { isolationLevel: 'RepeatableRead' },
      ),
    );
  }

  /** The same, by organization — used to refuse a second profile. */
  async findSupplierByOrganization(organizationId: string) {
    return runUnscoped('a duplicate registration is detected before the tenant is trusted', () =>
      this.prisma.client.supplier.findUnique({
        where: { organizationId },
        include: SUPPLIER_INCLUDE,
      }),
    );
  }

  /** One registration per organization. Keep the actor and original correlation in the query. */
  async findRegistration(key: RegistrationKey): Promise<RegistrationReceiptRow | null> {
    return this.prisma.client.supplier.findUnique({
      where: key,
      select: {
        id: true,
        organizationId: true,
        registeredBy: true,
        registeredCorrelationId: true,
        registeredAt: true,
        status: true,
      },
    });
  }

  async findQualification(
    id: string,
    supplier: Pick<Supplier, 'id' | 'organizationId'>,
  ): Promise<(Qualification & Pick<QualificationRow, 'evidence'>) | null> {
    return runUnscoped('a platform review is scoped to the checked supplier organization', () =>
      this.prisma.client.qualification.findUnique({
        where: { id, supplierId: supplier.id, organizationId: supplier.organizationId },
        include: {
          evidence: {
            where: { organizationId: supplier.organizationId },
            select: { documentId: true, label: true },
          },
        },
      }),
    );
  }

  /** Match the original submission across all states, including earlier rejected attempts. */
  async findSubmission(key: SubmissionKey): Promise<SubmissionReceiptRow | null> {
    const matches = await this.prisma.client.qualification.findMany({
      where: {
        ...key,
        supplier: { id: key.supplierId, organizationId: key.organizationId },
      },
      take: RECEIPT_MATCH_LIMIT,
      select: {
        id: true,
        supplierId: true,
        organizationId: true,
        submittedBy: true,
        submittedCorrelationId: true,
        capability: true,
        state: true,
        submittedAt: true,
        supplier: { select: { id: true, organizationId: true, status: true } },
      },
    });
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }

  /** Match the requested side of an episode, including closed and superseded episodes. */
  async findSuspensionReceipt(key: SuspensionKey): Promise<SuspensionReceiptRow | null> {
    const suspending = 'suspendedBy' in key;
    const matches = await runUnscoped(
      'the operator acts outside the supplier tenant, explicitly bound on both episode and supplier',
      () =>
        this.prisma.client.suspension.findMany({
          where: {
            ...key,
            supplier: { id: key.supplierId, organizationId: key.organizationId },
          },
          take: RECEIPT_MATCH_LIMIT,
          select: {
            id: true,
            supplierId: true,
            organizationId: true,
            suspendedAt: true,
            suspendedBy: suspending,
            suspendedCorrelationId: suspending,
            reinstatedBy: !suspending,
            reinstatedCorrelationId: !suspending,
            reinstatedAt: !suspending,
            supplier: { select: { id: true, organizationId: true, status: true } },
          },
        }),
    );
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }

  /** One terminal decision per application. The same correlation id can occur on other applications. */
  async findDecisionReceipt(key: DecisionKey): Promise<DecisionReceiptRow | null> {
    return runUnscoped(
      'the reviewer acts outside the supplier tenant, explicitly bound on both application and supplier',
      () =>
        this.prisma.client.qualification.findUnique({
          where: {
            ...key,
            state: { in: ['APPROVED', 'REJECTED'] },
            decidedAt: { not: null },
            supplier: { id: key.supplierId, organizationId: key.organizationId },
          },
          select: {
            id: true,
            supplierId: true,
            organizationId: true,
            submittedBy: true,
            decidedBy: true,
            decidedCorrelationId: true,
            decidedAt: true,
            capability: true,
            state: true,
            supplier: { select: { id: true, organizationId: true, status: true } },
          },
        }),
    );
  }

  /**
   * Serialize submissions even when there is no qualification yet. Read the
   * history in a separate statement after the lock wait (READ COMMITTED).
   * Raw queries bypass the tenant guard, so bind the authenticated tenant here.
   */
  async lockSupplierForSubmission(
    tx: ExtendedPrismaClient,
    supplierId: string,
    organizationId: string,
  ): Promise<SubmissionSupplier | null> {
    const [supplier] = await tx.$queryRaw<SubmissionSupplier[]>`
      SELECT "id", "organization_id" AS "organizationId", "status"::text AS "status"
      FROM "supplier"
      WHERE "id" = ${supplierId} AND "organization_id" = ${organizationId}
      FOR NO KEY UPDATE
    `;
    return supplier ?? null;
  }

  async findQualificationStates(
    tx: ExtendedPrismaClient,
    scope: QualificationScope,
  ): Promise<{ state: QualificationStateName }[]> {
    return tx.qualification.groupBy({ by: ['state'], where: scope });
  }

  /** Check every rejection without loading any previous documents or private notes. */
  async hasRejectedEvidence(
    tx: ExtendedPrismaClient,
    scope: QualificationScope,
    documentIds: string[],
  ): Promise<boolean> {
    const match = await tx.qualification.findFirst({
      where: {
        ...scope,
        state: 'REJECTED',
        evidence: {
          some: { organizationId: scope.organizationId, documentId: { in: documentIds } },
        },
      },
      select: { id: true },
    });
    return match !== null;
  }

  /**
   * The public directory. Cross-tenant by design.
   *
   * Keyset pagination on `(id)` rather than an offset: the set grows, and an
   * offset silently skips or duplicates rows when it does
   * (`packages/contracts/src/common/pagination.ts`).
   *
   * A batch of SQL candidates can contain invalid goods histories. Count
   * only verified rows toward both the page and its one-row lookahead, and
   * scan subsequent batches in the same snapshot using the last candidate's id.
   *
   * `qualifiedFor` therefore *implies* `status: ACTIVE`. The contradictory
   * combination — `?status=SUSPENDED&qualifiedFor=WORKSHOP_SERVICE` — cannot
   * arrive here: `searchSuppliersQuerySchema` refuses it with a 400 that says
   * why, rather than letting one filter silently overwrite the other and answer
   * a question nobody asked.
   */
  async searchDirectory(filter: DirectoryFilter): Promise<DirectoryRow[]> {
    const status = filter.qualifiedFor
      ? { status: 'ACTIVE' as const }
      : filter.status
        ? { status: filter.status }
        : {};

    const goods = filter.qualifiedFor === 'GOODS_SUPPLY';
    const organizationId =
      filter.organizationIds?.length === 1 ? filter.organizationIds[0] : undefined;
    const take = filter.limit + 1;
    return runUnscoped(
      'the supplier directory is an explicitly cross-tenant catalogue (docs/04 § 4.10); ' +
        'the projection in views.ts carries catalogue-safe fields only',
      () =>
        this.prisma.client.$transaction(
          async (tx) => {
            const asOf = await transactionNow(tx);
            const where: Prisma.SupplierWhereInput = {
              ...status,
              ...(filter.capability
                ? { capabilities: { some: { capability: filter.capability } } }
                : {}),
              ...(filter.qualifiedFor && {
                qualifications: {
                  some: {
                    capability: filter.qualifiedFor,
                    state: 'APPROVED',
                    ...(goods && { decidedAt: { lte: asOf } }),
                  },
                },
              }),
              // A negative relation filter is safe only when we can bind it
              // to the seller's tenant. Otherwise check ownership per row.
              ...(goods &&
                organizationId && {
                  suspensions: {
                    none: {
                      organizationId,
                      OR: [{ reinstatedAt: null }, { reinstatedAt: { gt: asOf } }],
                    },
                  },
                }),
              ...(filter.organizationIds && {
                organizationId: { in: [...filter.organizationIds] },
              }),
            };
            const rows: DirectoryRow[] = [];
            let cursor = filter.cursor;
            while (rows.length < take) {
              const batch = await tx.supplier.findMany({
                where: { ...where, ...(cursor && { id: { gt: cursor } }) },
                select: DIRECTORY_SELECT,
                orderBy: { id: 'asc' },
                take,
              });
              for (const candidate of batch) {
                cursor = candidate.id;
                const owned = belongsTo(candidate.organizationId);
                const row = {
                  ...candidate,
                  asOf,
                  capabilities: candidate.capabilities.filter(owned),
                  qualifications: candidate.qualifications.filter(owned),
                  suspensions: candidate.suspensions.filter(owned),
                };
                if (
                  filter.capability &&
                  !row.capabilities.some((c) => c.capability === filter.capability)
                )
                  continue;
                if (
                  filter.qualifiedFor &&
                  !currentlyQualifiedFor(row).includes(filter.qualifiedFor)
                )
                  continue;
                rows.push(row);
                if (rows.length === take) break;
              }
              if (batch.length < take) break;
            }
            return rows;
          },
          { isolationLevel: 'RepeatableRead' },
        ),
    );
  }

  /**
   * One organization's standing as it is right now: the same selection as one
   * snapshot item (`row`, `null` when the organization has no supplier profile),
   * plus when its GOODS_SUPPLY qualification was last approved.
   */
  async findStandingOf(organizationId: string) {
    return runUnscoped(
      'construction-service or procurement-service asks for one organizations current standing ' +
        'at the moment a bid, an invitation or a quotation is decided (ADR-061 § 4, ADR-070 § 7); ' +
        'identifiers and instants only, caller checked in access.ts',
      () =>
        // One REPEATABLE READ snapshot for both: `asOf` is the transaction's start
        // (`now()`), taken no later than the snapshot, so the standing returned is at
        // least as new as the instant it claims. Two separate reads could report an
        // instant that no state ever had (a suspension committed between them).
        this.prisma.client.$transaction(
          async (tx) => {
            const instant = await tx.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
            const asOf = instant[0]?.now;
            if (!(asOf instanceof Date)) throw new Error('now() returned no timestamp');
            const row = await tx.supplier.findUnique({
              where: { organizationId },
              select: {
                organizationId: true,
                qualifications: {
                  where: { capability: 'CONTRACTING', state: 'APPROVED' },
                  select: { decidedAt: true },
                  orderBy: { decidedAt: 'desc' },
                  take: 1,
                },
                suspensions: {
                  select: { id: true, suspendedAt: true, reinstatedAt: true },
                  orderBy: [{ suspendedAt: 'asc' }, { id: 'asc' }],
                },
              },
            });
            // procurement-service's capability (ADR-070 § 7), in the same snapshot.
            const goodsSupply = await tx.qualification.findFirst({
              where: {
                supplier: { organizationId },
                capability: 'GOODS_SUPPLY',
                state: 'APPROVED',
              },
              select: { decidedAt: true },
              orderBy: { decidedAt: 'desc' },
            });
            return { asOf, row, goodsSupplyApprovedAt: goodsSupply?.decidedAt ?? null };
          },
          { isolationLevel: 'RepeatableRead' },
        ),
    );
  }

  /** The database's own instant (never the application's clock). */
  async databaseInstant(): Promise<Date> {
    const rows = await this.prisma.client.$queryRaw<
      { now: Date }[]
    >`SELECT clock_timestamp() AS now`;
    const now = rows[0]?.now;
    if (!(now instanceof Date)) throw new Error('clock_timestamp() returned no timestamp');
    return now;
  }

  /**
   * One page of every supplier that has anything to say about standing: an
   * approved CONTRACTING qualification, or any suspension episode (closed ones
   * included, so a stale `SUPPLIER_SUSPENDED` replayed later converges with its
   * `SUPPLIER_REINSTATED`). Keyset on the supplier id.
   *
   * Cross-tenant by nature — a snapshot of the whole directory's standing for the
   * one service allowed to ask (`assertCallerIsConstructionService`). Selects
   * identifiers and instants only: nothing a decision or a suspension wrote in
   * words, no evidence, no name.
   */
  async listStandingSnapshot(filter: { cursor?: string; limit: number }) {
    return runUnscoped(
      'construction-service bootstraps the contractor-standing read model from the whole ' +
        'directory (ADR-061 § 4); identifiers and instants only, caller checked in access.ts',
      () =>
        this.prisma.client.supplier.findMany({
          where: {
            OR: [
              { qualifications: { some: { capability: 'CONTRACTING', state: 'APPROVED' } } },
              { suspensions: { some: {} } },
            ],
            ...(filter.cursor ? { id: { gt: filter.cursor } } : {}),
          },
          select: {
            id: true,
            organizationId: true,
            qualifications: {
              where: { capability: 'CONTRACTING', state: 'APPROVED' },
              select: { decidedAt: true },
              orderBy: { decidedAt: 'desc' },
              take: 1,
            },
            suspensions: {
              select: { id: true, suspendedAt: true, reinstatedAt: true },
              orderBy: [{ suspendedAt: 'asc' }, { id: 'asc' }],
            },
          },
          orderBy: { id: 'asc' },
          take: filter.limit + 1,
        }),
    );
  }

  /**
   * The platform review queue. Cross-tenant, and platform-only by `access.ts`.
   *
   * It returns the private qualification view, evidence identifiers included,
   * which is why the role check in front of it is the narrow one.
   */
  async listForReview(filter: ReviewQueueFilter) {
    // Exclude conflicts before the limit + 1 lookahead, including the owning
    // supplier checked by decide() as well as the qualification's tenant.
    const { exclude } = filter;
    const organizationId = exclude?.organizationIds.length
      ? { notIn: exclude.organizationIds }
      : undefined;
    return runUnscoped(
      'a platform reviewer may review submissions across supplier organizations ' +
        '(docs/09 § 9.3 platform scope); restricted to SYSTEM_ADMIN and UNION_ADMIN',
      () =>
        this.prisma.client.qualification.findMany({
          where: {
            state: filter.state,
            ...(organizationId ? { organizationId, supplier: { organizationId } } : {}),
            ...(exclude ? { submittedBy: { notIn: exclude.submitters } } : {}),
            ...(filter.capability ? { capability: filter.capability } : {}),
            ...(filter.cursor ? { id: { gt: filter.cursor } } : {}),
          },
          include: {
            evidence: { select: { documentId: true, label: true } },
            supplier: {
              select: { id: true, organizationId: true, displayName: true, status: true },
            },
          },
          orderBy: { id: 'asc' },
          take: filter.limit + 1,
        }),
    );
  }
}
