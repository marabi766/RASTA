import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { PrismaService, ExtendedPrismaClient } from '../prisma/prisma.service';
import type { EventPublisher } from '../events/publisher';
import type {
  QualificationScope,
  SupplierRepository,
  SuspensionWrite,
} from './supplier.repository';
import type { SupplierCapability } from './capabilities';
import type { QualificationStateName } from './qualification.state-machine';
import type { SupplierStatusName } from './suspension.state-machine';

/**
 * In-memory stand-ins for the three collaborators the domain services take.
 *
 * ## Why these exist rather than a mocking library
 *
 * The behaviour worth testing without a database is the **order of the checks**:
 * that a decision is refused for the caller's organization before anything is
 * written, that a lost race publishes nothing, that a rejection's private note
 * never reaches the payload. All three are properties of the service, not of
 * Prisma, and a mock configured per test would let a service that skipped a
 * check still pass by returning whatever the test happened to stub.
 *
 * So {@link FakeRepository} holds real state and answers from it, and
 * {@link FakePrisma} models the one property of a transaction these services
 * depend on: **an exception discards everything written inside it**, events
 * included. Without that, "a lost race publishes nothing" would be asserted
 * against a fake that could not have rolled anything back.
 *
 * This file is not a `.spec.ts` because two suites use it. It carries no
 * assertions and nothing outside `src/supplier/*.spec.ts` imports it.
 */

export interface FakeQualification {
  id: string;
  supplierId: string;
  organizationId: string;
  capability: SupplierCapability;
  state: QualificationStateName;
  statement: string | null;
  submittedBy: string;
  submittedAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  decidedCorrelationId: string | null;
  decisionNote: string | null;
  rejectionReason: string | null;
  evidence: { documentId: string; label: string | null }[];
}

export interface FakeSupplier {
  id: string;
  organizationId: string;
  displayName: string;
  status: SupplierStatusName;
  registeredBy: string;
  registeredAt: Date;
  capabilities: { capability: SupplierCapability }[];
  qualifications: FakeQualification[];
  suspensions: {
    id: string;
    reason: string;
    suspendedBy: string;
    suspendedAt: Date;
    reinstatedBy: string | null;
    reinstatedAt: Date | null;
    reinstatementNote: string | null;
  }[];
}

export interface EnqueuedEvent {
  eventName: string;
  aggregateId: string;
  organizationId: string;
  payload: Record<string, unknown>;
}

/**
 * A transaction that actually rolls back.
 *
 * The events buffer is the point: `enqueue` appends to a pending list, and only
 * a transaction that returns normally moves that list into `committed`. A
 * service that threw after enqueuing — which is exactly what a lost race does —
 * leaves `committed` untouched, and the assertion "publishes nothing" means
 * something.
 */
export class FakePrisma {
  readonly committed: EnqueuedEvent[] = [];
  pending: EnqueuedEvent[] = [];

  /**
   * The instant `SELECT now()` returns inside a fake transaction.
   *
   * Fixed rather than `new Date()`, and settable, so a unit test can assert
   * what the D-5 change actually guarantees: that the row and the event it
   * announces carry **one** value taken once per transaction. A moving clock
   * here would make "the same instant" pass by luck.
   */
  transactionInstant = new Date('2026-03-01T12:00:00.000Z');

  async transaction<T>(fn: (tx: ExtendedPrismaClient) => Promise<T>): Promise<T> {
    this.pending = [];
    try {
      // `transactionNow()` reads the database clock, so the fake transaction
      // has to answer that query. Returning a Date rather than nothing keeps
      // the unit suites exercising the real service code path (D-5) instead of
      // a branch that only exists for tests.
      const tx = {
        $queryRawUnsafe: async () => [{ now: this.transactionInstant }],
      } as unknown as ExtendedPrismaClient;
      const result = await fn(tx);
      this.committed.push(...this.pending);
      return result;
    } finally {
      this.pending = [];
    }
  }

  asPrismaService(): PrismaService {
    return this as unknown as PrismaService;
  }
}

export class FakeEvents {
  constructor(private readonly prisma: FakePrisma) {}

  async enqueue(_tx: ExtendedPrismaClient, input: EnqueuedEvent): Promise<void> {
    this.prisma.pending.push(input);
  }

  asEventPublisher(): EventPublisher {
    return this as unknown as EventPublisher;
  }
}

/**
 * A repository backed by a plain array.
 *
 * `recordDecision`, `openSuspension` and `closeSuspension` reproduce the
 * conditional predicates the real ones use — `state: 'SUBMITTED'`,
 * `status: 'ACTIVE'`, `status: 'SUSPENDED'` — because those predicates are what
 * decides a race, and a fake that ignored them would make the race tests
 * vacuous. `raceOn` forces the losing side without needing two processes.
 */
export class FakeRepository {
  readonly suppliers: FakeSupplier[] = [];
  /** Set to make the next matching conditional write behave as the loser. */
  raceOn: 'decision' | 'suspend' | 'reinstate' | null = null;

  add(supplier: FakeSupplier): FakeSupplier {
    this.suppliers.push(supplier);
    return supplier;
  }

  async findSupplier(id: string) {
    return this.suppliers.find((row) => row.id === id) ?? null;
  }

  async findSupplierByOrganization(organizationId: string) {
    return this.suppliers.find((row) => row.organizationId === organizationId) ?? null;
  }

  async findQualification(
    id: string,
    supplier: Pick<FakeSupplier, 'id' | 'organizationId'>,
  ): Promise<FakeQualification | null> {
    const owner = this.suppliers.find(
      (row) => row.id === supplier.id && row.organizationId === supplier.organizationId,
    );
    return (
      owner?.qualifications.find(
        (row) =>
          row.id === id &&
          row.supplierId === supplier.id &&
          row.organizationId === supplier.organizationId,
      ) ?? null
    );
  }

  async lockSupplierForSubmission(
    _tx: ExtendedPrismaClient,
    supplierId: string,
    organizationId: string,
  ): Promise<FakeSupplier | null> {
    return (
      this.suppliers.find(
        (row) => row.id === supplierId && row.organizationId === organizationId,
      ) ?? null
    );
  }

  private history(scope: QualificationScope): FakeQualification[] {
    const supplier = this.suppliers.find(
      (row) => row.id === scope.supplierId && row.organizationId === scope.organizationId,
    );
    return (supplier?.qualifications ?? []).filter(
      (row) => row.organizationId === scope.organizationId && row.capability === scope.capability,
    );
  }

  async findQualificationStates(
    _tx: ExtendedPrismaClient,
    scope: QualificationScope,
  ): Promise<{ state: QualificationStateName }[]> {
    return this.history(scope).map(({ state }) => ({ state }));
  }

  async hasRejectedEvidence(
    _tx: ExtendedPrismaClient,
    scope: QualificationScope,
    documentIds: string[],
  ): Promise<boolean> {
    return this.history(scope).some(
      (row) =>
        row.state === 'REJECTED' &&
        row.evidence.some((item) => documentIds.includes(item.documentId)),
    );
  }

  /**
   * Reproduces the one behaviour the real one has that a test depends on: the
   * unique organization index. A second profile for one organization raises the
   * same Prisma `P2002` the database would, so the service's `isUniqueViolation`
   * branch is exercised rather than assumed.
   */
  async createSupplier(
    _tx: ExtendedPrismaClient,
    input: {
      id: string;
      organizationId: string;
      displayName: string;
      registeredBy: string;
      capabilities: { capability: SupplierCapability }[];
    },
  ): Promise<void> {
    if (this.suppliers.some((row) => row.organizationId === input.organizationId)) {
      throw Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: { target: 'supplier_organization_id_key' },
      });
    }

    this.suppliers.push({
      id: input.id,
      organizationId: input.organizationId,
      displayName: input.displayName,
      status: 'ACTIVE',
      registeredBy: input.registeredBy,
      registeredAt: new Date(),
      capabilities: input.capabilities.map((row) => ({ capability: row.capability })),
      qualifications: [],
      suspensions: [],
    });
  }

  /**
   * The directory, filtered the way the real query filters.
   *
   * `qualifiedFor` implies `status: 'ACTIVE'` here exactly as it does in SQL —
   * without that, "a suspended supplier is excluded before pagination" would be
   * asserted against a fake that never excluded anything.
   */
  async searchDirectory(filter: {
    capability?: SupplierCapability;
    qualifiedFor?: SupplierCapability;
    status?: SupplierStatusName;
    organizationIds?: readonly string[];
    cursor?: string;
    limit: number;
  }) {
    const status = filter.qualifiedFor ? 'ACTIVE' : filter.status;
    const organizations = filter.organizationIds ? new Set(filter.organizationIds) : undefined;

    return this.suppliers
      .filter((row) => (status ? row.status === status : true))
      .filter((row) =>
        filter.capability
          ? row.capabilities.some((cap) => cap.capability === filter.capability)
          : true,
      )
      .filter((row) =>
        filter.qualifiedFor
          ? row.qualifications.some(
              (q) => q.capability === filter.qualifiedFor && q.state === 'APPROVED',
            )
          : true,
      )
      .filter((row) => (organizations ? organizations.has(row.organizationId) : true))
      .filter((row) => (filter.cursor ? row.id > filter.cursor : true))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, filter.limit + 1);
  }

  async createQualification(
    _tx: ExtendedPrismaClient,
    input: {
      id: string;
      supplierId: string;
      organizationId: string;
      capability: SupplierCapability;
      statement: string | null;
      submittedBy: string;
      evidence: { documentId: string; label: string | null }[];
    },
  ): Promise<FakeQualification> {
    const supplier = this.suppliers.find(
      (row) => row.id === input.supplierId && row.organizationId === input.organizationId,
    );
    if (!supplier) throw new Error('Supplier missing in submission fixture');
    const qualification: FakeQualification = {
      id: input.id,
      supplierId: input.supplierId,
      organizationId: input.organizationId,
      capability: input.capability,
      state: 'SUBMITTED',
      statement: input.statement,
      submittedBy: input.submittedBy,
      submittedAt: new Date(),
      decidedBy: null,
      decidedAt: null,
      decidedCorrelationId: null,
      decisionNote: null,
      rejectionReason: null,
      evidence: input.evidence.map((item) => ({
        documentId: item.documentId,
        label: item.label,
      })),
    };
    supplier.qualifications.push(qualification);
    return qualification;
  }

  async recordDecision(
    _tx: ExtendedPrismaClient,
    input: Parameters<SupplierRepository['recordDecision']>[1],
  ): Promise<number> {
    if (this.raceOn === 'decision') return 0;

    const row = await this.findQualification(input.qualificationId, {
      id: input.supplierId,
      organizationId: input.organizationId,
    });
    if (
      !row ||
      row.state !== 'SUBMITTED' ||
      row.submittedBy === input.decidedBy ||
      row.submittedBy === input.decidedSubject
    ) {
      return 0;
    }

    row.state = input.state;
    row.decidedBy = input.decidedBy;
    row.decidedAt = input.decidedAt;
    row.decidedCorrelationId = input.decidedCorrelationId;
    row.decisionNote = input.decisionNote;
    row.rejectionReason = input.rejectionReason;
    return 1;
  }

  async openSuspension(
    _tx: ExtendedPrismaClient,
    input: {
      id: string;
      supplierId: string;
      reason: string;
      suspendedBy: string;
      expectedLatestSuspensionId: string | null;
    },
  ): Promise<SuspensionWrite> {
    if (this.raceOn === 'suspend') return { outcome: 'NOT_IN_STATE' };

    const supplier = this.suppliers.find((row) => row.id === input.supplierId);
    if (!supplier || supplier.status !== 'ACTIVE') return { outcome: 'NOT_IN_STATE' };

    // The real comparison: the newest episode, after the status check. (The
    // real one has flipped the status already and its transaction rolls it
    // back; this one simply does not flip it.)
    if ((supplier.suspensions[0]?.id ?? null) !== input.expectedLatestSuspensionId) {
      return { outcome: 'EPISODE_CHANGED' };
    }

    supplier.status = 'SUSPENDED';
    supplier.suspensions.unshift({
      id: input.id,
      reason: input.reason,
      suspendedBy: input.suspendedBy,
      suspendedAt: new Date(),
      reinstatedBy: null,
      reinstatedAt: null,
      reinstatementNote: null,
    });
    return { outcome: 'WRITTEN', suspensionId: input.id };
  }

  async closeSuspension(
    _tx: ExtendedPrismaClient,
    input: {
      supplierId: string;
      expectedSuspensionId: string;
      reinstatedBy: string;
      reinstatedAt: Date;
      reinstatementNote: string;
    },
  ): Promise<SuspensionWrite> {
    if (this.raceOn === 'reinstate') return { outcome: 'NOT_IN_STATE' };

    const supplier = this.suppliers.find((row) => row.id === input.supplierId);
    if (!supplier || supplier.status !== 'SUSPENDED') return { outcome: 'NOT_IN_STATE' };

    const open = supplier.suspensions.find((row) => row.reinstatedAt === null);
    if (!open) return { outcome: 'NOT_IN_STATE' };
    if (open.id !== input.expectedSuspensionId) return { outcome: 'EPISODE_CHANGED' };

    supplier.status = 'ACTIVE';
    open.reinstatedBy = input.reinstatedBy;
    open.reinstatedAt = input.reinstatedAt;
    open.reinstatementNote = input.reinstatementNote;
    return { outcome: 'WRITTEN', suspensionId: open.id };
  }

  asRepository(): SupplierRepository {
    return this as unknown as SupplierRepository;
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export const PARTS_ENV = {
  RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'sample', modules: ['parts'] }),
};

export const SUPPLIER_ORG = 'ORG-SUPPLIER';
export const OTHER_ORG = 'ORG-OTHER';

export function aSupplier(overrides: Partial<FakeSupplier> = {}): FakeSupplier {
  return {
    id: 'SUP_1',
    organizationId: SUPPLIER_ORG,
    displayName: 'A workshop',
    status: 'ACTIVE',
    registeredBy: 'USR_OWNER',
    registeredAt: new Date('2026-01-01T00:00:00.000Z'),
    capabilities: [{ capability: 'WORKSHOP_SERVICE' }],
    qualifications: [],
    suspensions: [],
    ...overrides,
  };
}

export function aQualification(overrides: Partial<FakeQualification> = {}): FakeQualification {
  return {
    id: 'QLF_1',
    supplierId: 'SUP_1',
    organizationId: SUPPLIER_ORG,
    capability: 'WORKSHOP_SERVICE',
    state: 'SUBMITTED',
    statement: null,
    submittedBy: 'USR_OWNER',
    submittedAt: new Date('2026-02-01T00:00:00.000Z'),
    decidedBy: null,
    decidedAt: null,
    decidedCorrelationId: null,
    decisionNote: null,
    rejectionReason: null,
    evidence: [],
    ...overrides,
  };
}

function context(overrides: Partial<RequestContext>): RequestContext {
  return {
    requestId: 'req-1',
    correlationId: 'corr-1',
    authType: 'USER',
    roles: [],
    startedAt: 0,
    ...overrides,
  } as RequestContext;
}

/** Runs `fn` as a platform operator belonging to `organizationId`. */
export function asOperatorOf<T>(organizationId: string, fn: () => T): T {
  return runWithContext(
    context({
      organizationId,
      userId: 'USR_OPERATOR',
      platformUserId: true,
      subject: 'sub-operator',
      roles: ['UNION_ADMIN'],
    }),
    fn,
  );
}

/** Runs `fn` as the supplier's own organization. */
export function asOwner<T>(fn: () => T, roles: string[] = ['SUPPLIER']): T {
  return runWithContext(
    context({
      organizationId: SUPPLIER_ORG,
      userId: 'USR_OWNER',
      platformUserId: true,
      subject: 'sub-owner',
      roles,
    }),
    fn,
  );
}

export function asRole<T>(organizationId: string, roles: string[], fn: () => T): T {
  return runWithContext(
    context({ organizationId, userId: 'USR_ACTOR', platformUserId: true, roles }),
    fn,
  );
}

export function asService<T>(
  callerService: string,
  fn: () => Promise<T>,
  organizationId?: string,
): Promise<T> {
  return runWithContext(
    context({
      authType: 'SERVICE',
      callerService,
      organizationIds: [],
      ...(organizationId ? { organizationId } : {}),
    }),
    fn,
  );
}
