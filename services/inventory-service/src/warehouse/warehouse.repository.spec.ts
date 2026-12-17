import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import { Prisma } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { CommandRunner } from '../shared/command-runner';
import type { WarehouseView } from './dto';
import { WarehouseRepository, type WarehouseRow } from './warehouse.repository';
import { WarehouseService } from './warehouse.service';

const at = new Date('2026-10-15T10:00:00.123Z');
const organizationId = 'owner-sample';
const userId = 'operator-sample';
const operator = 'ORGANIZATION_ADMIN';
const dto = { name: 'انبار قطعات', organizationId };
type ReturnRows = (row: WarehouseRow) => unknown[];

function setup(returnRows: ReturnRows) {
  const env: Partial<InventoryEnv> = {
    INVENTORY_OPERATOR_ROLES: [operator],
    INVENTORY_READER_ROLES: [],
    INVENTORY_CONSIGNEE_READER_ROLES: [],
    INVENTORY_LOCK_TIMEOUT_MS: 1000,
    RASTA_PROVINCE_PROFILE: JSON.stringify({
      provinceId: 'test',
      modules: ['parts', 'inventory'],
    }),
  };
  const context = {
    requestId: 'req-sample',
    correlationId: 'req-sample-correlation',
    authType: 'USER',
    roles: [operator],
    startedAt: 0,
    organizationId,
    organizationIds: [organizationId],
    userId,
    platformUserId: true,
  } as RequestContext;
  const query = jest
    .fn()
    .mockResolvedValueOnce([]) // transaction lock timeout
    .mockImplementation(async (strings: TemplateStringsArray, ...args: unknown[]) => {
      const sql = Prisma.sql(strings, ...args);
      expect(sql.sql).toMatch(/INSERT INTO "warehouse".*RETURNING/s);
      const [id] = sql.values;
      if (typeof id !== 'string') throw new Error('Expected generated warehouse ID');
      expect(sql.values).toEqual([
        id,
        organizationId,
        dto.name,
        'ACTIVE',
        at,
        userId,
        context.correlationId,
        at,
        1,
      ]);
      return returnRows({
        id,
        organizationId,
        name: dto.name,
        latitude: null,
        longitude: null,
        status: 'ACTIVE',
        createdBy: userId,
        createdAt: at,
        updatedAt: at,
        version: 1,
      });
    });
  const tx = {
    $queryRaw: query,
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ now: at }]),
  } as unknown as ExtendedPrismaClient;
  const prisma = {
    transaction: (work: (client: ExtendedPrismaClient) => Promise<WarehouseView>) => work(tx),
  } as unknown as PrismaService;
  const publisher = new EventPublisher(env as InventoryEnv);
  const enqueue = jest.spyOn(publisher, 'enqueue').mockResolvedValue(undefined);
  const service = new WarehouseService(
    new WarehouseRepository(prisma),
    new InventoryAccess(env as InventoryEnv),
    publisher,
    new CommandRunner(prisma, {} as never, env as InventoryEnv),
  );
  const complete = jest.fn(async (_tx: ExtendedPrismaClient, view: WarehouseView) => view);
  const create = (): Promise<WarehouseView> =>
    runWithContext(context, () => service.create(dto, { hold: jest.fn(), complete }));
  return { create, tx, enqueue, complete };
}

describe('WarehouseRepository.insert during warehouse creation', () => {
  it('publishes the verified creation and stores its public view once', async () => {
    const { create, tx, enqueue, complete } = setup((row) => [row]);
    const view = await create();
    expect(view).toStrictEqual({
      id: expect.stringMatching(/^WHS_/),
      organizationId,
      name: dto.name,
      location: null,
      status: 'ACTIVE',
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
      version: 1,
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(tx, {
      eventName: 'WAREHOUSE_CREATED',
      aggregateId: view.id,
      organizationId,
      occurredAt: at,
      payload: {
        warehouseId: view.id,
        organizationId,
        createdBy: userId,
        createdAt: at.toISOString(),
      },
    });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(tx, view);
  });

  it.each<[string, ReturnRows]>([
    ['no rows', () => []],
    ['null row', () => [null]],
    ['duplicate rows', (row) => [row, { ...row }]],
    ['different ID', (row) => [{ ...row, id: 'other-warehouse' }]],
    ['another tenant', (row) => [{ ...row, organizationId: 'other-owner' }]],
    ['different name', (row) => [{ ...row, name: 'انبار دیگر' }]],
    ['different creator', (row) => [{ ...row, createdBy: 'other-operator' }]],
    ['inactive status', (row) => [{ ...row, status: 'INACTIVE' }]],
    ['later version', (row) => [{ ...row, version: 2 }]],
    ['non-numeric version', (row) => [{ ...row, version: '1' }]],
  ])('rejects %s before publication or replay completion', async (_reason, rows) => {
    const { create, enqueue, complete } = setup(rows);
    await expect(create()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Warehouse creation could not be verified',
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
});
