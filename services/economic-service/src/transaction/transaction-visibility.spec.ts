import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { ProvinceProfileInput } from '../config/province-profile';
import { invalidCursor } from '../shared/cursor';
import { TransactionRepository } from './transaction.repository';
import { TransactionService } from './transaction.service';

const payer = 'ORG-BUYER';
const payee = 'ORG-SELLER';
const other = 'ORG-OTHER';
const order = 'MARKETPLACE_ORDER';
const parts = { provinceId: 'sample', modules: ['parts'] };
const rewards = { provinceId: 'sample', modules: ['rewards'] };
const rfq = { provinceId: 'sample', modules: ['procurement', 'rfq'] };
const retained = {
  id: 'TX_ORDER',
  organizationId: payer,
  counterpartyOrganizationId: payee,
  transactionType: order,
  businessLine: null,
  status: 'HELD',
};

function history(lines: string[], types: string[]) {
  return {
    transactionType: { in: types },
    OR: [{ businessLine: null }, { businessLine: { in: lines } }],
  };
}

function admin(organizationId: string): RequestContext {
  return {
    correlationId: 'COR_1',
    requestId: 'REQ_1',
    startedAt: Date.now(),
    authType: 'USER',
    userId: 'USR_1',
    organizationId,
    organizationIds: [organizationId],
    roles: ['ORGANIZATION_ADMIN'],
  };
}

function fixture(profile: ProvinceProfileInput) {
  const findUnique = jest.fn().mockResolvedValue(retained);
  const findFirst = jest.fn().mockResolvedValue(null);
  const findMany = jest.fn().mockResolvedValue([]);
  const repository = new TransactionRepository({
    client: { transaction: { findUnique, findFirst, findMany } },
  } as never);
  const proof = jest.spyOn(repository, 'heldProven').mockResolvedValue(new Set([retained.id]));
  const unused = {} as never;
  const service = new TransactionService(
    unused,
    repository,
    unused,
    unused,
    { RASTA_PROVINCE_PROFILE: profile } as never,
    unused,
    unused,
    unused,
    { simulated: false },
  );
  return { service, findUnique, findFirst, findMany, proof };
}

describe.each([
  { organizationId: payer, includeIncoming: false, profile: rewards, code: 'FORBIDDEN' },
  { organizationId: payee, includeIncoming: true, profile: rfq, code: 'FORBIDDEN' },
  { organizationId: other, includeIncoming: true, profile: rewards, code: 'NOT_FOUND' },
  { organizationId: payer, includeIncoming: true, profile: undefined, code: 'FORBIDDEN' },
  { organizationId: payee, includeIncoming: true, profile: '{', code: 'FORBIDDEN' },
])(
  'retained orders for $organizationId under $profile',
  ({ organizationId, includeIncoming, profile, code }) => {
    const scope = {
      ...(includeIncoming
        ? { OR: [{ organizationId }, { counterpartyOrganizationId: organizationId }] }
        : { organizationId }),
      AND:
        profile === rfq
          ? history(['PROCUREMENT'], ['WALLET_TOP_UP', 'PROCUREMENT_ORDER'])
          : history([], ['WALLET_TOP_UP']),
    };

    it('checks party access and selection before escrow proof', async () => {
      const { service, proof } = fixture(profile);
      await runWithContext(admin(organizationId), async () => {
        await expect(service.get(retained.id)).rejects.toMatchObject({ code });
      });
      expect(proof).not.toHaveBeenCalled();
    });

    it('intersects an explicit order filter with visibility before the lookahead', async () => {
      const { service, findMany, proof } = fixture(profile);
      await runWithContext(admin(organizationId), async () => {
        await expect(
          service.list({ includeIncoming, transactionType: order, limit: 1 }),
        ).resolves.toEqual({
          items: [],
          nextCursor: null,
          hasMore: false,
        });
      });
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [scope, { transactionType: order }] },
          take: 2,
        }),
      );
      expect(proof).not.toHaveBeenCalled();
    });

    it('rejects a hidden cursor in the same scope without reading a page', async () => {
      const { service, findFirst, findMany, proof } = fixture(profile);
      await runWithContext(admin(organizationId), async () => {
        await expect(
          service.list({ includeIncoming, cursor: retained.id, limit: 1 }),
        ).rejects.toEqual(invalidCursor());
      });
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [scope, { id: retained.id }] },
        }),
      );
      expect(findMany).not.toHaveBeenCalled();
      expect(proof).not.toHaveBeenCalled();
    });
  },
);

it.each([
  { name: 'parts', visible: ['WALLET_TOP_UP', order] },
  { name: 'rewards', visible: ['WALLET_TOP_UP'] },
])(
  'excludes grouped detail, filters and cursors with $name and procurement alone',
  async ({ name, visible }) => {
    const { service, proof, findUnique, findFirst, findMany } = fixture({
      provinceId: 'sample',
      modules: [name, 'procurement'],
    });
    const transactionType = 'PROCUREMENT_ORDER';
    const grouped = { ...retained, id: 'TX_GROUP', transactionType };
    findUnique.mockResolvedValue(grouped);
    const scope = {
      organizationId: payer,
      AND: history(name === 'parts' ? ['PARTS'] : [], visible),
    };
    await runWithContext(admin(payer), async () => {
      await expect(service.get(grouped.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(service.list({ cursor: grouped.id, limit: 1 })).rejects.toEqual(invalidCursor());
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [scope, { id: grouped.id }] },
        }),
      );
      expect(findMany).not.toHaveBeenCalled();
      await expect(service.list({ transactionType, limit: 1 })).resolves.toEqual({
        items: [],
        nextCursor: null,
        hasMore: false,
      });
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [scope, { transactionType }] },
          take: 2,
        }),
      );
    });
    expect(proof).not.toHaveBeenCalled();
  },
);

it.each([
  {
    profile: rfq,
    transactionType: 'PROCUREMENT_ORDER',
    businessLine: 'PARTS',
    enabled: 'PROCUREMENT',
  },
  { profile: parts, transactionType: order, businessLine: 'PROCUREMENT', enabled: 'PARTS' },
] as const)(
  'rejects disabled $businessLine on visible $transactionType',
  async ({ profile, transactionType, businessLine, enabled }) => {
    const { service, proof, findUnique, findFirst, findMany } = fixture(profile);
    const scope = {
      OR: [{ organizationId: payee }, { counterpartyOrganizationId: payee }],
      AND: history([enabled], ['WALLET_TOP_UP', transactionType]),
    };
    findUnique.mockResolvedValue({ ...retained, transactionType, businessLine });
    await runWithContext(admin(other), async () => {
      await expect(service.get(retained.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    await runWithContext(admin(payee), async () => {
      await expect(service.get(retained.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      for (const window of [{}, { transactionType }]) {
        const filter = { ...window, includeIncoming: true, limit: 1 };
        await expect(service.list(filter)).resolves.toMatchObject({ items: [], hasMore: false });
        expect(findMany).toHaveBeenLastCalledWith(
          expect.objectContaining({ where: { AND: [scope, window] }, take: 2 }),
        );
        await expect(service.list({ ...filter, cursor: retained.id })).rejects.toEqual(
          invalidCursor(),
        );
        expect(findFirst).toHaveBeenLastCalledWith(
          expect.objectContaining({ where: { AND: [scope, { id: retained.id }] } }),
        );
      }
      findUnique.mockResolvedValue({ ...retained, transactionType, commission: { businessLine } });
      await expect(service.get(retained.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    expect(proof).not.toHaveBeenCalled();
  },
);

it('allows a crossed line when both modules are enabled', async () => {
  const { service, findUnique } = fixture({
    provinceId: 'sample',
    modules: ['parts', 'procurement', 'rfq'],
  });
  const row = { ...retained, transactionType: 'PROCUREMENT_ORDER', businessLine: 'PARTS' };
  findUnique.mockResolvedValue(row);
  await runWithContext(admin(payee), async () => {
    await expect(service.get(row.id)).resolves.toMatchObject({ ...row, heldProven: true });
  });
});

it.each([
  [parts, 'PROCUREMENT_ORDER'],
  [rewards, 'PROCUREMENT_ORDER'],
  [parts, 'MAINTENANCE_SERVICE'],
  [parts, 'LOGISTICS'],
  [parts, 'CONSTRUCTION_STATEMENT'],
  [parts, 'FUTURE_TYPE'],
] as const)('conceals excluded history under %s for %s', async (profile, transactionType) => {
  const { service, proof, findUnique } = fixture(profile);
  findUnique.mockResolvedValue({ ...retained, transactionType });
  await runWithContext(admin(payee), async () => {
    await expect(service.get(retained.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  expect(proof).not.toHaveBeenCalled();
});

it.each([
  { profile: rewards, transactionType: 'WALLET_TOP_UP' },
  { profile: parts, transactionType: order },
  { profile: rfq, transactionType: 'PROCUREMENT_ORDER' },
])(
  'keeps visible $transactionType history independent of the payment provider',
  async ({ profile, transactionType }) => {
    const { service, findUnique, findMany, proof } = fixture(profile);
    const visible = { ...retained, transactionType, grossAmountMinor: 1234567890123456789n };
    findUnique.mockResolvedValue(visible);
    findMany.mockResolvedValue([visible, { ...visible, id: 'TX_NEXT' }]);
    await runWithContext(admin(payer), async () => {
      const item = { ...visible, heldProven: true };
      await expect(service.get(visible.id)).resolves.toEqual(item);
      await expect(service.list({ limit: 1 })).resolves.toEqual({
        items: [item],
        nextCursor: visible.id,
        hasMore: true,
      });
    });
    const scope = {
      organizationId: payer,
      AND:
        profile === rewards
          ? history([], ['WALLET_TOP_UP'])
          : history(
              [profile === parts ? 'PARTS' : 'PROCUREMENT'],
              ['WALLET_TOP_UP', transactionType],
            ),
    };
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { AND: [scope, {}] }, take: 2 }),
    );
    expect(proof).toHaveBeenCalledTimes(2);
    expect(proof).toHaveBeenLastCalledWith([visible.id]);
  },
);
