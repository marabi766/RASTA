import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import { loadInventoryEnv } from '../config/env';
import { Prisma } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import { ReservationController } from '../reservation/reservation.controller';
import { ReservationRepository } from '../reservation/reservation.repository';
import { ReservationService } from '../reservation/reservation.service';
import { ReturnShipmentController } from '../return-shipment/return-shipment.controller';
import type {
  ReturnShipmentRepository,
  ReturnShipmentVisibility,
} from '../return-shipment/return-shipment.repository';
import { ReturnShipmentService } from '../return-shipment/return-shipment.service';
import type { WarehouseRepository } from '../warehouse/warehouse.repository';
import { ShipmentController } from '../shipment/shipment.controller';
import type { ShipmentRepository, Visibility } from '../shipment/shipment.repository';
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
          responseBody: { id },
        };
  const read = jest.fn().mockResolvedValue(stored);
  const tx = { $queryRaw: jest.fn(), idempotencyKey: { create } };
  const transaction = jest.fn((work: (client: typeof tx) => Promise<unknown>) => work(tx));
  const prisma = {
    transaction,
    client: {
      idempotencyKey: { findFirst: read },
      stockReservation: { findFirst: findReservation },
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
  return { context, access, prisma, store, create, read, stored, expectNoKeyAccess };
}

function probe(command: Command, target: Target, key: (typeof keys)[number], roles = [OPERATOR]) {
  const shipment = command === 'dispatch' || command === 'deliver';
  const id = shipment ? 'SHP_1' : 'RSV_1';
  const organizationId = target === 'owned' ? ORG : OTHER;
  const consignee = target === 'consignee' ? ORG : 'ORG-C';
  const findReservation = jest.fn(
    async ({ where }: { where: { organizationId: string; id: string } }) =>
      target !== 'missing' && where.organizationId === organizationId && where.id === id
        ? {
            id,
            organizationId,
            holderOrganizationId: ORG,
            createdAt: new Date(),
            updatedAt: new Date(),
            expiresAt: null,
            endedAt: null,
          }
        : null,
  );
  const { context, access, prisma, store, create, read, stored, expectNoKeyAccess } = keyProbe(
    key,
    roles,
    { id },
    id,
    findReservation,
  );
  const findVisible = jest.fn(async (reader: Visibility, requested: string) =>
    target !== 'missing' &&
    requested === id &&
    ((reader.asOrigin && reader.organizationId === organizationId) ||
      (reader.asConsignee && reader.organizationId === consignee))
      ? { id, organizationId, consigneeOrganizationId: consignee }
      : null,
  );
  // Only the read paths are reachable on denial, conflict or replay.
  const unused = {} as never;
  const shipments = new ShipmentController(
    new ShipmentService(
      { findVisible } as unknown as ShipmentRepository,
      unused,
      access,
      unused,
      unused,
    ),
    store,
  );
  const reservations = new ReservationController(
    new ReservationService(
      new ReservationRepository(prisma),
      unused,
      unused,
      access,
      unused,
      unused,
      env,
    ),
    store,
  );
  const headers = { 'idempotency-key': 'test-command-key' };
  const invoke = (): Promise<unknown> =>
    runWithContext(context, (): Promise<unknown> =>
      shipment ? shipments[command](id, {}, headers) : reservations[command](id, {}, headers),
    );
  return {
    id,
    invoke,
    stored,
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
    const { invoke, id, read, lookup } = probe(command, 'owned', 'retained');
    await expect(invoke()).resolves.toEqual({ id });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.invocationCallOrder[1]).toBeGreaterThan(read.mock.invocationCallOrder[0]!);
  });
});

const returnCommands = ['create', 'receive', 'inspect', 'resolve'] as const;
type ReturnCommand = (typeof returnCommands)[number];
type ReturnTarget = 'missing' | 'foreign' | 'sender' | 'owned';

function returnProbe(
  command: ReturnCommand,
  target: ReturnTarget,
  key: (typeof keys)[number],
  roles = [OPERATOR],
) {
  const id = 'return-shipment';
  const warehouseId = 'destination';
  const organizationId = target === 'owned' ? ORG : OTHER;
  const buyerOrganizationId = target === 'sender' ? ORG : 'ORG-C';
  const dispatch = {
    orderId: 'order',
    returnRequestId: 'request',
    destinationWarehouseId: warehouseId,
    buyerOrganizationId,
    lines: [{ orderLineId: 'line', productId: 'product', quantity: 1 }],
  };
  const moves = {
    receive: { lines: [{ orderLineId: 'line', receivedQuantity: 1 }] },
    inspect: { expectedVersion: 2 },
    resolve: { dispositions: [] },
  };
  const body = command === 'create' ? dispatch : { id, ...moves[command] };
  const { access, context, store, create, read, stored, expectNoKeyAccess } = keyProbe(
    key,
    roles,
    body,
    id,
  );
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
      ? { id, organizationId, buyerOrganizationId }
      : null,
  );
  const unused = {} as never;
  const controller = new ReturnShipmentController(
    new ReturnShipmentService(
      { findVisible } as unknown as ReturnShipmentRepository,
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
  const headers = { 'idempotency-key': 'test-return-key' };
  const calls = {
    create: () => controller.create(dispatch, headers),
    receive: () => controller.receive(id, moves.receive, headers),
    inspect: () => controller.inspect(id, moves.inspect, headers),
    resolve: () => controller.resolve(id, moves.resolve, headers),
  };
  return {
    invoke: () => runWithContext(context, calls[command]),
    lookup: command === 'create' ? find : findVisible,
    findVisible,
    id,
    create,
    read,
    stored,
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
    const { invoke, lookup, read, id, findVisible } = returnProbe(command, 'owned', 'retained');
    await expect(invoke()).resolves.toEqual({ id });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.invocationCallOrder[1]).toBeGreaterThan(read.mock.invocationCallOrder[0]!);
    expect(findVisible).toHaveBeenLastCalledWith(
      expect.objectContaining({ organizationId: ORG }),
      id,
    );
  });
  it('withholds a retained result when the target disappears', async () => {
    const { invoke, lookup, read, stored } = returnProbe(command, 'owned', 'retained');
    read.mockImplementationOnce(async () => {
      lookup.mockResolvedValueOnce(null);
      return stored;
    });
    await expect(invoke()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
  it('withholds a retained shipment now visible only as sender', async () => {
    const { invoke, findVisible, read, stored, id } = returnProbe(command, 'owned', 'retained');
    read.mockImplementationOnce(async () => {
      findVisible.mockResolvedValueOnce({ id, organizationId: OTHER, buyerOrganizationId: ORG });
      return stored;
    });
    await expect(invoke()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });
});
