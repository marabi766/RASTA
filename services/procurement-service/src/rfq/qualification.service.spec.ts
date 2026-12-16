import { randomBytes } from 'node:crypto';
import { RastaError, runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { IdempotencyKey } from '../generated/prisma';
import { idempotentRequest, type ClaimFence, type IdempotentRequest } from '../shared/idempotency';
import { EnvKekProvider } from './key-provider';
import {
  qualificationSchema,
  type Qualification,
  type QualificationResult,
} from './qualification.dto';
import { RfqQualificationService } from './qualification.service';
import type { StandingOfOrganization } from './supplier-standing.client';

const id = 'RFQ_' + '1'.repeat(26);
const organizationId = 'ORG_' + '2'.repeat(26);
const supplier = 'ORG_' + '3'.repeat(26);
const quotationId = 'QOT_' + '4'.repeat(26);
const actorId = 'USR_ONE';
const roles = ['ORGANIZATION_ADMIN'];
const at = new Date('2031-02-01T12:00:00.000Z');
const asOf = at.toISOString();
const approve: Qualification = { kind: 'QUALIFICATION', quotationId, qualified: true };
const reject: Qualification = {
  kind: 'QUALIFICATION',
  quotationId,
  qualified: false,
  reasonCode: 'NOT_ELIGIBLE',
};

function fixture() {
  const env = {
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
    PROCUREMENT_RFQ_EVALUATOR_ROLES: roles,
    PROCUREMENT_RFQ_ISSUER_ROLES: roles,
    PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
    PROCUREMENT_COI_RULES: ['SELECTOR_NOT_EVALUATOR'],
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
    PROCUREMENT_SUPPLIER_STANDING_MAX_AGE_MS: 15000,
    PROCUREMENT_SUPPLIER_STANDING_MAX_FUTURE_MS: 5000,
  } as ProcurementEnv;
  const rfq = {
    id,
    organizationId,
    issuedBy: actorId,
    version: 3,
    status: 'EVALUATING',
    closedAt: at,
    cancelledAt: null,
  };
  const bid = {
    id: quotationId,
    organizationId,
    rfqId: id,
    revision: 2,
    contentCommitment: 'digest',
    supplierOrganizationId: supplier,
    status: 'SUBMITTED',
    withdrawnAt: null as Date | null,
  };
  const locked = { ...rfq };
  const current = { ...bid };
  const records: IdempotencyKey[] = [];
  let inTx = false;
  const outside = jest.fn();
  const now = jest.fn(async () => at);
  const enqueue = jest.fn();
  const hold = jest.fn();
  const tx = {
    quotation: { findFirst: jest.fn(async () => (inTx ? current : bid)) },
    idempotencyKey: {
      findFirst: jest.fn(async () => records[0] ?? null),
      create: jest.fn(async ({ data }: { data: IdempotencyKey }) => {
        expect(inTx).toBe(true);
        records.push(data);
      }),
    },
  };
  const prisma = {
    client: tx,
    transaction: async (work: (db: typeof tx) => Promise<unknown>) => {
      inTx = true;
      try {
        return await work(tx);
      } finally {
        inTx = false;
      }
    },
  };
  const repository = {
    findRfq: jest.fn(async () => rfq),
    lockRfq: jest.fn(async () => locked),
    bidderIds: jest.fn(async () => new Set([supplier, 'ORG_WITHDRAWN'])),
  };
  const live = { asOf, memberships: [{ organizationId, roles }] };
  const read = jest.fn(async () => {
    outside(inTx);
    return live;
  });
  const standing: StandingOfOrganization = {
    organizationId: supplier,
    goodsSupplyApprovedAt: asOf,
    contractingApprovedAt: null,
    suspensions: [],
    asOf,
  };
  const fetchStanding = jest.fn(async () => {
    outside(inTx);
    return standing;
  });
  const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
  const saved = new Map<string, QualificationResult>();
  const execute = jest.fn(
    async (
      _endpoint: string,
      { key }: IdempotentRequest,
      _body: unknown,
      _status: number,
      work: (fence: ClaimFence<QualificationResult>) => Promise<QualificationResult>,
      guard: { project: (stored: unknown, target?: string) => Promise<QualificationResult> },
    ) => {
      if (saved.has(key)) return { result: await guard.project(saved.get(key), quotationId) };
      const result = await work({
        hold,
        complete: async (db, value, target) => {
          expect(db).toBe(tx);
          expect(target).toBe(quotationId);
          return value;
        },
      });
      saved.set(key, result);
      return { result };
    },
  );
  const service = new RfqQualificationService(
    ...([
      new ProcurementAccess(env),
      repository,
      prisma,
      { read },
      { fetchStanding },
      keys,
      { now },
      { enqueue },
      { execute },
      env,
    ] as unknown as ConstructorParameters<typeof RfqQualificationService>),
  );
  const call = (
    command: Qualification = approve,
    overrides: Partial<RequestContext> = {},
    key = 'first-key',
  ): Promise<QualificationResult> =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        userId: actorId,
        issuer: 'issuer',
        subject: 'sub1',
        platformUserId: true,
        roles,
        organizationId,
        organizationIds: [organizationId],
        ...overrides,
      } as RequestContext,
      () => service.qualify(id, command, idempotentRequest({ 'idempotency-key': key })),
    );
  return {
    call,
    env,
    rfq,
    bid,
    locked,
    current,
    records,
    read,
    live,
    standing,
    fetchStanding,
    now,
    tx,
    repository,
    execute,
    enqueue,
    hold,
    outside,
    saved,
  };
}

describe('RFQ qualification (ADR-070 §§5,7)', () => {
  it('binds one permanent decision to the exact opened revision and emits a minimal event in the fenced transaction', async () => {
    const f = fixture();
    const receipt = await f.call();
    expect(receipt).toEqual({
      rfqId: id,
      quotationId,
      revision: 2,
      decision: 'QUALIFIED',
      decidedAt: asOf,
    });
    expect(f.fetchStanding).toHaveBeenCalledWith(supplier);
    expect(f.outside).not.toHaveBeenCalledWith(true);
    expect(f.repository.lockRfq).toHaveBeenCalledWith(f.tx, organizationId, id);
    expect(f.hold.mock.invocationCallOrder[0]).toBeLessThan(
      f.repository.lockRfq.mock.invocationCallOrder[0]!,
    );
    expect(f.tx.quotation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId, rfqId: id, id: quotationId } }),
    );
    expect(f.records[0]).toMatchObject({
      organizationId,
      key: quotationId,
      responseBody: { actorId, command: approve, eligibleAsOf: asOf },
    });
    expect(f.enqueue).toHaveBeenCalledWith(f.tx, {
      organizationId,
      aggregateId: id,
      eventName: 'RFQ_QUALIFICATION',
      occurredAt: at,
      payload: {
        organizationId,
        actorId,
        rfqId: id,
        rfqVersion: 3,
        quotationId,
        outcome: 'QUALIFIED',
      },
    });
    await expect(f.call()).resolves.toEqual(receipt);
    await expect(f.call(approve, {}, 'after-expiry')).resolves.toEqual(receipt);
    expect(f.records).toHaveLength(1);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(f.fetchStanding).toHaveBeenCalledTimes(1);
  });
  it('preserves a competing decision committed during the remote standing check', async () => {
    const f = fixture();
    f.fetchStanding.mockImplementationOnce(async () => {
      await f.call(reject, { userId: 'USR_TWO' }, 'competing-key');
      return f.standing;
    });
    await expect(f.call()).rejects.toMatchObject({ status: 409 });
    expect(f.repository.lockRfq).toHaveBeenCalledTimes(2);
    expect(f.records).toHaveLength(1);
    expect(f.records[0]?.responseBody).toEqual({
      actorId: 'USR_TWO',
      command: reject,
      eligibleAsOf: null,
    });
    expect(f.enqueue.mock.calls.map(([, event]) => event.payload.outcome)).toEqual([
      'DISQUALIFIED',
      'DENIED',
    ]);
  });
  it('does not replace a disqualification or let a different actor adopt it', async () => {
    const f = fixture();
    await expect(f.call(reject)).resolves.toMatchObject({ decision: 'DISQUALIFIED' });
    await expect(f.call(approve, {}, 'second-key')).rejects.toMatchObject({ status: 409 });
    await expect(f.call(reject, { userId: 'USR_TWO' }, 'third-key')).rejects.toMatchObject({
      status: 409,
    });
    expect(f.records).toHaveLength(1);
    expect(f.records[0]?.responseBody).toEqual({ actorId, command: reject, eligibleAsOf: null });
    expect(f.fetchStanding).not.toHaveBeenCalled();
  });
  it.each(['buyer', 'quotation', 'other RFQ', 'service'])(
    'returns a silent 404 for foreign %s',
    async (which) => {
      const f = fixture();
      if (which === 'buyer') f.rfq.organizationId = supplier;
      if (which === 'quotation') f.bid.organizationId = supplier;
      if (which === 'other RFQ') f.bid.rfqId = 'another';
      await expect(
        f.call(approve, which === 'service' ? { authType: 'SERVICE' } : {}),
      ).rejects.toMatchObject({ status: 404 });
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.fetchStanding).not.toHaveBeenCalled();
    },
  );
  it.each([
    'SUPPLIER',
    'UNION_ADMIN',
    'SYSTEM_ADMIN',
    'AUDITOR',
    'missing role',
    'live role',
    'token conflict',
    'live conflict',
    'issuer',
  ])('audits and blocks %s before key access', async (which) => {
    const f = fixture();
    const ctx: { roles?: string[]; organizationIds?: string[] } = {};
    if (which === 'missing role') ctx.roles = ['PROCUREMENT_USER'];
    else if (which === 'live role') f.live.memberships = [];
    else if (which === 'token conflict') ctx.organizationIds = [organizationId, supplier];
    else if (which === 'live conflict')
      f.live.memberships.push({ organizationId: 'ORG_WITHDRAWN', roles: [] });
    else if (which === 'issuer') f.env.PROCUREMENT_COI_RULES.push('EVALUATOR_NOT_RFQ_ISSUER');
    else ctx.roles = [...roles, which];
    await expect(f.call(approve, ctx)).rejects.toMatchObject({ status: 403 });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.enqueue).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({ payload: expect.objectContaining({ outcome: 'DENIED' }) }),
    );
  });
  it('rechecks live membership after a replay wait', async () => {
    const f = fixture();
    await f.call();
    f.read.mockResolvedValueOnce(f.live).mockResolvedValueOnce({ asOf, memberships: [] });
    await expect(f.call()).rejects.toMatchObject({ status: 403 });
    expect(f.records).toHaveLength(1);
  });
  it.each(['suspended', 'contracting only'])(
    'refuses %s suppliers without writing a decision',
    async (which) => {
      const f = fixture();
      if (which === 'suspended')
        f.standing.suspensions.push({ suspensionId: 'x', suspendedAt: asOf, reinstatedAt: null });
      else {
        f.standing.goodsSupplyApprovedAt = null;
        f.standing.contractingApprovedAt = asOf;
      }
      await expect(f.call()).rejects.toMatchObject({
        status: 422,
        details: [expect.objectContaining({ code: 'SUPPLIER_NOT_ELIGIBLE' })],
      });
      expect(f.repository.lockRfq).not.toHaveBeenCalled();
      expect(f.records).toHaveLength(0);
    },
  );
  it.each(['supplier', 'identity', 'wrong supplier', 'expired standing', 'expired membership'])(
    'fails closed on %s and permits retry',
    async (which) => {
      const f = fixture();
      if (which === 'supplier')
        f.fetchStanding.mockRejectedValueOnce(RastaError.upstreamUnavailable('supplier-service'));
      if (which === 'identity') f.read.mockRejectedValueOnce(new Error('offline'));
      if (which === 'wrong supplier')
        f.fetchStanding.mockResolvedValueOnce({ ...f.standing, organizationId });
      if (which.startsWith('expired'))
        f.repository.lockRfq.mockImplementationOnce(async () => {
          f.now.mockResolvedValueOnce(
            new Date(at.getTime() + (which === 'expired standing' ? 16000 : 31000)),
          );
          return f.locked;
        });
      await expect(f.call()).rejects.toMatchObject({ status: 503 });
      expect(f.records).toHaveLength(0);
      await expect(f.call()).resolves.toMatchObject({ decision: 'QUALIFIED' });
    },
  );
  it.each([
    'closed',
    'withdrawn',
    'late withdrawal',
    'late close',
    'version',
    'revision',
    'supplier',
    'commitment',
  ])('blocks %s even across the lock wait', async (which) => {
    const f = fixture();
    if (which === 'closed') f.rfq.status = 'CLOSED';
    if (which === 'withdrawn') f.bid.status = 'WITHDRAWN';
    if (which === 'late withdrawal') f.current.withdrawnAt = at;
    if (which === 'late close') f.locked.status = 'EVALUATED';
    if (which === 'version') f.locked.version++;
    if (which === 'revision') f.current.revision++;
    if (which === 'supplier') f.current.supplierOrganizationId = 'ORG_OTHER';
    if (which === 'commitment') f.current.contentCommitment = 'changed';
    await expect(f.call()).rejects.toMatchObject({ status: 409 });
    expect(f.records).toHaveLength(0);
  });
  it('rechecks all bidder organizations under lock', async () => {
    const f = fixture();
    f.live.memberships.push({ organizationId: 'ORG_LATE', roles: [] });
    f.repository.bidderIds
      .mockResolvedValueOnce(new Set([supplier]))
      .mockResolvedValueOnce(new Set([supplier]))
      .mockResolvedValueOnce(new Set([supplier, 'ORG_LATE']));
    await expect(f.call()).rejects.toMatchObject({ status: 403 });
    expect(f.records).toHaveLength(0);
  });
  it.each(['MAC', 'receipt', 'revision'])('rejects altered %s on replay', async (which) => {
    const f = fixture();
    await f.call();
    if (which === 'MAC') f.records[0]!.requestHash = 'invalid';
    if (which === 'receipt') f.saved.get('first-key')!.decision = 'DISQUALIFIED';
    if (which === 'revision') f.bid.revision++;
    await expect(f.call()).rejects.toMatchObject({ status: 500 });
    expect(f.records).toHaveLength(1);
  });
  it('accepts only closed reasons on negative decisions and no supplier or price override', () => {
    for (const value of [approve, reject]) expect(qualificationSchema.parse(value)).toEqual(value);
    for (const value of [
      { ...reject, reasonCode: undefined },
      { ...reject, reasonCode: 'free text' },
      { ...approve, reasonCode: 'OTHER' },
      { ...approve, supplier },
      { ...approve, price: '1' },
      { ...approve, kind: 'SCORE' },
    ])
      expect(qualificationSchema.safeParse(value).success).toBe(false);
  });
});
