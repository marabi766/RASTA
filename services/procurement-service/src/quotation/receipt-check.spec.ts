import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { SealingScheme } from '@rasta/sealing';
import { ProcurementAccess } from '../access/access';
import {
  MAX_QUOTATION_REVISIONS_LIMIT,
  QUOTATION_RECEIPT_CHAIN_LIMIT,
  type ProcurementEnv,
} from '../config/env';
import type { RfqChain } from '../rfq/rfq-evidence.client';
import { RFQ_STATES } from '../rfq/rfq.state-machine';
import { checkReceipts } from './receipt-check';
import { QUOTATION_SEALING } from './sealing';

const id = `RFQ_${'1'.repeat(26)}`;
const organizationId = `ORG_${'2'.repeat(26)}`;
const otherRfq = `RFQ_${'3'.repeat(26)}`;
const otherBuyer = `ORG_${'4'.repeat(26)}`;
const access = new ProcurementAccess({
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
  PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
} as ProcurementEnv);
const mismatch = { code: 'BUSINESS_RULE_VIOLATION', status: 422 };

function chain(count: number, rfqId = id): RfqChain {
  const genesis = QUOTATION_SEALING.genesisReceipt(rfqId);
  let head = genesis;
  const links = Array.from({ length: count }, (_, index) => {
    const quotationId = `QOT_${String(Math.floor(index / MAX_QUOTATION_REVISIONS_LIMIT)).padStart(26, '0')}`;
    const previousReceipt = head;
    const receivedAt = new Date('2031-01-10T07:59:59.999Z');
    const facts = {
      revision: (index % MAX_QUOTATION_REVISIONS_LIMIT) + 1,
      ciphertextSha256: 'a'.repeat(64),
      contentCommitment: 'b'.repeat(64),
    };
    head = QUOTATION_SEALING.nextReceipt(rfqId, previousReceipt, {
      ...facts,
      entryId: quotationId,
      receivedAt,
    });
    return {
      ...facts,
      seq: index + 1,
      quotationId,
      receivedAt: receivedAt.toISOString(),
      previousReceipt,
      receipt: head,
    };
  });
  return { rfqId, genesis, head, links };
}

function setup(count = 2) {
  const rfq = {
    id,
    organizationId,
    status: 'CLOSED',
    issuedAt: new Date('2031-01-10T07:00:00Z'),
    quotationClosingAt: new Date('2031-01-10T08:00:00Z'),
  };
  const audit = chain(count);
  const local = audit.links.map((link) => ({
    ...link,
    organizationId,
    rfqId: id,
    receivedAt: new Date(link.receivedAt),
  }));
  const fetchChain = jest.fn().mockResolvedValue(audit);
  const findMany = jest
    .fn()
    .mockImplementation(({ take }: { take: number }) => Promise.resolve(local.slice(0, take)));
  const check = (overrides: Partial<RequestContext> = {}): Promise<RfqChain> =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'USER',
        userId: 'USR_TEST',
        roles: ['ORGANIZATION_ADMIN'],
        organizationId,
        ...overrides,
      } as RequestContext,
      () =>
        checkReceipts(rfq, {
          access,
          evidence: { fetchChain },
          quotationReceipt: { findMany },
        }),
    );
  return { rfq, audit, local, fetchChain, findMany, check };
}

describe('checkReceipts', () => {
  beforeEach(() => {
    jest.spyOn(SealingScheme.prototype, 'open');
  });
  afterEach(() => {
    const open = SealingScheme.prototype.open;
    jest.restoreAllMocks();
    expect(open).not.toHaveBeenCalled();
  });

  it('checks both revisions with the same authorized pair and returns the verified chain for the locked recheck', async () => {
    const { rfq, audit, local, fetchChain, findMany, check } = setup();
    const before = structuredClone({ rfq, audit, local });
    await expect(check()).resolves.toBe(audit);
    expect(fetchChain).toHaveBeenCalledTimes(1);
    expect(fetchChain).toHaveBeenCalledWith(organizationId, id);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { organizationId, rfqId: id },
      orderBy: { seq: 'asc' },
      take: QUOTATION_RECEIPT_CHAIN_LIMIT + 1,
      select: Object.fromEntries(Object.keys(local[0]!).map((key) => [key, true])),
    });
    expect({ rfq, audit, local }).toEqual(before);
  });

  it('keeps the original pair across the audit await', async () => {
    const { rfq, audit, fetchChain, check, findMany } = setup();
    fetchChain.mockImplementationOnce(async () => {
      Object.assign(rfq, { organizationId: otherBuyer, id: otherRfq });
      return audit;
    });
    await check();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId, rfqId: id } }),
    );
  });

  it.each(RFQ_STATES.filter((state) => state !== 'CLOSED'))(
    'refuses %s before either read',
    async (status) => {
      const { rfq, fetchChain, findMany, check } = setup();
      rfq.status = status;
      await expect(check()).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
      expect(fetchChain).not.toHaveBeenCalled();
      expect(findMany).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Partial<RequestContext>, string]>([
    ['another buyer', { organizationId: otherBuyer }, 'NOT_FOUND'],
    ['a supplier', { roles: ['SUPPLIER'] }, 'INSUFFICIENT_ROLE'],
    ['a union administrator', { roles: ['UNION_ADMIN', 'ORGANIZATION_ADMIN'] }, 'NOT_FOUND'],
    ['a service', { authType: 'SERVICE' }, 'FORBIDDEN'],
  ])('refuses %s before disclosing the RFQ state or reading receipts', async (_, caller, code) => {
    const { rfq, fetchChain, findMany, check } = setup();
    rfq.status = 'PUBLISHED';
    await expect(check(caller)).rejects.toMatchObject({ code });
    expect(fetchChain).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it.each<[string, (fixture: ReturnType<typeof setup>) => void]>([
    ['foreign audit chain', ({ audit }) => Object.assign(audit, chain(2, otherRfq))],
    [
      'foreign local buyer',
      ({ local }) => {
        local[0]!.organizationId = otherBuyer;
      },
    ],
    [
      'foreign local RFQ',
      ({ local }) => {
        local[0]!.rfqId = otherRfq;
      },
    ],
    ['truncated audit chain', ({ audit }) => Object.assign(audit, chain(1))],
    ['truncated local chain', ({ local }) => local.pop()],
    [
      'altered local digest',
      ({ local }) => {
        local[0]!.ciphertextSha256 = 'f'.repeat(64);
      },
    ],
    [
      'altered audit head',
      ({ audit }) => {
        audit.head = audit.genesis;
      },
    ],
    [
      'matching tampered commitments',
      ({ audit, local }) => {
        local[0]!.contentCommitment = audit.links[0]!.contentCommitment = 'e'.repeat(64);
      },
    ],
  ])('rejects a %s without changing either snapshot', async (_, change) => {
    const fixture = setup();
    change(fixture);
    const { rfq, audit, local, check } = fixture;
    const before = structuredClone({ rfq, audit, local });
    await expect(check()).rejects.toMatchObject(mismatch);
    expect({ rfq, audit, local }).toEqual(before);
  });

  it('accepts the exact limit but detects one extra local row beyond the matching prefix', async () => {
    const { local, audit, check } = setup(QUOTATION_RECEIPT_CHAIN_LIMIT);
    await expect(check()).resolves.toBe(audit);
    local.push({ ...local[0]!, seq: local.length + 1 });
    await expect(check()).rejects.toMatchObject(mismatch);
  });

  it('rejects even identical oversized histories', async () => {
    await expect(setup(QUOTATION_RECEIPT_CHAIN_LIMIT + 1).check()).rejects.toMatchObject(mismatch);
  });

  it('fails closed on an audit outage without leaking the transport error or falling back to local data', async () => {
    const { rfq, fetchChain, findMany, check } = setup();
    fetchChain.mockRejectedValueOnce(new Error('private transport detail'));
    await expect(check()).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE',
      status: 503,
      message: expect.not.stringContaining('private transport detail'),
    });
    expect(findMany).not.toHaveBeenCalled();
    expect(rfq).toEqual({
      id,
      organizationId,
      status: 'CLOSED',
      issuedAt: new Date('2031-01-10T07:00:00Z'),
      quotationClosingAt: new Date('2031-01-10T08:00:00Z'),
    });
  });
});
