import { parseProvinceProfile, type ProvinceModule } from '@rasta/config';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import {
  RFQ_EVIDENCE_CALLER,
  RfqEvidenceService,
  assertRfqEvidenceCaller,
} from './rfq-evidence.service';
import type { PrismaService } from '../prisma/prisma.service';
import { MAX_CHAIN_LINKS, RfqEvidenceRepository, type ChainLink } from './rfq-evidence.repository';
import { genesisReceipt } from './rfq-evidence';

/**
 * The second layer behind `@AllowService('procurement-service')`: the guard decides who may reach the
 * handler, this decides — at the point where the tenant is read — that the caller is procurement-service
 * acting for a tenant. Proven here on the context itself, because over HTTP the decorator answers first.
 */
const context = (overrides: Partial<RequestContext>): RequestContext => ({
  correlationId: 'COR_1',
  requestId: 'REQ_1',
  roles: [],
  organizationIds: [],
  authType: 'SERVICE',
  startedAt: Date.now(),
  callerService: 'procurement-service',
  organizationId: 'ORG_BUYER',
  ...overrides,
});

describe('assertRfqEvidenceCaller', () => {
  it('names procurement-service as the one caller', () => {
    expect(RFQ_EVIDENCE_CALLER).toBe('procurement-service');
  });

  it('returns the organization procurement-service acts for', () => {
    expect(runWithContext(context({}), () => assertRfqEvidenceCaller())).toBe('ORG_BUYER');
  });

  it.each([
    [
      'any other service, the tender chain’s reader included',
      { callerService: 'construction-service' },
    ],
    ['a service with no name', { callerService: undefined }],
    [
      'a person, whatever the role',
      { authType: 'USER' as const, callerService: undefined, roles: ['SYSTEM_ADMIN'] },
    ],
    ['an anonymous request', { authType: 'ANONYMOUS' as const, callerService: undefined }],
    ['procurement-service signed for no tenant', { organizationId: undefined }],
  ])('refuses %s', (_label, overrides) => {
    expect(() => runWithContext(context(overrides), () => assertRfqEvidenceCaller())).toThrow(
      /reserved for procurement-service acting for a tenant/,
    );
  });
});

describe('RfqEvidenceService.chainOf', () => {
  function setup(modules: ProvinceModule[] = ['procurement', 'rfq']) {
    const chainOf: jest.MockedFunction<RfqEvidenceRepository['chainOf']> = jest.fn();
    const service = new RfqEvidenceService({ chainOf } as unknown as RfqEvidenceRepository, {
      profile: parseProvinceProfile({ provinceId: 'test-province', modules }),
    });
    return { service, chainOf };
  }

  const where = { organizationId: 'ORG_BUYER', rfqId: 'RFQ_1' };
  const receipt = (seq: number): string => String(seq).padStart(64, '0');
  const link = (seq: number, rfqId = where.rfqId) => ({
    seq,
    quotationId: 'QUO_1',
    revision: 1,
    receivedAt: new Date('2026-11-02T10:00:00.000Z'),
    ciphertextSha256: 'a'.repeat(64),
    contentCommitment: 'b'.repeat(64),
    previousReceipt: seq === 1 ? genesisReceipt(rfqId) : receipt(seq - 1),
    receipt: receipt(seq),
  });

  const row = (seq: number) => ({ ...where, ...link(seq) });

  function setupRepository(findFirst: jest.Mock, findMany: jest.Mock) {
    const tx = { rfqReceiptPending: { findFirst }, rfqReceiptLink: { findMany } };
    const $transaction = jest.fn((read: (client: typeof tx) => Promise<unknown>) => read(tx));
    const repository = new RfqEvidenceRepository({
      client: { $transaction },
    } as unknown as PrismaService);
    const service = new RfqEvidenceService(repository, {
      profile: parseProvinceProfile({
        provinceId: 'test-province',
        modules: ['procurement', 'rfq'],
      }),
    });
    const read = (scope = where) =>
      runWithContext(context({ organizationId: scope.organizationId }), () =>
        service.chainOf(scope.rfqId),
      );
    return { read, $transaction, repository };
  }

  it.each([
    ['another buyer', { organizationId: 'ORG_OTHER' }],
    ['a sibling RFQ', { rfqId: 'RFQ_2' }],
  ])('withholds the entire chain when a middle receipt belongs to %s', async (_label, foreign) => {
    const findMany = jest.fn().mockResolvedValue([row(1), { ...row(2), ...foreign }, row(3)]);
    const { read } = setupRepository(jest.fn().mockResolvedValue(null), findMany);

    await expect(read()).rejects.toMatchObject({
      status: 503,
      code: 'UPSTREAM_UNAVAILABLE',
      message: 'A required service is temporarily unavailable',
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where,
        select: expect.objectContaining({ organizationId: true, rfqId: true }),
      }),
    );
  });

  it.each<[string, ChainLink[]]>([
    ['a sequence starting at two', [{ ...link(1), seq: 2 }]],
    ['a gap despite matching receipts', [link(1), { ...link(2), seq: 3 }]],
    ['a duplicate sequence', [link(1), { ...link(2), seq: 1 }]],
    ['another RFQ’s genesis', [link(1, 'RFQ_2'), link(2)]],
    ['a broken middle link', [link(1), { ...link(2), previousReceipt: receipt(9) }, link(3)]],
    ['a skipped predecessor', [link(1), link(2), { ...link(3), previousReceipt: receipt(1) }]],
    ['a cycle back to genesis', [link(1), { ...link(2), receipt: genesisReceipt(where.rfqId) }]],
  ])('withholds all evidence for %s', async (_label, links) => {
    const { service, chainOf } = setup();
    chainOf.mockResolvedValue(links);

    await expect(
      runWithContext(context({}), () => service.chainOf(where.rfqId)),
    ).rejects.toMatchObject({
      status: 503,
      code: 'UPSTREAM_UNAVAILABLE',
      message: 'A required service is temporarily unavailable',
      details: undefined,
      internalContext: { service: 'audit-service' },
    });
  });

  it('keeps the scope fields private and returns every valid receipt in order', async () => {
    const findMany = jest.fn().mockResolvedValue([row(1), row(2)]);
    const { read, repository } = setupRepository(jest.fn().mockResolvedValue(null), findMany);
    const links = [link(1), link(2)];

    expect(await repository.chainOf(where.organizationId, where.rfqId)).toStrictEqual(links);
    expect(await read()).toStrictEqual({
      rfqId: where.rfqId,
      genesis: genesisReceipt(where.rfqId),
      head: link(2).receipt,
      links: links.map((entry) => ({ ...entry, receivedAt: entry.receivedAt.toISOString() })),
    });
  });

  it.each([0, 1])(
    'withholds a prefix of length %i until the pending receipt drains',
    async (size) => {
      const links = [row(1), row(2), row(3)];
      const matches = (scope: typeof where): boolean =>
        scope.organizationId === where.organizationId && scope.rfqId === where.rfqId;
      let held = true;
      const findFirst = jest.fn(({ where: scope }: { where: typeof where }) =>
        held && matches(scope) ? { rfqId: where.rfqId } : null,
      );
      const findMany = jest.fn(({ where: scope }: { where: typeof where }) =>
        matches(scope) ? links.slice(0, held ? size : links.length) : [],
      );
      const { read, $transaction } = setupRepository(findFirst, findMany);

      await expect(read()).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
      expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(findMany).not.toHaveBeenCalled();

      for (const other of [
        { ...where, organizationId: 'ORG_OTHER' },
        { ...where, rfqId: 'RFQ_2' },
      ]) {
        expect(await read(other)).toMatchObject({ head: genesisReceipt(other.rfqId), links: [] });
        expect(findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: other }));
        expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: other }));
      }

      held = false;
      expect((await read()).head).toBe(link(3).receipt);
      expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where }));
      expect($transaction).toHaveBeenCalledTimes(4);
      expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
    },
  );

  it('refuses procurement alone before reading any RFQ evidence', async () => {
    const { service, chainOf } = setup(['procurement']);
    chainOf.mockResolvedValue([]);

    await expect(runWithContext(context({}), () => service.chainOf('RFQ_1'))).rejects.toMatchObject(
      {
        code: 'FORBIDDEN',
        status: 403,
      },
    );
    expect(chainOf).not.toHaveBeenCalled();
  });

  it('returns the genesis for a legitimate empty chain scoped to the buyer and RFQ', async () => {
    const { service, chainOf } = setup();
    chainOf.mockResolvedValue([]);

    const view = await runWithContext(context({}), () => service.chainOf('RFQ_1'));

    expect(chainOf.mock.calls).toEqual([['ORG_BUYER', 'RFQ_1']]);
    expect(view).toEqual({
      rfqId: 'RFQ_1',
      genesis: genesisReceipt('RFQ_1'),
      head: genesisReceipt('RFQ_1'),
      links: [],
    });
  });

  it.each([
    ['another service', { callerService: 'construction-service' }],
    ['procurement without a buyer', { organizationId: undefined }],
  ])('does not read for %s even with RFQ enabled', async (_label, overrides) => {
    const { service, chainOf } = setup();

    await expect(
      runWithContext(context(overrides), () => service.chainOf('RFQ_1')),
    ).rejects.toThrow(/reserved for procurement-service/);
    expect(chainOf).not.toHaveBeenCalled();
  });

  it('answers the newest receipt as the head, in order', async () => {
    const { service, chainOf } = setup(['parts', 'procurement', 'rfq']);
    chainOf.mockResolvedValue([link(1, 'RFQ_2'), link(2, 'RFQ_2')]);

    const view = await runWithContext(context({ organizationId: 'ORG_SECOND' }), () =>
      service.chainOf('RFQ_2'),
    );

    expect(chainOf.mock.calls).toEqual([['ORG_SECOND', 'RFQ_2']]);
    expect(view.head).toBe(receipt(2));
    expect(view.links.map((l) => l.seq)).toEqual([1, 2]);
    expect(view.links[0]!.receivedAt).toBe('2026-11-02T10:00:00.000Z');
  });

  it('refuses a chain longer than it will return, rather than cutting it to a wrong head', async () => {
    const { service, chainOf } = setup();
    chainOf.mockResolvedValue(Array.from({ length: MAX_CHAIN_LINKS + 1 }, (_, i) => link(i + 1)));

    await expect(runWithContext(context({}), () => service.chainOf('RFQ_1'))).rejects.toThrow(
      /longer than this service will return/,
    );
  });
});
