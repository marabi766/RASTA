import { randomBytes } from 'node:crypto';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { generateSealingKeyPair } from '@rasta/sealing';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { QUOTATION_SEALING } from '../quotation/sealing';
import { idempotentRequest, type ClaimFence, type IdempotentRequest } from '../shared/idempotency';
import { EnvKekProvider } from './key-provider';
import { openingProposalSchema, type OpeningResult, type OpeningProposal } from './opening.dto';
import { RfqOpeningService } from './opening.service';

const id = 'RFQ_' + '1'.repeat(26);
const organizationId = 'ORG_' + '2'.repeat(26);
const supplier = 'ORG_' + '3'.repeat(26);
const quotationId = 'QOT_' + '4'.repeat(26);
const keyId = 'RFK_1';
const roles = ['ORGANIZATION_ADMIN'];
const first = 'USR_FIRST';
const second = 'USR_SECOND';
const receivedAt = new Date('2031-02-01T10:00:00.000Z');
const price = '79797979797979';
let pair: Awaited<ReturnType<typeof generateSealingKeyPair>>;
beforeAll(async () => {
  pair = await generateSealingKeyPair();
}, 60000);

function fixture(forge = false) {
  const env = {
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
    PROCUREMENT_RFQ_OPEN_ROLES: roles,
    PROCUREMENT_RFQ_ISSUER_ROLES: roles,
    PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
  } as ProcurementEnv;
  const keys = new EnvKekProvider('v1:' + randomBytes(32).toString('base64'), 'v1');
  const wrapped = keys.wrap(pair.privateKeyDer, { rfqId: id, keyId });
  const unwrap = jest.spyOn(keys, 'unwrap');
  const rfq = {
    id,
    organizationId,
    status: 'CLOSED',
    version: 2,
    keyId,
    kekId: wrapped.kekId,
    wrapNonce: wrapped.nonce,
    wrapTag: wrapped.tag,
    wrappedPrivateKey: wrapped.ciphertext,
  };
  const sealed = QUOTATION_SEALING.seal({
    publicKeyPem: pair.publicKeyPem,
    binding: { scopeId: id, entryId: quotationId, revision: 1, keyId, submitterId: supplier },
    content: { unitPriceMinor: price },
  });
  const row = {
    ...sealed,
    sealVersion: sealed.version,
    receivedAt,
    withdrawnAt: null as Date | null,
    organizationId,
    rfqId: id,
    id: quotationId,
    revision: 1,
    status: 'SUBMITTED',
    supplierOrganizationId: supplier,
  };
  if (forge) row.contentCommitment = 'a'.repeat(64);
  const genesis = QUOTATION_SEALING.genesisReceipt(id);
  const facts = {
    revision: 1,
    contentCommitment: row.contentCommitment,
    ciphertextSha256: row.ciphertextSha256,
  };
  const head = QUOTATION_SEALING.nextReceipt(id, genesis, {
    ...facts,
    entryId: quotationId,
    receivedAt,
  });
  const link = {
    ...facts,
    seq: 1,
    quotationId,
    receivedAt: receivedAt.toISOString(),
    previousReceipt: genesis,
    receipt: head,
  };
  const audit = { rfqId: id, genesis, head, links: [link] };
  const local = [{ ...link, rfqId: id, organizationId, receivedAt }];
  const fetchChain = jest.fn().mockResolvedValue(audit);
  const read = jest.fn().mockResolvedValue([{ organizationId, roles }]);
  const enqueue = jest.fn();
  const tx = {
    $queryRaw: jest.fn(),
    quotation: { findMany: jest.fn().mockResolvedValue([row]) },
    quotationReceipt: { findMany: jest.fn().mockResolvedValue(local) },
  };
  const lockRfq = jest.fn().mockResolvedValue(rfq);
  const moveRfq = jest
    .fn()
    .mockImplementation(() =>
      Object.assign(rfq, { status: 'EVALUATING', version: rfq.version + 1 }),
    );
  const repository = { findRfq: jest.fn().mockResolvedValue(rfq), lockRfq, moveRfq };
  const prisma = {
    client: tx,
    transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx),
  };
  const saved = new Map<string, OpeningResult>();
  const execute = async (
    _endpoint: string,
    { key }: IdempotentRequest,
    _body: unknown,
    _status: number,
    work: (fence: ClaimFence<OpeningResult>) => Promise<OpeningResult>,
    guard: { project: (stored: unknown) => Promise<OpeningResult> },
  ): Promise<{ result: OpeningResult }> => {
    if (saved.has(key)) return { result: await guard.project(saved.get(key)) };
    const result = await work({ hold: jest.fn(), complete: async (_tx, value) => value });
    saved.set(key, result);
    return { result };
  };
  const service = new RfqOpeningService(
    ...([
      new ProcurementAccess(env),
      repository,
      prisma,
      { read },
      { fetchChain },
      keys,
      { now: jest.fn().mockResolvedValue(receivedAt) },
      { enqueue },
      { execute },
      env,
    ] as unknown as ConstructorParameters<typeof RfqOpeningService>),
  );
  const call = (
    userId: string,
    proposal?: OpeningProposal,
    overrides: Partial<RequestContext> = {},
    key = proposal ? 'confirm-key' : 'propose-key',
  ): Promise<OpeningResult> =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        userId,
        issuer: 'issuer',
        subject: 'sub-' + userId,
        platformUserId: true,
        roles,
        organizationId,
        organizationIds: [organizationId],
        ...overrides,
      } as RequestContext,
      () =>
        service.open(
          id,
          { expectedVersion: 2, ...(proposal ? { proposal } : {}) },
          idempotentRequest({ 'idempotency-key': key }),
        ),
    );
  const propose = async (): Promise<OpeningProposal> =>
    openingProposalSchema.parse(await call(first));
  return {
    call,
    propose,
    fetchChain,
    read,
    unwrap,
    enqueue,
    moveRfq,
    lockRfq,
    tx,
    rfq,
    row,
    local,
    audit,
    saved,
  };
}

describe('RFQ opening', () => {
  it('conceals RFQs from service callers', async () => {
    const f = fixture();
    await expect(f.call(first, undefined, { authType: 'SERVICE' })).rejects.toMatchObject({
      status: 404,
    });
    expect(f.read).not.toHaveBeenCalled();
  });
  it.each([{ secret: price }, { version: 3 }, { proposedBy: second }])(
    'refuses corrupt stored proposals %#',
    async (change) => {
      const f = fixture();
      const proposal = await f.propose();
      f.saved.set('propose-key', { ...proposal, ...change });
      await expect(f.propose()).rejects.toMatchObject({
        status: 500,
        message: expect.not.stringContaining(price),
      });
      expect(f.unwrap).not.toHaveBeenCalled();
    },
  );
  it('replays each step under fresh authorization, verifies once and never returns the offer', async () => {
    const f = fixture();
    const proposal = await f.propose();
    expect(await f.propose()).toEqual(proposal);
    expect(f.unwrap).not.toHaveBeenCalled();
    const result = await f.call(second, proposal);
    expect(result).toEqual({ rfqId: id, status: 'EVALUATING', version: 3 });
    expect(await f.call(second, proposal)).toEqual(result);
    expect(f.unwrap).toHaveBeenCalledTimes(1);
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
    expect(f.enqueue).toHaveBeenLastCalledWith(
      f.tx,
      expect.objectContaining({
        eventName: 'QUOTATIONS_OPENED',
        payload: {
          quotationCount: 1,
          actorId: second,
          proposedBy: first,
          rfqId: id,
          organizationId,
          rfqVersion: 3,
          outcome: 'OPENED',
        },
      }),
    );
    expect(f.fetchChain).toHaveBeenCalledWith(organizationId, id);
    expect(f.tx.quotation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId, rfqId: id } }),
    );
    const visible = JSON.stringify([
      proposal,
      result,
      f.enqueue.mock.calls.map(([, event]) => event),
    ]);
    for (const secret of [
      price,
      supplier,
      f.row.contentCommitment,
      f.row.ciphertextSha256,
      'sub-' + first,
    ])
      expect(visible).not.toContain(JSON.stringify(secret));
    f.read.mockResolvedValue([]);
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 403 });
    expect(f.moveRfq).toHaveBeenCalledTimes(1);
  });
  it('hides another buyer before evidence, membership, sealed data and audit access', async () => {
    const f = fixture();
    await expect(f.call(first, undefined, { organizationId: supplier })).rejects.toMatchObject({
      status: 404,
    });
    for (const fn of [f.fetchChain, f.read, f.enqueue, f.tx.quotation.findMany])
      expect(fn).not.toHaveBeenCalled();
  });
  it.each([
    { roles: ['PROCUREMENT_USER'] },
    { roles: [...roles, 'SUPPLIER'] },
    { organizationIds: [organizationId, supplier] },
  ])('denies token conflict or insufficient role %j', async (overrides) => {
    const f = fixture();
    await expect(f.call(first, undefined, overrides)).rejects.toMatchObject({ status: 403 });
    expect(f.fetchChain).not.toHaveBeenCalled();
    expect(f.enqueue).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({
        payload: expect.objectContaining({ outcome: 'DENIED', refusalCode: expect.any(String) }),
      }),
    );
  });
  it.each([first, second])('excludes live supplier member %s even on withdrawal', async (who) => {
    const f = fixture();
    f.row.status = 'WITHDRAWN';
    f.row.withdrawnAt = receivedAt;
    const proposal = await f.propose();
    f.read.mockImplementation(async (user: string) => [
      { organizationId, roles },
      ...(who === user ? [{ organizationId: supplier, roles: [] }] : []),
    ]);
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 403 });
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it.each([{ userId: first }, { subject: 'sub-' + first }, { issuer: 'other' }])(
    'requires provably distinct people %j',
    async (overrides) => {
      const f = fixture();
      await expect(f.call(second, await f.propose(), overrides)).rejects.toMatchObject({
        status: 403,
      });
      expect(f.unwrap).not.toHaveBeenCalled();
    },
  );
  it('rejects a forged proposer before querying that identity', async () => {
    const f = fixture();
    await expect(
      f.call(second, { ...(await f.propose()), proposedBy: 'USR_OTHER' }),
    ).rejects.toMatchObject({ status: 403 });
    expect(f.read).not.toHaveBeenCalledWith('USR_OTHER');
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it.each(['audit', 'identity'])('fails closed on unavailable %s', async (source) => {
    const f = fixture();
    const proposal = await f.propose();
    (source === 'audit' ? f.fetchChain : f.read).mockRejectedValue(new Error(price));
    await expect(f.call(second, proposal)).rejects.toMatchObject({
      status: 503,
      message: expect.not.stringContaining(price),
    });
    expect(f.unwrap).not.toHaveBeenCalled();
    expect(f.moveRfq).not.toHaveBeenCalled();
  });
  it('checks that the proposer still holds the opening role at confirmation', async () => {
    const f = fixture();
    const proposal = await f.propose();
    f.read.mockImplementation(async (user: string) =>
      user === first ? [] : [{ organizationId, roles }],
    );
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 403 });
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it('binds the proposal to the exact closed RFQ', async () => {
    const f = fixture();
    const proposal = await f.propose();
    f.rfq.wrapTag.fill(0);
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: 403 });
    expect(f.unwrap).not.toHaveBeenCalled();
  });
  it.each(['SYSTEM_ADMIN', 'UNION_ADMIN', 'AUDITOR'])(
    'conceals the RFQ from %s with a buyer grant',
    async (role) => {
      const f = fixture();
      await expect(f.call(first, undefined, { roles: [...roles, role] })).rejects.toMatchObject({
        status: 404,
      });
      expect(f.read).not.toHaveBeenCalled();
      expect(f.enqueue).toHaveBeenCalledTimes(1);
    },
  );
  it('refuses missing links', async () => {
    const f = fixture();
    f.audit.links.length = 0;
    await expect(f.propose()).rejects.toMatchObject({ status: 422 });
    expect(f.lockRfq).not.toHaveBeenCalled();
  });
  it('rejects a commitment rewritten even in both chains', async () => {
    const f = fixture(true);
    const proposal = await f.propose();
    await expect(f.call(second, proposal)).rejects.toMatchObject({
      status: 422,
      message: expect.not.stringContaining(price),
    });
    expect(f.moveRfq).not.toHaveBeenCalled();
  });
  it.each([
    'version',
    'state',
    'receipt',
    'commitment',
    'ciphertext',
    'withdrawal',
    'supplier',
    'key',
  ])('rejects concurrent %s change under lock', async (field) => {
    const f = fixture();
    const proposal = await f.propose();
    f.lockRfq.mockImplementation(() => {
      switch (field) {
        case 'version':
          f.rfq.version++;
          break;
        case 'state':
          f.rfq.status = 'EVALUATING';
          break;
        case 'receipt':
          f.local.length = 0;
          break;
        case 'commitment':
          f.row.contentCommitment = 'b'.repeat(64);
          break;
        case 'ciphertext':
          f.row.ciphertext.fill(0);
          break;
        case 'withdrawal':
          f.row.status = 'WITHDRAWN';
          break;
        case 'supplier':
          f.row.supplierOrganizationId = organizationId;
          break;
        case 'key':
          f.rfq.wrapTag.fill(0);
          break;
      }
      return f.rfq;
    });
    await expect(f.call(second, proposal)).rejects.toMatchObject({ status: expect.any(Number) });
    expect(f.unwrap).not.toHaveBeenCalled();
    expect(f.moveRfq).not.toHaveBeenCalled();
  });
});
