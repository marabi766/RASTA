import { RastaError, createSystemContext, runWithContext } from '@rasta/nest-common';
import type { EconomicEnv } from '../config/env';
import type { LedgerService } from '../ledger/ledger.service';
import type { PrismaService } from '../prisma/prisma.service';
import { hashRequestBody, IdempotencyStore } from '../shared/idempotency';
import type { WalletRepository } from '../wallet/wallet.repository';
import { type ProposeResolutionDto, proposeResolutionSchema, requeueSchema } from './dto';
import { PaymentReconciliationController } from './payment-reconciliation.controller';
import { PaymentReconciliationOperator } from './payment-reconciliation.operator';
import type { PaymentReconciliationRepository } from './payment-reconciliation.repository';
import type { PaymentReconciler } from './payment-reconciler';
import type { PaymentService } from './payment.service';
import type { PaymentProvider } from './provider';

const organizationId = 'org-caller';
const id = 'intent-sample';
const resolutionId = 'resolution-sample';
const intent = { id, organizationId };
const resolution = { id: resolutionId, paymentIntentId: id, organizationId };
const routes = ['requeue', 'propose', 'approve', 'reject'] as const;
const states = ['fresh', 'conflicting', 'retained'] as const;
const reason = 'sample operator decision';
const reviewed = {
  reason,
  expectedTaskId: 'PRT_' + '0'.repeat(26),
  expectedStatus: 'ESCALATED',
  expectedEscalatedAt: '2026-01-01T00:00:00.000Z',
} as const;
const reviewedProposal = {
  reason,
  expectedTaskId: reviewed.expectedTaskId,
  expectedEscalatedAt: reviewed.expectedEscalatedAt,
  evidenceReference: 'sample-evidence',
  providerOutcome: 'NOT_REACHED',
} as const;
const key = 'sample-reconciliation-key';

// Match just the predicates the real operator supplied. Dropping a tenant or
// parent predicate would make the foreign or mismatched row visible.
function lookup(row: Record<string, string> | null) {
  return jest.fn(async ({ where }: { where: Record<string, string> }) =>
    row && Object.entries(where).every(([field, value]) => row[field] === value)
      ? { id: row.id }
      : null,
  );
}

function fixture(
  route: (typeof routes)[number],
  state: (typeof states)[number],
  intentRow: typeof intent | null = intent,
  resolutionRow: typeof resolution | null = resolution,
) {
  const readIntent = lookup(intentRow);
  const readResolution = lookup(resolutionRow);
  const lockOpenTask = jest.fn();
  const apply = jest
    .fn()
    .mockResolvedValue({ action: 'RETURN_HOLD', resolution: 'REFUND_NOT_REACHED' });
  const requeue = jest.fn().mockResolvedValue(1);
  const enqueue = jest.fn();
  const client = {
    paymentIntent: { findFirst: readIntent, findFirstOrThrow: jest.fn() },
    paymentReconciliationResolution: {
      findFirst: readResolution,
      create: jest.fn(),
      updateMany: jest.fn(),
    },
    paymentReconciliationTask: { findFirstOrThrow: jest.fn() },
    paymentReconciliationRequeue: { create: jest.fn(), findFirst: jest.fn() },
    idempotencyKey: {
      findUnique: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const transaction = jest.fn((work: (tx: typeof client) => Promise<unknown>) => work(client));
  const prisma = { client, transaction } as unknown as PrismaService;
  const env = {
    ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES: ['SYSTEM_ADMIN'],
    ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES: true,
  } as EconomicEnv;
  const lockIntent = jest.fn().mockResolvedValue(undefined);
  const lockWallet = jest
    .fn()
    .mockResolvedValue([{ id: 'wallet', organizationId, status: 'ACTIVE', currency: 'IRR' }]);
  const operator = new PaymentReconciliationOperator(
    prisma,
    { lockIntent } as unknown as PaymentService,
    { apply } as unknown as PaymentReconciler,
    {
      lockOpenTask,
      requeue,
      operatorOwnershipOf: jest.fn(),
    } as unknown as PaymentReconciliationRepository,
    {
      lock: lockWallet,
      findActiveHold: jest.fn().mockResolvedValue({}),
    } as unknown as WalletRepository,
    { enqueue } as unknown as LedgerService,
    { name: 'mock', simulated: true } as PaymentProvider,
    env,
  );
  const store = new IdempotencyStore(prisma, env);
  const run = jest.spyOn(store, 'run');
  const claim = jest.spyOn(store, 'claim');
  const release = jest.spyOn(store, 'release').mockResolvedValue(undefined);
  if (state === 'fresh') claim.mockResolvedValue({ kind: 'PROCEED', token: 'sample-claim' });
  else if (state === 'conflicting') claim.mockRejectedValue(RastaError.idempotencyKeyReused());
  else claim.mockResolvedValue({ kind: 'REPLAY', status: 200, body: { id: 'sample-stored' } });

  const controller = new PaymentReconciliationController(operator, store);
  type Role = 'SYSTEM_ADMIN' | 'UNION_ADMIN';
  const asResolver = <T>(role: Role, userId: string, work: () => Promise<T>): Promise<T> =>
    runWithContext(
      createSystemContext({
        correlationId: 'sample-reconciliation',
        authType: 'USER',
        roles: [role],
        userId,
        platformUserId: true,
        issuer: 'https://issuer.test',
        subject: 'sample-subject',
        organizationId,
        organizationIds: [organizationId],
      }),
      work,
    );
  const request = (
    role: Role = 'SYSTEM_ADMIN',
    requestKey = key,
    userId = 'user-sample',
    proposal: ProposeResolutionDto = reviewedProposal,
  ): Promise<unknown> =>
    asResolver(role, userId, async () => {
      if (route === 'requeue') return controller.requeue(id, requestKey, reviewed);
      if (route === 'propose') {
        return controller.propose(id, requestKey, proposal);
      }
      return controller[route](id, resolutionId, requestKey, { reason });
    });
  const receipt = ({
    role = 'SYSTEM_ADMIN',
    paymentIntentId = id,
    requestKey = key,
    submittedReason = reason,
    userId = 'user-sample',
    expectedTaskId = reviewed.expectedTaskId,
    expectedEscalatedAt = reviewed.expectedEscalatedAt,
  }: {
    role?: Role;
    paymentIntentId?: string;
    requestKey?: string;
    submittedReason?: string;
    userId?: string;
    expectedTaskId?: string;
    expectedEscalatedAt?: string;
  } = {}): Promise<unknown> =>
    asResolver<unknown>(role, userId, () => {
      if (route === 'requeue') {
        return controller.requeueReceipt(paymentIntentId, requestKey, {
          ...reviewed,
          expectedTaskId,
          expectedEscalatedAt,
          reason: submittedReason,
        });
      }
      if (route === 'propose') {
        return controller.proposalReceipt(paymentIntentId, requestKey, {
          ...reviewedProposal,
          reason: submittedReason,
        });
      }
      const decision = { reason: submittedReason };
      return route === 'approve'
        ? controller.approvalReceipt(paymentIntentId, resolutionId, requestKey, decision)
        : controller.rejectionReceipt(paymentIntentId, resolutionId, requestKey, decision);
    });

  function expectNoStoreAccess(): void {
    expect(client.idempotencyKey.findUnique).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  }
  return {
    client,
    transaction,
    lockOpenTask,
    apply,
    requeue,
    enqueue,
    env,
    request,
    receipt,
    readIntent,
    readResolution,
    lockIntent,
    lockWallet,
    claim,
    release,
    expectNoStoreAccess,
  };
}

describe.each(routes)('%s reconciliation target authorization', (route) => {
  const decision = route === 'approve' || route === 'reject';

  describe.each(states)('%s key', (state) => {
    it.each([
      { target: 'missing', row: null },
      { target: 'foreign', row: { ...intent, organizationId: 'org-other' } },
    ])('conceals a $target intent before key access', async ({ row }) => {
      const test = fixture(route, state, row);
      await expect(test.request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(test.readIntent).toHaveBeenCalledWith({ where: intent, select: { id: true } });
      expect(test.readResolution).not.toHaveBeenCalled();
      test.expectNoStoreAccess();
    });

    if (decision) {
      it.each([
        { target: 'missing', row: null },
        { target: 'foreign', row: { ...resolution, organizationId: 'org-other' } },
        { target: 'mismatched', row: { ...resolution, paymentIntentId: 'intent-other' } },
      ])('conceals a $target resolution before key access', async ({ row }) => {
        const test = fixture(route, state, intent, row);
        await expect(test.request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(test.readResolution).toHaveBeenCalledWith({
          where: resolution,
          select: { id: true },
        });
        test.expectNoStoreAccess();
      });
    }
  });

  it('refuses an unconfigured resolver before any lookup', async () => {
    const test = fixture(route, 'retained');
    await expect(test.request('UNION_ADMIN')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(test.readIntent).not.toHaveBeenCalled();
    expect(test.readResolution).not.toHaveBeenCalled();
    test.expectNoStoreAccess();
  });

  it('reports a key conflict for an authorized target', async () => {
    const { request, claim } = fixture(route, 'conflicting');
    await expect(request()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it('rechecks the target before returning a retained answer', async () => {
    const { request, readIntent, readResolution, claim, release } = fixture(route, 'retained');
    const read = decision ? readResolution : readIntent;
    read.mockResolvedValueOnce({ id: decision ? resolutionId : id }).mockResolvedValue(null);
    await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(release).not.toHaveBeenCalled();
  });

  it('still checks the intent under lock and releases a fresh claim on loss', async () => {
    const { request, lockIntent, claim, release } = fixture(route, 'fresh');
    await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(lockIntent).toHaveBeenCalledWith(expect.anything(), id, organizationId);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

const capturedIntent = {
  ...intent,
  status: 'CAPTURED',
  failureReason: 'REFUND_UNKNOWN',
  amountMinor: 100n,
  walletId: 'wallet',
  currency: 'IRR',
  provider: 'mock',
  simulated: true,
  createdBy: 'creator',
  createdByIssuer: 'https://issuer.test',
  createdBySubject: 'creator',
};

it.each([{ provider: 'foreign' }, { simulated: false }, { currency: 'USD' }])(
  'blocks an operator proposal for mismatched terms %j',
  async (change) => {
    const f = fixture('propose', 'fresh');
    f.lockIntent.mockResolvedValue('CAPTURED');
    f.client.paymentIntent.findFirstOrThrow.mockResolvedValue({ ...capturedIntent, ...change });
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledTimes(1);
  },
);

// Exercise the actual operator, transaction answer and receipt digest. Only
// persistence, claim acquisition and effect dependencies are test doubles.
function readyCommand(route: (typeof routes)[number], fourEyes = true) {
  const test = fixture(route, 'fresh');
  const { client, readResolution } = test;
  test.env.ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES = fourEyes;
  const now = new Date('2026-01-01T00:00:00.000Z');
  const task = {
    id: reviewed.expectedTaskId,
    organizationId,
    paymentIntentId: id,
    kind: 'REFUND',
    createdAt: now,
    status: 'PENDING',
    attempts: 0,
    lastOutcome: 'REQUEUED',
    nextAttemptAt: now,
    escalatedAt: now,
    resolution: null,
    resolvedBy: null,
    doneAt: null,
  };
  test.lockIntent.mockResolvedValue('CAPTURED');
  client.paymentIntent.findFirstOrThrow.mockResolvedValue(capturedIntent);
  test.lockOpenTask.mockResolvedValue({ ...task, status: 'ESCALATED', leased: false });
  client.paymentReconciliationTask.findFirstOrThrow.mockResolvedValue(task);

  const proposal = {
    ...resolution,
    taskId: task.id,
    status: 'PENDING_APPROVAL',
    fourEyes,
    proposedAt: now,
    proposedBy: 'proposer',
    proposedBySubject: 'proposer',
    proposedByIssuer: 'https://issuer.test',
    providerOutcome: 'NOT_REACHED',
    evidenceReference: 'sample-evidence',
    reason: 'initial proposal',
    decidedBy: null,
    decisionReason: null,
    decidedAt: null,
  };
  readResolution.mockImplementation(async ({ where }) => (where.status ? null : proposal));
  const resolutions = client.paymentReconciliationResolution;
  resolutions.create.mockImplementation(({ data }: { data: object }) =>
    Object.assign(proposal, data),
  );
  resolutions.updateMany.mockImplementation(({ data }: { data: object }) => {
    Object.assign(proposal, data);
    return { count: 1 };
  });
  const audit = client.paymentReconciliationRequeue;
  const requeueRow = { id: '', task };
  audit.create.mockImplementation(({ data }: { data: object }) => Object.assign(requeueRow, data));
  audit.findFirst.mockResolvedValue(requeueRow);
  const record: Record<string, unknown> = route === 'requeue' ? requeueRow : proposal;
  return { ...test, task, record };
}

it.each([
  { expectedTaskId: undefined },
  { expectedEscalatedAt: undefined },
  { expectedTaskId: 'another' },
  { expectedEscalatedAt: '2026-01-01' },
  { organizationId },
])('rejects invalid proposal review %#', (change) => {
  expect(proposeResolutionSchema.safeParse({ ...reviewedProposal, ...change }).success).toBe(false);
});

it.each([
  { reason },
  { ...reviewed, expectedStatus: 'PENDING' },
  { ...reviewed, expectedTaskId: 'another' },
  { ...reviewed, expectedEscalatedAt: '2026-01-01' },
  { ...reviewed, organizationId },
])('rejects invalid escalation review %#', (body) => {
  expect(requeueSchema.safeParse(body).success).toBe(false);
});

it.each([
  { status: 'PENDING', attempts: 0 },
  { status: 'PENDING', attempts: 3 },
  { id: 'PRT_replacement' },
  { escalatedAt: new Date('2026-01-01T00:00:00.001Z') },
  { escalatedAt: null },
])('rejects stale review %# under lock before reset, audit or outbox', async (change) => {
  for (const route of ['propose', 'requeue'] as const) {
    const f = readyCommand(route);
    f.lockOpenTask.mockResolvedValue({ ...f.task, leased: false, status: 'ESCALATED', ...change });
    await expect(f.request()).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
    expect(f.requeue).not.toHaveBeenCalled();
    expect(f.client.paymentReconciliationRequeue.create).not.toHaveBeenCalled();
    expect(f.client.paymentReconciliationResolution.create).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.client.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledTimes(1);
  }
});

it('accepts a new review after the same task escalates again without applying a refund', async () => {
  const f = readyCommand('propose');
  const escalatedAt = new Date('2026-01-01T00:00:00.001Z');
  f.lockOpenTask.mockResolvedValue({ ...f.task, leased: false, status: 'ESCALATED', escalatedAt });
  await expect(f.request()).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
  expect(f.client.paymentReconciliationResolution.create).not.toHaveBeenCalled();
  await expect(
    f.request('SYSTEM_ADMIN', 'new-review-key', 'user-sample', {
      ...reviewedProposal,
      expectedEscalatedAt: escalatedAt.toISOString(),
    }),
  ).resolves.toMatchObject({ status: 'PENDING_APPROVAL' });
  expect(f.claim.mock.calls[0]![2]).not.toEqual(f.claim.mock.calls[1]![2]);
  expect(f.client.paymentReconciliationResolution.create).toHaveBeenCalledTimes(1);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.apply).not.toHaveBeenCalled();
});

it('allows just one of two admins with distinct keys to consume the same escalation', async () => {
  const f = readyCommand('requeue');
  // Model the database serializing transactions on the same payment intent.
  let previous: Promise<unknown> = Promise.resolve();
  f.transaction.mockImplementation((work) => {
    const current = previous.then(() => work(f.client));
    previous = current.catch(() => undefined);
    return current;
  });
  let status = 'ESCALATED';
  f.lockOpenTask.mockImplementation(async () => ({ ...f.task, status, leased: false }));
  f.requeue.mockImplementation(async () => {
    status = 'PENDING';
    return 1;
  });
  const results = await Promise.allSettled([
    f.request('SYSTEM_ADMIN', 'first-review-key', 'admin-a'),
    f.request('SYSTEM_ADMIN', 'second-review-key', 'admin-b'),
  ]);
  expect(results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ status: 'fulfilled' }),
      expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({ code: 'INVALID_STATE_TRANSITION' }),
      }),
    ]),
  );
  expect(f.requeue).toHaveBeenCalledTimes(1);
  expect(f.client.paymentReconciliationRequeue.create).toHaveBeenCalledTimes(1);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
});

describe.each(routes)('%s reconciliation intent lock', (route) => {
  it.each([
    { field: 'id', row: { ...capturedIntent, id: 'other-intent' }, locked: 'CAPTURED' },
    {
      field: 'organization',
      row: { ...capturedIntent, organizationId: 'other-org' },
      locked: 'CAPTURED',
    },
    { field: 'status', row: capturedIntent, locked: 'AUTHORIZED' },
  ])('refuses a mismatched $field before any effect', async ({ row, locked }) => {
    const f = readyCommand(route);
    const { client } = f;
    f.lockIntent.mockResolvedValue(locked);
    client.paymentIntent.findFirstOrThrow.mockResolvedValue(row);

    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.lockIntent).toHaveBeenCalledWith(client, id, organizationId);
    expect(client.paymentIntent.findFirstOrThrow).toHaveBeenCalledWith({
      where: { id, organizationId },
    });
    expect(f.lockWallet).not.toHaveBeenCalled();
    expect(f.lockOpenTask).not.toHaveBeenCalled();
    expect(f.requeue).not.toHaveBeenCalled();
    expect(client.paymentReconciliationRequeue.create).not.toHaveBeenCalled();
    expect(client.paymentReconciliationResolution.create).not.toHaveBeenCalled();
    expect(client.paymentReconciliationResolution.updateMany).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(client.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledTimes(1);
  });
});

async function committed(route: (typeof routes)[number], fourEyes = true) {
  const test = readyCommand(route, fourEyes);
  const { client, claim, request } = test;
  const original = await request();
  const { data } = client.idempotencyKey.updateMany.mock.calls[0][0] as {
    data: { responseStatus: number; responseBody: Record<string, unknown>; claimToken: string };
  };
  const replay = {
    kind: 'REPLAY' as const,
    status: data.responseStatus,
    body: structuredClone(data.responseBody),
    receipt: data.claimToken,
  };
  claim.mockResolvedValue(replay);
  return { ...test, original, replay };
}

async function lostResponse(route: (typeof routes)[number], fourEyes = true) {
  const test = await committed(route, fourEyes);
  const { claim, replay, client } = test;
  const [endpoint, , body] = claim.mock.calls[0]!;
  const row = {
    state: 'COMPLETED',
    expiresAt: new Date('2099-01-01T00:00:00Z'),
    requestHash: hashRequestBody(body),
    canonicalHash: null,
    actorHash: hashRequestBody({
      authType: 'USER',
      issuer: 'https://issuer.test',
      subject: 'sample-subject',
    }),
    responseStatus: replay.status,
    responseBody: replay.body,
    claimToken: replay.receipt,
  };
  client.idempotencyKey.findUnique.mockResolvedValue(row);
  function expectNoRepeat(): void {
    expect(claim).toHaveBeenCalledTimes(1);
    expect(test.transaction).toHaveBeenCalledTimes(1);
    expect(client.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(test.release).not.toHaveBeenCalled();
    expect(test.apply).toHaveBeenCalledTimes(route === 'approve' ? 1 : 0);
    expect(test.enqueue).toHaveBeenCalledTimes(route === 'approve' ? 0 : 1);
    expect(test.requeue).toHaveBeenCalledTimes(route === 'requeue' ? 1 : 0);
    expect(client.paymentReconciliationRequeue.create).toHaveBeenCalledTimes(
      route === 'requeue' ? 1 : 0,
    );
  }
  return { ...test, row, endpoint, expectNoRepeat };
}

it('reads the original requeue after a later escalation and completion without exposing current state', async () => {
  const f = await lostResponse('requeue');
  const proof = {
    operation: 'requeue',
    submissionId: key,
    paymentIntentId: id,
    requeueId: f.record.id,
    taskId: reviewed.expectedTaskId,
    kind: f.task.kind,
    taskCreatedAt: f.task.createdAt.toISOString(),
    escalatedAt: reviewed.expectedEscalatedAt,
  };
  const later = new Date('2026-02-01T00:00:00.000Z');
  Object.assign(f.task, {
    status: 'ESCALATED',
    escalatedAt: later,
    attempts: 4,
    nextAttemptAt: later,
  });
  await expect(f.receipt()).resolves.toStrictEqual(proof);
  Object.assign(f.task, { status: 'DONE', doneAt: later, resolution: 'REFUNDED' });
  await expect(f.receipt()).resolves.toStrictEqual(proof);
  expect(f.client.idempotencyKey.findUnique).toHaveBeenCalledWith({
    where: {
      organizationId_endpoint_key: {
        organizationId,
        endpoint: 'POST /v1/payment-intents/:id/reconciliation/requeue',
        key,
      },
    },
  });
  expect(f.client.paymentReconciliationRequeue.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        id: f.record.id,
        organizationId,
        paymentIntentId: id,
        taskId: f.task.id,
        task: { organizationId, paymentIntentId: id },
      },
    }),
  );
  f.expectNoRepeat();
});

it('rejects the original requeue key and body for another accessible intent', async () => {
  const f = await lostResponse('requeue');
  const otherIntent = { id: 'other-intent', organizationId };
  f.readIntent.mockImplementationOnce(lookup(otherIntent));

  await expect(f.receipt({ paymentIntentId: otherIntent.id })).rejects.toMatchObject({
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  expect(f.readIntent).toHaveBeenLastCalledWith({ where: otherIntent, select: { id: true } });
  expect(f.client.paymentReconciliationRequeue.findFirst).not.toHaveBeenCalled();
  f.expectNoRepeat();
});

it('rejects a different reviewed requeue or substituted requeue evidence', async () => {
  const f = await lostResponse('requeue');
  for (const mismatch of [
    { expectedTaskId: 'PRT_' + '1'.repeat(26) },
    { expectedEscalatedAt: '2026-01-01T00:00:00.001Z' },
  ]) {
    await expect(f.receipt(mismatch)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  }
  for (const row of [
    null,
    { ...f.record, id: 'later-requeue' },
    { ...f.record, organizationId: 'other-organization' },
    { ...f.record, paymentIntentId: 'other-intent' },
    { ...f.record, requestedBy: 'other-resolver' },
    { ...f.record, requestedByIssuer: 'https://other.test' },
    { ...f.record, reason: 'different reason' },
  ]) {
    f.client.paymentReconciliationRequeue.findFirst.mockResolvedValueOnce(row);
    await expect(f.receipt()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  }
  f.expectNoRepeat();
});

describe.each(['propose', 'approve', 'reject'] as const)(
  '%s resolution receipt lookup',
  (route) => {
    it('recovers only the original receipt under the tenant, endpoint and key', async () => {
      const f = await lostResponse(route);
      if (route === 'propose') {
        Object.assign(f.record, {
          status: 'REJECTED',
          decidedAt: new Date(),
          decidedBy: 'later-reviewer',
          decisionReason: 'private later decision',
        });
      }
      const proof = {
        operation: route,
        submissionId: key,
        paymentIntentId: id,
        resolutionId: f.row.responseBody.id,
        recordedAt:
          route === 'propose' ? f.row.responseBody.proposedAt : f.row.responseBody.decidedAt,
      };
      await expect(f.receipt()).resolves.toStrictEqual(proof);
      await expect(f.receipt()).resolves.toStrictEqual(proof);
      expect(f.client.idempotencyKey.findUnique).toHaveBeenCalledWith({
        where: { organizationId_endpoint_key: { organizationId, endpoint: f.endpoint, key } },
      });
      expect(f.readResolution).toHaveBeenCalledWith({
        where: {
          ...resolution,
          id: proof.resolutionId,
          task: { organizationId, paymentIntentId: id },
        },
      });
      f.expectNoRepeat();
    });
  },
);

describe.each(routes)('%s read-only receipt lookup', (route) => {
  it('rechecks current resolver access and tenant ownership before touching a key', async () => {
    const denied = fixture(route, 'fresh');
    await expect(denied.receipt({ role: 'UNION_ADMIN' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(denied.readIntent).not.toHaveBeenCalled();
    denied.expectNoStoreAccess();
    const foreign = fixture(route, 'fresh', { ...intent, organizationId: 'org-other' });
    await expect(foreign.receipt()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    foreign.expectNoStoreAccess();
  });

  it('never reserves a missing, expired, refused, pending or legacy key', async () => {
    const f = await lostResponse(route);
    for (const row of [
      null,
      { ...f.row, expiresAt: new Date(0) },
      { ...f.row, responseStatus: 409 },
      { ...f.row, state: 'IN_PROGRESS' },
      { ...f.row, claimToken: null },
      { ...f.row, claimToken: '00000000-0000-4000-8000-000000000000' },
    ]) {
      f.client.idempotencyKey.findUnique.mockResolvedValueOnce(row);
      await expect(f.receipt()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    f.expectNoRepeat();
  });

  it('refuses another body, a copied receipt, a different principal or changed evidence', async () => {
    const f = await lostResponse(route);
    const conflict = { code: 'IDEMPOTENCY_KEY_REUSED' };
    const invalid = { code: 'INTERNAL_ERROR' };
    await expect(f.receipt({ submittedReason: 'another decision' })).rejects.toMatchObject(
      conflict,
    );
    await expect(f.receipt({ userId: 'other-user' })).rejects.toMatchObject(conflict);
    await expect(f.receipt({ requestKey: 'copied-to-another-key' })).rejects.toMatchObject(invalid);
    for (const actorHash of [null, hashRequestBody({ subject: 'another' })]) {
      f.client.idempotencyKey.findUnique.mockResolvedValueOnce({ ...f.row, actorHash });
      await expect(f.receipt()).rejects.toMatchObject(conflict);
    }
    const subjectField = {
      propose: 'proposedBySubject',
      approve: 'decidedBySubject',
      reject: 'decidedBySubject',
      requeue: 'requestedBySubject',
    };
    f.record[subjectField[route]] = 'another';
    await expect(f.receipt()).rejects.toMatchObject(invalid);
    f.expectNoRepeat();
  });
});

it.each(['approve', 'reject'] as const)(
  'cannot recover %s for a resolution under another intent',
  async (route) => {
    const f = fixture(route, 'fresh', intent, { ...resolution, paymentIntentId: 'another' });
    await expect(f.receipt()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    f.expectNoStoreAccess();
  },
);

it('does not present a single-actor approval as a pending proposal receipt', async () => {
  const f = await lostResponse('propose', false);
  await expect(f.receipt()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.claim).toHaveBeenCalledTimes(1);
});

describe.each(routes)('%s reconciliation receipts', (route) => {
  it('returns the original public snapshot once the task or proposal has advanced', async () => {
    const { request, original, record, task, transaction, client, apply, enqueue, requeue } =
      await committed(route);
    Object.assign(task, {
      status: 'DONE',
      attempts: 4,
      nextAttemptAt: new Date(),
      doneAt: new Date(),
    });
    if (route === 'propose') {
      Object.assign(record, {
        status: 'APPROVED',
        decidedAt: new Date(),
        decidedBy: 'later',
        decisionReason: 'private later decision',
      });
      expect(original).toMatchObject({
        status: 'PENDING_APPROVAL',
        decidedBy: null,
        decisionReason: null,
      });
    }
    const result = await request();
    expect(result).toStrictEqual(original);
    expect(result).not.toHaveProperty('requeueId');
    expect(result).not.toHaveProperty('correlationId');
    expect(result).not.toHaveProperty('proposedBySubject');
    const lookup =
      route === 'requeue'
        ? client.paymentReconciliationRequeue
        : client.paymentReconciliationResolution;
    expect(lookup.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          id: record.id,
          organizationId,
          paymentIntentId: id,
          task: { organizationId, paymentIntentId: id },
          ...(route === 'requeue' && { taskId: task.id }),
        },
      }),
    );
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(route === 'approve' ? 1 : 0);
    expect(enqueue).toHaveBeenCalledTimes(route === 'approve' ? 0 : 1);
    expect(requeue).toHaveBeenCalledTimes(route === 'requeue' ? 1 : 0);
    expect(client.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a different key, extra private data, swapped identity or absent digest', async () => {
    const { request, replay, transaction, claim } = await committed(route);
    const failure = { code: 'INTERNAL_ERROR' };
    await expect(request('SYSTEM_ADMIN', 'another-sample-key')).rejects.toMatchObject(failure);
    claim.mockResolvedValueOnce({
      ...replay,
      body: { ...replay.body, privateField: 'private value' },
    });
    await expect(request()).rejects.toMatchObject(failure);
    const altered =
      route === 'requeue'
        ? { task: { ...(replay.body.task as object), attempts: 9 } }
        : { status: route === 'approve' ? 'REJECTED' : 'APPROVED' };
    claim.mockResolvedValueOnce({ ...replay, body: { ...replay.body, ...altered } });
    await expect(request()).rejects.toMatchObject(failure);
    const swap =
      route === 'requeue' ? { requeueId: 'another' } : { id: 'another', status: 'APPROVED' };
    claim.mockResolvedValueOnce({
      ...replay,
      body: { ...replay.body, ...swap, privateField: 'private value' },
    });
    await expect(request()).rejects.toMatchObject(failure);
    claim.mockResolvedValueOnce({ kind: 'REPLAY', status: 200, body: replay.body });
    await expect(request()).rejects.toMatchObject(failure);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('checks committed attribution and terms independently of a valid digest', async () => {
    const { record, request, transaction } = await committed(route);
    const fields =
      route === 'requeue'
        ? ['requestedBy', 'requestedByIssuer', 'requestedBySubject', 'reason']
        : route === 'propose'
          ? [
              'proposedBy',
              'proposedByIssuer',
              'proposedBySubject',
              'reason',
              'providerOutcome',
              'evidenceReference',
            ]
          : [
              'decidedBy',
              'decidedByIssuer',
              'decidedBySubject',
              'decisionReason',
              'decidedAt',
              'status',
            ];
    for (const field of ['organizationId', 'paymentIntentId', 'taskId', 'id', ...fields]) {
      const was = record[field];
      record[field] = field === 'decidedAt' ? null : 'different';
      await expect(request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      record[field] = was;
    }
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});

it('requires the exact requeue audit even after another requeue of the same task', async () => {
  const { client, record, request, requeue } = await committed('requeue');
  client.paymentReconciliationRequeue.findFirst
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...record, id: 'later-requeue' });
  await expect(request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  await expect(request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(requeue).toHaveBeenCalledTimes(1);
});

it('verifies a single-resolver approval inline without applying it again', async () => {
  const { original, request, record, apply } = await committed('propose', false);
  expect(original).toMatchObject({ status: 'APPROVED', fourEyes: false });
  await expect(request()).resolves.toStrictEqual(original);
  Object.assign(record, { decidedBySubject: 'different' });
  await expect(request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(apply).toHaveBeenCalledTimes(1);
});
