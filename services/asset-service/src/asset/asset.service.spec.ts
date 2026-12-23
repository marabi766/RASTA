import { restrictedAssetDossier } from '@rasta/config';
import type { DocumentLookup, ResolvedDocument } from './document-lookup';
import {
  RastaError,
  currentUnscopedReason,
  isUnscoped,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import { AssetService } from './asset.service';
import type { AssetRepository } from './asset.repository';
import { ASSET_EVENTS } from './events';
import { AssetController } from './asset.controller';
import {
  updateAssetSchema,
  type CreateAssetDto,
  type TransferAssetDto,
  type UpdateAssetDto,
} from './dto';
import type { ClearanceAnswer, TransferClearance, WorkOwner } from './transfer-clearance';
import { transferClearanceTotal } from '../observability/metrics';
import { createInsuranceService } from '../insurance/insurance.service';

/**
 * Asset service behaviour, with the repository stubbed.
 *
 * The cases here are the ones where a mistake is a safety, security or
 * integrity defect rather than a cosmetic one: the invariant that an asset
 * cannot be commissioned without a complete dossier, the serial-number check
 * that must not leak another tenant's fleet, and the transfer that has to move
 * a machine's whole history with it.
 */

const DEH1 = 'ORG-DEH-0001';
const DEH2 = 'ORG-DEH-0002';
const ASSET_ID = 'AST_01JASSET0000000000000001';

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    correlationId: 'CORR_1',
    requestId: 'REQ_1',
    organizationId: DEH1,
    userId: 'USR-SEED-DEHYARI-ADMIN',
    roles: ['FLEET_MANAGER'],
    organizationIds: [],
    authType: 'USER',
    startedAt: 0,
    ...overrides,
  };
}

function assetRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ASSET_ID,
    organizationId: DEH1,
    assetTag: 'D1-TRK-001',
    name: 'کامیون حمل زباله',
    type: 'GARBAGE_TRUCK',
    manufacturer: null,
    model: null,
    serialNumber: 'CHASSIS-1',
    manufactureYear: null,
    status: 'ACTIVE',
    commissionedAt: new Date(0),
    decommissionedAt: null,
    decommissionedReason: null,
    specifications: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    createdBy: 'SEED',
    updatedBy: 'SEED',
    version: 1,
    ownershipGeneration: 0,
    deletedAt: null,
    ...overrides,
  };
}

function policyRow(validTo: Date) {
  return {
    id: 'INS_1',
    policyNumber: 'POL-1',
    insurerName: 'بیمه نمونه',
    coverage: 'THIRD_PARTY',
    premiumMinor: 1000n,
    insuredValueMinor: null,
    validFrom: new Date(0),
    validTo,
    status: 'ACTIVE',
  };
}

interface Harness {
  service: AssetService;
  repository: jest.Mocked<AssetRepository>;
  enqueued: Array<{ eventName: string; payload: Record<string, unknown> }>;
  timeline: Array<Record<string, unknown>>;
  updates: Array<Record<string, unknown>>;
  tx: TxMock;
  clearance: FakeClearance;
  documents: FakeDocuments;
}

/**
 * The owners of the machine's work (ADR-062), answering from a script.
 * Clear by default; `answers` replaces an owner's answer, and a function is
 * called so it can throw.
 */
interface FakeClearance extends TransferClearance {
  asked: WorkOwner[];
  released: WorkOwner[];
  clock: number;
}

function fakeClearance(
  answers: Partial<Record<WorkOwner, ClearanceAnswer | (() => Promise<ClearanceAnswer>)>> = {},
): FakeClearance {
  const fake: FakeClearance = {
    fenceTtlSeconds: 600,
    asked: [],
    released: [],
    clock: 0,
    now: () => fake.clock,
    ask: async (owner, organizationId, assetId, fenceId) => {
      expect(organizationId).toBe(DEH1);
      expect(assetId).toBe(ASSET_ID);
      expect(fenceId).toMatch(/^TRF_[0-9A-Z]{26}$/);
      fake.asked.push(owner);
      const answer = answers[owner];
      if (typeof answer === 'function') return answer();
      return answer ?? { clear: true };
    },
    release: async (owner) => {
      fake.released.push(owner);
    },
  };
  return fake;
}

interface TxMock {
  asset: { create: jest.Mock; updateMany: jest.Mock };
  assetTransfer: { create: jest.Mock; updateMany: jest.Mock };
  assetLocation: { updateMany: jest.Mock };
  assetDocumentRef: { create: jest.Mock; updateMany: jest.Mock };
  assetTimelineEntry: { updateMany: jest.Mock };
  insurancePolicy: { updateMany: jest.Mock };
  insuranceClaim: { updateMany: jest.Mock };
  technicalInspection: { updateMany: jest.Mock };
}

/**
 * document-service as asset-service asks it about a document (EXP-002 slice 7).
 * By default the document is the asker's own, registered, with no owner
 * reference; a test replaces `answer` to say otherwise.
 */
interface FakeDocuments extends DocumentLookup {
  asked: Array<{ documentId: string; organizationId: string }>;
  answer: (documentId: string, organizationId: string) => Promise<ResolvedDocument | null>;
}

function fakeDocuments(): FakeDocuments {
  const fake: FakeDocuments = {
    asked: [],
    answer: async (documentId, organizationId) => ({
      id: documentId,
      organizationId,
      status: 'REGISTERED',
      documentClass: 'OTHER',
      ownerResourceType: null,
      ownerResourceId: null,
    }),
    find: async (documentId, organizationId) => {
      fake.asked.push({ documentId, organizationId });
      return fake.answer(documentId, organizationId);
    },
  };
  return fake;
}

function harness(
  overrides: Partial<Record<string, unknown>> = {},
  clearance: FakeClearance = fakeClearance(),
): Harness {
  const enqueued: Harness['enqueued'] = [];
  const timeline: Harness['timeline'] = [];
  const updates: Harness['updates'] = [];

  const tx = {
    asset: {
      create: jest.fn((args: { data: Record<string, unknown> }) => assetRow(args.data)),
      updateMany: jest.fn((args: { data: Record<string, unknown> }) => {
        updates.push(args.data);
        return { count: 1 };
      }),
    },
    assetTransfer: { create: jest.fn(), updateMany: jest.fn() },
    insurancePolicy: { updateMany: jest.fn() },
    insuranceClaim: { updateMany: jest.fn() },
    technicalInspection: { updateMany: jest.fn() },
    assetLocation: { create: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn() },
    assetDocumentRef: { create: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn() },
    assetTimelineEntry: {
      create: jest.fn((args: { data: Record<string, unknown> }) => {
        timeline.push(args.data);
        return args.data;
      }),
      updateMany: jest.fn(),
    },
    processedEvent: { create: jest.fn() },
  };

  const repository = {
    client: {
      assetTimelineEntry: { findMany: jest.fn(async () => timeline) },
      assetDocumentRef: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
      assetLocation: { findFirst: jest.fn(async () => null) },
    },
    transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    enqueueEvent: jest.fn(
      async (_tx: unknown, input: { eventName: string; payload: Record<string, unknown> }) => {
        enqueued.push({ eventName: input.eventName, payload: input.payload });
        return 'EVT_1';
      },
    ),
    findById: jest.fn(async () => assetRow()),
    // Every status write is a compare-and-set. The data is recorded where the
    // tests look for it, and one row matches unless a test says otherwise.
    compareAndSetStatus: jest.fn(
      async (_tx: unknown, _id: string, _expected: string, data: Record<string, unknown>) => {
        updates.push(data);
        return 1;
      },
    ),
    ownershipGeneration: jest.fn(async () => 0),
    databaseClock: jest.fn(async () => new Date('2026-09-25T12:00:00.000Z')),
    lockAsset: jest.fn(async () => ({ status: 'ACTIVE' })),
    hasOpenClaims: jest.fn(async () => false),
    findBySerialNumber: jest.fn(async () => null),
    findByAssetTag: jest.fn(async () => null),
    findActivePolicy: jest.fn(async () => null),
    findLatestInspection: jest.fn(async () => null),
    findOrganizationRef: jest.fn(async () => ({
      id: DEH2,
      name: 'دهیاری نمونه دو',
      status: 'ACTIVE',
    })),
    list: jest.fn(async () => ({ items: [], nextCursor: null, hasMore: false })),
    listTimeline: jest.fn(async () => ({ items: [], nextCursor: null, hasMore: false })),
    costSummary: jest.fn(async () => []),
    countTransfers: jest.fn(async () => 0),
    findNearby: jest.fn(async () => []),
    setLocationPoint: jest.fn(),
    readCoordinate: jest.fn(async () => null),
    ...overrides,
  } as unknown as jest.Mocked<AssetRepository>;

  // The re-read after a compare-and-set sees the write, as it would in the
  // database: the row the lookup returns, with the last update applied.
  const lookup = repository.findById;
  repository.findById = jest.fn(async (...args: Parameters<AssetRepository['findById']>) => {
    const row = await lookup(...args);
    if (!row || args[1] === undefined || updates.length === 0) return row;
    // `{ increment: n }` is Prisma's atomic add: the database returns the sum.
    const applied = Object.fromEntries(
      Object.entries(updates.at(-1) as Record<string, unknown>).map(([key, value]) => [
        key,
        value && typeof value === 'object' && 'increment' in value
          ? Number((row as Record<string, unknown>)[key]) + Number(value.increment)
          : value,
      ]),
    );
    return { ...row, ...applied };
  }) as never;

  const documents = fakeDocuments();
  return {
    service: new AssetService(repository, undefined, clearance, documents),
    repository,
    enqueued,
    timeline,
    updates,
    tx: tx as unknown as TxMock,
    clearance,
    documents,
  };
}

const run = <T>(fn: () => Promise<T>, ctx: Partial<RequestContext> = {}): Promise<T> =>
  runWithContext(context(ctx), fn);

const CREATE: CreateAssetDto = {
  name: 'لودر',
  type: 'LOADER',
  specifications: {},
};

describe('AssetService', () => {
  describe('registration', () => {
    it('registers an asset as REGISTERED, not ACTIVE', async () => {
      const h = harness();
      const created = await run(() => h.service.create(CREATE));

      // Registration is paperwork, not commissioning. An asset that went
      // straight to ACTIVE would be dispatchable before anyone checked whether
      // it is insured.
      expect(created.status).toBe('REGISTERED');
      expect(h.enqueued.map((e) => e.eventName)).toEqual([ASSET_EVENTS.ASSET_CREATED]);
    });

    it('scopes the new asset to the caller organization, not to a body field', async () => {
      const h = harness();
      await run(() => h.service.create(CREATE), { organizationId: DEH2 });

      expect(h.enqueued[0]?.payload.organizationId).toBe(DEH2);
    });

    it('refuses a serial number already registered anywhere on the platform', async () => {
      const h = harness({
        findBySerialNumber: jest.fn(async () => assetRow({ organizationId: DEH2 })),
      });

      await expect(
        run(() => h.service.create({ ...CREATE, serialNumber: 'CHASSIS-1' })),
      ).rejects.toThrow(RastaError);
    });

    it('does not disclose which organization holds a clashing serial number', async () => {
      // A check that named the other tenant would let anyone enumerate another
      // dehyari's fleet by guessing chassis numbers.
      const h = harness({
        findBySerialNumber: jest.fn(async () => assetRow({ organizationId: DEH2 })),
      });

      const error = await run(() =>
        h.service.create({ ...CREATE, serialNumber: 'CHASSIS-1' }).catch((e: RastaError) => e),
      );

      expect(JSON.stringify(error)).not.toContain(DEH2);
    });

    it('allows two organizations to use the same asset tag', async () => {
      // Tags are what humans call a machine — "۱۲" in two villages is not a
      // clash, and treating it as one would make the field unusable.
      const h = harness({ findByAssetTag: jest.fn(async () => null) });
      await expect(
        run(() => h.service.create({ ...CREATE, assetTag: '12' })),
      ).resolves.toBeTruthy();
      expect(h.repository.findByAssetTag).toHaveBeenCalledWith(DEH1, '12');
    });
  });

  describe('editing — a stale edit must not overwrite a newer one (PR #158 review)', () => {
    const at = (version: number, overrides: Record<string, unknown> = {}) =>
      harness({ findById: jest.fn(async () => assetRow({ version, ...overrides })) });

    it('exposes the version an edit must be made against', async () => {
      const h = at(4);

      // An edit that changes nothing answers with the row as it is.
      const view = await run(() =>
        h.service.update(ASSET_ID, { name: 'کامیون حمل زباله', expectedVersion: 4 }),
      );

      expect(view.version).toBe(4);
    });

    it('applies an edit made against the current version, guarded on that version', async () => {
      const h = at(3);

      await run(() => h.service.update(ASSET_ID, { name: 'نام تازه', expectedVersion: 3 }));

      expect(h.tx.asset.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: ASSET_ID, version: 3 }),
          data: expect.objectContaining({ name: 'نام تازه', version: { increment: 1 } }),
        }),
      );
      expect(h.enqueued.map((event) => event.eventName)).toEqual(['ASSET_UPDATED']);
    });

    it('refuses an edit made against an older version and writes nothing', async () => {
      // Editor B opened the form at version 2; editor A saved, making it 3.
      const h = at(3);

      await expect(
        run(() => h.service.update(ASSET_ID, { assetTag: 'OLD-TAG', expectedVersion: 2 })),
      ).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });

      expect(h.tx.asset.updateMany).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
    });

    it('refuses an edit from a version that does not exist yet', async () => {
      const h = at(3);

      await expect(
        run(() => h.service.update(ASSET_ID, { name: 'نام تازه', expectedVersion: 9 })),
      ).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
      expect(h.tx.asset.updateMany).not.toHaveBeenCalled();
    });

    it('refuses an edit that lost the race between the read and the write', async () => {
      // Both requests read version 3 and both pass the read-side check; the
      // row's own version predicate decides, and the loser writes nothing.
      const h = at(3);
      h.tx.asset.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        run(() => h.service.update(ASSET_ID, { name: 'نام تازه', expectedVersion: 3 })),
      ).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
      expect(h.enqueued).toHaveLength(0);
    });

    it('writes and announces only the fields that really change', async () => {
      const h = at(1);

      await run(() =>
        h.service.update(ASSET_ID, {
          name: 'کامیون حمل زباله', // what it already is
          assetTag: 'D1-TRK-002',
          manufacturer: null, // already empty
          expectedVersion: 1,
        }),
      );

      const call = h.tx.asset.updateMany.mock.calls[0]?.[0] as { data: Record<string, unknown> };
      expect(Object.keys(call.data).sort()).toEqual(['assetTag', 'updatedBy', 'version']);
      expect(h.enqueued).toEqual([
        expect.objectContaining({
          eventName: 'ASSET_UPDATED',
          payload: expect.objectContaining({ changedFields: ['assetTag'] }),
        }),
      ]);
    });

    it('counts clearing a field as a change, and leaving an empty one empty as none', async () => {
      const h = at(1, { manufacturer: 'ایسوزو', model: null });

      await run(() =>
        h.service.update(ASSET_ID, { manufacturer: null, model: null, expectedVersion: 1 }),
      );

      expect(h.enqueued[0]?.payload).toMatchObject({ changedFields: ['manufacturer'] });
    });

    it('treats an edit that changes nothing as no edit: no write, no event, no new version', async () => {
      const h = at(5);

      const view = await run(() =>
        h.service.update(ASSET_ID, {
          name: 'کامیون حمل زباله',
          assetTag: 'D1-TRK-001',
          specifications: {},
          expectedVersion: 5,
        }),
      );

      expect(view.version).toBe(5);
      expect(h.tx.asset.updateMany).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
    });

    it('still refuses a stale version when the edit would have changed nothing', async () => {
      const h = at(5);

      await expect(
        run(() => h.service.update(ASSET_ID, { name: 'کامیون حمل زباله', expectedVersion: 4 })),
      ).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    });

    it('does not look for a tag clash when the tag is not being changed', async () => {
      const h = at(1);

      await run(() =>
        h.service.update(ASSET_ID, {
          assetTag: 'D1-TRK-001',
          name: 'نام تازه',
          expectedVersion: 1,
        }),
      );

      expect(h.repository.findByAssetTag).not.toHaveBeenCalled();
    });

    it('still refuses a decommissioned asset, whatever version is named', async () => {
      const h = at(2, { status: 'DECOMMISSIONED' });

      await expect(
        run(() => h.service.update(ASSET_ID, { name: 'نام تازه', expectedVersion: 2 })),
      ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
    });

    describe('the request body', () => {
      it('accepts a version together with a field', () => {
        expect(updateAssetSchema.safeParse({ name: 'نام تازه', expectedVersion: 2 }).success).toBe(
          true,
        );
      });

      it('requires a version: a request that does not say what it was made against is refused', () => {
        const result = updateAssetSchema.safeParse({ name: 'نام تازه' });
        expect(result.success).toBe(false);
        expect(
          !result.success && result.error.issues.map((issue) => issue.path.join('.')),
        ).toContain('expectedVersion');
      });

      it('does not accept a version alone as an edit', () => {
        expect(updateAssetSchema.safeParse({ expectedVersion: 2 }).success).toBe(false);
      });

      it.each([0, -1, 1.5, 'x', '2', true, null, [], {}])(
        'does not accept %j as a version',
        (version) => {
          expect(
            updateAssetSchema.safeParse({ name: 'نام تازه', expectedVersion: version }).success,
          ).toBe(false);
        },
      );
    });

    describe('through the controller, as a direct API client reaches it', () => {
      // The pipe the controller binds to `PATCH :id`'s body, found from its own
      // route metadata, then the handler it hands the parsed body to. Nothing is
      // reconstructed: if the controller stopped validating, or validated a
      // different schema, this is what would notice.
      const bodyPipe = (): { transform: (value: unknown, meta: { type: 'body' }) => unknown } => {
        const args = Reflect.getMetadata('__routeArguments__', AssetController, 'update') as Record<
          string,
          { pipes: Array<{ transform: (value: unknown, meta: { type: 'body' }) => unknown }> }
        >;
        const found = Object.values(args).flatMap((entry) => entry.pipes);
        expect(found).toHaveLength(1);
        return found[0];
      };

      const patch = async (h: Harness, body: unknown) => {
        const controller = new AssetController(
          h.service,
          createInsuranceService(h.repository, h.service, {
            EXPIRY_WARNING_DAYS: 30,
            RASTA_PROVINCE_PROFILE: undefined,
          }),
          undefined as never,
          undefined as never,
        );
        const parsed = bodyPipe().transform(body, { type: 'body' }) as UpdateAssetDto;
        return controller.update(ASSET_ID, parsed);
      };

      it('refuses a PATCH that omits the version with a 400, whatever else it says, and writes nothing', async () => {
        const h = harness({ findById: jest.fn(async () => assetRow({ version: 3 })) });

        await expect(run(() => patch(h, { assetTag: 'OLD-TAG' }))).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
        });

        expect(h.tx.asset.updateMany).not.toHaveBeenCalled();
        expect(h.enqueued).toHaveLength(0);
      });

      it('answers a PATCH made against a stale version with a 409 and writes nothing', async () => {
        const h = harness({ findById: jest.fn(async () => assetRow({ version: 3 })) });

        await expect(
          run(() => patch(h, { assetTag: 'OLD-TAG', expectedVersion: 2 })),
        ).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });

        expect(h.tx.asset.updateMany).not.toHaveBeenCalled();
      });

      it('applies a PATCH made against the current version, guarded on it', async () => {
        const h = harness({ findById: jest.fn(async () => assetRow({ version: 3 })) });

        await run(() => patch(h, { assetTag: 'NEW-TAG', expectedVersion: 3 }));

        expect(h.tx.asset.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ id: ASSET_ID, version: 3 }) }),
        );
      });
    });
  });

  describe('activation — the dossier invariant', () => {
    const registered = () => assetRow({ status: 'REGISTERED' });

    it('refuses to activate an asset with no insurance', async () => {
      const h = harness({ findById: jest.fn(async () => registered()) });

      await expect(run(() => h.service.activate(ASSET_ID, { expectedVersion: 1 }))).rejects.toThrow(
        /insurance policy currently in force/,
      );
    });

    it('refuses IDLE → ACTIVE with no insurance in force, and writes and publishes nothing', async () => {
      const h = harness({ findById: jest.fn(async () => assetRow({ status: 'IDLE' })) });

      await expect(
        run(() =>
          h.service.changeStatus(ASSET_ID, {
            status: 'ACTIVE',
            reason: 'بازگشت',
            expectedVersion: 1,
          }),
        ),
      ).rejects.toThrow(/insurance policy currently in force/);
      expect(h.repository.compareAndSetStatus).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
    });

    describe('IDLE → ACTIVE uses the OUT_OF_SERVICE → ACTIVE rule (#234 round 9)', () => {
      const idle = (extra: object = {}) =>
        harness({
          findById: jest.fn(async () => assetRow({ status: 'IDLE', ...extra })),
          findActivePolicy: jest.fn(async () => policyRow(new Date(Date.now() + 86_400_000))),
        });
      const back = (h: Harness) =>
        run(() =>
          h.service.changeStatus(ASSET_ID, {
            status: 'ACTIVE',
            reason: 'بازگشت',
            expectedVersion: 1,
          }),
        );

      it('refuses a legacy transferred IDLE asset (no marker) that holds no ownership document of its own', async () => {
        const h = idle();

        await expect(back(h)).rejects.toThrow(/ownership title/);
        expect(h.repository.compareAndSetStatus).not.toHaveBeenCalled();
        expect(h.enqueued).toHaveLength(0);
      });

      it('allows it once the current owner holds its own document, and records the marker', async () => {
        const h = idle();
        (h.repository.client.assetDocumentRef.findFirst as jest.Mock).mockResolvedValue({
          id: 'DOC_1',
        });

        await expect(back(h)).resolves.toMatchObject({ status: 'ACTIVE' });
        expect(h.repository.compareAndSetStatus).toHaveBeenCalledWith(
          h.tx,
          ASSET_ID,
          'IDLE',
          expect.objectContaining({ commissionedForOrganizationId: assetRow().organizationId }),
          { version: 1 },
        );
      });

      it('waives the document only for the marker of the current organization, never the insurance', async () => {
        const marked = idle({ commissionedForOrganizationId: assetRow().organizationId });
        await expect(back(marked)).resolves.toMatchObject({ status: 'ACTIVE' });

        const lapsed = harness({
          findById: jest.fn(async () =>
            assetRow({
              status: 'IDLE',
              commissionedForOrganizationId: assetRow().organizationId,
            }),
          ),
        });
        await expect(back(lapsed)).rejects.toThrow(/insurance policy currently in force/);
      });
    });

    it('names everything that is missing, not just the first thing', async () => {
      const h = harness({ findById: jest.fn(async () => registered()) });

      const error = (await run(() =>
        h.service.activate(ASSET_ID, { expectedVersion: 1 }).catch((e: RastaError) => e),
      )) as RastaError;

      // An operator who fixes one blocker should not have to retry to discover
      // the next.
      expect(error.message).toContain('insurance');
      expect(error.message).toContain('ownership title');
    });

    it('activates once insurance and an ownership document are on file', async () => {
      const h = harness({
        findById: jest.fn(async () => registered()),
        findActivePolicy: jest.fn(async () => policyRow(new Date(Date.now() + 86_400_000))),
      });
      (h.repository.client.assetDocumentRef.findFirst as jest.Mock).mockResolvedValue({
        id: 'DOC_1',
        kind: 'OWNERSHIP_TITLE',
      });

      const result = await run(() => h.service.activate(ASSET_ID, { expectedVersion: 1 }));

      expect(result.status).toBe('ACTIVE');
      expect(h.enqueued.map((e) => e.eventName)).toContain(ASSET_EVENTS.ASSET_ACTIVATED);
    });

    it("counts the previous owner's policy after a transfer, as the project owner decided", async () => {
      // docs/24 Q-66: the insurance follows the vehicle. Under the default,
      // every coverage follows, so the lookup carries no ownership clause.
      const h = harness({
        findById: jest.fn(async () => assetRow({ status: 'REGISTERED' })),
        ownershipGeneration: jest.fn(async () => 1),
      });

      await expect(run(() => h.service.activate(ASSET_ID, { expectedVersion: 1 }))).rejects.toThrow(
        /insurance/,
      );
      expect(h.repository.findActivePolicy).toHaveBeenCalledWith(
        ASSET_ID,
        expect.any(Date),
        undefined,
      );
    });

    it('refuses to activate an asset that is already active', async () => {
      const h = harness({ findById: jest.fn(async () => assetRow({ status: 'ACTIVE' })) });
      await expect(run(() => h.service.activate(ASSET_ID, { expectedVersion: 1 }))).rejects.toThrow(
        RastaError,
      );
    });
  });

  describe('status changes', () => {
    it('refuses a transition a user does not own', async () => {
      const h = harness();
      await expect(
        run(() =>
          h.service.changeStatus(ASSET_ID, {
            // @ts-expect-error — ChangeStatusDto's schema already excludes ASSIGNED; this
            // proves the service refuses it too if a caller bypasses the DTO.
            status: 'ASSIGNED',
            reason: 'دستی',
            expectedVersion: 1,
          }),
        ),
      ).rejects.toThrow(/not done directly/);
    });

    it('accepts the same transition when it arrives as an event', async () => {
      const h = harness();
      await run(() =>
        h.service.applyEventStatusChange(h.tx as never, ASSET_ID, 'ASSIGNED', 'from fleet'),
      );

      expect(h.enqueued.map((e) => e.eventName)).toContain(ASSET_EVENTS.ASSET_STATUS_CHANGED);
    });

    it('ignores an event proposing an illegal transition rather than failing', async () => {
      // A dead-lettered message over a race that resolves itself would create
      // triage work for no benefit.
      const h = harness({ findById: jest.fn(async () => assetRow({ status: 'DECOMMISSIONED' })) });

      await expect(
        run(() =>
          h.service.applyEventStatusChange(h.tx as never, ASSET_ID, 'ACTIVE', 'from maintenance'),
        ),
      ).resolves.toBeUndefined();
      expect(h.enqueued).toHaveLength(0);
    });

    it('ignores an event about an asset it has never seen', async () => {
      const h = harness({ findById: jest.fn(async () => null) });

      await expect(
        run(() => h.service.applyEventStatusChange(h.tx as never, 'AST_UNKNOWN', 'ASSIGNED', 'x')),
      ).resolves.toBeUndefined();
    });

    it('does not let a plain status change commission a REGISTERED asset around the dossier check', async () => {
      const h = harness({ findById: jest.fn(async () => assetRow({ status: 'REGISTERED' })) });

      await expect(
        run(() =>
          h.service.changeStatus(ASSET_ID, {
            status: 'ACTIVE',
            reason: 'دور زدن',
            expectedVersion: 1,
          }),
        ),
      ).rejects.toMatchObject({
        code: 'INVALID_STATE_TRANSITION',
        message: expect.stringContaining('activate command'),
      });
      expect(h.repository.compareAndSetStatus).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
    });

    it('records every status change on the timeline', async () => {
      const h = harness();
      await run(() =>
        h.service.changeStatus(ASSET_ID, {
          status: 'IDLE',
          reason: 'فصل غیرکاری',
          expectedVersion: 1,
        }),
      );

      expect(h.timeline.map((t) => t.category)).toContain('LIFECYCLE');
      expect(h.timeline.at(-1)?.description).toBe('فصل غیرکاری');
    });
  });

  describe('compare-and-set on status (audit L3-07)', () => {
    it('matches the update on the status the transition was judged from', async () => {
      const h = harness();
      await run(() =>
        h.service.changeStatus(ASSET_ID, { status: 'IDLE', reason: 'x', expectedVersion: 1 }),
      );

      expect(h.repository.compareAndSetStatus).toHaveBeenCalledWith(
        h.tx,
        ASSET_ID,
        'ACTIVE',
        expect.objectContaining({ status: 'IDLE' }),
        { version: 1 },
      );
    });

    it.each<[string, (h: Harness) => Promise<unknown>]>([
      [
        'a user status change',
        (h: Harness) =>
          h.service.changeStatus(ASSET_ID, { status: 'IDLE', reason: 'x', expectedVersion: 1 }),
      ],
      [
        'a decommission',
        (h: Harness) => h.service.decommission(ASSET_ID, { reason: 'فرسوده', expectedVersion: 1 }),
      ],
      [
        'an event-driven status change',
        (h: Harness) => h.service.applyEventStatusChange(h.tx as never, ASSET_ID, 'ASSIGNED', 'x'),
      ],
    ])('fails %s with a conflict when the status changed since the read', async (_name, act) => {
      // The race the audit describes: both requests read ACTIVE, one commits
      // DECOMMISSIONED, and the other must not write over it.
      const h = harness({ compareAndSetStatus: jest.fn(async () => 0) });

      await expect(run(() => act(h))).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
      expect(h.enqueued).toHaveLength(0);
      expect(h.timeline).toHaveLength(0);
    });

    it('refuses an edit that lost the race to a decommission', async () => {
      const h = harness();
      h.tx.asset.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        run(() => h.service.update(ASSET_ID, { name: 'نام تازه', expectedVersion: 1 })),
      ).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
      expect(h.tx.asset.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: ASSET_ID, status: { not: 'DECOMMISSIONED' } }),
        }),
      );
    });

    it('turns a unique-index violation from a concurrent create into ALREADY_EXISTS', async () => {
      // Both requests pass the tag pre-check; the partial unique index decides.
      const h = harness();
      h.tx.asset.create.mockRejectedValueOnce(
        Object.assign(new Error('unique'), { code: 'P2002' }),
      );

      await expect(
        run(() => h.service.create({ ...CREATE, assetTag: 'T-1' })),
      ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
    });
  });

  describe('lifecycle commands are made against a version (EXP-002 slice 5)', () => {
    const at = (version: number, status: string) =>
      harness({
        findById: jest.fn(async () => assetRow({ version, status })),
        findActivePolicy: jest.fn(async () => policyRow(new Date(Date.now() + 86_400_000))),
      });

    const commands: Array<[string, string, (h: Harness, version: number) => Promise<unknown>]> = [
      [
        'activate',
        'REGISTERED',
        (h, expectedVersion) => h.service.activate(ASSET_ID, { expectedVersion }),
      ],
      [
        'change status',
        'ACTIVE',
        (h, expectedVersion) =>
          h.service.changeStatus(ASSET_ID, {
            status: 'IDLE',
            reason: 'فصل غیرکاری',
            expectedVersion,
          }),
      ],
      [
        'decommission',
        'ACTIVE',
        (h, expectedVersion) =>
          h.service.decommission(ASSET_ID, { reason: 'فرسودگی کامل ماشین', expectedVersion }),
      ],
    ];

    it.each(commands)(
      '%s: a stale version is a 409 and writes nothing, publishes nothing',
      async (_name, status, command) => {
        // The form was drawn at version 2; somebody's command made it 3.
        const h = at(3, status);
        (h.repository.client.assetDocumentRef.findFirst as jest.Mock).mockResolvedValue({
          id: 'D',
        });

        await expect(run(() => command(h, 2))).rejects.toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
        });

        expect(h.repository.transaction).not.toHaveBeenCalled();
        expect(h.repository.compareAndSetStatus).not.toHaveBeenCalled();
        expect(h.enqueued).toHaveLength(0);
        expect(h.timeline).toHaveLength(0);
      },
    );

    it.each(commands)(
      '%s: a version from the future is refused the same way',
      async (_name, status, command) => {
        const h = at(3, status);
        await expect(run(() => command(h, 4))).rejects.toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
        });
        expect(h.enqueued).toHaveLength(0);
      },
    );

    it.each(commands)(
      '%s: the write is guarded on the version again, so a command that lost the race writes nothing',
      async (_name, status, command) => {
        // The read matched; another request committed before this one's update.
        const h = harness({
          findById: jest.fn(async () => assetRow({ version: 3, status })),
          findActivePolicy: jest.fn(async () => policyRow(new Date(Date.now() + 86_400_000))),
          compareAndSetStatus: jest.fn(async () => 0),
        });
        (h.repository.client.assetDocumentRef.findFirst as jest.Mock).mockResolvedValue({
          id: 'D',
        });

        await expect(run(() => command(h, 3))).rejects.toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
        });

        expect(h.repository.compareAndSetStatus).toHaveBeenCalledWith(
          h.tx,
          ASSET_ID,
          status,
          expect.any(Object),
          { version: 3 },
        );
        expect(h.enqueued).toHaveLength(0);
        expect(h.timeline).toHaveLength(0);
      },
    );

    it('a decommission sent twice answers the replay with a 409, not a 422, and writes once', async () => {
      // The first request commits: DECOMMISSIONED at version 4. The same form,
      // still carrying version 3, arrives again.
      let row = assetRow({ version: 3, status: 'ACTIVE' });
      const h = harness({
        findById: jest.fn(async () => row),
        compareAndSetStatus: jest.fn(
          async (_tx: unknown, _id: string, _expected: string, data: Record<string, unknown>) => {
            row = { ...row, ...data, version: row.version + 1 } as typeof row;
            return 1;
          },
        ),
      });
      const sent = { reason: 'فرسودگی کامل ماشین', expectedVersion: 3 };

      await expect(run(() => h.service.decommission(ASSET_ID, sent))).resolves.toMatchObject({
        status: 'DECOMMISSIONED',
      });
      await expect(run(() => h.service.decommission(ASSET_ID, sent))).rejects.toMatchObject({
        code: 'OPTIMISTIC_LOCK_FAILED',
      });

      expect(h.repository.compareAndSetStatus).toHaveBeenCalledTimes(1);
      expect(h.enqueued.map((event) => event.eventName)).toEqual([
        ASSET_EVENTS.ASSET_DECOMMISSIONED,
      ]);
      expect(h.timeline).toHaveLength(1);
    });

    it('a status change sent twice does not apply again after the asset moved back', async () => {
      // ACTIVE → IDLE (v1 → v2), somebody returns it IDLE → ACTIVE (v3). A bare
      // status check would let the stale ACTIVE → IDLE form land a second time.
      // Commissioned by its owner: the marker waives the ownership document on the way back.
      let row = assetRow({ version: 1, status: 'ACTIVE', commissionedForOrganizationId: DEH1 });
      const h = harness({
        findById: jest.fn(async () => row),
        findActivePolicy: jest.fn(async () => policyRow(new Date(Date.now() + 86_400_000))),
        compareAndSetStatus: jest.fn(
          async (_tx: unknown, _id: string, _expected: string, data: Record<string, unknown>) => {
            row = { ...row, ...data, version: row.version + 1 } as typeof row;
            return 1;
          },
        ),
      });
      const sent = { status: 'IDLE' as const, reason: 'فصل غیرکاری', expectedVersion: 1 };

      await run(() => h.service.changeStatus(ASSET_ID, sent));
      await run(() =>
        h.service.changeStatus(ASSET_ID, {
          status: 'ACTIVE',
          reason: 'بازگشت',
          expectedVersion: 2,
        }),
      );
      expect(row).toMatchObject({ status: 'ACTIVE', version: 3 });

      await expect(run(() => h.service.changeStatus(ASSET_ID, sent))).rejects.toMatchObject({
        code: 'OPTIMISTIC_LOCK_FAILED',
      });

      expect(h.repository.compareAndSetStatus).toHaveBeenCalledTimes(2);
      expect(h.enqueued).toHaveLength(2);
    });

    it('an activation sent twice is a 409 and publishes one event', async () => {
      let row = assetRow({ version: 1, status: 'REGISTERED' });
      const h = harness({
        findById: jest.fn(async () => row),
        findActivePolicy: jest.fn(async () => policyRow(new Date(Date.now() + 86_400_000))),
        compareAndSetStatus: jest.fn(
          async (_tx: unknown, _id: string, _expected: string, data: Record<string, unknown>) => {
            row = { ...row, ...data, version: row.version + 1 } as typeof row;
            return 1;
          },
        ),
      });
      (h.repository.client.assetDocumentRef.findFirst as jest.Mock).mockResolvedValue({ id: 'D' });

      await run(() => h.service.activate(ASSET_ID, { expectedVersion: 1 }));
      await expect(
        run(() => h.service.activate(ASSET_ID, { expectedVersion: 1 })),
      ).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });

      expect(h.enqueued.map((event) => event.eventName)).toEqual([ASSET_EVENTS.ASSET_ACTIVATED]);
    });

    describe.each([
      ['ASSIGNED', 'OPEN_ASSIGNMENT', 'fleet-service'],
      ['IN_MAINTENANCE', 'OPEN_MAINTENANCE', 'maintenance-service'],
    ] as const)('an asset with open work (%s) — docs/24 Q-94', (status, code, owner) => {
      const refusedWith = async (command: (h: Harness) => Promise<unknown>) => {
        const h = at(2, status);
        const error = (await run(() => command(h).catch((e: RastaError) => e))) as RastaError;
        expect(h.repository.transaction).not.toHaveBeenCalled();
        expect(h.repository.compareAndSetStatus).not.toHaveBeenCalled();
        expect(h.enqueued).toHaveLength(0);
        expect(h.timeline).toHaveLength(0);
        return error;
      };

      it('cannot be taken out of service by a person: 409 INVALID_STATE_TRANSITION with a closed reason code', async () => {
        const error = await refusedWith((h) =>
          h.service.changeStatus(ASSET_ID, {
            status: 'OUT_OF_SERVICE',
            reason: 'عیب فنی',
            expectedVersion: 2,
          }),
        );

        expect(error).toMatchObject({
          code: 'INVALID_STATE_TRANSITION',
          status: 409,
          details: [{ path: 'status', code, message: expect.stringContaining(owner) }],
        });
        expect(error.message).toContain(owner);
      });

      it('cannot be decommissioned by a person either, with the same code', async () => {
        const error = await refusedWith((h) =>
          h.service.decommission(ASSET_ID, { reason: 'فرسودگی کامل ماشین', expectedVersion: 2 }),
        );
        expect(error).toMatchObject({
          code: 'INVALID_STATE_TRANSITION',
          details: [{ code }],
        });
      });

      it('keeps the closed code out of the logged context as a reason, not a sentence, and carries no input', async () => {
        const error = await refusedWith((h) =>
          h.service.changeStatus(ASSET_ID, {
            status: 'OUT_OF_SERVICE',
            reason: 'متن آزاد کاربر',
            expectedVersion: 2,
          }),
        );
        expect(error.internalContext).toEqual({
          aggregate: 'Asset',
          from: status,
          to: 'OUT_OF_SERVICE',
          reason: code,
        });
        expect(JSON.stringify(error.details)).not.toContain('متن آزاد کاربر');
      });

      it('is told the version is stale before it is told about the open work', async () => {
        // A replay is a replay whatever state the machine is in now.
        const h = at(3, status);
        await expect(
          run(() =>
            h.service.changeStatus(ASSET_ID, {
              status: 'OUT_OF_SERVICE',
              reason: 'عیب فنی',
              expectedVersion: 2,
            }),
          ),
        ).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
      });
    });

    it('does not give the open-work code to a refusal that is about something else', async () => {
      const h = at(2, 'ACTIVE');
      const error = (await run(() =>
        h.service
          .changeStatus(ASSET_ID, {
            // @ts-expect-error — the schema already excludes IN_MAINTENANCE; the service refuses it too.
            status: 'IN_MAINTENANCE',
            reason: 'دستی',
            expectedVersion: 2,
          })
          .catch((e: RastaError) => e),
      )) as RastaError;
      expect(error.code).toBe('INVALID_STATE_TRANSITION');
      expect(error.details).toBeUndefined();
    });

    it('an event from another service is still judged on the status alone, with no version', async () => {
      const h = harness();
      await run(() => h.service.applyEventStatusChange(h.tx as never, ASSET_ID, 'ASSIGNED', 'x'));

      expect(h.repository.compareAndSetStatus).toHaveBeenCalledWith(
        h.tx,
        ASSET_ID,
        'ACTIVE',
        expect.any(Object),
        {},
      );
    });

    it('still answers an asset in another organization as missing, whatever version is named', async () => {
      const h = harness({ findById: jest.fn(async () => null) });

      for (const [, , command] of commands) {
        await expect(run(() => command(h, 1))).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(run(() => command(h, 999))).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
      expect(h.enqueued).toHaveLength(0);
    });

    describe('the request bodies, as a direct API client reaches them', () => {
      const bodyPipe = (handler: string) => {
        const args = Reflect.getMetadata('__routeArguments__', AssetController, handler) as Record<
          string,
          { pipes: Array<{ transform: (value: unknown, meta: { type: 'body' }) => unknown }> }
        >;
        const found = Object.values(args).flatMap((entry) => entry.pipes);
        expect(found).toHaveLength(1);
        return found[0]!;
      };

      it.each([
        ['activate', {}],
        ['changeStatus', { status: 'IDLE', reason: 'فصل غیرکاری' }],
        ['decommission', { reason: 'فرسودگی کامل ماشین' }],
      ])('%s without a version is a 400', (handler, body) => {
        expect(() => bodyPipe(handler).transform(body, { type: 'body' })).toThrow(
          expect.objectContaining({ code: 'VALIDATION_FAILED' }),
        );
      });

      it.each([
        ['activate', {}],
        ['changeStatus', { status: 'IDLE', reason: 'فصل غیرکاری' }],
        ['decommission', { reason: 'فرسودگی کامل ماشین' }],
      ])('%s refuses a version of 0, a fraction or a string', (handler, body) => {
        for (const expectedVersion of [0, -1, 1.5, '3', null]) {
          expect(() =>
            bodyPipe(handler).transform({ ...body, expectedVersion }, { type: 'body' }),
          ).toThrow(expect.objectContaining({ code: 'VALIDATION_FAILED' }));
        }
      });

      it('accepts each command with a version', () => {
        expect(() =>
          bodyPipe('activate').transform({ expectedVersion: 1 }, { type: 'body' }),
        ).not.toThrow();
      });
    });
  });

  describe('leaving service asks the owners of the work (docs/24 Q-94)', () => {
    const OWNERS = ['fleet-service', 'maintenance-service'];

    /** Both commands that take an asset out of service, from a status that shows no open work. */
    const COMMANDS: Array<[string, string, (h: Harness) => Promise<unknown>]> = [
      [
        'taking it out of service',
        'ACTIVE',
        (h) =>
          h.service.changeStatus(ASSET_ID, {
            status: 'OUT_OF_SERVICE',
            reason: 'عیب فنی',
            expectedVersion: 2,
          }),
      ],
      [
        'decommissioning it',
        'OUT_OF_SERVICE',
        (h) =>
          h.service.decommission(ASSET_ID, { reason: 'فرسودگی کامل ماشین', expectedVersion: 2 }),
      ],
    ];

    const at = (
      status: string,
      clearance: FakeClearance,
      overrides: Record<string, unknown> = {},
    ) =>
      harness(
        { findById: jest.fn(async () => assetRow({ version: 2, status })), ...overrides },
        clearance,
      );

    const untouched = (h: Harness) => {
      expect(h.repository.transaction).not.toHaveBeenCalled();
      expect(h.repository.compareAndSetStatus).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
      expect(h.timeline).toHaveLength(0);
    };

    describe.each(COMMANDS)('%s', (_name, status, command) => {
      it('asks both owners first, writes, and lifts the fences afterwards', async () => {
        const h = at(status, fakeClearance());

        await run(() => command(h));

        expect(h.clearance.asked.sort()).toEqual(OWNERS);
        expect(h.clearance.released.sort()).toEqual(OWNERS);
        expect(h.repository.compareAndSetStatus).toHaveBeenCalledTimes(1);
      });

      it('is refused while maintenance holds a repair the asset’s own status never showed', async () => {
        // A repair started on an asset that is already OUT_OF_SERVICE: the
        // status stays as it was, so only the owner knows.
        const h = at(
          status,
          fakeClearance({ 'maintenance-service': { clear: false, open: { openRepairOrders: 1 } } }),
        );

        const error = (await run(() => command(h).catch((e: RastaError) => e))) as RastaError;

        expect(error).toMatchObject({
          code: 'INVALID_STATE_TRANSITION',
          status: 409,
          details: [{ path: 'status', code: 'OPEN_MAINTENANCE' }],
        });
        untouched(h);
        // Every owner, not only the one that answered clear.
        expect(h.clearance.released.sort()).toEqual(OWNERS);
      });

      it('is refused while a just-committed assignment is not yet projected', async () => {
        const h = at(
          status,
          fakeClearance({ 'fleet-service': { clear: false, open: { openAssignments: 1 } } }),
        );

        await expect(run(() => command(h))).rejects.toMatchObject({
          code: 'INVALID_STATE_TRANSITION',
          details: [{ path: 'status', code: 'OPEN_ASSIGNMENT' }],
        });
        untouched(h);
        expect(h.clearance.released.sort()).toEqual(OWNERS);
      });

      it('names every kind of open work at once, assignment first', async () => {
        const h = at(
          status,
          fakeClearance({
            'fleet-service': { clear: false, open: { openAssignments: 2 } },
            'maintenance-service': { clear: false, open: { openRequests: 1 } },
          }),
        );

        const error = (await run(() => command(h).catch((e: RastaError) => e))) as RastaError;

        expect(error.details?.map((detail) => detail.code)).toEqual([
          'OPEN_ASSIGNMENT',
          'OPEN_MAINTENANCE',
        ]);
        untouched(h);
      });

      it.each([
        [
          'is unavailable',
          () => RastaError.upstreamUnavailable('maintenance-service'),
          'UPSTREAM_UNAVAILABLE',
        ],
        [
          'times out',
          () => RastaError.upstreamTimeout('maintenance-service', 3000),
          'UPSTREAM_TIMEOUT',
        ],
      ])('fails closed when an owner %s: nothing is written', async (_how, failure, code) => {
        const h = at(
          status,
          fakeClearance({
            'maintenance-service': async () => {
              throw failure();
            },
          }),
        );

        await expect(run(() => command(h))).rejects.toMatchObject({ code });
        untouched(h);
        expect(h.clearance.released.sort()).toEqual(OWNERS);
      });

      // The caller cannot know the full picture when one owner did not
      // answer, so "try again later" outranks a definitive "blocked by open
      // work" — whichever owner is the one that is unavailable.
      it.each([
        [
          'fleet reports open work, maintenance is unavailable',
          {
            'fleet-service': { clear: false, open: { openAssignments: 1 } },
            'maintenance-service': async () => {
              throw RastaError.upstreamUnavailable('maintenance-service');
            },
          },
          'UPSTREAM_UNAVAILABLE',
        ],
        [
          'maintenance reports open work, fleet is unavailable',
          {
            'fleet-service': async () => {
              throw RastaError.upstreamUnavailable('fleet-service');
            },
            'maintenance-service': { clear: false, open: { openRepairOrders: 1 } },
          },
          'UPSTREAM_UNAVAILABLE',
        ],
        [
          'fleet reports open work, maintenance times out',
          {
            'fleet-service': { clear: false, open: { openAssignments: 1 } },
            'maintenance-service': async () => {
              throw RastaError.upstreamTimeout('maintenance-service', 3000);
            },
          },
          'UPSTREAM_TIMEOUT',
        ],
      ])('answers "try again later", not "blocked", when %s', async (_how, outcomes, code) => {
        const h = at(status, fakeClearance(outcomes as never));

        const error = (await run(() => command(h).catch((e: RastaError) => e))) as RastaError;

        expect(error.code).toBe(code);
        expect(error.details?.map((detail) => detail.code) ?? []).not.toContain('OPEN_ASSIGNMENT');
        expect(error.details?.map((detail) => detail.code) ?? []).not.toContain('OPEN_MAINTENANCE');
        untouched(h);
        expect(h.clearance.released.sort()).toEqual(OWNERS);
      });

      it('prefers an unavailable answer over any other failure of the other owner', async () => {
        const h = at(
          status,
          fakeClearance({
            'fleet-service': async () => {
              throw RastaError.invalidStateTransition('Asset', 'ACTIVE', 'TRANSFERRED', 'busy');
            },
            'maintenance-service': async () => {
              throw RastaError.upstreamUnavailable('maintenance-service');
            },
          }),
        );

        await expect(run(() => command(h))).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
        untouched(h);
      });

      it('fails closed when an owner has a fence of another transfer in place', async () => {
        const h = at(
          status,
          fakeClearance({
            'fleet-service': async () => {
              throw RastaError.invalidStateTransition('Asset', 'ACTIVE', 'TRANSFERRED', 'busy');
            },
          }),
        );

        await expect(run(() => command(h))).rejects.toMatchObject({
          code: 'INVALID_STATE_TRANSITION',
        });
        untouched(h);
      });

      it('never leaves service when no clearance was configured', async () => {
        const h = at(status, fakeClearance());
        const bare = new AssetService(h.repository);

        await expect(
          run(() =>
            status === 'ACTIVE'
              ? bare.changeStatus(ASSET_ID, {
                  status: 'OUT_OF_SERVICE',
                  reason: 'عیب فنی',
                  expectedVersion: 2,
                })
              : bare.decommission(ASSET_ID, { reason: 'فرسودگی کامل ماشین', expectedVersion: 2 }),
          ),
        ).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
        untouched(h);
      });

      it('asks nobody about a stale version: that is a 409 before anything else', async () => {
        const h = at(status, fakeClearance(), {
          findById: jest.fn(async () => assetRow({ version: 3, status })),
        });

        await expect(run(() => command(h))).rejects.toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
        });
        expect(h.clearance.asked).toEqual([]);
        untouched(h);
      });

      it('rolls back a write that finishes after half the fences’ life, and lifts them', async () => {
        const clearance = fakeClearance();
        const h = at(status, clearance, {
          compareAndSetStatus: jest.fn(async () => {
            clearance.clock = 300_000;
            return 1;
          }),
        });

        await expect(run(() => command(h))).rejects.toThrow(/took too long to confirm/);
        expect(clearance.released.sort()).toEqual(OWNERS);
      });

      it('lifts the fences when the write itself fails', async () => {
        const h = at(status, fakeClearance(), { compareAndSetStatus: jest.fn(async () => 0) });

        await expect(run(() => command(h))).rejects.toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
        });
        expect(h.clearance.released.sort()).toEqual(OWNERS);
      });

      it('carries only the closed code and a fixed sentence: no input in the response or the log', async () => {
        const h = at(
          status,
          fakeClearance({ 'maintenance-service': { clear: false, open: { openRepairOrders: 1 } } }),
        );

        const error = (await run(() => command(h).catch((e: RastaError) => e))) as RastaError;

        expect(JSON.stringify([error.message, error.details])).not.toMatch(/عیب فنی|فرسودگی/);
        expect(error.internalContext).toEqual({
          aggregate: 'Asset',
          from: status,
          to: expect.stringMatching(/OUT_OF_SERVICE|DECOMMISSIONED/),
          reason: 'OPEN_MAINTENANCE',
        });
      });
    });

    it.each(['IDLE', 'ACTIVE'] as const)(
      'asks nobody when the asset is only marked %s: that does not leave service',
      async (target) => {
        const from = target === 'IDLE' ? 'ACTIVE' : 'IDLE';
        // IDLE → ACTIVE needs a policy in force like every way into ACTIVE (#234 round 8).
        const h = at(from, fakeClearance(), {
          findActivePolicy: jest.fn(async () => policyRow(new Date(Date.now() + 86_400_000))),
        });
        // Legacy asset without a marker: the current owner's own document stands in for it (round 9).
        (h.repository.client.assetDocumentRef.findFirst as jest.Mock).mockResolvedValue({
          id: 'DOC_1',
        });

        await run(() =>
          h.service.changeStatus(ASSET_ID, {
            status: target,
            reason: 'تغییر عادی',
            expectedVersion: 2,
          }),
        );

        expect(h.clearance.asked).toEqual([]);
        expect(h.clearance.released).toEqual([]);
      },
    );

    it('asks nobody when the status already shows open work: the cheap check refuses first', async () => {
      const h = at('ASSIGNED', fakeClearance());

      await expect(
        run(() =>
          h.service.decommission(ASSET_ID, { reason: 'فرسودگی کامل ماشین', expectedVersion: 2 }),
        ),
      ).rejects.toMatchObject({ details: [{ code: 'OPEN_ASSIGNMENT' }] });
      expect(h.clearance.asked).toEqual([]);
    });

    it('asks nobody about an event: the owners’ own events are what end their work', async () => {
      const h = harness();
      await run(() => h.service.applyEventStatusChange(h.tx as never, ASSET_ID, 'ASSIGNED', 'x'));
      expect(h.clearance.asked).toEqual([]);
    });
  });

  describe('transfer of ownership', () => {
    const dto: TransferAssetDto = {
      toOrganizationId: DEH2,
      reason: 'واگذاری به دهیاری همجوار',
    };

    it('moves the tenant column without changing the identity', async () => {
      const h = harness();
      await run(() => h.service.transfer(ASSET_ID, dto));

      const update = h.updates.at(-1);
      expect(update?.organizationId).toBe(DEH2);
      // Same id, same row. A transfer that created a new asset would orphan
      // every maintenance and ledger record pointing at the old one.
      expect(update).not.toHaveProperty('id');
    });

    it('resets the asset to REGISTERED so the new owner re-commissions it', async () => {
      const h = harness();
      await run(() => h.service.transfer(ASSET_ID, dto));

      expect(h.updates.at(-1)?.status).toBe('REGISTERED');
    });

    it('moves the whole history to the new owner', async () => {
      const h = harness();
      await run(() => h.service.transfer(ASSET_ID, dto));

      // Timeline and locations follow the asset — otherwise the new owner sees
      // a machine with no past, and the old owner keeps rows for a machine they
      // no longer hold. The previous owner's DOCUMENTS do not (Q-99): not the
      // references, and not the timeline entries that carry their titles.
      const moved = { organizationId: DEH2 };
      expect(h.tx.assetTimelineEntry.updateMany).toHaveBeenCalledWith({
        where: { assetId: ASSET_ID, category: { not: 'DOCUMENT' } },
        data: moved,
      });
      expect(h.tx.assetLocation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: moved }),
      );
      expect(h.tx.assetDocumentRef.updateMany).not.toHaveBeenCalled();
      // Audit L3-08: the insurance and inspection record, and the earlier
      // transfers, are part of that history too.
      for (const table of [
        h.tx.insurancePolicy,
        h.tx.insuranceClaim,
        h.tx.technicalInspection,
        h.tx.assetTransfer,
      ]) {
        expect(table.updateMany).toHaveBeenCalledWith({
          where: { assetId: ASSET_ID },
          data: moved,
        });
      }

      // All of it in one transaction: a partial move would split a machine's
      // history across two tenants.
      expect(h.repository.transaction).toHaveBeenCalledTimes(1);
      expect(h.enqueued.map((e) => e.eventName)).toContain(ASSET_EVENTS.ASSET_TRANSFERRED);
      expect(h.enqueued.at(-1)?.payload).toMatchObject({
        fromOrganizationId: DEH1,
        toOrganizationId: DEH2,
      });
    });

    it('states the new ownership generation and the coverages that follow the vehicle', async () => {
      // #240 round 2: both fields are additive on ASSET_TRANSFERRED (docs/07 § 7.8).
      // The row was at generation 3; the compare-and-set increments it to 4.
      const h = harness({ findById: jest.fn(async () => assetRow({ ownershipGeneration: 3 })) });
      await run(() => h.service.transfer(ASSET_ID, dto));

      expect(h.enqueued.at(-1)?.payload).toMatchObject({
        ownershipGeneration: 4,
        retainedCoverages: ['THIRD_PARTY', 'COMPREHENSIVE', 'PASSENGER_ACCIDENT', 'LIABILITY'],
      });
    });

    it('declares the cross-tenant write instead of relying on implicit scoping', async () => {
      // The transfer writes rows owned by the *receiving* organization while
      // the caller acts for the sending one. The tenant guard refuses that by
      // default — correctly — so the crossing has to be declared, with a
      // reason, rather than worked around.
      const h = harness();
      let reasonInside: string | undefined;
      let unscopedInside = false;

      (h.repository.transaction as jest.Mock).mockImplementation(
        async (fn: (t: unknown) => Promise<unknown>) => {
          unscopedInside = isUnscoped();
          reasonInside = currentUnscopedReason();
          return fn(h.tx);
        },
      );

      await run(() => h.service.transfer(ASSET_ID, dto));

      expect(unscopedInside).toBe(true);
      expect(reasonInside).toContain(DEH1);
      expect(reasonInside).toContain(DEH2);
    });

    it('proves ownership under scoping before lifting it', async () => {
      // The order is what makes the escape hatch safe: the asset is fetched
      // scoped — so the caller has provably got it — and only then is scoping
      // lifted for the write.
      const h = harness();
      const scoped: boolean[] = [];
      (h.repository.findById as jest.Mock).mockImplementation(async () => {
        scoped.push(!isUnscoped());
        return assetRow();
      });

      await run(() => h.service.transfer(ASSET_ID, dto));

      // The first lookup, the one that proves ownership, is scoped. The re-read
      // after the write runs inside the declared crossing, by design.
      expect(scoped[0]).toBe(true);
    });

    it('refuses a transfer to an organization that does not exist', async () => {
      const h = harness({ findOrganizationRef: jest.fn(async () => null) });
      await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toThrow(RastaError);
    });

    it('refuses a transfer to a suspended organization', async () => {
      const h = harness({
        findOrganizationRef: jest.fn(async () => ({ id: DEH2, name: 'x', status: 'SUSPENDED' })),
      });
      await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toThrow(/not active/);
    });

    it('refuses to transfer a decommissioned asset', async () => {
      const h = harness({ findById: jest.fn(async () => assetRow({ status: 'DECOMMISSIONED' })) });
      await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toThrow(RastaError);
    });

    it.each(['ASSIGNED', 'IN_MAINTENANCE'])(
      'refuses to transfer an asset that is %s (audit L3-03)',
      async (status) => {
        // The open assignment or repair would stay with the previous owner.
        const h = harness({ findById: jest.fn(async () => assetRow({ status })) });

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toMatchObject({
          code: 'BUSINESS_RULE_VIOLATION',
        });
        expect(h.repository.transaction).not.toHaveBeenCalled();
      },
    );

    it('refuses to transfer an asset with an open insurance claim, and moves nothing', async () => {
      const h = harness({ hasOpenClaims: jest.fn(async () => true) });

      await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toThrow(
        /claim that is still open/,
      );
      // The check runs inside the transaction, so the throw rolls back the
      // compare-and-set too. Nothing after it ran.
      expect(h.tx.assetTransfer.create).not.toHaveBeenCalled();
      expect(h.tx.insurancePolicy.updateMany).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
    });

    it('matches the transfer on the owner as well as the status', async () => {
      // Unscoped, so without the owner in the predicate a concurrent transfer
      // that already moved the asset would go unnoticed.
      const h = harness();
      await run(() => h.service.transfer(ASSET_ID, dto));

      expect(h.repository.compareAndSetStatus).toHaveBeenCalledWith(
        h.tx,
        ASSET_ID,
        'ACTIVE',
        expect.objectContaining({ organizationId: DEH2, status: 'REGISTERED' }),
        { organizationId: DEH1 },
      );
    });

    it('fails a transfer that lost a race, before writing anything', async () => {
      const h = harness({ compareAndSetStatus: jest.fn(async () => 0) });

      await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toMatchObject({
        code: 'OPTIMISTIC_LOCK_FAILED',
      });
      expect(h.tx.assetTransfer.create).not.toHaveBeenCalled();
    });

    it('refuses a transfer to the organization that already owns it', async () => {
      const h = harness();
      await expect(
        run(() => h.service.transfer(ASSET_ID, { ...dto, toOrganizationId: DEH1 })),
      ).rejects.toThrow(/already belongs/);
    });

    // ADR-062, docs/23 D-033: the owners of the work are asked, not the
    // status this service built from their events.
    describe('clearance from the owners of the work', () => {
      it('asks fleet and maintenance, and keeps their fences when the transfer lands', async () => {
        const h = harness();
        await run(() => h.service.transfer(ASSET_ID, dto));

        expect(h.clearance.asked.sort()).toEqual(['fleet-service', 'maintenance-service']);
        // Their consumers lift them on ASSET_TRANSFERRED; lifted now, the
        // previous owner could open work before the replicas catch up.
        expect(h.clearance.released).toEqual([]);
        expect(h.tx.assetTransfer.create).toHaveBeenCalled();
      });

      it('refuses when maintenance has open work the status never showed, and lifts fleet’s fence', async () => {
        const h = harness(
          {},
          fakeClearance({ 'maintenance-service': { clear: false, open: { openRequests: 1 } } }),
        );

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toMatchObject({
          code: 'BUSINESS_RULE_VIOLATION',
          internalContext: expect.objectContaining({
            rule: 'OPEN_OPERATIONAL_ACTIVITY',
            owner: 'maintenance-service',
            openRequests: 1,
          }),
        });
        // Every owner, not only the one that answered clear (review #127 #4).
        expect(h.clearance.released.sort()).toEqual(['fleet-service', 'maintenance-service']);
        expect(h.updates).toEqual([]);
        expect(h.tx.assetTransfer.create).not.toHaveBeenCalled();
        expect(h.enqueued).toEqual([]);
      });

      it('refuses when fleet has an assignment it has not published yet', async () => {
        const h = harness(
          {},
          fakeClearance({ 'fleet-service': { clear: false, open: { openAssignments: 1 } } }),
        );

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toMatchObject({
          internalContext: expect.objectContaining({ owner: 'fleet-service', openAssignments: 1 }),
        });
        expect(h.clearance.released.sort()).toEqual(['fleet-service', 'maintenance-service']);
        expect(h.tx.assetTransfer.create).not.toHaveBeenCalled();
      });

      it.each([
        ['unreachable', () => RastaError.upstreamUnavailable('maintenance-service')],
        ['timed out', () => RastaError.upstreamTimeout('maintenance-service', 3000)],
      ])('fails closed when an owner is %s', async (_label, failure) => {
        const h = harness(
          {},
          fakeClearance({
            'maintenance-service': async () => {
              throw failure();
            },
          }),
        );

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toBeInstanceOf(
          RastaError,
        );
        // The owner that failed may have committed its fence before its
        // answer was lost: it is released too.
        expect(h.clearance.released.sort()).toEqual(['fleet-service', 'maintenance-service']);
        expect(h.updates).toEqual([]);
        expect(h.tx.assetTransfer.create).not.toHaveBeenCalled();
      });

      it('names open work before an outage, because a person can act on it', async () => {
        const h = harness(
          {},
          fakeClearance({
            'fleet-service': async () => {
              throw RastaError.upstreamUnavailable('fleet-service');
            },
            'maintenance-service': { clear: false, open: { openRepairOrders: 2 } },
          }),
        );

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toMatchObject({
          internalContext: expect.objectContaining({ rule: 'OPEN_OPERATIONAL_ACTIVITY' }),
        });
        expect(h.clearance.released.sort()).toEqual(['fleet-service', 'maintenance-service']);
      });

      it('never transfers when no clearance was configured', async () => {
        const h = harness();
        const bare = new AssetService(h.repository);

        await expect(run(() => bare.transfer(ASSET_ID, dto))).rejects.toMatchObject({
          code: 'UPSTREAM_UNAVAILABLE',
        });
        expect(h.tx.assetTransfer.create).not.toHaveBeenCalled();
      });

      it('lifts the fences when the transfer itself fails', async () => {
        const h = harness({ compareAndSetStatus: jest.fn(async () => 0) });

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
        });
        expect(h.clearance.released.sort()).toEqual(['fleet-service', 'maintenance-service']);
      });

      it('does not record a transfer confirmed more than half a fence ago, measured from before asking', async () => {
        const clearance = fakeClearance();
        const h = harness(
          {
            // The owners answer, then the commit stalls until the fences
            // are about to lapse.
            databaseClock: jest.fn(async () => {
              clearance.clock = 300_000;
              return new Date('2026-09-25T12:00:00.000Z');
            }),
          },
          clearance,
        );

        // Thrown inside the transaction, after its last write, so the
        // database rolls all of it back (proved against PostgreSQL in
        // asset-integrity.int-spec.ts).
        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toThrow(
          /took too long to confirm/,
        );
        expect(clearance.released.sort()).toEqual(['fleet-service', 'maintenance-service']);
      });

      it('checks the deadline after every write, so only the commit is outside it', async () => {
        const clearance = fakeClearance();
        const h = harness({}, clearance);
        // The last write of the transfer stalls until the fences are about to
        // lapse; a check before it would have passed.
        h.tx.assetTransfer.updateMany.mockImplementation(() => {
          clearance.clock = 300_000;
          return { count: 1 };
        });

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toThrow(
          /took too long to confirm/,
        );
      });

      it('keeps the fences when the commit’s outcome is unknown: the transaction ran to its end', async () => {
        const h = harness({
          // Every write and the deadline ran; then COMMIT failed or its
          // acknowledgement was lost. The transfer may have landed.
          transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => {
            await fn(h.tx);
            throw new Error('Connection terminated unexpectedly');
          }),
        });

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toThrow(
          /Connection terminated/,
        );
        // Released now, the previous owner could open work before the owners
        // consume ASSET_TRANSFERRED; the owners resolve them at expiry instead.
        expect(h.clearance.released).toEqual([]);
      });

      it('releases every fence for an error raised before the transaction’s last step', async () => {
        const h = harness({
          hasOpenClaims: jest.fn(async () => {
            throw new Error('Connection terminated unexpectedly');
          }),
        });

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toThrow(
          /Connection terminated/,
        );
        expect(h.clearance.released.sort()).toEqual(['fleet-service', 'maintenance-service']);
      });

      it('counts each owner’s answer by outcome', async () => {
        const counter = jest.spyOn(transferClearanceTotal, 'inc');
        const h = harness(
          {},
          fakeClearance({
            'fleet-service': async () => {
              throw RastaError.upstreamTimeout('fleet-service', 3000);
            },
            'maintenance-service': { clear: false, open: { openRequests: 1 } },
          }),
        );

        await expect(run(() => h.service.transfer(ASSET_ID, dto))).rejects.toBeInstanceOf(
          RastaError,
        );
        expect(counter.mock.calls.map(([labels]) => labels)).toEqual([
          { service: 'asset-service', owner: 'fleet-service', outcome: 'unavailable' },
          { service: 'asset-service', owner: 'maintenance-service', outcome: 'open_work' },
        ]);
        counter.mockRestore();
      });

      it('does not ask anyone when the local checks already refuse', async () => {
        const h = harness();
        await expect(
          run(() => h.service.transfer(ASSET_ID, { ...dto, toOrganizationId: DEH1 })),
        ).rejects.toThrow(/already belongs/);
        expect(h.clearance.asked).toEqual([]);
      });
    });
  });

  describe('dossier compliance', () => {
    it('reports an asset with no insurance and no inspection as inoperable', async () => {
      const h = harness();
      const dossier = await run(() => h.service.dossier(ASSET_ID));

      expect(dossier.compliance.operable).toBe(false);
      expect(dossier.compliance.blockers).toEqual([
        'No insurance policy is currently in force',
        'No technical inspection on record',
      ]);
    });

    it('reports every blocker at once', async () => {
      const h = harness({ findById: jest.fn(async () => assetRow({ status: 'OUT_OF_SERVICE' })) });
      const dossier = await run(() => h.service.dossier(ASSET_ID));

      expect(dossier.compliance.blockers).toHaveLength(3);
    });

    it('treats a failed inspection as a blocker even when it has not expired', async () => {
      const h = harness({
        findActivePolicy: jest.fn(async () => policyRow(new Date(Date.now() + 86_400_000))),
        findLatestInspection: jest.fn(async () => ({
          id: 'INP_1',
          certificateNo: 'C-1',
          centerName: null,
          inspectedAt: new Date(0),
          validTo: new Date(Date.now() + 86_400_000),
          result: 'FAILED',
          notes: null,
        })),
      });

      const dossier = await run(() => h.service.dossier(ASSET_ID));
      expect(dossier.compliance.operable).toBe(false);
      expect(dossier.compliance.blockers).toContain('The most recent technical inspection failed');
    });

    it('reports a fully compliant asset as operable', async () => {
      const soon = new Date(Date.now() + 30 * 86_400_000);
      const h = harness({
        findActivePolicy: jest.fn(async () => policyRow(soon)),
        findLatestInspection: jest.fn(async () => ({
          id: 'INP_1',
          certificateNo: 'C-1',
          centerName: null,
          inspectedAt: new Date(0),
          validTo: soon,
          result: 'PASSED',
          notes: null,
        })),
      });

      const dossier = await run(() => h.service.dossier(ASSET_ID));
      expect(dossier.compliance.operable).toBe(true);
      expect(dossier.compliance.blockers).toEqual([]);
    });

    it('puts money on the wire as a string, never a number', async () => {
      const h = harness({
        findActivePolicy: jest.fn(async () => policyRow(new Date(Date.now() + 86_400_000))),
        costSummary: jest.fn(async () => [
          { category: 'MAINTENANCE', total_minor: '12500000', entry_count: 3 },
        ]),
      });

      const dossier = await run(() => h.service.dossier(ASSET_ID));

      // A rial amount past 2^53 silently loses precision as a JSON number
      // (ADR-022), so this is a correctness property, not a style preference.
      expect(typeof dossier.compliance.activeInsurance?.premiumMinor).toBe('string');
      expect(typeof dossier.costs.totalMinor).toBe('string');
      expect(dossier.costs.totalMinor).toBe('12500000');
    });

    it('raises 404 for an asset the caller cannot see', async () => {
      // The tenant guard turns a cross-tenant read into "not found" upstream of
      // this; the service must not soften it into a 403 that confirms the
      // asset exists somewhere.
      const h = harness({ findById: jest.fn(async () => null) });
      await expect(run(() => h.service.dossier(ASSET_ID))).rejects.toThrow(RastaError);
    });
  });

  describe('location', () => {
    it('passes the caller organization to the radius search explicitly', async () => {
      // Raw SQL is outside the Prisma tenant extension, so the scoping has to
      // be passed by hand — and omitting it would expose a neighbouring
      // dehyari's fleet.
      const h = harness();
      await run(() =>
        h.service.nearby({
          latitude: 31.85,
          longitude: 54.29,
          radiusMeters: 5000,
          limit: 20,
          availableOnly: true,
        }),
      );

      expect(h.repository.findNearby).toHaveBeenCalledWith(DEH1, expect.anything());
    });

    it('locks the asset exclusively before swapping its current location', async () => {
      // Two concurrent recordings would otherwise both demote the same row and
      // both insert a current one.
      const h = harness();
      Object.assign(h.repository.client.assetLocation, {
        findFirstOrThrow: jest.fn(async () => ({
          id: 'ALC_1',
          siteName: null,
          addressLine: null,
          source: 'MANUAL',
          recordedAt: new Date(0),
        })),
      });

      await run(() => h.service.recordLocation(ASSET_ID, { source: 'MANUAL' }));

      expect(h.repository.lockAsset).toHaveBeenCalledWith(h.tx, ASSET_ID, DEH1, 'EXCLUSIVE');
    });

    it('refuses a location for an asset that changed owner after the read', async () => {
      const h = harness({ lockAsset: jest.fn(async () => null) });

      await expect(
        run(() => h.service.recordLocation(ASSET_ID, { source: 'MANUAL' })),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(h.tx.assetLocation.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('attaching a document reference under an idempotency fence (EXP-002 slice 7)', () => {
    const ATTACH = {
      documentId: 'DOC_01JDOCUMENT00000000000001',
      kind: 'OWNERSHIP_TITLE',
      title: 'سند مالکیت',
    } as const;

    function fence(order: string[]) {
      return {
        hold: jest.fn(async () => {
          order.push('hold');
        }),
        complete: jest.fn(async (_tx: unknown, result: unknown) => {
          order.push('complete');
          return result;
        }),
      } as never;
    }

    it('holds the claim before writing the reference and completes it last', async () => {
      const order: string[] = [];
      const h = harness({
        lockAsset: jest.fn(async () => {
          order.push('lock');
          return { status: 'ACTIVE' };
        }),
      });
      h.tx.assetDocumentRef.create.mockImplementation(async (args: { data: object }) => {
        order.push('write');
        return { ...args.data, issuedAt: null, expiresAt: null };
      });

      const view = await run(() => h.service.attachDocument(ASSET_ID, ATTACH, fence(order)));

      expect(order[0]).toBe('hold');
      expect(order[order.length - 1]).toBe('complete');
      expect(order.indexOf('lock')).toBeLessThan(order.indexOf('write'));
      expect(view).toMatchObject({ documentId: ATTACH.documentId, kind: 'OWNERSHIP_TITLE' });
    });

    it('still attaches without a fence (internal callers)', async () => {
      const h = harness();
      h.tx.assetDocumentRef.create.mockImplementation(async (args: { data: object }) => ({
        ...args.data,
        issuedAt: null,
        expiresAt: null,
      }));

      await expect(run(() => h.service.attachDocument(ASSET_ID, ATTACH))).resolves.toMatchObject({
        documentId: ATTACH.documentId,
      });
      expect(h.enqueued.map((event) => event.eventName)).toEqual([
        ASSET_EVENTS.ASSET_DOCUMENT_ATTACHED,
      ]);
    });

    it('writes nothing when the claim is no longer the caller’s', async () => {
      const h = harness();
      const lost = {
        hold: jest.fn(async () => {
          throw new RastaError('CONFLICT', 'claim lost');
        }),
        complete: jest.fn(),
      } as never;

      await expect(run(() => h.service.attachDocument(ASSET_ID, ATTACH, lost))).rejects.toThrow();
      expect(h.tx.assetDocumentRef.create).not.toHaveBeenCalled();
      expect(h.enqueued).toHaveLength(0);
    });

    describe('whose document it is (Codex r1 on #225)', () => {
      const nothingWritten = (h: Harness) => {
        expect(h.repository.transaction).not.toHaveBeenCalled();
        expect(h.tx.assetDocumentRef.create).not.toHaveBeenCalled();
        expect(h.enqueued).toHaveLength(0);
        expect(h.timeline).toHaveLength(0);
      };

      it.each([
        ['OTHER', 'INSURANCE_POLICY'],
        ['OWNERSHIP_TITLE', 'INSURANCE_POLICY'],
        ['INSURANCE_POLICY', 'OTHER'],
        ['TECHNICAL_INSPECTION', 'OTHER'],
        ['PHOTO', 'UNKNOWN'],
      ] as const)(
        'rejects %s backed by %s before the fence or any writes',
        async (kind, documentClass) => {
          const h = harness();
          const order: string[] = [];
          const claim = fence(order);
          h.documents.answer = async (id, organizationId) => ({
            id,
            organizationId,
            status: 'REGISTERED',
            documentClass,
            ownerResourceType: null,
            ownerResourceId: null,
          });
          await expect(
            run(() => h.service.attachDocument(ASSET_ID, { ...ATTACH, kind }, claim)),
          ).rejects.toMatchObject({ code: 'NOT_FOUND' });
          expect(order).toEqual([]);
          nothingWritten(h);
        },
      );

      it('binds class evidence to the exact tenant and reference across an insurance switch', async () => {
        const h = harness();
        h.tx.assetDocumentRef.create.mockImplementation(async ({ data }: { data: object }) => data);
        const verified = await run(() =>
          h.service.attachDocument(ASSET_ID, { ...ATTACH, kind: 'OTHER' }),
        );
        h.documents.answer = async (id, organizationId) => ({
          id,
          organizationId,
          status: 'REGISTERED',
          documentClass: 'INSURANCE_POLICY',
          ownerResourceType: null,
          ownerResourceId: null,
        });
        const policy = await run(() =>
          h.service.attachDocument(ASSET_ID, {
            ...ATTACH,
            documentId: 'DOC_private',
            title: 'private-title',
            kind: 'INSURANCE_POLICY',
          }),
        );
        const legacy = { ...policy, id: 'ADR_private', kind: 'OTHER' };
        h.timeline.push({ ...h.timeline[1], sourceEventId: legacy.id, detail: { kind: 'OTHER' } });
        (h.repository.client.assetDocumentRef.findMany as jest.Mock).mockResolvedValue(
          [verified, policy, legacy].map(({ id, documentId, kind, title }) => ({
            id,
            documentId,
            kind,
            title,
          })),
        );
        (h.repository.listTimeline as jest.Mock).mockResolvedValue({ items: h.timeline });
        const enabled = await run(() => h.service.dossier(ASSET_ID));
        expect(h.repository.client.assetTimelineEntry.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              organizationId: DEH1,
              assetId: ASSET_ID,
              sourceEventId: { in: [verified.id, policy.id, legacy.id] },
            }),
          }),
        );
        expect(enabled.documents).toHaveLength(3);
        expect(enabled.recentActivity).toHaveLength(3);
        const restricted = restrictedAssetDossier(enabled);
        expect(restricted?.documents).toEqual([verified]);
        expect(restricted?.recentActivity).toEqual([enabled.recentActivity[0]]);
        expect(JSON.stringify(restricted)).not.toContain('private');
      });

      it('asks document-service as the machine’s organization, and not inside the transaction', async () => {
        const h = harness();
        h.tx.assetDocumentRef.create.mockImplementation(async (args: { data: object }) => ({
          ...args.data,
          issuedAt: null,
          expiresAt: null,
        }));
        const seen: string[] = [];
        h.documents.answer = async (documentId, organizationId) => {
          seen.push(`asked:${organizationId}:${h.repository.transaction.mock.calls.length}`);
          return {
            id: documentId,
            organizationId,
            status: 'REGISTERED',
            documentClass: 'OTHER',
            ownerResourceType: null,
            ownerResourceId: null,
          };
        };

        await run(() => h.service.attachDocument(ASSET_ID, ATTACH));

        // The organization is the asset's, and no transaction was open yet.
        expect(seen).toEqual([`asked:${DEH1}:0`]);
        expect(h.documents.asked).toEqual([
          { documentId: ATTACH.documentId, organizationId: DEH1 },
        ]);
      });

      it.each([
        [
          'another organization’s or a missing document (document-service says 404)',
          async () => null,
        ],
        [
          'a document deleted since',
          async (id: string, org: string): Promise<ResolvedDocument> => ({
            id,
            organizationId: org,
            status: 'DELETED',
            documentClass: 'OTHER',
            ownerResourceType: null,
            ownerResourceId: null,
          }),
        ],
        [
          'an answer naming another organization',
          async (id: string): Promise<ResolvedDocument> => ({
            id,
            organizationId: 'ORG-OTHER',
            status: 'REGISTERED',
            documentClass: 'OTHER',
            ownerResourceType: null,
            ownerResourceId: null,
          }),
        ],
        [
          'a document registered for another asset',
          async (id: string, org: string): Promise<ResolvedDocument> => ({
            id,
            organizationId: org,
            status: 'REGISTERED',
            documentClass: 'OTHER',
            ownerResourceType: 'Asset',
            ownerResourceId: 'AST_SOMEONE_ELSES',
          }),
        ],
        [
          'an answer about another document',
          async (_id: string, org: string): Promise<ResolvedDocument> => ({
            id: 'DOC_OTHER',
            organizationId: org,
            status: 'REGISTERED',
            documentClass: 'OTHER',
            ownerResourceType: null,
            ownerResourceId: null,
          }),
        ],
      ])('answers 404 for %s, the same 404 for each, and writes nothing', async (_what, answer) => {
        const h = harness();
        h.documents.answer = answer;

        const error = (await run(() =>
          h.service.attachDocument(ASSET_ID, ATTACH).catch((e: RastaError) => e),
        )) as RastaError;

        expect(error).toBeInstanceOf(RastaError);
        expect(error.code).toBe('NOT_FOUND');
        // The id the caller sent is not in the words: nothing to confirm it by.
        expect(error.message).toBe('Document not found');
        nothingWritten(h);
      });

      it('gives every refusal the same words, whichever it was', async () => {
        const words = new Set<string>();
        for (const answer of [
          async () => null,
          async (id: string, org: string): Promise<ResolvedDocument> => ({
            id,
            organizationId: org,
            status: 'DELETED',
            documentClass: 'OTHER',
            ownerResourceType: null,
            ownerResourceId: null,
          }),
          async (id: string, org: string): Promise<ResolvedDocument> => ({
            id,
            organizationId: org,
            status: 'REGISTERED',
            documentClass: 'OTHER',
            ownerResourceType: 'Asset',
            ownerResourceId: 'AST_OTHER',
          }),
        ]) {
          const h = harness();
          h.documents.answer = answer;
          const error = (await run(() =>
            h.service.attachDocument(ASSET_ID, ATTACH).catch((e: RastaError) => e),
          )) as RastaError;
          words.add(`${error.code}|${error.message}`);
        }
        expect(words.size).toBe(1);
      });

      it.each([
        [
          'is unavailable',
          () => RastaError.upstreamUnavailable('document-service'),
          'UPSTREAM_UNAVAILABLE',
        ],
        [
          'times out',
          () => RastaError.upstreamTimeout('document-service', 3000),
          'UPSTREAM_TIMEOUT',
        ],
      ])(
        'fails closed when document-service %s: the upstream error, nothing attached',
        async (_how, failure, code) => {
          const h = harness();
          h.documents.answer = async () => {
            throw failure();
          };

          await expect(run(() => h.service.attachDocument(ASSET_ID, ATTACH))).rejects.toMatchObject(
            {
              code,
            },
          );
          nothingWritten(h);
        },
      );

      it('never attaches when no lookup was configured', async () => {
        const h = harness();
        const bare = new AssetService(h.repository);

        await expect(run(() => bare.attachDocument(ASSET_ID, ATTACH))).rejects.toMatchObject({
          code: 'UPSTREAM_UNAVAILABLE',
        });
        nothingWritten(h);
      });

      it('does not hold the idempotency claim for a refused document', async () => {
        const h = harness();
        h.documents.answer = async () => null;
        const claim = fence([]) as { hold: jest.Mock };

        await expect(
          run(() => h.service.attachDocument(ASSET_ID, ATTACH, claim as never)),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });

        // Refused before the transaction: nothing was held, so the store, which
        // releases the claim on any throw, leaves the key free for a corrected retry.
        expect(claim.hold).not.toHaveBeenCalled();
      });

      it('accepts a document registered for this very asset', async () => {
        const h = harness();
        h.tx.assetDocumentRef.create.mockImplementation(async (args: { data: object }) => ({
          ...args.data,
          issuedAt: null,
          expiresAt: null,
        }));
        h.documents.answer = async (id, org) => ({
          id,
          organizationId: org,
          status: 'REGISTERED',
          documentClass: 'OTHER',
          ownerResourceType: 'Asset',
          ownerResourceId: ASSET_ID,
        });

        await expect(run(() => h.service.attachDocument(ASSET_ID, ATTACH))).resolves.toMatchObject({
          documentId: ATTACH.documentId,
        });
      });
    });
  });
});
