import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import { loadInventoryEnv } from '../config/env';
import { Prisma } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import {
  ADJUST_STOCK_ENDPOINT,
  RECEIVE_STOCK_ENDPOINT,
  StockController,
} from '../stock/stock.controller';
import { StockRepository } from '../stock/stock.repository';
import { StockService } from '../stock/stock.service';
import { toStockItemView, toStockMovementView } from '../stock/views';
import { toReservationView } from '../reservation/views';
import { EXPIRY_ACTOR } from '../reservation/expiry';
import { commandKeyHash } from './command';
import {
  ReservationController,
  RESERVE_STOCK_ENDPOINT,
  ISSUE_RESERVATION_ENDPOINT,
  RELEASE_RESERVATION_ENDPOINT,
} from '../reservation/reservation.controller';
import { ReservationRepository } from '../reservation/reservation.repository';
import { ReservationService } from '../reservation/reservation.service';
import {
  CREATE_RETURN_SHIPMENT_ENDPOINT,
  INSPECT_RETURN_SHIPMENT_ENDPOINT,
  RECEIVE_RETURN_SHIPMENT_ENDPOINT,
  RESOLVE_RETURN_SHIPMENT_ENDPOINT,
  ReturnShipmentController,
} from '../return-shipment/return-shipment.controller';
import type {
  ReturnShipmentRepository,
  ReturnShipmentVisibility,
} from '../return-shipment/return-shipment.repository';
import { ReturnShipmentService } from '../return-shipment/return-shipment.service';
import { RETURN_SHIPMENT_VERSION_OF } from '../return-shipment/return-shipment.state-machine';
import { toReturnShipmentView } from '../return-shipment/views';
import type { CreateWarehouseDto, WarehouseView } from '../warehouse/dto';
import { WarehouseController } from '../warehouse/warehouse.controller';
import type { WarehouseRepository, WarehouseRow } from '../warehouse/warehouse.repository';
import { WarehouseService } from '../warehouse/warehouse.service';
import { CommandRunner } from './command-runner';
import {
  CREATE_SHIPMENT_ENDPOINT,
  DELIVER_SHIPMENT_ENDPOINT,
  DISPATCH_SHIPMENT_ENDPOINT,
  ShipmentController,
} from '../shipment/shipment.controller';
import type { ShipmentRepository, ShipmentRow, Visibility } from '../shipment/shipment.repository';
import { toShipmentView } from '../shipment/views';
import { ShipmentService } from '../shipment/shipment.service';
import { IdempotencyStore, hashRequest } from './idempotency';

const ORG = 'ORG-A';
const OTHER = 'ORG-B';
const OPERATOR = 'ORGANIZATION_ADMIN';
const USER = 'USR_1';
const ORIGIN_ONLY = 'UNION_ADMIN';
const env = loadInventoryEnv({
  KAFKA_BROKERS: 'localhost:9092',
  OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
  OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
  OIDC_AUDIENCE: 'rasta-api',
  INTERNAL_TOKEN_SECRET: 'a-throwaway-value-used-only-by-this-spec-32',
  DATABASE_URL: 'postgresql://u:p@localhost:5433/rasta_inventory?schema=public',
  INVENTORY_OPERATOR_ROLES: [OPERATOR, ORIGIN_ONLY].join(','),
  INVENTORY_CONSIGNEE_READER_ROLES: OPERATOR,
  RASTA_PROVINCE_PROFILE: JSON.stringify({
    provinceId: 'test',
    modules: ['parts', 'inventory', 'return-shipments'],
  }),
});
const commands = ['dispatch', 'deliver', 'release', 'issue'] as const;
type Command = (typeof commands)[number];
type Target = 'missing' | 'foreign' | 'consignee' | 'owned';
const keys = ['fresh', 'conflicting', 'retained'] as const;

function keyProbe(
  key: (typeof keys)[number],
  roles: string[],
  body: object,
  id: string,
  findReservation = jest.fn(),
) {
  const context = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    authType: 'USER',
    roles,
    startedAt: 0,
    organizationId: ORG,
    organizationIds: [ORG, OTHER],
    userId: USER,
    platformUserId: true,
  } as RequestContext;
  const access = new InventoryAccess(env);
  const create = jest.fn(async () => {
    if (key !== 'fresh') {
      throw new Prisma.PrismaClientKnownRequestError('duplicate', {
        code: 'P2002',
        clientVersion: 'test',
      });
    }
  });
  const stored =
    key === 'fresh'
      ? null
      : {
          state: 'COMPLETED',
          expiresAt: new Date(Date.now() + 60_000),
          requestHash: hashRequest({
            caller: USER,
            body: key === 'conflicting' ? { id: 'another-id' } : body,
          }),
          responseStatus: 'id' in body ? 200 : 201,
          responseBody: { id },
        };
  const read = jest.fn().mockResolvedValue(stored);
  const tx = {
    $queryRaw: jest.fn(),
    $queryRawUnsafe: jest.fn(),
    idempotencyKey: { create, updateMany: jest.fn() },
  };
  const transaction = jest.fn((work: (client: typeof tx) => Promise<unknown>) => work(tx));
  const batch = jest.fn();
  const movements = jest.fn();
  const item = jest.fn();
  const items = jest.fn();
  const movement = jest.fn();
  const tracking = jest.fn();
  const history = jest.fn();
  const prisma = {
    transaction,
    client: {
      idempotencyKey: { findFirst: read },
      trackingEvent: { findFirst: tracking },
      stockReservation: { findFirst: findReservation, findMany: batch },
      stockItem: { findFirst: item, findMany: items },
      stockMovement: { findMany: movements, findFirst: movement, aggregate: history },
    },
  } as unknown as PrismaService;
  const store = new IdempotencyStore(prisma, env, () => access.assertOperator(), jest.fn());
  const execute = jest.spyOn(store, 'execute');
  function expectNoKeyAccess(): void {
    expect(execute).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  }
  return {
    context,
    tx,
    access,
    prisma,
    store,
    create,
    read,
    stored,
    expectNoKeyAccess,
    batch,
    item,
    items,
    movement,
    history,
    tracking,
    movements,
  };
}

const headers = { 'idempotency-key': 'test-command-key' };
const reserveHash = commandKeyHash(RESERVE_STOCK_ENDPOINT, headers['idempotency-key']);
const createdAt = new Date('2026-03-01T10:00:00Z');
const endedAt = new Date('2026-03-01T10:30:00Z');
const active = {
  id: 'RSV_1',
  organizationId: ORG,
  holderOrganizationId: ORG,
  stockItemId: 'item-1',
  warehouseId: 'warehouse',
  quantity: 3,
  orderReference: null,
  expiresAt: null,
  createdAt,
  updatedAt: createdAt,
  createdBy: USER,
  createdCorrelationId: 'original',
  status: 'ACTIVE',
  endedAt: null,
  endedBy: null,
  version: 1,
  commandKeyHash: reserveHash,
} as const;
const reserveMovement = {
  organizationId: ORG,
  warehouseId: active.warehouseId,
  stockItemId: active.stockItemId,
  reservationId: active.id,
  commandKeyHash: reserveHash,
  correlationId: active.createdCorrelationId,
  sourceReference: null,
  createdAt,
  createdBy: USER,
  type: 'RESERVE',
  reservedDelta: active.quantity,
  onHandDelta: 0,
};

function reservationProbe({ prisma, access, store }: ReturnType<typeof keyProbe>) {
  const unused = {} as never;
  const stock = new StockRepository(prisma);
  const runner = new CommandRunner(prisma, unused, env);
  const runLocked = jest.spyOn(runner, 'runLocked');
  const controller = new ReservationController(
    new ReservationService(
      new ReservationRepository(prisma),
      stock,
      unused,
      access,
      unused,
      runner,
      env,
    ),
    store,
  );
  return { controller, runLocked, stock };
}

const deliveredAt = new Date('2026-03-01T11:00:00Z');

function shipmentFixture(
  id: string,
  organizationId: string,
  consignee: string,
  delivered: boolean,
) {
  const shipmentRow: ShipmentRow = {
    id,
    organizationId,
    consigneeOrganizationId: consignee,
    originWarehouseId: 'WHS_1',
    orderReference: null,
    legCount: 1,
    commandKeyHash: commandKeyHash(CREATE_SHIPMENT_ENDPOINT, headers['idempotency-key']),
    createdBy: 'other-operator',
    createdAt,
    dispatchedAt: endedAt,
    deliveredAt: delivered ? deliveredAt : null,
    status: delivered ? 'DELIVERED' : 'DISPATCHED',
    version: delivered ? 3 : 2,
    updatedAt: delivered ? deliveredAt : endedAt,
  };
  const legs = [{ id: 'leg', sequence: 1, carrierName: 'حمل نمونه', carrierReference: null }];
  const event = {
    organizationId,
    shipmentId: id,
    commandKeyHash: commandKeyHash(
      delivered ? DELIVER_SHIPMENT_ENDPOINT : DISPATCH_SHIPMENT_ENDPOINT,
      headers['idempotency-key'],
    ),
    type: shipmentRow.status,
    shipmentVersion: shipmentRow.version,
    recordedBy: USER,
    occurredAt: shipmentRow.updatedAt,
    recordedAt: shipmentRow.updatedAt,
  };
  return { shipmentRow, legs, event };
}

function probe(command: Command, target: Target, key: (typeof keys)[number], roles = [OPERATOR]) {
  const shipment = command === 'dispatch' || command === 'deliver';
  const id = shipment ? 'SHP_1' : 'RSV_1';
  const organizationId = target === 'owned' ? ORG : OTHER;
  const consignee = target === 'consignee' ? ORG : 'ORG-C';
  const issue = command === 'issue';
  const row = {
    ...active,
    id,
    organizationId,
    version: 2,
    createdBy: 'other-operator',
    status: issue ? ('CONSUMED' as const) : ('RELEASED' as const),
    endedAt,
    updatedAt: endedAt,
    endedBy: USER,
  };
  const movement = {
    ...reserveMovement,
    type: issue ? 'ISSUE' : 'RELEASE',
    commandKeyHash: commandKeyHash(
      issue ? ISSUE_RESERVATION_ENDPOINT : RELEASE_RESERVATION_ENDPOINT,
      headers['idempotency-key'],
    ),
    reservedDelta: -row.quantity,
    onHandDelta: issue ? -row.quantity : 0,
    createdAt: endedAt,
  };
  const findReservation = jest.fn(
    async ({ where }: { where: { organizationId: string; id: string } }) =>
      target !== 'missing' && where.organizationId === organizationId && where.id === id
        ? row
        : null,
  );
  const harness = keyProbe(key, roles, { id }, id, findReservation);
  const { context, access, store, create, read, stored, expectNoKeyAccess, movements } = harness;
  const { shipmentRow, legs, event } = shipmentFixture(
    id,
    organizationId,
    consignee,
    command === 'deliver',
  );
  harness.tracking.mockResolvedValue(event);
  const expected = shipment ? toShipmentView(shipmentRow, legs) : toReservationView(row);
  const retained = { ...stored, responseBody: expected };
  read.mockResolvedValue(retained);
  movements.mockResolvedValue([movement]);
  const findVisible = jest.fn(async (reader: Visibility, requested: string) =>
    target !== 'missing' &&
    (requested === id || requested === 'SHP_2') &&
    ((reader.asOrigin && reader.organizationId === organizationId) ||
      (reader.asConsignee && reader.organizationId === consignee))
      ? { ...shipmentRow, id: requested }
      : null,
  );
  // Only the read paths are reachable on denial, conflict or replay.
  const unused = {} as never;
  const legsOf = jest.fn().mockResolvedValue(new Map([[id, legs]]));
  const findOrigin = jest
    .fn()
    .mockResolvedValue({ id: shipmentRow.originWarehouseId, organizationId });
  const enqueue = jest.fn();
  const runner = new CommandRunner(harness.prisma, unused, env);
  const run = jest.spyOn(runner, 'run');
  const shipments = new ShipmentController(
    new ShipmentService(
      { findVisible, legsOf } as unknown as ShipmentRepository,
      { find: findOrigin } as unknown as WarehouseRepository,
      access,
      { enqueue } as never,
      runner,
      harness.prisma,
    ),
    store,
  );
  const { controller: reservations, runLocked } = reservationProbe(harness);
  const invoke = (dto: { expectedVersion?: number } = {}): Promise<unknown> =>
    runWithContext(context, (): Promise<unknown> =>
      shipment ? shipments[command](id, dto, headers) : reservations[command](id, dto, headers),
    );
  return {
    id,
    invoke,
    expected,
    row,
    movement,
    movements,
    runLocked,
    stored: retained,
    shipmentRow,
    legs,
    event,
    tracking: harness.tracking,
    findVisible,
    findOrigin,
    run,
    enqueue,
    lookup: shipment ? findVisible : findReservation,
    create,
    read,
    expectNoKeyAccess,
  };
}

describe.each(commands)('%s authority before idempotency', (command) => {
  const denied: Target[] = ['missing', 'foreign'];
  if (command === 'dispatch' || command === 'deliver') denied.push('consignee');
  describe.each(denied)('%s target', (target) => {
    it.each(keys)('denies a %s key without touching the store', async (key) => {
      const probeResult = probe(command, target, key);
      await expect(probeResult.invoke()).rejects.toMatchObject(
        target === 'consignee'
          ? { status: 403, code: 'FORBIDDEN' }
          : { status: 404, code: 'NOT_FOUND' },
      );
      probeResult.expectNoKeyAccess();
    });
  });
  if (command === 'dispatch' || command === 'deliver') {
    it.each(keys)('hides a consignee without read access for a %s key', async (key) => {
      const { invoke, expectNoKeyAccess } = probe(command, 'consignee', key, [ORIGIN_ONLY]);
      await expect(invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expectNoKeyAccess();
    });
  }
  it('refuses a non-operator before the target lookup', async () => {
    const { invoke, lookup, expectNoKeyAccess } = probe(command, 'owned', 'conflicting', []);
    await expect(invoke()).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_ROLE' });
    expect(lookup).not.toHaveBeenCalled();
    expectNoKeyAccess();
  });
  it('still returns a key conflict for an authorized target', async () => {
    const { invoke, create, read, lookup } = probe(command, 'owned', 'conflicting');
    await expect(invoke()).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(lookup.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]!);
  });
  it('withholds a retained result when the target disappears before replay', async () => {
    const { invoke, lookup, read, stored } = probe(command, 'owned', 'retained');
    read.mockImplementationOnce(async () => {
      lookup.mockResolvedValueOnce(null);
      return stored;
    });
    await expect(invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
  it('checks visibility again after reading the retained response', async () => {
    const { invoke, expected, read, lookup } = probe(command, 'owned', 'retained');
    await expect(invoke()).resolves.toEqual(expected);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.invocationCallOrder[1]).toBeGreaterThan(read.mock.invocationCallOrder[0]!);
  });
});

describe('shipment creation authority before idempotency', () => {
  const originWarehouseId = 'WHS_00000000000000000000000001';
  const origin = { id: originWarehouseId, organizationId: ORG };
  const dto = {
    originWarehouseId,
    consigneeOrganizationId: OTHER,
    orderReference: 'ORD_00000000000000000000000001',
    legs: [{ carrierName: 'باربری اول' }, { carrierName: 'باربری دوم', carrierReference: 'REF-2' }],
  };
  const id = 'SHP_00000000000000000000000001';
  const otherId = 'SHP_00000000000000000000000002';

  function shipmentProbe(key: (typeof keys)[number], roles = [OPERATOR]) {
    const p = keyProbe(key, roles, dto, id);
    const release = jest.spyOn(p.store, 'release').mockResolvedValue(undefined);
    p.tx.$queryRaw.mockResolvedValue([{ held: 1 }]);
    p.tx.$queryRawUnsafe.mockResolvedValue([{ now: new Date('2026-03-02T00:00:00Z') }]);
    const find = jest.fn().mockResolvedValue(origin);
    const legs = dto.legs.map((leg, index) => ({
      id: `leg-${index + 1}`,
      sequence: index + 1,
      carrierName: leg.carrierName,
      carrierReference: leg.carrierReference ?? null,
    }));
    const row: ShipmentRow = {
      ...shipmentFixture(id, ORG, OTHER, true).shipmentRow,
      originWarehouseId,
      createdBy: USER,
      orderReference: dto.orderReference,
      legCount: legs.length,
    };
    const original: ShipmentRow = {
      ...row,
      status: 'CREATED',
      version: 1,
      dispatchedAt: null,
      deliveredAt: null,
      updatedAt: createdAt,
    };
    const receipt = toShipmentView(original, legs);
    const retained = { ...p.stored, responseBody: receipt };
    p.read.mockResolvedValue(retained);
    const event = {
      organizationId: ORG,
      shipmentId: id,
      recordedBy: USER,
      commandKeyHash: row.commandKeyHash,
      type: 'CREATED',
      shipmentVersion: 1,
      recordedAt: createdAt,
      occurredAt: createdAt,
    };
    p.tracking.mockResolvedValue(event);
    const findVisible = jest.fn().mockResolvedValue(row);
    const legsOf = jest.fn().mockResolvedValue(new Map([[id, legs]]));
    const insert = jest.fn();
    const unused = {} as never;
    const controller = new ShipmentController(
      new ShipmentService(
        { findVisible, insert, legsOf } as unknown as ShipmentRepository,
        { find } as unknown as WarehouseRepository,
        p.access,
        unused,
        new CommandRunner(p.prisma, unused, env),
        p.prisma,
      ),
      p.store,
    );
    const invoke = () => runWithContext(p.context, () => controller.create(dto, headers));
    return {
      ...p,
      invoke,
      find,
      findVisible,
      insert,
      release,
      legsOf,
      legs,
      row,
      original,
      receipt,
      retained,
      event,
    };
  }

  describe.each([
    { target: 'missing', row: null },
    { target: 'foreign', row: { ...origin, organizationId: OTHER } },
    { target: 'mismatched', row: { ...origin, id: 'WHS_00000000000000000000000002' } },
  ])('$target origin', ({ row }) => {
    it.each(keys)('returns 404 without accessing a %s key', async (key) => {
      const p = shipmentProbe(key);
      p.find.mockResolvedValue(row);
      await expect(p.invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      p.expectNoKeyAccess();
      expect(p.find).toHaveBeenCalledWith(ORG, originWarehouseId, undefined);
      expect(p.findVisible).not.toHaveBeenCalled();
      expect(p.insert).not.toHaveBeenCalled();
    });
  });

  it('refuses a non-operator before the origin lookup', async () => {
    const p = shipmentProbe('conflicting', []);
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_ROLE' });
    expect(p.find).not.toHaveBeenCalled();
    p.expectNoKeyAccess();
  });

  it('preserves conflicts for an owned origin', async () => {
    const p = shipmentProbe('conflicting');
    await expect(p.invoke()).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(p.find.mock.invocationCallOrder[0]).toBeLessThan(p.create.mock.invocationCallOrder[0]!);
  });

  it.each(['CREATED', 'DISPATCHED', 'DELIVERED'])(
    'replays only the original receipt while %s',
    async (status) => {
      const p = shipmentProbe('retained');
      if (status === 'CREATED') p.findVisible.mockResolvedValue(p.original);
      if (status === 'DISPATCHED') {
        p.findVisible.mockResolvedValue({
          ...p.row,
          status,
          version: 2,
          deliveredAt: null,
          updatedAt: endedAt,
        });
      }
      await expect(p.invoke()).resolves.toStrictEqual(p.receipt);
      expect(p.find.mock.invocationCallOrder[0]).toBeLessThan(p.read.mock.invocationCallOrder[0]!);
      expect(p.find.mock.invocationCallOrder[1]).toBeGreaterThan(
        p.read.mock.invocationCallOrder[0]!,
      );
      expect(p.tracking).toHaveBeenCalledWith({
        where: { organizationId: ORG, commandKeyHash: p.row.commandKeyHash },
      });
      expect(p.insert).not.toHaveBeenCalled();
      expect(p.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    },
  );

  it('refuses a revoked operator after reading the key', async () => {
    const roles = [OPERATOR];
    const p = shipmentProbe('retained', roles);
    p.read.mockImplementationOnce(async () => {
      roles.pop();
      return p.retained;
    });
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_ROLE' });
    expect(p.tracking).not.toHaveBeenCalled();
  });

  it('refuses lost origin access before looking up the retained command', async () => {
    const p = shipmentProbe('retained');
    p.find.mockResolvedValueOnce(origin).mockResolvedValue(null);
    await expect(p.invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(p.tracking).not.toHaveBeenCalled();
  });

  it('rejects a shipment visible only as consignee', async () => {
    const p = shipmentProbe('retained');
    p.findVisible.mockResolvedValue({
      ...p.row,
      organizationId: OTHER,
      consigneeOrganizationId: ORG,
    });
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(p.legsOf).not.toHaveBeenCalled();
  });

  it('never follows a swapped receipt id to another visible shipment', async () => {
    const p = shipmentProbe('retained');
    p.read.mockResolvedValue({ ...p.retained, responseBody: { ...p.receipt, id: otherId } });
    p.findVisible.mockResolvedValue({ ...p.row, id: otherId });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.findVisible).not.toHaveBeenCalled();
  });

  it.each([
    { privateNote: 'hidden' },
    { organizationId: OTHER },
    { version: 3 },
    { updatedAt: deliveredAt.toISOString() },
    { dispatchedAt: endedAt.toISOString() },
    { consigneeOrganizationId: ORG },
    { orderReference: null },
  ])('refuses an altered public receipt %j', async (patch) => {
    const p = shipmentProbe('retained');
    p.read.mockResolvedValue({ ...p.retained, responseBody: { ...p.receipt, ...patch } });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it('refuses a live delivery view or internal leg fields in place of a creation receipt', async () => {
    const p = shipmentProbe('retained');
    p.read.mockResolvedValueOnce({ ...p.retained, responseBody: toShipmentView(p.row, p.legs) });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    p.read.mockResolvedValue({ ...p.retained, responseBody: { ...p.receipt, legs: p.legs } });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it.each([
    null,
    { shipmentId: otherId },
    { organizationId: OTHER },
    { commandKeyHash: 'unrelated' },
    { recordedBy: 'other-operator' },
    { type: 'DISPATCHED' },
    { shipmentVersion: 2 },
    { occurredAt: endedAt },
    { recordedAt: endedAt },
  ])('requires the original tracking event despite a plausible receipt %j', async (patch) => {
    const p = shipmentProbe('retained');
    p.tracking.mockResolvedValue(patch && { ...p.event, ...patch });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.legsOf).not.toHaveBeenCalled();
  });

  it.each([
    { createdBy: 'other-operator' },
    { commandKeyHash: 'unrelated' },
    { legCount: 1 },
    { originWarehouseId: 'WHS_00000000000000000000000002' },
    { consigneeOrganizationId: ORG },
    { orderReference: null },
    { createdAt: endedAt },
  ])('checks persisted creation facts even when the receipt agrees %j', async (patch) => {
    const p = shipmentProbe('retained');
    p.findVisible.mockResolvedValue({ ...p.row, ...patch });
    const responseBody = toShipmentView({ ...p.original, ...patch }, p.legs);
    p.read.mockResolvedValue({ ...p.retained, responseBody });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it.each([{ carrierName: 'جایگزین' }, { carrierReference: 'other' }, { sequence: 2 }])(
    'matches ordered legs against the submitted route even if the cached route also changed %j',
    async (patch) => {
      const p = shipmentProbe('retained');
      const legs = p.legs.map((leg, index) => (index === 0 ? { ...leg, ...patch } : leg));
      p.legsOf.mockResolvedValue(new Map([[id, legs]]));
      p.read.mockResolvedValue({ ...p.retained, responseBody: toShipmentView(p.original, legs) });
      await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    },
  );

  it('rejects an incomplete route after delivery', async () => {
    const p = shipmentProbe('retained');
    p.legsOf.mockResolvedValue(new Map([[id, p.legs.slice(1)]]));
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it('still checks shipment visibility before returning a retained result', async () => {
    const p = shipmentProbe('retained');
    p.findVisible.mockResolvedValue(null);
    await expect(p.invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(p.findVisible).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG }),
      id,
    );
    expect(p.insert).not.toHaveBeenCalled();
  });

  it('rechecks the origin inside the transaction and releases the claim on ownership loss', async () => {
    const p = shipmentProbe('fresh');
    p.find.mockResolvedValueOnce(origin).mockResolvedValue(null);
    await expect(p.invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(p.find).toHaveBeenNthCalledWith(2, ORG, originWarehouseId, p.tx);
    expect(p.insert).not.toHaveBeenCalled();
    expect(p.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(p.release).toHaveBeenCalledTimes(1);
  });
});

const returnCommands = ['create', 'receive', 'inspect', 'resolve'] as const;
type ReturnCommand = (typeof returnCommands)[number];
type ReturnTarget = 'missing' | 'foreign' | 'sender' | 'owned';

const returnSteps = {
  create: {
    endpoint: CREATE_RETURN_SHIPMENT_ENDPOINT,
    status: 'IN_TRANSIT',
    at: new Date('2026-01-01T00:00:00Z'),
  },
  receive: {
    endpoint: RECEIVE_RETURN_SHIPMENT_ENDPOINT,
    status: 'RECEIVED',
    at: new Date('2026-01-02T00:00:00Z'),
  },
  inspect: {
    endpoint: INSPECT_RETURN_SHIPMENT_ENDPOINT,
    status: 'INSPECTED',
    at: new Date('2026-01-03T00:00:00Z'),
  },
  resolve: {
    endpoint: RESOLVE_RETURN_SHIPMENT_ENDPOINT,
    status: 'RESOLVED',
    at: new Date('2026-01-04T00:00:00Z'),
  },
} as const;

function returnProbe(
  command: ReturnCommand,
  target: ReturnTarget,
  key: (typeof keys)[number],
  roles = [OPERATOR],
) {
  const suffix = '00000000000000000000000001';
  const id = `RSP_${suffix}`;
  const warehouseId = `WHS_${suffix}`;
  const orderLineId = `OLN_${suffix}`;
  const productId = `PRD_${suffix}`;
  const organizationId = target === 'owned' ? ORG : OTHER;
  const buyerOrganizationId = target === 'sender' ? ORG : 'ORG-C';
  const terms = {
    orderId: `ORD_${suffix}`,
    returnRequestId: `RET_${suffix}`,
    destinationWarehouseId: warehouseId,
    buyerOrganizationId,
  };
  const dispatch = { ...terms, lines: [{ orderLineId, productId, quantity: 1 }] };
  const disposition = { orderLineId, disposition: 'RESTOCK' as const, quantity: 1 };
  const moves = {
    receive: { expectedVersion: 1, lines: [{ orderLineId, receivedQuantity: 1 }] },
    inspect: { expectedVersion: 2, note: 'بررسی شد' },
    resolve: { expectedVersion: 3, dispositions: [disposition] },
  };
  const body = command === 'create' ? dispatch : { id, ...moves[command] };
  const { access, context, store, create, read, stored, expectNoKeyAccess } = keyProbe(
    key,
    roles,
    body,
    id,
  );
  const headers = { 'idempotency-key': 'test-return-key' };
  const { endpoint, status, at } = returnSteps[command];
  const version = RETURN_SHIPMENT_VERSION_OF[status];
  const hash = commandKeyHash(endpoint, headers['idempotency-key']);
  const received = version >= RETURN_SHIPMENT_VERSION_OF.RECEIVED;
  const inspected = version >= RETURN_SHIPMENT_VERSION_OF.INSPECTED;
  const resolved = status === 'RESOLVED';
  const lines = [
    {
      id: 'line',
      orderLineId,
      productId,
      expectedQuantity: 1,
      receivedQuantity: received ? 1 : null,
    },
  ];
  const dispositions = resolved ? [{ id: 'disposition', ...disposition }] : [];
  const row = {
    ...terms,
    id,
    organizationId,
    status,
    version,
    commandKeyHash: commandKeyHash(CREATE_RETURN_SHIPMENT_ENDPOINT, headers['idempotency-key']),
    lineCount: lines.length,
    carrierName: null,
    carrierReference: null,
    createdAt: returnSteps.create.at,
    createdBy: USER,
    receivedAt: received ? returnSteps.receive.at : null,
    receivedBy: received ? USER : null,
    inspectedAt: inspected ? returnSteps.inspect.at : null,
    inspectedBy: inspected ? USER : null,
    inspectionNote: inspected ? moves.inspect.note : null,
    inspectionReportDocumentId: null,
    resolvedAt: resolved ? at : null,
    resolvedBy: resolved ? USER : null,
    updatedAt: at,
  };
  const expected = toReturnShipmentView(row, lines, dispositions);
  const responseBody: unknown = JSON.parse(JSON.stringify(expected));
  const retained = stored && { ...stored, responseBody };
  read.mockResolvedValue(retained);
  const event = {
    organizationId,
    commandKeyHash: hash,
    returnShipmentId: id,
    type: status,
    shipmentVersion: version,
    recordedBy: USER,
    occurredAt: at,
    recordedAt: at,
  };
  const tx = {
    returnTrackingEvent: { findFirst: jest.fn().mockResolvedValue(event) },
    returnShipment: { findFirst: jest.fn().mockResolvedValue(row) },
  };
  const find = jest.fn(async (org: string, requested: string) =>
    target !== 'missing' && org === organizationId && requested === warehouseId
      ? { id: warehouseId, organizationId }
      : null,
  );
  const findVisible = jest.fn(async (reader: ReturnShipmentVisibility, requested: string) =>
    target !== 'missing' &&
    requested === id &&
    ((reader.asDestination && reader.organizationId === organizationId) ||
      (reader.asSender && reader.organizationId === buyerOrganizationId))
      ? row
      : null,
  );
  const repo = {
    findVisible,
    inSnapshot: (work: (client: typeof tx) => Promise<void>): Promise<void> => work(tx),
    linesOf: jest.fn().mockResolvedValue(new Map([[id, lines]])),
    dispositionsOf: jest.fn().mockResolvedValue(new Map([[id, dispositions]])),
  };
  const unused = {} as never;
  const controller = new ReturnShipmentController(
    new ReturnShipmentService(
      repo as unknown as ReturnShipmentRepository,
      { find } as unknown as WarehouseRepository,
      access,
      unused,
      unused,
      env,
      unused,
    ),
    store,
    env,
  );
  const calls = {
    create: () => controller.create(dispatch, headers),
    receive: () => controller.receive(id, moves.receive, headers),
    inspect: () => controller.inspect(id, moves.inspect, headers),
    resolve: () => controller.resolve(id, moves.resolve, headers),
  };
  return {
    invoke: () => runWithContext(context, calls[command]),
    lookup: command === 'create' ? find : findVisible,
    find,
    access,
    tx,
    hash,
    row,
    expected,
    id,
    create,
    read,
    retained,
    expectNoKeyAccess,
  };
}

describe.each(returnCommands)('return shipment %s authority before idempotency', (command) => {
  describe.each(['missing', 'foreign', 'sender'] as const)('%s target', (target) => {
    it.each(keys)('denies a %s key with no key I/O', async (key) => {
      const { invoke, expectNoKeyAccess } = returnProbe(command, target, key);
      await expect(invoke()).rejects.toMatchObject(
        target === 'sender' && command !== 'create'
          ? { status: 403, code: 'FORBIDDEN' }
          : { status: 404, code: 'NOT_FOUND' },
      );
      expectNoKeyAccess();
    });
  });
  if (command !== 'create') {
    it.each(keys)('hides a sender without read access for a %s key', async (key) => {
      const { invoke, expectNoKeyAccess } = returnProbe(command, 'sender', key, [ORIGIN_ONLY]);
      await expect(invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expectNoKeyAccess();
    });
  }
  it('refuses non-operators before lookup', async () => {
    const { invoke, lookup, expectNoKeyAccess } = returnProbe(command, 'owned', 'conflicting', []);
    await expect(invoke()).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_ROLE' });
    expect(lookup).not.toHaveBeenCalled();
    expectNoKeyAccess();
  });
  it('preserves conflicts for the destination owner', async () => {
    const { invoke, lookup, create, read } = returnProbe(command, 'owned', 'conflicting');
    await expect(invoke()).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(lookup.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]!);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('rechecks the target after reading a retained response', async () => {
    const p = returnProbe(command, 'owned', 'retained');
    await expect(p.invoke()).resolves.toStrictEqual(p.expected);
    const { returnTrackingEvent, returnShipment } = p.tx;
    expect(p.lookup.mock.invocationCallOrder[0]).toBeLessThan(p.read.mock.invocationCallOrder[0]!);
    for (const lookup of [returnTrackingEvent.findFirst, returnShipment.findFirst]) {
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.invocationCallOrder[0]).toBeGreaterThan(
        p.read.mock.invocationCallOrder[0]!,
      );
    }
    expect(returnTrackingEvent.findFirst).toHaveBeenCalledWith({
      where: { organizationId: ORG, commandKeyHash: p.hash },
    });
    expect(returnShipment.findFirst).toHaveBeenCalledWith({
      where: { organizationId: ORG, id: p.id },
    });
    expect(p.find).toHaveBeenLastCalledWith(ORG, p.row.destinationWarehouseId, p.tx);
  });
  it('withholds a retained result when the destination warehouse disappears', async () => {
    const { invoke, find, read, retained } = returnProbe(command, 'owned', 'retained');
    read.mockImplementationOnce(async () => {
      find.mockResolvedValueOnce(null);
      return retained;
    });
    await expect(invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
  it.each(['missing', 'foreign'] as const)(
    'rejects a %s shipment in the replay snapshot',
    async (target) => {
      const { invoke, row, tx, find } = returnProbe(command, 'owned', 'retained');
      tx.returnShipment.findFirst.mockResolvedValueOnce(
        target === 'missing' ? null : { ...row, organizationId: OTHER, buyerOrganizationId: ORG },
      );
      await expect(invoke()).rejects.toMatchObject({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Stored return shipment response could not be verified',
      });
      expect(tx.returnShipment.findFirst).toHaveBeenCalledTimes(1);
      expect(find).not.toHaveBeenCalledWith(ORG, row.destinationWarehouseId, tx);
    },
  );
  it('withholds a retained shipment now visible only as sender', async () => {
    const { invoke, access, read, retained, tx } = returnProbe(command, 'owned', 'retained');
    read.mockImplementationOnce(async () => {
      jest.spyOn(access, 'assertReturnShipmentReader').mockReturnValueOnce({
        organizationId: ORG,
        asDestination: false,
        asSender: true,
      });
      return retained;
    });
    await expect(invoke()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(tx.returnTrackingEvent.findFirst).not.toHaveBeenCalled();
  });
});

const invalidReplay = { status: 500, code: 'INTERNAL_ERROR' };

describe.each(['dispatch', 'deliver'] as const)('%s shipment movement evidence', (command) => {
  it('never follows a retained id to another visible shipment', async () => {
    const p = probe(command, 'owned', 'retained');
    p.read.mockResolvedValue({ ...p.stored, responseBody: { ...p.expected, id: 'SHP_2' } });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.findVisible.mock.calls.map(([, id]) => id)).toEqual([p.id, p.id]);
    expect(p.run).not.toHaveBeenCalled();
  });

  it.each([
    { organizationId: OTHER },
    { originWarehouseId: 'WHS_2' },
    { consigneeOrganizationId: OTHER },
    { orderReference: 'other' },
    { status: 'CREATED' },
    { version: 1 },
    { dispatchedAt: null },
    { updatedAt: createdAt.toISOString() },
    { recordedBy: USER },
    { legs: [{ sequence: 1, carrierName: 'حمل نمونه', carrierReference: null, id: 'leg' }] },
  ])('rejects altered or private receipt fields %j', async (changes) => {
    const p = probe(command, 'owned', 'retained');
    p.read.mockResolvedValue({ ...p.stored, responseBody: { ...p.expected, ...changes } });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it('rejects a malformed receipt with a platform error', async () => {
    const p = probe(command, 'owned', 'retained');
    p.read.mockResolvedValue({ ...p.stored, responseBody: null });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it.each([
    null,
    { organizationId: OTHER },
    { shipmentId: 'SHP_2' },
    { commandKeyHash: 'unrelated' },
    { recordedBy: 'other-operator' },
    { type: 'CREATED' },
    { shipmentVersion: 1 },
    { occurredAt: createdAt },
    { recordedAt: createdAt },
  ])('requires the original tracking event %j', async (changes) => {
    const p = probe(command, 'owned', 'retained');
    p.tracking.mockResolvedValue(changes && { ...p.event, ...changes });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.enqueue).not.toHaveBeenCalled();
  });

  it('checks the requested predecessor version against the recorded move', async () => {
    const p = probe(command, 'owned', 'retained');
    const retry = (expectedVersion: number): Promise<unknown> => {
      const requestHash = hashRequest({ caller: USER, body: { id: p.id, expectedVersion } });
      p.read.mockResolvedValueOnce({ ...p.stored, requestHash });
      return p.invoke({ expectedVersion });
    };
    await expect(retry(p.event.shipmentVersion - 1)).resolves.toStrictEqual(p.expected);
    await expect(retry(p.event.shipmentVersion)).rejects.toMatchObject(invalidReplay);
  });

  it('withholds the receipt when the operator loses the role during key lookup', async () => {
    const roles = [OPERATOR];
    const p = probe(command, 'owned', 'retained', roles);
    p.read.mockImplementationOnce(async () => {
      roles.pop();
      return p.stored;
    });
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_ROLE' });
    expect(p.tracking).not.toHaveBeenCalled();
  });

  it('denies a former origin that can still read as consignee', async () => {
    const p = probe(command, 'owned', 'retained');
    p.read.mockImplementationOnce(async () => {
      p.shipmentRow.organizationId = OTHER;
      p.shipmentRow.consigneeOrganizationId = ORG;
      return p.stored;
    });
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(p.tracking).not.toHaveBeenCalled();
  });

  it('withholds the receipt if the warehouse no longer belongs to the origin', async () => {
    const p = probe(command, 'owned', 'retained');
    p.findOrigin.mockResolvedValue({ id: p.shipmentRow.originWarehouseId, organizationId: OTHER });
    await expect(p.invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(p.tracking).not.toHaveBeenCalled();
  });

  it('rejects inconsistent shipment history and missing legs', async () => {
    const p = probe(command, 'owned', 'retained');
    p.shipmentRow.version = 1;
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    p.shipmentRow.version = p.event.shipmentVersion;
    p.legs.pop();
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });
});

it('replays the original dispatch twice after delivery without another command or event', async () => {
  const p = probe('dispatch', 'owned', 'retained');
  Object.assign(p.shipmentRow, {
    status: 'DELIVERED',
    version: 3,
    deliveredAt,
    updatedAt: deliveredAt,
  });
  await expect(p.invoke()).resolves.toStrictEqual(p.expected);
  await expect(p.invoke()).resolves.toStrictEqual(p.expected);
  expect(p.tracking).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { organizationId: ORG, shipmentId: p.id, commandKeyHash: p.event.commandKeyHash },
    }),
  );
  expect(p.run).not.toHaveBeenCalled();
  expect(p.enqueue).not.toHaveBeenCalled();
});

describe('warehouse creation', () => {
  const location = { latitude: 0, longitude: 51.25 };
  const dto = { name: 'انبار نمونه', organizationId: ORG, location };
  const otherId = 'WHS_01ARZ3NDEKTSV4RRFFQ69G5FAV';

  function warehouseProbe(input: CreateWarehouseDto, key: (typeof keys)[number]) {
    const p = keyProbe(key, [OPERATOR], input, otherId);
    const insert = jest.fn(async (_tx: unknown, { id }: { id: string }): Promise<WarehouseRow> => ({
      id,
      name: input.name,
      organizationId: ORG,
      latitude: input.location?.latitude ?? null,
      longitude: input.location?.longitude ?? null,
      status: 'ACTIVE',
      createdBy: USER,
      createdAt,
      updatedAt: createdAt,
      version: 1,
    }));
    const find = jest.fn();
    const enqueue = jest.fn();
    const service = new WarehouseService(
      { insert, find } as unknown as WarehouseRepository,
      p.access,
      { enqueue } as never,
      new CommandRunner(p.prisma, {} as never, env),
    );
    const controller = new WarehouseController(service, p.store);
    const invoke = (context = p.context, requestHeaders = headers): Promise<WarehouseView> =>
      runWithContext(context, () => controller.create(input, requestHeaders));
    return { ...p, service, invoke, insert, enqueue, find };
  }

  // Capture what the real command transaction writes, then simulate a duplicate key.
  async function complete(input: CreateWarehouseDto = dto) {
    const p = warehouseProbe(input, 'retained');
    p.create.mockResolvedValueOnce(undefined);
    p.tx.$queryRaw.mockResolvedValue([{ held: 1 }]);
    p.tx.$queryRawUnsafe.mockResolvedValue([{ now: createdAt }]);
    const update = p.tx.idempotencyKey.updateMany.mockResolvedValue({ count: 1 });
    const view = await p.invoke();
    const row = (await p.insert.mock.results[0]!.value) as WarehouseRow;
    p.find.mockResolvedValue(row);
    const { data } = update.mock.calls[0]![0] as {
      data: { responseBody: WarehouseView; responseStatus: number; claimToken: string };
    };
    expect(data.responseStatus).toBe(201);
    expect(data.responseBody).toStrictEqual(view);
    const retained = { ...p.stored, ...data };
    p.read.mockResolvedValue(retained);
    return { ...p, view, row, retained };
  }

  it.each(keys)('rejects another owner before touching a %s key', async (key) => {
    const p = warehouseProbe({ ...dto, organizationId: OTHER }, key);
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    p.expectNoKeyAccess();
  });

  it.each([dto, { name: dto.name }])(
    'replays the exact original for %j once authorized',
    async (input) => {
      const p = await complete(input);
      await expect(p.invoke()).resolves.toStrictEqual(p.view);
      expect(p.view).not.toHaveProperty('createdBy');
      expect(p.find).toHaveBeenCalledWith(ORG, p.view.id);
      expect(p.insert).toHaveBeenCalledTimes(1);
      expect(p.enqueue).toHaveBeenCalledTimes(1);
      expect(p.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses a revoked operator before looking up the retained key', async () => {
    const p = await complete();
    await expect(p.invoke({ ...p.context, roles: [] })).rejects.toMatchObject({
      status: 403,
      code: 'INSUFFICIENT_ROLE',
    });
    expect(p.create).toHaveBeenCalledTimes(1);
    expect(p.read).not.toHaveBeenCalled();
    expect(p.find).not.toHaveBeenCalled();
  });

  it.each([500, 200, null])('refuses retained status %s', async (responseStatus) => {
    const p = await complete();
    p.read.mockResolvedValue({ ...p.retained, responseStatus });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.find).not.toHaveBeenCalled();
  });

  it('rejects another visible warehouse even with identical creation details', async () => {
    const p = await complete();
    p.find.mockResolvedValue({ ...p.row, id: otherId });
    p.read.mockResolvedValue({ ...p.retained, responseBody: { ...p.view, id: otherId } });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.find).not.toHaveBeenCalled();
  });

  it('rejects a completed response copied to another key or missing its binding', async () => {
    const p = await complete();
    await expect(
      p.invoke(p.context, { 'idempotency-key': 'another-test-key' }),
    ).rejects.toMatchObject(invalidReplay);
    p.read.mockResolvedValue({ ...p.retained, claimToken: 'legacy-token' });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.find).not.toHaveBeenCalled();
  });

  it.each([
    { privateField: 'private' },
    { organizationId: OTHER },
    { id: 'invalid' },
    { name: 'other' },
    { location: { ...location, extra: true } },
    { location: null },
    { status: 'CLOSED' },
    { version: '1' },
    { createdAt: endedAt.toISOString() },
    { updatedAt: endedAt.toISOString() },
  ])('refuses malformed or mismatched JSON %j independently of the binding', async (change) => {
    const p = await complete();
    const responseBody = { ...p.view, ...change };
    p.read.mockResolvedValue({ ...p.retained, responseBody });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    await expect(
      runWithContext(p.context, () => p.service.verifyReplay(dto, responseBody)),
    ).rejects.toMatchObject(invalidReplay);
    expect(p.find).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { id: otherId },
    { organizationId: OTHER },
    { createdBy: 'USR_2' },
    { name: 'other' },
    { latitude: null },
    { longitude: 0 },
    { status: 'CLOSED' },
    { version: 2 },
    { createdAt: endedAt },
    { updatedAt: endedAt },
  ])('requires the original creation row despite a valid binding (%j)', async (change) => {
    const p = await complete();
    p.find.mockResolvedValue(change && { ...p.row, ...change });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.find).toHaveBeenCalledWith(ORG, p.view.id);
    expect(p.insert).toHaveBeenCalledTimes(1);
    expect(p.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe.each(['issue', 'release'] as const)('%s retained evidence', (command) => {
  it('only replays a transition from the requested version', async () => {
    const p = probe(command, 'owned', 'retained');
    const retry = (expectedVersion: number): Promise<unknown> => {
      const requestHash = hashRequest({ caller: USER, body: { id: p.id, expectedVersion } });
      p.read.mockResolvedValueOnce({ ...p.stored, requestHash });
      return p.invoke({ expectedVersion });
    };
    await expect(retry(1)).resolves.toStrictEqual(p.expected);
    await expect(retry(1)).resolves.toStrictEqual(p.expected);
    await expect(retry(2)).rejects.toMatchObject(invalidReplay);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it('withholds the result without a command movement', async () => {
    const p = probe(command, 'owned', 'retained');
    p.movements.mockResolvedValue([]);
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'RSV_2' },
    { status: 'ACTIVE' },
    { quantity: 4 },
    { version: 1 },
    { privateNote: 'private' },
  ])('rejects a changed projection %j', async (patch) => {
    const p = probe(command, 'owned', 'retained');
    p.read.mockResolvedValue({ ...p.stored, responseBody: { ...p.expected, ...patch } });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it.each([
    { organizationId: OTHER },
    { reservationId: 'RSV_2' },
    { type: 'RESERVE' },
    { commandKeyHash: reserveHash },
    { reservedDelta: 0 },
    { onHandDelta: 1 },
    { createdBy: 'another' },
    { createdAt },
  ])('requires the matching movement %j', async (patch) => {
    const p = probe(command, 'owned', 'retained');
    p.movements.mockResolvedValue([{ ...p.movement, ...patch }]);
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it('rejects a null status even on a 200 route', async () => {
    const p = probe(command, 'owned', 'retained');
    p.read.mockResolvedValue({ ...p.stored, responseStatus: null });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it('rechecks the operator after reading the key', async () => {
    const roles = [OPERATOR];
    const p = probe(command, 'owned', 'retained', roles);
    p.read.mockImplementationOnce(async () => {
      roles.length = 0;
      return p.stored;
    });
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_ROLE' });
    expect(p.movements).not.toHaveBeenCalled();
  });

  it('checks the terminal state even if the stored view matches the row', async () => {
    const p = probe(command, 'owned', 'retained');
    const wrong = {
      ...p.row,
      status: command === 'issue' ? ('RELEASED' as const) : ('CONSUMED' as const),
    };
    Object.assign(p.row, wrong);
    p.read.mockResolvedValue({ ...p.stored, responseBody: toReservationView(wrong) });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });
});

describe('reserve batch', () => {
  const expiresAt = new Date('2026-03-01T10:20:00Z');
  const first = { ...active, expiresAt };
  const second = { ...first, id: 'RSV_2', stockItemId: 'item-2', quantity: 1 };
  const expired = {
    ...second,
    status: 'EXPIRED',
    endedBy: EXPIRY_ACTOR,
    endedAt,
    updatedAt: endedAt,
    version: 2,
  };
  const dto = {
    lines: [first, second].map(({ stockItemId, quantity }) => ({ stockItemId, quantity })),
    expiresAt: '2026-03-01T13:50:00+03:30',
  };
  const a = toReservationView(first);
  const b = toReservationView(second);
  const responseBody = { reservations: [a, b] };
  const owned = { id: first.stockItemId, organizationId: ORG };
  const foreign = { id: second.stockItemId, organizationId: OTHER };
  function reserveProbe(key: (typeof keys)[number], request = dto, roles = [OPERATOR]) {
    const p = keyProbe(key, roles, request, active.id);
    const { controller, runLocked, stock } = reservationProbe(p);
    p.items.mockResolvedValue([{ id: second.stockItemId, organizationId: ORG }, owned]);
    return {
      ...p,
      roles,
      runLocked,
      stock,
      invoke: () => runWithContext(p.context, () => controller.reserve(request, headers)),
    };
  }

  describe.each([
    { target: 'missing', rows: [], lines: dto.lines.slice(1) },
    { target: 'foreign', rows: [foreign], lines: dto.lines.slice(1) },
    { target: 'owned and missing', rows: [owned], lines: dto.lines },
    { target: 'owned and foreign', rows: [owned, foreign], lines: dto.lines },
    { target: 'wrong item', rows: [owned, owned], lines: dto.lines },
  ])('$target stock', ({ rows, lines }) => {
    it.each(keys)('returns 404 before accessing a %s key', async (key) => {
      const p = reserveProbe(key, { ...dto, lines });
      p.items.mockResolvedValue(rows);
      await expect(p.invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expect(p.items).toHaveBeenCalledWith({
        where: { organizationId: ORG, id: { in: lines.map((line) => line.stockItemId) } },
        select: { id: true, organizationId: true },
      });
      p.expectNoKeyAccess();
      expect(p.runLocked).not.toHaveBeenCalled();
      expect(p.batch).not.toHaveBeenCalled();
    });
  });

  it('refuses non-operators before looking up stock or the key', async () => {
    const p = reserveProbe('conflicting', dto, []);
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_ROLE' });
    expect(p.items).not.toHaveBeenCalled();
    p.expectNoKeyAccess();
  });

  it('preserves conflicts for an entirely owned batch', async () => {
    const p = reserveProbe('conflicting');
    await expect(p.invoke()).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(p.items.mock.invocationCallOrder[0]).toBeLessThan(p.create.mock.invocationCallOrder[0]!);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it('rechecks stock under lock and releases the claim if an item disappeared', async () => {
    const p = reserveProbe('fresh');
    const release = jest.spyOn(p.store, 'release').mockResolvedValue(undefined);
    const lock = jest.spyOn(p.stock, 'lockInOrder').mockResolvedValue([]);
    p.tx.$queryRaw.mockResolvedValue([{ held: 1 }]);
    await expect(p.invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(p.create).toHaveBeenCalledTimes(1);
    expect(lock).toHaveBeenCalledWith(p.tx, ORG, [first.stockItemId, second.stockItemId]);
    expect(p.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  function retry(request = dto) {
    const p = reserveProbe('retained', request);
    const retained = { ...p.stored, responseBody };
    p.read.mockResolvedValue(retained);
    p.batch.mockResolvedValue([expired, first]);
    p.movements.mockResolvedValue([
      {
        ...reserveMovement,
        reservationId: second.id,
        stockItemId: second.stockItemId,
        reservedDelta: 1,
      },
      reserveMovement,
    ]);
    return { ...p, retained };
  }

  it('replays the ordered creation snapshots after expiry without running a command', async () => {
    const p = retry();
    await expect(p.invoke()).resolves.toStrictEqual(responseBody);
    const where = {
      organizationId: ORG,
      commandKeyHash: reserveHash,
      stockItemId: { in: [first.stockItemId, second.stockItemId] },
    };
    expect(p.batch).toHaveBeenCalledWith({ where });
    expect(p.movements).toHaveBeenCalledWith({ where });
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it.each(
    [
      [],
      [a],
      [b, a],
      [a, a],
      [a, b, b],
      [a, { ...b, quantity: 3 }],
      [{ ...a, privateNote: 'private' }, b],
      [a, { ...b, status: 'EXPIRED' }],
    ].map((reservations) => ({ reservations })),
  )('withholds invalid lines %#', async (body) => {
    const p = retry();
    p.read.mockResolvedValue({ ...p.retained, responseBody: body });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it.each([
    { responseStatus: 200 },
    { state: 'UNKNOWN' },
    { responseBody: { ...responseBody, privateNote: 'private' } },
  ])('rejects invalid stored metadata %#', async (patch) => {
    const p = retry();
    p.read.mockResolvedValue({ ...p.retained, ...patch });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it.each([
    { organizationId: OTHER },
    { holderOrganizationId: OTHER },
    { createdBy: 'another' },
    { commandKeyHash: 'other' },
    { orderReference: 'other' },
    { expiresAt: null },
    { version: 2 },
  ])('requires owned creation evidence %j', async (patch) => {
    const p = retry();
    p.batch.mockResolvedValue([expired, { ...first, ...patch }]);
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it('rejects consistent records for a different requested quantity', async () => {
    const lines = dto.lines.map((line) => ({ ...line, quantity: line.quantity + 1 }));
    const p = retry({ ...dto, lines });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it('requires a movement for every input line', async () => {
    const p = retry();
    p.movements.mockResolvedValue([reserveMovement]);
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it('rechecks authority even when the stored batch is empty', async () => {
    const p = retry();
    p.read.mockImplementationOnce(async () => {
      p.roles.length = 0;
      return { ...p.retained, responseBody: { reservations: [] } };
    });
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_ROLE' });
    expect(p.batch).not.toHaveBeenCalled();
  });
});

describe.each(['receive', 'adjust'] as const)('stock %s authorization and replay', (command) => {
  const receipt = command === 'receive';
  const endpoint = receipt ? RECEIVE_STOCK_ENDPOINT : ADJUST_STOCK_ENDPOINT;
  const commandHash = commandKeyHash(endpoint, headers['idempotency-key']);
  const stockItemId = 'item-1';
  const warehouseId = 'warehouse';
  const productId = 'product';
  const receive = { warehouseId, productId, quantity: 3, sourceReference: 'PO_sample' };
  const adjust = { stockItemId, quantityDelta: -2 };
  const item = {
    id: stockItemId,
    organizationId: ORG,
    warehouseId,
    productId,
    onHandQuantity: 8,
    reservedQuantity: 2,
    availableQuantity: 6,
    version: 4,
    createdAt,
    updatedAt: endedAt,
  };
  const movement = {
    ...reserveMovement,
    id: 'movement',
    reservationId: null,
    commandKeyHash: commandHash,
    type: receipt ? ('RECEIPT' as const) : ('ADJUSTMENT' as const),
    onHandDelta: receipt ? receive.quantity : adjust.quantityDelta,
    reservedDelta: 0,
    onHandAfter: 8,
    reservedAfter: 2,
    itemVersion: 4,
    sourceReference: receipt ? receive.sourceReference : null,
    createdAt: endedAt,
  };
  const responseBody = {
    stockItem: toStockItemView(item),
    movement: toStockMovementView(movement),
  };
  function stockProbe(key: (typeof keys)[number] = 'retained', roles = [OPERATOR]) {
    const p = keyProbe(key, roles, receipt ? receive : adjust, stockItemId);
    const find = jest.fn().mockResolvedValue({ id: warehouseId, organizationId: ORG });
    const unused = {} as never;
    const runner = new CommandRunner(p.prisma, unused, env);
    const runLocked = jest.spyOn(runner, 'runLocked');
    const stock = new StockRepository(p.prisma);
    const lock = jest.spyOn(stock, 'lock').mockResolvedValue(null);
    const controller = new StockController(
      new StockService(
        stock,
        { find } as unknown as WarehouseRepository,
        unused,
        p.access,
        unused,
        runner,
      ),
      p.store,
    );
    const retained = { ...p.stored, responseBody };
    if (key === 'retained') p.read.mockResolvedValue(retained);
    p.item.mockResolvedValue({
      ...item,
      version: 7,
      onHandQuantity: 14,
      reservedQuantity: 1,
      availableQuantity: 13,
      updatedAt: new Date('2026-03-02T00:00:00Z'),
    });
    p.movement.mockResolvedValue(movement);
    p.history.mockResolvedValue({ _max: { createdAt: endedAt } });
    const invoke = () =>
      runWithContext(p.context, () =>
        receipt ? controller.receive(receive, headers) : controller.adjust(adjust, headers),
      );
    return { ...p, retained, invoke, runLocked, lock, find, lookup: receipt ? find : p.item };
  }

  describe.each(['missing', 'foreign'] as const)('%s target', (target) => {
    it.each(keys)('returns 404 before accessing a %s key', async (key) => {
      const p = stockProbe(key);
      p.lookup.mockResolvedValue(
        target === 'missing'
          ? null
          : { id: receipt ? warehouseId : stockItemId, organizationId: OTHER },
      );
      await expect(p.invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      if (receipt) {
        expect(p.find).toHaveBeenCalledWith(ORG, warehouseId);
        expect(p.item).not.toHaveBeenCalled();
      } else {
        expect(p.item).toHaveBeenCalledWith({ where: { organizationId: ORG, id: stockItemId } });
      }
      p.expectNoKeyAccess();
      expect(p.runLocked).not.toHaveBeenCalled();
      expect(p.movement).not.toHaveBeenCalled();
    });
  });

  it('rejects a target lost after the fresh claim', async () => {
    const p = stockProbe('fresh');
    const release = jest.spyOn(p.store, 'release').mockResolvedValue(undefined);
    p.find.mockResolvedValueOnce({ id: warehouseId, organizationId: ORG }).mockResolvedValue(null);
    p.tx.$queryRaw.mockResolvedValue([{ held: 1 }]);
    await expect(p.invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(p.create).toHaveBeenCalledTimes(1);
    if (receipt) {
      expect(p.find).toHaveBeenCalledTimes(2);
      expect(p.runLocked).not.toHaveBeenCalled();
    } else {
      expect(p.lock).toHaveBeenCalledWith(p.tx, ORG, stockItemId);
    }
    expect(p.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('preserves conflicts after verifying ownership', async () => {
    const p = stockProbe('conflicting');
    await expect(p.invoke()).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(p.lookup.mock.invocationCallOrder[0]).toBeLessThan(
      p.create.mock.invocationCallOrder[0]!,
    );
    expect(p.read).toHaveBeenCalledTimes(1);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it('returns the original snapshot after later changes using only tenant and command evidence', async () => {
    const p = stockProbe();
    await expect(p.invoke()).resolves.toStrictEqual(responseBody);
    expect(p.item).toHaveBeenCalledWith({
      where: {
        organizationId: ORG,
        ...(receipt ? { warehouseId, productId } : { id: stockItemId }),
      },
    });
    expect(p.movement).toHaveBeenCalledWith({
      where: {
        organizationId: ORG,
        stockItemId,
        commandKeyHash: commandHash,
      },
    });
    expect(p.history).toHaveBeenCalledWith({
      where: { organizationId: ORG, stockItemId, itemVersion: { lte: item.version } },
      _max: { createdAt: true },
    });
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it('checks the latest version without scanning earlier movements', async () => {
    const p = stockProbe();
    p.item.mockResolvedValue(item);
    await expect(p.invoke()).resolves.toStrictEqual(responseBody);
    expect(p.history).not.toHaveBeenCalled();
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it('rejects a balance inconsistent with the same item version', async () => {
    const p = stockProbe();
    p.item.mockResolvedValue({ ...item, onHandQuantity: 9, availableQuantity: 7 });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it('preserves the historical timestamp clamp across a clock rollback', async () => {
    const p = stockProbe();
    p.movement.mockResolvedValue({ ...movement, createdAt });
    const original = {
      ...responseBody,
      movement: { ...responseBody.movement, createdAt: createdAt.toISOString() },
    };
    p.read.mockResolvedValue({ ...p.retained, responseBody: original });
    await expect(p.invoke()).resolves.toEqual(original);
  });

  it('denies a former operator before looking up the key or stock', async () => {
    const p = stockProbe('retained', []);
    await expect(p.invoke()).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_ROLE' });
    p.expectNoKeyAccess();
    expect(p.find).not.toHaveBeenCalled();
    expect(p.item).not.toHaveBeenCalled();
  });

  it.each([503, 200])('refuses status %i before replay verification', async (responseStatus) => {
    const p = stockProbe();
    p.read.mockResolvedValue({ ...p.retained, responseStatus });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.item).toHaveBeenCalledTimes(receipt ? 0 : 1);
    expect(p.movement).not.toHaveBeenCalled();
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it.each([
    ['another visible item', { stockItem: { ...responseBody.stockItem, id: 'item-2' } }],
    ['swapped movement', { movement: { ...responseBody.movement, id: 'other' } }],
    [
      'wrong balance',
      {
        stockItem: { ...responseBody.stockItem, onHandQuantity: 99, availableQuantity: 97 },
        movement: { ...responseBody.movement, onHandAfter: 99 },
      },
    ],
    ['private root field', { note: 'private' }],
    ['private stock field', { stockItem: { ...responseBody.stockItem, note: 'private' } }],
    [
      'private movement field',
      { movement: { ...responseBody.movement, commandKeyHash: commandHash } },
    ],
  ] as const)('rejects a stored %s', async (_label, change) => {
    const p = stockProbe();
    p.read.mockResolvedValue({ ...p.retained, responseBody: { ...responseBody, ...change } });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it.each([
    { organizationId: OTHER },
    { commandKeyHash: 'unrelated' },
    { createdBy: 'other-user' },
    { warehouseId: 'other' },
    { stockItemId: 'other' },
    { sourceReference: 'ADJ_other' },
    { onHandDelta: 5 },
    { reservedDelta: 1 },
    { reservationId: 'reservation' },
    { type: 'ISSUE' as const },
  ])('rejects mismatched evidence %j even if its projection was stored', async (change) => {
    const p = stockProbe();
    const swapped = { ...movement, ...change };
    p.movement.mockResolvedValue(swapped);
    p.read.mockResolvedValue({
      ...p.retained,
      responseBody: {
        ...responseBody,
        movement: toStockMovementView(swapped),
      },
    });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
    expect(p.runLocked).not.toHaveBeenCalled();
  });

  it('refuses missing command evidence', async () => {
    const p = stockProbe();
    p.movement.mockResolvedValue(null);
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });

  it('refuses a substituted item even if the stored snapshot agrees', async () => {
    const p = stockProbe();
    const swapped = { ...item, ...(receipt ? { productId: 'other' } : { organizationId: OTHER }) };
    p.read.mockImplementationOnce(async () => {
      p.item.mockResolvedValue(swapped);
      return {
        ...p.retained,
        responseBody: { ...responseBody, stockItem: toStockItemView(swapped) },
      };
    });
    await expect(p.invoke()).rejects.toMatchObject(invalidReplay);
  });
});
