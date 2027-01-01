import { RastaError, runWithContext, type RequestContext } from '@rasta/nest-common';
import { InsuranceService } from './insurance.service';
import { ClaimService } from './claim.service';
import type { ClaimAuthority } from './claim-access';
import type { ClaimAttachmentPolicy } from './claim-attachment-policy';
import type { AssetRepository } from '../asset/asset.repository';
import type { TransferInsurancePolicy } from './ownership';
import { AssetService } from '../asset/asset.service';
import { INSURANCE_EVENTS } from '../asset/events';
import type { SubmitClaimDto } from '../asset/dto';

/**
 * Claims, at the level of what leaves the service: which events are enqueued
 * with which payload, what the dossier gets, and which requests are refused
 * before any row changes.
 *
 * The state-machine edges and the authority rule have their own specs; this
 * one proves the service wires them in the right order — authority before
 * the row is read, the transition guard before the write, the outbox and the
 * dossier line inside the same transaction as the row.
 */

const DEH1 = 'ORG-DEH-0001';
const ASSET_ID = 'AST_01JASSET0000000000000001';
const POLICY_ID = 'INS-SEED-ORIGINAL';
const SUCCESSOR_ID = 'INS-SEED-SUCCESSOR';
const simulatedReceipt = {
  status: 'SIMULATED',
  reference: 'SIM-00000000-0000-4000-8000-000000000001',
};
const CLAIM_ID = 'CLM_01JCLAIM0000000000000001';
const scope = { organizationId: DEH1, assetId: ASSET_ID, claimId: CLAIM_ID };
const day = 86_400_000;

const authority: ClaimAuthority = {
  decisionRoles: ['ORGANIZATION_ADMIN', 'UNION_ADMIN'],
  approvalCeilingMinor: null,
};

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    correlationId: 'corr-sample',
    requestId: 'req-sample',
    organizationId: DEH1,
    userId: 'USR-SEED-DEHYARI-ADMIN',
    roles: ['ORGANIZATION_ADMIN'],
    organizationIds: [],
    authType: 'USER',
    startedAt: 0,
    ...overrides,
  };
}

interface ClaimRow {
  id: string;
  assetId: string;
  policyId: string;
  organizationId: string;
  claimNumber: string | null;
  description: string;
  incidentAt: Date;
  claimedAmountMinor: bigint | null;
  approvedAmountMinor: bigint | null;
  status: string;
  decidedAt: Date | null;
  decidedBy: string | null;
  decisionNotes: string | null;
  settledAt: Date | null;
  settlementReference: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

function claimRow(overrides: Partial<ClaimRow> = {}): ClaimRow {
  return {
    id: CLAIM_ID,
    assetId: ASSET_ID,
    policyId: POLICY_ID,
    organizationId: DEH1,
    claimNumber: null,
    description: 'برخورد با مانع در جاده روستایی',
    incidentAt: new Date(Date.now() - 3 * day),
    claimedAmountMinor: 120_000_000n,
    approvedAmountMinor: null,
    status: 'SUBMITTED',
    decidedAt: null,
    decidedBy: null,
    decisionNotes: null,
    settledAt: null,
    settlementReference: null,
    createdBy: 'USR-SEED-FLEET-MANAGER',
    updatedBy: 'USR-SEED-FLEET-MANAGER',
    createdAt: new Date(Date.now() - 2 * day),
    updatedAt: new Date(Date.now() - 2 * day),
    ...overrides,
  };
}

interface Harness {
  service: ClaimService;
  policyRead: jest.Mock;
  documentRead: jest.Mock;
  queryRaw: jest.Mock;
  lockedPolicyRead: jest.Mock;
  lockAsset: jest.Mock;
  createClaim: jest.Mock;
  enqueued: Array<{ eventName: string; aggregateId: string; payload: Record<string, unknown> }>;
  appended: Array<Record<string, unknown>>;
  /** The claim row as the fake database currently holds it. */
  row: () => ClaimRow | null;
  updates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>;
  documents: Array<Record<string, unknown>>;
  assertDocumentIsTheirs: jest.Mock;
}

function harness(
  options: {
    claim?: ClaimRow | null;
    claims?: ClaimRow[];
    history?: Record<string, unknown>[];
    policy?: Record<string, unknown> | null;
    asset?: Record<string, unknown> | null;
    authority?: ClaimAuthority;
    /** Simulates a concurrent request that moved the claim first. */
    loseRace?: boolean;
    /** Substitute only the first post-update read, leaving the write untouched. */
    substitutedRead?: Partial<ClaimRow>;
    /** Substitute the first insert result without changing the staged row. */
    substitutedCreate?: Partial<ClaimRow>;
    lockedGeneration?: number | null;
    transferRule?: TransferInsurancePolicy;
    /** document-service does not vouch for the document (docs/24 Q-128). */
    documentRefused?: boolean;
    /** The injected attachment policy; the conservative defaults when absent. */
    attachment?: ClaimAttachmentPolicy;
  } = {},
): Harness {
  const enqueued: Harness['enqueued'] = [];
  const appended: Harness['appended'] = [];
  const updates: Harness['updates'] = [];
  let stored: ClaimRow | null = options.claim === undefined ? claimRow() : options.claim;

  const initialPolicy = {
    id: POLICY_ID,
    organizationId: DEH1,
    deletedAt: null,
    assetId: ASSET_ID,
    status: 'ACTIVE',
    coverage: 'LIABILITY',
    ownershipGeneration: 0,
    validFrom: new Date(Date.now() - 100 * day),
    validTo: new Date(Date.now() + 200 * day),
  };
  // Return even a substituted row, independently of the query predicates.
  const readPolicy = async () =>
    options.policy === null ? null : { ...initialPolicy, ...options.policy };
  const lockedPolicyRead = jest.fn(readPolicy);
  const lockAsset = jest.fn(async () =>
    options.lockedGeneration === null
      ? null
      : { status: 'ACTIVE', ownershipGeneration: options.lockedGeneration ?? 0 },
  );

  let substitute: Partial<ClaimRow> | undefined;
  let substitutedCreate = options.substitutedCreate;
  const insuranceClaim = {
    // Return the supplied rows even when the query would exclude them.
    findFirst: jest.fn(async () => {
      const read = stored && substitute ? { ...stored, ...substitute } : stored;
      substitute = undefined;
      return read;
    }),
    findMany: jest.fn(async () => options.claims ?? (stored ? [stored] : [])),
    create: jest.fn(async (args: { data: Record<string, unknown> }) => {
      const now = new Date();
      stored = claimRow({
        ...(args.data as Partial<ClaimRow>),
        createdAt: now,
        updatedAt: now,
      });
      const result = { ...stored, ...substitutedCreate };
      substitutedCreate = undefined;
      return result;
    }),
    updateMany: jest.fn(
      async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        updates.push(args);
        if (options.loseRace || !stored || stored.status !== args.where.status) {
          return { count: 0 };
        }
        stored = { ...stored, ...(args.data as Partial<ClaimRow>), updatedAt: new Date() };
        if (updates.length === 1) substitute = options.substitutedRead;
        return { count: 1 };
      },
    ),
  };

  const documents: Array<Record<string, unknown>> = [];
  const insuranceClaimDocument = {
    findMany: jest.fn(async () => documents),
    findFirst: jest.fn(
      async (args: { where: { documentId: string } }) =>
        documents.find((d) => d.documentId === args.where.documentId) ?? null,
    ),
    count: jest.fn(async () => documents.length),
    create: jest.fn(async (args: { data: Record<string, unknown> }) => {
      const row = { ...args.data, createdAt: new Date() };
      documents.push(row);
      return row;
    }),
  };

  const client = {
    insuranceClaim,
    insuranceClaimDocument,
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
      if (sql.join('?').includes('FROM insurance_claim_document')) return documents;
      return stored ? [{ id: stored.id }] : [];
    }),
    insurancePolicy: { findFirst: jest.fn(readPolicy) },
    assetTimelineEntry: { findMany: jest.fn(async () => options.history ?? []) },
  };

  const tx = { ...client, insurancePolicy: { findFirst: lockedPolicyRead } };
  const repository = {
    client,
    transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => {
      const before = stored;
      try {
        return await fn(tx);
      } catch (error) {
        // Roll back the row, retaining all attempted event and timeline calls.
        stored = before;
        throw error;
      }
    }),
    enqueueEvent: jest.fn(
      async (
        _tx: unknown,
        input: { eventName: string; aggregateId: string; payload: Record<string, unknown> },
      ) => {
        enqueued.push({
          eventName: input.eventName,
          aggregateId: input.aggregateId,
          payload: input.payload,
        });
        return 'EVT_1';
      },
    ),
    findById: jest.fn(async () =>
      options.asset === undefined
        ? { id: ASSET_ID, organizationId: DEH1, deletedAt: null }
        : options.asset,
    ),
    ownershipGeneration: jest.fn(async () => 0),
    lockAsset,
  } as unknown as AssetRepository;

  const assets = Object.assign(new AssetService(repository, options.transferRule), {
    appendTimeline: jest.fn(async (_tx: unknown, entry: Record<string, unknown>) => {
      appended.push(entry);
    }),
    assertDocumentIsTheirs: jest.fn(async () => {
      if (options.documentRefused) throw RastaError.notFound('Document');
    }),
  });

  return {
    service: new ClaimService(
      repository,
      assets,
      new InsuranceService(repository, assets, 30, { provinceId: 'test', modules: ['insurance'] }),
      options.authority ?? authority,
      options.attachment,
    ),
    policyRead: client.insurancePolicy.findFirst,
    documentRead: insuranceClaimDocument.findMany,
    queryRaw: client.$queryRaw,
    lockedPolicyRead,
    lockAsset,
    createClaim: insuranceClaim.create,
    enqueued,
    appended,
    row: () => stored,
    updates,
    documents,
    assertDocumentIsTheirs: assets.assertDocumentIsTheirs,
  };
}

const run = <T>(fn: () => Promise<T>, overrides: Partial<RequestContext> = {}): Promise<T> =>
  runWithContext(context(overrides), fn);

const SUBMISSION: SubmitClaimDto = {
  policyId: POLICY_ID,
  description: 'برخورد با مانع در جاده روستایی',
  incidentAt: new Date(Date.now() - 3 * day).toISOString(),
  claimedAmountMinor: '120000000',
};

describe('ClaimService', () => {
  describe('filing a claim', () => {
    function expectNoWrites(h: Harness): void {
      expect(h.createClaim).not.toHaveBeenCalled();
      expect(h.appended).toHaveLength(0);
      expect(h.enqueued).toHaveLength(0);
    }

    it("takes a claim on the previous owner's policy, which follows the vehicle", async () => {
      // docs/24 Q-66, the project owner's decision: the new owner may claim on
      // an inherited policy, and the claim is filed under the new owner.
      const h = harness({ claim: null, lockedGeneration: 2 });
      const claim = await run(() => h.service.submitClaim(ASSET_ID, SUBMISSION));
      expect(claim.id).toBeDefined();
      expect(h.row()).toMatchObject({ organizationId: DEH1 });
    });

    it('refuses non-following coverage after a round trip back to the same tenant', async () => {
      const h = harness({
        claim: null,
        lockedGeneration: 2,
        transferRule: { coveragesFollowingVehicle: ['THIRD_PARTY'] },
      });
      await expect(run(() => h.service.submitClaim(ASSET_ID, SUBMISSION))).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        internalContext: expect.objectContaining({ rule: 'POLICY_FROM_PREVIOUS_OWNER' }),
      });
      expectNoWrites(h);
    });

    it('accepts non-following coverage recorded in the locked generation', async () => {
      const h = harness({
        claim: null,
        lockedGeneration: 2,
        policy: { ownershipGeneration: 2 },
        transferRule: { coveragesFollowingVehicle: [] },
      });
      await run(() => h.service.submitClaim(ASSET_ID, SUBMISSION));
      expect(h.row()).toMatchObject({ policyId: POLICY_ID, organizationId: DEH1 });
    });

    it('stops before the policy lookup if the asset left the tenant', async () => {
      const h = harness({ claim: null, lockedGeneration: null });
      await expect(run(() => h.service.submitClaim(ASSET_ID, SUBMISSION))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(h.lockedPolicyRead).not.toHaveBeenCalled();
      expectNoWrites(h);
    });

    it('opens the claim, publishes INSURANCE_CLAIM_OPENED and writes a dossier line', async () => {
      const h = harness({ claim: null });
      const claim = await run(() => h.service.submitClaim(ASSET_ID, SUBMISSION));

      expect(h.lockAsset).toHaveBeenCalledWith(expect.anything(), ASSET_ID, DEH1, 'SHARE');
      expect(h.lockedPolicyRead).toHaveBeenCalledWith({
        where: { id: POLICY_ID, assetId: ASSET_ID, organizationId: DEH1, deletedAt: null },
        select: expect.objectContaining({ validFrom: true, validTo: true }),
      });
      expect(h.lockAsset.mock.invocationCallOrder[0]).toBeLessThan(
        h.lockedPolicyRead.mock.invocationCallOrder[0]!,
      );
      expect(claim.status).toBe('SUBMITTED');
      expect(claim.policyId).toBe(POLICY_ID);
      expect(h.enqueued[0]?.payload.policyId).toBe(POLICY_ID);
      expect(claim.id).toMatch(/^CLM_/);
      expect(h.enqueued.map((e) => e.eventName)).toEqual([INSURANCE_EVENTS.INSURANCE_CLAIM_OPENED]);
      expect(h.enqueued[0]?.aggregateId).toBe(claim.id);
      expect(h.appended[0]).toMatchObject({
        category: 'INSURANCE',
        sourceEventId: `${claim.id}:SUBMITTED`,
      });
    });

    it.each([{ id: 'CLM_OTHER' }, { assetId: 'AST_OTHER' }, { organizationId: 'ORG_OTHER' }])(
      'conceals an out-of-scope insert result %#',
      async (substitutedCreate) => {
        const h = harness({ claim: null, substitutedCreate });
        await expect(run(() => h.service.submitClaim(ASSET_ID, SUBMISSION))).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(h.row()).toBeNull();
        expect(h.enqueued).toEqual([]);
        expect(h.appended).toEqual([]);
      },
    );

    it.each([
      { policyId: 'INS_OTHER' },
      { createdBy: 'USR_OTHER' },
      { updatedBy: 'USR_OTHER' },
      { incidentAt: new Date(Date.parse(SUBMISSION.incidentAt) + 1) },
      { description: 'شرح دیگر' },
      { claimNumber: null },
      { claimedAmountMinor: 999n },
      { status: 'UNDER_REVIEW' },
      { approvedAmountMinor: 0n },
      { decidedAt: new Date() },
      { decidedBy: 'USR_OTHER' },
      { decisionNotes: '' },
      { settledAt: new Date() },
      { settlementReference: 'REF-OTHER' },
      { createdAt: new Date(NaN) },
      { updatedAt: new Date(NaN) },
    ])(
      'rolls back a substituted filing before publication and accepts a clean retry %#',
      async (substitutedCreate) => {
        const h = harness({ claim: null, substitutedCreate });
        const dto = { ...SUBMISSION, claimNumber: 'CASE-1', claimedAmountMinor: '100' };
        const file = () => run(() => h.service.submitClaim(ASSET_ID, dto));
        await expect(file()).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          message: 'Insurance claim submission could not be verified',
        });
        expect(h.row()).toBeNull();
        expect(h.enqueued).toEqual([]);
        expect(h.appended).toEqual([]);

        const claim = await file();
        expect(claim).toMatchObject({ ...dto, status: 'SUBMITTED', settlementReference: null });
        expect(h.row()).toMatchObject({ id: claim.id, claimedAmountMinor: 100n });
        expect(h.enqueued).toMatchObject([
          {
            eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_OPENED,
            aggregateId: claim.id,
            payload: { policyId: POLICY_ID, claimedAmountMinor: '100' },
          },
        ]);
        expect(h.appended).toMatchObject([
          {
            sourceEventId: `${claim.id}:SUBMITTED`,
            amountMinor: 100n,
          },
        ]);
      },
    );

    it('puts the claimed amount on the wire and on the event as a string', async () => {
      const h = harness({ claim: null });
      const claim = await run(() => h.service.submitClaim(ASSET_ID, SUBMISSION));

      expect(claim.claimedAmountMinor).toBe('120000000');
      expect(h.enqueued[0]?.payload.claimedAmountMinor).toBe('120000000');
    });

    it.each([
      ['missing', null],
      ['simulated renewal', simulatedReceipt],
      ['different ID', { id: 'INS_OTHER' }],
      ['different asset', { assetId: 'AST_OTHER' }],
      ['different tenant', { organizationId: 'ORG_OTHER', status: 'CANCELLED' }],
      ['deleted', { deletedAt: new Date() }],
    ] as const)('conceals a %s policy returned inside the transaction', async (_, policy) => {
      const h = harness({ claim: null, policy });
      await expect(run(() => h.service.submitClaim(ASSET_ID, SUBMISSION))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expectNoWrites(h);
    });

    it.each([
      ['POLICY_CANCELLED', { status: 'CANCELLED' }],
      ['INCIDENT_OUTSIDE_POLICY_TERM', { validFrom: new Date(Date.now() - day) }],
      ['INCIDENT_OUTSIDE_POLICY_TERM', { validTo: new Date(Date.now() - 4 * day) }],
    ] as const)('checks the locked policy for %s (%#)', async (rule, policy) => {
      const h = harness({ claim: null, policy });
      await expect(run(() => h.service.submitClaim(ASSET_ID, SUBMISSION))).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        internalContext: expect.objectContaining({ rule }),
      });
      expectNoWrites(h);
    });

    it('accepts an incident on the last covered instant of an expired policy', async () => {
      const h = harness({
        claim: null,
        policy: { status: 'EXPIRED', validTo: new Date(SUBMISSION.incidentAt) },
      });
      await run(() => h.service.submitClaim(ASSET_ID, SUBMISSION));
      expect(h.row()?.policyId).toBe(POLICY_ID);
    });

    it('raises 404 for an asset the caller cannot see', async () => {
      const h = harness({ claim: null, asset: null });
      await expect(run(() => h.service.submitClaim(ASSET_ID, SUBMISSION))).rejects.toThrow(
        RastaError,
      );
    });
  });

  describe('reviewed document set', () => {
    const reference = {
      ...scope,
      id: 'CLD_1',
      documentId: 'DOC_A',
      createdBy: 'USR_1',
      createdAt: new Date('2026-01-10T09:00:00Z'),
      documentRemovedAt: null,
    };
    const read = (h: Harness) => run(() => h.service.getClaim(ASSET_ID, CLAIM_ID));
    const approve = (h: Harness, documentSetVersion?: string, user?: Partial<RequestContext>) =>
      run(
        () =>
          h.service.decide(ASSET_ID, CLAIM_ID, {
            decision: 'APPROVED',
            approvedAmountMinor: '9007199254740993',
            documentSetVersion,
          }),
        user,
      );

    function expectNoTransition(h: Harness): void {
      expect(h.updates).toHaveLength(0);
      expect(h.enqueued).toHaveLength(0);
      expect(h.appended).toHaveLength(0);
    }

    it('locks the claim before its scoped references and commits unchanged evidence once per stage', async () => {
      const h = harness();
      h.documents.push(reference);
      const filed = await read(h);
      const review = () =>
        run(() =>
          h.service.startReview(ASSET_ID, CLAIM_ID, {
            documentSetVersion: filed.documentSetVersion,
          }),
        );
      await expect(review()).resolves.toMatchObject({ status: 'UNDER_REVIEW' });
      expect(h.lockAsset).toHaveBeenCalledWith(expect.anything(), ASSET_ID, DEH1, 'SHARE');
      const [parent, documents] = h.queryRaw.mock.calls;
      expect(parent?.[0].join('?')).toMatch(
        /FROM insurance_claim WHERE .*\s+AND asset_id = \? AND organization_id = \? FOR UPDATE/,
      );
      expect(parent?.slice(1)).toEqual([CLAIM_ID, ASSET_ID, DEH1]);
      expect(documents?.[0].join('?')).toMatch(
        /FROM insurance_claim_document\s+WHERE organization_id = \? AND asset_id = \? AND claim_id = \?\s+ORDER BY created_at ASC, id ASC FOR SHARE/,
      );
      expect(documents?.slice(1)).toEqual([DEH1, ASSET_ID, CLAIM_ID]);
      await expect(review()).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
      await expect(approve(h, filed.documentSetVersion)).rejects.toMatchObject({
        code: 'OPTIMISTIC_LOCK_FAILED',
      });
      const reviewed = await read(h);
      expect(reviewed.documentSetVersion).not.toEqual(filed.documentSetVersion);
      await expect(approve(h, reviewed.documentSetVersion)).resolves.toMatchObject({
        status: 'APPROVED',
        approvedAmountMinor: '9007199254740993',
      });
      await expect(approve(h, reviewed.documentSetVersion)).rejects.toMatchObject({
        code: 'INVALID_STATE_TRANSITION',
      });
      expect(h.updates).toHaveLength(2);
      expect(h.enqueued).toHaveLength(2);
      expect(h.appended).toHaveLength(2);
      expect(
        JSON.stringify([h.enqueued, h.appended], (_, value: unknown) =>
          typeof value === 'bigint' ? value.toString() : value,
        ),
      ).not.toContain(reviewed.documentSetVersion);
    });

    describe.each(['SUBMITTED', 'UNDER_REVIEW'] as const)('from %s', (status) => {
      it.each([
        ['a new attachment', [reference, { ...reference, id: 'CLD_2', documentId: 'DOC_B' }]],
        ['a replaced file', [{ ...reference, documentId: 'DOC_B' }]],
        ['a replaced reference', [{ ...reference, id: 'CLD_2' }]],
        ['a changed uploader', [{ ...reference, createdBy: 'USR_2' }]],
        ['a changed timestamp', [{ ...reference, createdAt: new Date('2026-01-11T09:00:00Z') }]],
        [
          'a removal notice',
          [{ ...reference, documentRemovedAt: new Date('2026-01-11T10:00:00Z') }],
        ],
        ['loss of the last reference', []],
      ] as const)('refuses %s after the read without attempting a write', async (_, next) => {
        const h = harness({ claim: claimRow({ status }) });
        h.documents.push(reference);
        const { documentSetVersion } = await read(h);
        h.documents.splice(0, 1, ...next);
        const move =
          status === 'SUBMITTED'
            ? run(() => h.service.startReview(ASSET_ID, CLAIM_ID, { documentSetVersion }))
            : approve(h, documentSetVersion);
        await expect(move).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
        expect(h.row()?.status).toBe(status);
        expectNoTransition(h);
      });
    });

    it.each([
      { stage: 'removal', additions: [] },
      { stage: 'replacement', additions: [{ ...reference, id: 'CLD_2', documentId: 'DOC_B' }] },
    ])(
      'requires the current set to start review after $stage and still bars approval',
      async ({ additions }) => {
        const h = harness();
        h.documents.push(
          { ...reference, documentRemovedAt: new Date('2026-01-11T10:00:00Z') },
          ...additions,
        );
        const { documentSetVersion } = await read(h);
        await expect(
          run(() => h.service.startReview(ASSET_ID, CLAIM_ID, {})),
        ).rejects.toMatchObject({
          code: 'OPTIMISTIC_LOCK_FAILED',
        });
        expectNoTransition(h);

        await expect(
          run(() => h.service.startReview(ASSET_ID, CLAIM_ID, { documentSetVersion })),
        ).resolves.toMatchObject({ status: 'UNDER_REVIEW' });
        const reviewed = await read(h);
        await expect(approve(h, reviewed.documentSetVersion)).rejects.toMatchObject({
          code: 'INVALID_STATE_TRANSITION',
        });
        expect(h.row()?.status).toBe('UNDER_REVIEW');
        expect(h.updates).toHaveLength(1);
        expect(h.appended).toHaveLength(1);
        expect(h.enqueued).toHaveLength(1);
        expect(h.enqueued[0]?.eventName).toBe(INSURANCE_EVENTS.INSURANCE_CLAIM_REVIEW_STARTED);
      },
    );

    it('allows only one fresh, authorized rejection after removal and replacement', async () => {
      const h = harness({ claim: claimRow({ status: 'UNDER_REVIEW' }) });
      h.documents.push({ ...reference, documentRemovedAt: new Date('2026-01-11T10:00:00Z') });
      const removed = await read(h);
      h.documents.push({ ...reference, id: 'CLD_2', documentId: 'DOC_B' });
      const current = await read(h);
      const notes = 'خارج از پوشش';
      const reject = (documentSetVersion: string, user?: Partial<RequestContext>) =>
        run(
          () =>
            h.service.decide(ASSET_ID, CLAIM_ID, {
              decision: 'REJECTED',
              notes,
              documentSetVersion,
            }),
          user,
        );

      await expect(reject(removed.documentSetVersion)).rejects.toMatchObject({
        code: 'OPTIMISTIC_LOCK_FAILED',
      });
      await expect(
        reject(current.documentSetVersion, { roles: ['FLEET_MANAGER'] }),
      ).rejects.toMatchObject({
        code: 'INSUFFICIENT_ROLE',
      });
      await expect(
        reject(current.documentSetVersion, { organizationId: 'ORG_OTHER' }),
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(approve(h, current.documentSetVersion)).rejects.toMatchObject({
        code: 'INVALID_STATE_TRANSITION',
      });
      expectNoTransition(h);

      await expect(reject(current.documentSetVersion)).resolves.toMatchObject({
        status: 'REJECTED',
        decisionNotes: notes,
        approvedAmountMinor: null,
      });
      await expect(reject(current.documentSetVersion)).rejects.toMatchObject({
        code: 'INVALID_STATE_TRANSITION',
      });
      expect(h.updates).toHaveLength(1);
      expect(h.appended).toHaveLength(1);
      expect(h.enqueued).toHaveLength(1);
      expect(h.enqueued[0]?.payload).toMatchObject({
        decision: 'REJECTED',
        approvedAmountMinor: null,
      });
    });

    it('refuses a first attachment after an empty read, missing evidence and a different reviewer', async () => {
      const h = harness({ claim: claimRow({ status: 'UNDER_REVIEW' }) });
      const empty = await read(h);
      h.documents.push(reference);
      const current = await read(h);
      for (const version of [empty.documentSetVersion, undefined]) {
        await expect(approve(h, version)).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
      }
      await expect(
        approve(h, current.documentSetVersion, { userId: 'USR_OTHER' }),
      ).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
      await expect(
        approve(h, current.documentSetVersion, { roles: ['FLEET_MANAGER'] }),
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_ROLE' });
      await expect(
        approve(h, current.documentSetVersion, { organizationId: 'ORG_OTHER' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expectNoTransition(h);
    });

    it.each([{ organizationId: 'ORG_OTHER' }, { assetId: 'AST_OTHER' }, { claimId: 'CLM_OTHER' }])(
      'fails closed on a substituted locked reference %o',
      async (change) => {
        const h = harness({ claim: claimRow({ status: 'UNDER_REVIEW' }) });
        h.documents.push(reference);
        const { documentSetVersion } = await read(h);
        h.documents[0] = { ...reference, ...change };
        await expect(approve(h, documentSetVersion)).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expectNoTransition(h);
      },
    );
  });

  describe('review', () => {
    it('offers decisions only during review to the current configured user, without disclosing the ceiling', async () => {
      const h = harness({
        authority: { decisionRoles: ['FLEET_MANAGER'], approvalCeilingMinor: 12345n },
      });
      const detail = (roles: string[], authType: RequestContext['authType'] = 'USER') =>
        run(() => h.service.getClaim(ASSET_ID, CLAIM_ID), { roles, authType });

      expect((await detail(['FLEET_MANAGER'])).canDecide).toBeUndefined();
      await run(() => h.service.startReview(ASSET_ID, CLAIM_ID, {}));
      const authorized = await detail(['FLEET_MANAGER']);
      expect(authorized.canDecide).toBe(true);
      expect(authorized).not.toHaveProperty('approvalCeilingMinor');
      expect(authorized).not.toHaveProperty('decisionRoles');
      expect((await detail(['ORGANIZATION_ADMIN'])).canDecide).toBeUndefined();
      expect((await detail(['SYSTEM_ADMIN'], 'SERVICE')).canDecide).toBeUndefined();
      expect((await detail(['SYSTEM_ADMIN'])).canDecide).toBe(true);

      await run(
        () => h.service.decide(ASSET_ID, CLAIM_ID, { decision: 'REJECTED', notes: 'تکراری' }),
        {
          roles: ['FLEET_MANAGER'],
        },
      );
      expect((await detail(['FLEET_MANAGER'])).canDecide).toBeUndefined();
    });

    it('moves SUBMITTED to UNDER_REVIEW and names the reviewer on the event', async () => {
      const h = harness();
      const claim = await run(() => h.service.startReview(ASSET_ID, CLAIM_ID, {}));

      expect(claim.status).toBe('UNDER_REVIEW');
      expect(h.enqueued[0]).toMatchObject({
        eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_REVIEW_STARTED,
        payload: expect.objectContaining({ reviewedBy: 'USR-SEED-DEHYARI-ADMIN' }),
      });
    });

    it('guards the write with the status it read, so a lost race is a 409 and not a silent overwrite', async () => {
      const h = harness({ loseRace: true });

      await expect(run(() => h.service.startReview(ASSET_ID, CLAIM_ID, {}))).rejects.toMatchObject({
        code: 'INVALID_STATE_TRANSITION',
      });
      expect(h.updates[0]?.where).toMatchObject({ status: 'SUBMITTED' });
      expect(h.enqueued).toHaveLength(0);
      expect(h.appended).toHaveLength(0);
    });
  });

  describe('decision', () => {
    it('refuses a caller outside the configured roles before touching the claim', async () => {
      const h = harness({ claim: claimRow({ status: 'UNDER_REVIEW' }) });

      await expect(
        run(() => h.service.decide(ASSET_ID, CLAIM_ID, { decision: 'APPROVED', notes: 'ok' }), {
          roles: ['FLEET_MANAGER'],
        }),
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_ROLE' });

      expect(h.updates).toHaveLength(0);
      expect(h.enqueued).toHaveLength(0);
    });

    it('approves with an amount, records who and when, and publishes INSURANCE_CLAIM_DECIDED', async () => {
      const h = harness({ claim: claimRow({ status: 'UNDER_REVIEW' }) });
      const claim = await run(() =>
        h.service.decide(ASSET_ID, CLAIM_ID, {
          decision: 'APPROVED',
          approvedAmountMinor: '100000000',
          notes: 'مطابق ارزیابی کارشناس',
        }),
      );

      expect(claim.status).toBe('APPROVED');
      expect(claim.approvedAmountMinor).toBe('100000000');
      expect(claim.decidedBy).toBe('USR-SEED-DEHYARI-ADMIN');
      expect(claim.decidedAt).not.toBeNull();

      expect(h.enqueued[0]).toMatchObject({
        eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_DECIDED,
        payload: expect.objectContaining({
          decision: 'APPROVED',
          approvedAmountMinor: '100000000',
          decidedBy: 'USR-SEED-DEHYARI-ADMIN',
        }),
      });
      expect(h.appended[0]).toMatchObject({
        sourceEventId: `${CLAIM_ID}:APPROVED`,
        amountMinor: 100_000_000n,
      });
    });

    it('rejects with a reason and never with an amount', async () => {
      const h = harness({ claim: claimRow({ status: 'UNDER_REVIEW' }) });
      const claim = await run(() =>
        h.service.decide(ASSET_ID, CLAIM_ID, { decision: 'REJECTED', notes: 'خارج از پوشش' }),
      );

      expect(claim.status).toBe('REJECTED');
      expect(claim.approvedAmountMinor).toBeNull();
      expect(claim.decisionNotes).toBe('خارج از پوشش');
      expect(h.enqueued[0]?.payload).toMatchObject({
        decision: 'REJECTED',
        approvedAmountMinor: null,
      });
    });

    it('refuses to decide a claim nobody has reviewed', async () => {
      const h = harness();

      await expect(
        run(() => h.service.decide(ASSET_ID, CLAIM_ID, { decision: 'APPROVED' })),
      ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
      expect(h.enqueued).toHaveLength(0);
    });

    it('refuses an approval above the configured ceiling, and writes nothing', async () => {
      const h = harness({
        claim: claimRow({ status: 'UNDER_REVIEW' }),
        authority: { ...authority, approvalCeilingMinor: 50_000_000n },
      });

      await expect(
        run(() =>
          h.service.decide(ASSET_ID, CLAIM_ID, {
            decision: 'APPROVED',
            approvedAmountMinor: '100000000',
          }),
        ),
      ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });

      expect(h.updates).toHaveLength(0);
      expect(h.row()?.status).toBe('UNDER_REVIEW');
    });

    it('lets SYSTEM_ADMIN decide regardless of the configured roles', async () => {
      const h = harness({ claim: claimRow({ status: 'UNDER_REVIEW' }) });
      const claim = await run(
        () => h.service.decide(ASSET_ID, CLAIM_ID, { decision: 'REJECTED', notes: 'تکراری' }),
        { roles: ['SYSTEM_ADMIN'] },
      );
      expect(claim.status).toBe('REJECTED');
    });
  });

  describe('transition verification before publication', () => {
    const refusal = {
      code: 'INTERNAL_ERROR',
      message: 'Insurance claim transition could not be verified',
    };
    const otherPolicy = { policyId: 'INS_OTHER' };
    const settledAt = '2025-01-02T00:00:00.001Z';
    const settlement = { settledAt, settlementReference: 'REF-1' };
    const approval = {
      status: 'APPROVED',
      decidedAt: new Date('2025-01-01T00:00:00.000Z'),
      decidedBy: 'USR_DECIDER',
      decisionNotes: 'تأیید',
      approvedAmountMinor: 100n,
    };

    it.each([otherPolicy, { status: 'SUBMITTED' }, { approvedAmountMinor: 0n }])(
      'rejects a substituted review %#',
      async (substitutedRead) => {
        const h = harness({ substitutedRead });
        await expect(
          run(() => h.service.startReview(ASSET_ID, CLAIM_ID, {})),
        ).rejects.toMatchObject(refusal);
        expect(h.row()?.status).toBe('SUBMITTED');
        expect(h.enqueued).toEqual([]);
        expect(h.appended).toEqual([]);
      },
    );

    it.each([
      otherPolicy,
      { status: 'REJECTED' },
      { approvedAmountMinor: 9007199254740992n },
      { approvedAmountMinor: null },
      { decidedAt: null },
      { decidedBy: 'USR_OTHER' },
      { decisionNotes: null },
      { settlementReference: 'REF-OTHER' },
    ])(
      'rolls back a substituted decision and accepts a clean retry %#',
      async (substitutedRead) => {
        const claim = claimRow({ status: 'UNDER_REVIEW' });
        const h = harness({ claim, substitutedRead });
        const amount = '9007199254740993';
        const decide = () =>
          run(() =>
            h.service.decide(ASSET_ID, CLAIM_ID, {
              decision: 'APPROVED',
              approvedAmountMinor: amount,
              notes: 'تأیید',
            }),
          );
        await expect(decide()).rejects.toMatchObject(refusal);
        expect(h.row()).toEqual(claim);
        expect(h.enqueued).toEqual([]);
        expect(h.appended).toEqual([]);
        await expect(decide()).resolves.toMatchObject({
          status: 'APPROVED',
          approvedAmountMinor: amount,
        });
        expect(h.enqueued.map((e) => e.payload.approvedAmountMinor)).toEqual([amount]);
        expect(h.appended.map((line) => line.amountMinor)).toEqual([BigInt(amount)]);
      },
    );

    it.each([
      { ...otherPolicy, approvedAmountMinor: 900n },
      otherPolicy,
      { status: 'APPROVED' },
      { approvedAmountMinor: 900n },
      { approvedAmountMinor: null },
      { claimedAmountMinor: 900n },
      { decidedAt: new Date(settledAt) },
      { decidedBy: 'USR_OTHER' },
      { decisionNotes: null },
      { settledAt: new Date('2025-01-02T00:00:00.000Z') },
      { settledAt: null },
      { settlementReference: 'REF-OTHER' },
      { settlementReference: null },
      { updatedBy: 'USR_OTHER' },
      { updatedAt: new Date(NaN) },
    ])(
      'rolls back a substituted settlement and accepts a clean retry %#',
      async (substitutedRead) => {
        const claim = claimRow(approval);
        const h = harness({ claim, substitutedRead });
        const settle = () => run(() => h.service.recordSettlement(ASSET_ID, CLAIM_ID, settlement));
        await expect(settle()).rejects.toMatchObject(refusal);
        expect(h.row()).toEqual(claim);
        expect(h.enqueued).toEqual([]);
        expect(h.appended).toEqual([]);

        const receipt = { ...settlement, policyId: POLICY_ID, approvedAmountMinor: '100' };
        await expect(settle()).resolves.toMatchObject({ ...receipt, status: 'SETTLED' });
        await expect(settle()).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
        expect(h.enqueued).toMatchObject([{ payload: receipt }]);
        expect(h.appended).toMatchObject([
          {
            amountMinor: 100n,
            occurredAt: new Date(settledAt),
            detail: { settlementReference: 'REF-1' },
          },
        ]);
      },
    );

    it('refuses to turn an absent approval amount into zero', async () => {
      const claim = claimRow({ ...approval, approvedAmountMinor: null });
      const h = harness({ claim, substitutedRead: { approvedAmountMinor: 0n } });
      const settle = () => run(() => h.service.recordSettlement(ASSET_ID, CLAIM_ID, {}));
      await expect(settle()).rejects.toMatchObject(refusal);
      expect(h.row()).toEqual(claim);
      expect(h.enqueued).toEqual([]);
      expect(h.appended).toEqual([]);
      await expect(settle()).resolves.toMatchObject({ approvedAmountMinor: null });
      expect(h.enqueued).toMatchObject([{ payload: { approvedAmountMinor: null } }]);
      expect(h.appended).toMatchObject([{ amountMinor: null }]);
    });

    it.each([{ organizationId: 'ORG_OTHER' }, { assetId: 'AST_OTHER' }, { id: 'CLM_OTHER' }])(
      'keeps a substituted settlement outside the requested scope invisible %#',
      async (substitutedRead) => {
        const h = harness({ claim: claimRow(approval), substitutedRead });
        await expect(
          run(() => h.service.recordSettlement(ASSET_ID, CLAIM_ID, settlement)),
        ).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(h.row()?.status).toBe('APPROVED');
        expect(h.enqueued).toEqual([]);
        expect(h.appended).toEqual([]);
      },
    );
  });

  describe('settlement', () => {
    it('records that an approved claim was settled, with the reference, and moves no money', async () => {
      const h = harness({
        claim: claimRow({
          status: 'APPROVED',
          approvedAmountMinor: 100_000_000n,
          decidedAt: new Date(),
          decidedBy: 'USR-SEED-DEHYARI-ADMIN',
        }),
      });

      const claim = await run(() =>
        h.service.recordSettlement(ASSET_ID, CLAIM_ID, { settlementReference: 'INSURER-PAY-1' }),
      );

      expect(claim.status).toBe('SETTLED');
      expect(claim.settlementReference).toBe('INSURER-PAY-1');
      expect(claim.settledAt).not.toBeNull();
      expect(h.updates[0]?.where).toMatchObject({
        organizationId: DEH1,
        assetId: ASSET_ID,
        id: CLAIM_ID,
        policyId: POLICY_ID,
        status: 'APPROVED',
        claimedAmountMinor: 120_000_000n,
        approvedAmountMinor: 100_000_000n,
      });
      expect(h.enqueued[0]).toMatchObject({
        eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_SETTLEMENT_RECORDED,
        payload: expect.objectContaining({
          approvedAmountMinor: '100000000',
          settlementReference: 'INSURER-PAY-1',
          recordedBy: 'USR-SEED-DEHYARI-ADMIN',
        }),
      });
      // The only side effects are the row, the event and the dossier line.
      expect(h.enqueued).toHaveLength(1);
      expect(h.appended).toHaveLength(1);
    });

    it('sits behind the same authority as the decision', async () => {
      const h = harness({ claim: claimRow({ status: 'APPROVED' }) });

      await expect(
        run(() => h.service.recordSettlement(ASSET_ID, CLAIM_ID, {}), {
          roles: ['FLEET_MANAGER'],
        }),
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_ROLE' });
    });

    it('refuses to settle a rejected claim', async () => {
      const h = harness({ claim: claimRow({ status: 'REJECTED' }) });

      await expect(
        run(() => h.service.recordSettlement(ASSET_ID, CLAIM_ID, {})),
      ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
    });
  });

  describe('documents (docs/24 Q-128)', () => {
    const DOC = 'DOC_01JDOCUMENT00000000000001';

    it('asks document-service first, then writes the reference, the event and the dossier line', async () => {
      const h = harness();
      const view = await run(() =>
        h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC }),
      );

      expect(h.assertDocumentIsTheirs).toHaveBeenCalledWith(DEH1, ASSET_ID, DOC);
      expect(view).toMatchObject({ documentId: DOC, attachedBy: 'USR-SEED-DEHYARI-ADMIN' });
      expect(h.documents).toHaveLength(1);
      expect(h.enqueued).toEqual([
        expect.objectContaining({
          eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_DOCUMENT_ATTACHED,
          aggregateId: CLAIM_ID,
          payload: expect.objectContaining({ claimId: CLAIM_ID, documentId: DOC }),
        }),
      ]);
      // Attachments have a separate source id from status history.
      expect(h.appended[0]?.sourceEventId).not.toMatch(new RegExp(`^${CLAIM_ID}:`));
      expect(h.appended[0]).toMatchObject({ category: 'DOCUMENT' });
    });

    it('writes nothing when document-service does not vouch for the document', async () => {
      const h = harness({ documentRefused: true });
      await expect(
        run(() => h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC })),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(h.documents).toHaveLength(0);
      expect(h.enqueued).toHaveLength(0);
      expect(h.appended).toHaveLength(0);
    });

    it('answers the existing reference when the document is already attached', async () => {
      const h = harness();
      const first = await run(() =>
        h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC }),
      );
      const again = await run(() =>
        h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC }),
      );

      expect(again.id).toBe(first.id);
      expect(h.documents).toHaveLength(1);
      expect(h.enqueued).toHaveLength(1);
    });

    it('answers a retry from the stored reference without asking document-service', async () => {
      // The first attach committed and its response was lost; document-service is
      // now down (or the file is deleted): the retry still gets its answer.
      const h = harness();
      const first = await run(() =>
        h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC }),
      );
      h.assertDocumentIsTheirs.mockRejectedValue(
        RastaError.upstreamUnavailable('document-service'),
      );
      h.assertDocumentIsTheirs.mockClear();

      const again = await run(() =>
        h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC }),
      );

      expect(again.id).toBe(first.id);
      expect(h.assertDocumentIsTheirs).not.toHaveBeenCalled();
    });

    it('still validates a new document remotely, and a refusal writes nothing', async () => {
      const h = harness();
      await run(() => h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC }));
      h.assertDocumentIsTheirs.mockRejectedValue(RastaError.notFound('Document'));
      await expect(
        run(() => h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: 'DOC_OTHER' })),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(h.documents).toHaveLength(1);
    });

    it('does not answer a stored reference for an asset the caller cannot see', async () => {
      const h = harness({ asset: null });
      h.documents.push({ id: 'CLD_1', documentId: DOC, createdBy: 'x', createdAt: new Date() });
      await expect(
        run(() => h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC })),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('takes the limit from the injected policy', async () => {
      const h = harness({
        attachment: { maxDocuments: 2, statusesAllowingAttach: ['SUBMITTED'] },
      });
      h.documents.push({ documentId: 'DOC_1' }, { documentId: 'DOC_2' });
      await expect(
        run(() => h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC })),
      ).rejects.toMatchObject({
        internalContext: expect.objectContaining({ rule: 'CLAIM_DOCUMENT_LIMIT', limit: 2 }),
      });
    });

    it('takes the statuses that allow attaching from the injected policy', async () => {
      const allowed = harness({
        claim: claimRow({ status: 'APPROVED' }),
        attachment: { maxDocuments: 20, statusesAllowingAttach: ['APPROVED'] },
      });
      await expect(
        run(() => allowed.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC })),
      ).resolves.toMatchObject({ documentId: DOC });

      // And a status the policy leaves out is refused, even an open one.
      const refused = harness({
        attachment: { maxDocuments: 20, statusesAllowingAttach: ['APPROVED'] },
      });
      await expect(
        run(() => refused.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC })),
      ).rejects.toMatchObject({
        internalContext: expect.objectContaining({ rule: 'CLAIM_NOT_OPEN_FOR_DOCUMENTS' }),
      });
    });

    it('shows a reference whose file document-service deleted as DOCUMENT_REMOVED', async () => {
      const h = harness();
      const removedAt = new Date('2026-10-16T08:00:00.000Z');
      h.documents.push(
        {
          ...scope,
          id: 'CLD_1',
          documentId: 'DOC_A',
          createdBy: 'u',
          createdAt: new Date(),
          documentRemovedAt: null,
        },
        {
          ...scope,
          id: 'CLD_2',
          documentId: 'DOC_B',
          createdBy: 'u',
          createdAt: new Date(),
          documentRemovedAt: removedAt,
        },
      );
      const claim = await run(() => h.service.getClaim(ASSET_ID, CLAIM_ID));
      expect(claim.documents.map((d) => [d.documentId, d.state, d.documentRemovedAt])).toEqual([
        ['DOC_A', 'ATTACHED', null],
        ['DOC_B', 'DOCUMENT_REMOVED', removedAt.toISOString()],
      ]);
    });

    it.each(['APPROVED', 'REJECTED', 'SETTLED'])(
      'refuses a document on a %s claim',
      async (status) => {
        const h = harness({ claim: claimRow({ status }) });
        await expect(
          run(() => h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC })),
        ).rejects.toMatchObject({
          internalContext: expect.objectContaining({ rule: 'CLAIM_NOT_OPEN_FOR_DOCUMENTS' }),
        });
        expect(h.documents).toHaveLength(0);
      },
    );

    it('refuses the 21st document', async () => {
      const h = harness();
      for (let i = 0; i < 20; i += 1) h.documents.push({ documentId: `DOC_${i}` });
      await expect(
        run(() => h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC })),
      ).rejects.toMatchObject({
        internalContext: expect.objectContaining({ rule: 'CLAIM_DOCUMENT_LIMIT' }),
      });
    });

    it('answers 404 for a claim on another asset, before document-service is asked', async () => {
      const h = harness();
      await expect(
        run(() => h.service.attachDocument('AST_OTHER', CLAIM_ID, { documentId: DOC })),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(h.assertDocumentIsTheirs).not.toHaveBeenCalled();
    });

    it('lists the documents on the claim read, oldest first', async () => {
      const h = harness();
      await run(() => h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: DOC }));
      const claim = await run(() => h.service.getClaim(ASSET_ID, CLAIM_ID));
      expect(claim.documents.map((d) => d.documentId)).toEqual([DOC]);
    });
  });

  describe('reads', () => {
    const asset = { id: ASSET_ID, organizationId: DEH1, deletedAt: null };
    const foreign = [{ organizationId: 'ORG_OTHER' }, { assetId: 'AST_OTHER' }];
    const missing = { code: 'NOT_FOUND' };
    const detail = { claimId: CLAIM_ID, status: 'SETTLED', actor: 'USR_PREVIOUS' };
    const history = {
      organizationId: DEH1,
      assetId: ASSET_ID,
      category: 'INSURANCE',
      sourceEventId: CLAIM_ID + ':SETTLED',
      detail,
      occurredAt: new Date(),
    };
    const document = {
      ...scope,
      id: 'CLD_1',
      documentId: 'DOC_A',
      createdAt: new Date(),
      createdBy: 'USR_1',
    };

    it('keeps the filed term and its authorized evidence when a successor is recorded', async () => {
      const original = {
        ...asset,
        id: POLICY_ID,
        assetId: ASSET_ID,
        status: 'ACTIVE',
        validFrom: new Date('2024-01-01T00:00:00.000Z'),
        validTo: new Date('2024-12-31T23:59:59.999Z'),
        premiumMinor: 9007199254740993n,
        documentId: 'DOC_POLICY',
      };
      const policies = [original];
      const lines: Record<string, unknown>[] = [];
      const h = harness({ claim: null, policy: original, history: lines });
      h.policyRead.mockImplementation(
        async ({ where }: { where: { id: string } }) =>
          policies.find((row) => row.id === where.id) ?? null,
      );
      const incidentAt = original.validTo.toISOString();
      const claim = await run(() => h.service.submitClaim(ASSET_ID, { ...SUBMISSION, incidentAt }));
      lines.push(h.appended[0]!);
      const evidence = { documentId: 'DOC_01JDOCUMENT00000000000001' };
      const attached = await run(() => h.service.attachDocument(ASSET_ID, claim.id, evidence));
      expect(h.assertDocumentIsTheirs).toHaveBeenCalledWith(DEH1, ASSET_ID, evidence.documentId);
      const read = () => run(() => h.service.getClaim(ASSET_ID, claim.id));
      const before = await read();
      expect(before).toEqual({
        ...claim,
        documentSetVersion: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        coveragePeriod: { validFrom: original.validFrom.toISOString(), validTo: incidentAt },
        documents: [attached],
        history: [expect.objectContaining({ status: 'SUBMITTED' })],
      });

      policies.unshift({
        ...original,
        id: SUCCESSOR_ID,
        validFrom: new Date('2025-01-01T00:00:00.000Z'),
        validTo: new Date('2025-12-31T23:59:59.999Z'),
        documentId: 'DOC_SUCCESSOR',
      });
      original.status = 'EXPIRED';
      expect(await read()).toEqual(before);
      expect(h.policyRead).toHaveBeenLastCalledWith({
        where: { id: POLICY_ID, assetId: ASSET_ID, organizationId: DEH1, deletedAt: null },
        select: expect.objectContaining({ validFrom: true, validTo: true }),
      });
      expect(h.documentRead).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { organizationId: DEH1, assetId: ASSET_ID, claimId: claim.id },
        }),
      );
      expect(await run(() => h.service.attachDocument(ASSET_ID, claim.id, evidence))).toEqual(
        attached,
      );
      expect(h.documents).toHaveLength(1);
      h.documents.push({ ...document, claimId: claim.id, assetId: 'AST_OTHER' });
      await expect(read()).rejects.toMatchObject(missing);
      expect(h.enqueued).toHaveLength(2);
      expect(h.appended).toHaveLength(2);
    });

    it.each([
      null,
      ...foreign,
      { id: SUCCESSOR_ID },
      { deletedAt: new Date() },
      { status: 'CANCELLED' },
      simulatedReceipt,
      { validFrom: new Date(NaN) },
      { validFrom: new Date('2024-01-01T00:00:00.001Z') },
      { validTo: new Date('2023-12-31T23:59:59.999Z') },
    ])(
      'conceals the claim before evidence reads without its covering record %#',
      async (override) => {
        const h = harness({
          claim: claimRow({ incidentAt: new Date('2024-01-01T00:00:00.000Z') }),
          policy: override && {
            validFrom: new Date('2023-01-01T00:00:00.000Z'),
            validTo: new Date('2025-01-01T00:00:00.000Z'),
            ...override,
          },
        });
        await expect(run(() => h.service.getClaim(ASSET_ID, CLAIM_ID))).rejects.toMatchObject(
          missing,
        );
        expect(h.documentRead).not.toHaveBeenCalled();
      },
    );

    it('never resolves a simulated renewal reference as a policy', async () => {
      const policyId = simulatedReceipt.reference;
      const h = harness({ claim: claimRow({ policyId }), policy: { id: policyId } });
      await expect(run(() => h.service.getClaim(ASSET_ID, CLAIM_ID))).rejects.toMatchObject(
        missing,
      );
      expect(h.policyRead).not.toHaveBeenCalled();
      expect(h.documentRead).not.toHaveBeenCalled();
      await expect(
        run(() => h.service.submitClaim(ASSET_ID, { ...SUBMISSION, policyId })),
      ).rejects.toMatchObject(missing);
      expect(h.lockedPolicyRead).not.toHaveBeenCalled();
      expect(h.createClaim).not.toHaveBeenCalled();
      expect(h.enqueued).toEqual([]);
      expect(h.appended).toEqual([]);
    });

    it.each([{ id: 'AST_OTHER' }, { organizationId: 'ORG_OTHER' }, { deletedAt: new Date() }])(
      'hides claims for an invisible asset %#',
      async (override) => {
        const h = harness({ asset: { ...asset, ...override } });
        await expect(run(() => h.service.listClaims(ASSET_ID))).rejects.toMatchObject(missing);
        await expect(run(() => h.service.getClaim(ASSET_ID, CLAIM_ID))).rejects.toMatchObject(
          missing,
        );
      },
    );

    it.each(foreign)('rejects the entire mixed list %#', async (override) => {
      const h = harness({ claims: [claimRow(), claimRow({ id: 'CLM_OTHER', ...override })] });
      await expect(run(() => h.service.listClaims(ASSET_ID))).rejects.toMatchObject(missing);
    });

    it.each([...foreign, { id: 'CLM_OTHER' }])(
      'rejects substituted claims before reads or writes %#',
      async (override) => {
        const h = harness({ claim: claimRow(override) });
        await expect(run(() => h.service.getClaim(ASSET_ID, CLAIM_ID))).rejects.toMatchObject(
          missing,
        );
        await expect(
          run(() => h.service.startReview(ASSET_ID, CLAIM_ID, {})),
        ).rejects.toMatchObject(missing);
        expect(h.updates).toEqual([]);
        expect(h.appended).toEqual([]);
        expect(h.enqueued).toEqual([]);
      },
    );

    it.each([
      ...foreign,
      { category: 'DOCUMENT' },
      { sourceEventId: 'CLM_OTHER:SETTLED' },
      { detail: { ...detail, claimId: 'CLM_OTHER' } },
      { detail: { ...detail, policyId: SUCCESSOR_ID } },
      { detail: { ...detail, incidentAt: '2024-01-01T00:00:00.000Z' } },
      { detail: { ...detail, status: 'APPROVED' } },
      { detail: null },
    ])('rejects mixed history %#', async (override) => {
      const h = harness({ history: [history, { ...history, ...override }] });
      await expect(run(() => h.service.getClaim(ASSET_ID, CLAIM_ID))).rejects.toMatchObject(
        missing,
      );
    });

    it.each([...foreign, { claimId: 'CLM_OTHER' }])(
      'rejects mixed documents and a substituted retry %#',
      async (override) => {
        const h = harness();
        h.documents.push({ ...document, documentId: 'DOC_B' }, { ...document, ...override });
        await expect(run(() => h.service.getClaim(ASSET_ID, CLAIM_ID))).rejects.toMatchObject(
          missing,
        );
        await expect(
          run(() =>
            h.service.attachDocument(ASSET_ID, CLAIM_ID, { documentId: document.documentId }),
          ),
        ).rejects.toMatchObject(missing);
        expect(h.assertDocumentIsTheirs).not.toHaveBeenCalled();
        expect(h.enqueued).toEqual([]);
      },
    );

    it('shows transferred claims and history to the current tenant, preserving the original actor', async () => {
      const claim = claimRow({
        createdBy: detail.actor,
        status: detail.status,
        approvedAmountMinor: 9007199254740993n,
        settlementReference: 'REF_1',
      });
      const h = harness({ claim, history: [history] });
      const [listed] = await run(() => h.service.listClaims(ASSET_ID));
      expect(listed).toMatchObject({
        approvedAmountMinor: '9007199254740993',
        settlementReference: 'REF_1',
      });
      expect(await run(() => h.service.getClaim(ASSET_ID, CLAIM_ID))).toMatchObject({
        ...listed,
        history: [{ status: detail.status, actor: detail.actor }],
        documents: [],
      });
      await expect(
        run(() => h.service.getClaim(ASSET_ID, CLAIM_ID), { organizationId: 'ORG_PREVIOUS' }),
      ).rejects.toMatchObject(missing);
    });

    it('answers 404 for a claim on another asset', async () => {
      const h = harness();
      await expect(run(() => h.service.getClaim('AST_OTHER', CLAIM_ID))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('returns money as strings and the history oldest first', async () => {
      const h = harness();
      const claim = await run(() => h.service.getClaim(ASSET_ID, CLAIM_ID));

      expect(typeof claim.claimedAmountMinor).toBe('string');
      expect(claim.history).toEqual([]);
    });
  });
});
