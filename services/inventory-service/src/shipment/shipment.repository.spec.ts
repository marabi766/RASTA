import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import { Prisma } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { CommandRunner } from '../shared/command-runner';
import type { WarehouseRepository } from '../warehouse/warehouse.repository';
import type { ShipmentView } from './dto';
import {
  ShipmentRepository,
  type ShipmentLegRow,
  type TrackingEventRow,
} from './shipment.repository';
import { ShipmentService } from './shipment.service';

const input = {
  id: 'tracking-sample',
  organizationId: 'owner-sample',
  shipmentId: 'shipment-sample',
  type: 'DISPATCHED',
  shipmentVersion: 2,
  at: new Date('2026-10-15T10:00:00.123Z'),
  actor: 'operator-sample',
  correlationId: 'req-sample-correlation',
  commandKeyHash: 'sample-command',
} as const;

const row: TrackingEventRow = {
  id: input.id,
  shipmentId: input.shipmentId,
  type: input.type,
  shipmentVersion: input.shipmentVersion,
  occurredAt: new Date(input.at),
  recordedAt: new Date(input.at),
};

function insert(
  rows: unknown[],
  command: Parameters<ShipmentRepository['insertTrackingEvent']>[1] = input,
): Promise<TrackingEventRow> {
  const tx = { $queryRaw: jest.fn().mockResolvedValue(rows) } as unknown as ExtendedPrismaClient;
  return new ShipmentRepository({} as PrismaService).insertTrackingEvent(tx, command);
}

describe('ShipmentRepository.listVisible', () => {
  const reader = { organizationId: input.organizationId, asOrigin: true, asConsignee: true };
  const orderReference = 'ORD_01JBQ8ZZZZZZZZZZZZZZZZZZZZ';

  it.each([
    { side: 'origin', predicate: '("organization_id" = ?)', tenants: [reader.organizationId] },
    {
      side: 'consignee',
      predicate: '("consignee_organization_id" = ?)',
      tenants: [reader.organizationId],
    },
    {
      side: undefined,
      predicate: '("organization_id" = ? OR "consignee_organization_id" = ?)',
      tenants: [reader.organizationId, reader.organizationId],
    },
  ] as const)(
    'narrows the entire $side visibility predicate before pagination',
    async ({ side, predicate, tenants }) => {
      const query = jest.fn(async (strings: TemplateStringsArray, ...args: unknown[]) => {
        const statement = Prisma.sql(strings, ...args);
        expect(statement.sql.replace(/\s+/g, ' ')).toContain(
          `WHERE ${predicate} AND "order_reference" = ? AND "status" = ? AND "id" < ? ORDER BY "id" DESC LIMIT ?`,
        );
        expect(statement.values).toEqual([...tenants, orderReference, 'DISPATCHED', 'cursor', 21]);
        return [];
      });
      const repository = new ShipmentRepository({
        client: { $queryRaw: query },
      } as unknown as PrismaService);
      await repository.listVisible(reader, {
        ...(side === undefined ? {} : { side }),
        orderReference,
        status: 'DISPATCHED',
        cursor: 'cursor',
        limit: 20,
      });
      expect(query).toHaveBeenCalledTimes(1);
    },
  );

  it('does not open a closed side even with an exact reference', async () => {
    const query = jest.fn();
    const repository = new ShipmentRepository({
      client: { $queryRaw: query },
    } as unknown as PrismaService);
    await expect(
      repository.listVisible(
        { ...reader, asOrigin: false },
        { side: 'origin', orderReference, limit: 20 },
      ),
    ).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('ShipmentRepository.insertTrackingEvent', () => {
  it.each([
    { type: 'CREATED', shipmentVersion: 1 },
    { type: 'DISPATCHED', shipmentVersion: 2 },
    { type: 'DELIVERED', shipmentVersion: 3 },
  ] as const)('returns the verified $type row', async (step) => {
    const stored = { ...row, ...step };
    await expect(insert([stored], { ...input, ...step })).resolves.toEqual(stored);
  });

  const later = new Date(input.at.getTime() + 1);
  it.each([
    { reason: 'missing row', rows: [] },
    { reason: 'duplicate rows', rows: [row, { ...row }] },
    { reason: 'different generated ID', rows: [{ ...row, id: 'other-tracking' }] },
    { reason: 'different shipment', rows: [{ ...row, shipmentId: 'other-shipment' }] },
    { reason: 'different type', rows: [{ ...row, type: 'DELIVERED' }] },
    { reason: 'different version', rows: [{ ...row, shipmentVersion: 3 }] },
    { reason: 'different occurrence time', rows: [{ ...row, occurredAt: later }] },
    { reason: 'different recording time', rows: [{ ...row, recordedAt: later }] },
    { reason: 'missing occurrence time', rows: [{ ...row, occurredAt: null }] },
    { reason: 'malformed recording time', rows: [{ ...row, recordedAt: input.at.toISOString() }] },
  ])('rejects $reason before publication', async ({ rows }) => {
    await expect(insert(rows)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Shipment tracking event could not be verified',
    });
  });
});

describe('ShipmentRepository.insertLeg during shipment creation', () => {
  type StoredLeg = ShipmentLegRow & { organizationId: string; shipmentId: string };
  type ReturnRows = (leg: StoredLeg) => unknown[];
  const dto = {
    originWarehouseId: 'WHS_01JBQ8ZZZZZZZZZZZZZZZZZZZZ',
    consigneeOrganizationId: 'ORG-CONSIGNEE',
    legs: [{ carrierName: 'حمل اول', carrierReference: 'REF-1' }, { carrierName: 'حمل دوم' }],
  };

  function setup(returnRows: ReturnRows, targetSequence = 2) {
    const operator = 'ORGANIZATION_ADMIN';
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
      correlationId: input.correlationId,
      authType: 'USER',
      roles: [operator],
      startedAt: 0,
      organizationId: input.organizationId,
      organizationIds: [input.organizationId],
      userId: input.actor,
      platformUserId: true,
    } as RequestContext;
    const query = jest
      .fn()
      .mockResolvedValueOnce([]) // transaction lock timeout
      .mockImplementation(async (strings: TemplateStringsArray, ...args: unknown[]) => {
        const sql = Prisma.sql(strings, ...args);
        expect(sql.sql).toMatch(/RETURNING .*"organization_id" AS "organizationId"/s);
        expect(sql.sql).toMatch(/RETURNING .*"shipment_id" AS "shipmentId"/s);
        const [id, organizationId, shipmentId, sequence, carrierName, carrierReference] =
          sql.values;
        const leg = {
          id,
          organizationId,
          shipmentId,
          sequence,
          carrierName,
          carrierReference,
        } as StoredLeg;
        return sequence === targetSequence ? returnRows(leg) : [leg];
      });
    const tx = {
      $queryRaw: query,
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ now: input.at }]),
    } as unknown as ExtendedPrismaClient;
    const prisma = {
      transaction: (work: (client: ExtendedPrismaClient) => Promise<ShipmentView>) => work(tx),
    } as unknown as PrismaService;
    const repository = new ShipmentRepository(prisma);
    jest.spyOn(repository, 'insert').mockImplementation(async (_tx, command) => ({
      ...command,
      status: 'CREATED',
      version: 1,
      createdBy: command.actor,
      createdAt: command.at,
      updatedAt: command.at,
      dispatchedAt: null,
      deliveredAt: null,
    }));
    const legs = jest.spyOn(repository, 'insertLeg');
    const tracking = jest
      .spyOn(repository, 'insertTrackingEvent')
      .mockImplementation(async (_tx, command) => ({
        ...command,
        occurredAt: command.at,
        recordedAt: command.at,
      }));
    const find = jest.fn().mockResolvedValue({
      id: dto.originWarehouseId,
      organizationId: input.organizationId,
    });
    const enqueue = jest.fn();
    const complete = jest.fn(async (_tx: ExtendedPrismaClient, view: ShipmentView) => view);
    const service = new ShipmentService(
      repository,
      { find } as unknown as WarehouseRepository,
      new InventoryAccess(env as InventoryEnv),
      { enqueue } as unknown as EventPublisher,
      new CommandRunner(prisma, {} as never, env as InventoryEnv),
      prisma,
    );
    const command = { keyHash: input.commandKeyHash, fence: { hold: jest.fn(), complete } };
    const create = (): Promise<ShipmentView> =>
      runWithContext(context, () => service.create(dto, command));
    return { create, legs, tracking, enqueue, complete };
  }

  it('keeps only public leg fields and tracks both legs in one shipment', async () => {
    const { create, legs, tracking, enqueue, complete } = setup((leg) => [leg]);
    const view = await create();
    expect(view.legs).toStrictEqual([
      { sequence: 1, carrierName: 'حمل اول', carrierReference: 'REF-1' },
      { sequence: 2, carrierName: 'حمل دوم', carrierReference: null },
    ]);
    expect(legs).toHaveBeenCalledTimes(2);
    for (const [index, leg] of view.legs.entries()) {
      await expect(legs.mock.results[index].value).resolves.toStrictEqual({
        ...leg,
        id: legs.mock.calls[index][1].id,
      });
    }
    expect(tracking).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it.each<[string, ReturnRows, number]>([
    ['missing row', () => [], 2],
    ['null row', () => [null], 2],
    ['duplicate rows', (leg) => [leg, { ...leg }], 2],
    ['different generated ID', (leg) => [{ ...leg, id: 'other-leg' }], 2],
    ['different tenant', (leg) => [{ ...leg, organizationId: dto.consigneeOrganizationId }], 2],
    ['different shipment', (leg) => [{ ...leg, shipmentId: 'other-shipment' }], 2],
    ['different sequence', (leg) => [{ ...leg, sequence: 1 }], 2],
    ['non-numeric sequence', (leg) => [{ ...leg, sequence: '2' }], 2],
    ['different carrier', (leg) => [{ ...leg, carrierName: 'other-carrier' }], 2],
    ['unexpected reference', (leg) => [{ ...leg, carrierReference: 'REF-2' }], 2],
    ['missing null reference', (leg) => [{ ...leg, carrierReference: undefined }], 2],
    ['lost reference', (leg) => [{ ...leg, carrierReference: null }], 1],
    ['replaced reference', (leg) => [{ ...leg, carrierReference: 'REF-2' }], 1],
  ])('rejects %s before tracking, publication or completion', async (_reason, rows, sequence) => {
    const { create, legs, tracking, enqueue, complete } = setup(rows, sequence);
    await expect(create()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Shipment leg could not be verified',
    });
    expect(legs).toHaveBeenCalledTimes(sequence);
    expect(tracking).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
});
