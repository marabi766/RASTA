import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import { validateInventoryPayload } from '../events/events';
import type { EventPublisher } from '../events/publisher';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { CommandRunner } from '../shared/command-runner';
import type { WarehouseRepository } from '../warehouse/warehouse.repository';
import {
  listShipmentsQuerySchema,
  type CreateShipmentDto,
  type ShipmentView,
  type TrackingView,
} from './dto';
import type { ShipmentRepository, ShipmentRow, TrackingEventRow } from './shipment.repository';
import { ShipmentService } from './shipment.service';

const ULID = '01JBQ8ZZZZZZZZZZZZZZZZZZZZ';
const ID = `SHP_${ULID}`;
const OWNER = 'ORG_1';
const OPERATOR = 'ORGANIZATION_ADMIN';
const CONSIGNEE_READER = 'PROCUREMENT_USER';
const USER = 'USR_1';
const AT = new Date('2026-10-15T10:00:00Z');
const CREATED: ShipmentRow = {
  id: ID,
  organizationId: OWNER,
  originWarehouseId: `WHS_${ULID}`,
  consigneeOrganizationId: `ORG_${ULID}`,
  orderReference: `ORD_${ULID}`,
  status: 'CREATED',
  version: 1,
  createdBy: USER,
  commandKeyHash: 'sample-create',
  legCount: 1,
  createdAt: new Date('2026-10-14T10:00:00Z'),
  updatedAt: new Date('2026-10-14T10:00:00Z'),
  dispatchedAt: null,
  deliveredAt: null,
};
const transitions = [
  { method: 'dispatch', to: 'DISPATCHED', version: 2, event: 'SHIPMENT_DISPATCHED' },
  { method: 'deliver', to: 'DELIVERED', version: 3, event: 'SHIPMENT_DELIVERED' },
] as const;

function setup({ method, to, version }: (typeof transitions)[number]) {
  const locked: ShipmentRow =
    method === 'dispatch'
      ? { ...CREATED }
      : {
          ...CREATED,
          status: 'DISPATCHED',
          version: 2,
          dispatchedAt: CREATED.createdAt,
        };
  const advanced: ShipmentRow = {
    ...locked,
    status: to,
    version,
    updatedAt: AT,
    dispatchedAt: locked.dispatchedAt ?? AT,
    deliveredAt: method === 'deliver' ? AT : null,
  };
  const lock = jest.fn().mockResolvedValue(locked);
  const advance = jest.fn().mockResolvedValue(advanced);
  const p = setupService({ lock, advance }, 'sample-move');
  const invoke = (expectedVersion?: number): Promise<ShipmentView> =>
    runWithContext(p.context, () => p.service[method](ID, { expectedVersion }, p.command));
  return { ...p, invoke, lock, advance, locked, advanced };
}

function setupService(repository: Partial<ShipmentRepository>, keyHash: string) {
  const insertTrackingEvent = jest.fn(async (_tx: ExtendedPrismaClient, input: { id: string }) => ({
    id: input.id,
  }));
  const legsOf = jest
    .fn()
    .mockResolvedValue(
      new Map([[ID, [{ sequence: 1, carrierName: 'Sample', carrierReference: null }]]]),
    );
  const enqueue = jest.fn(
    async (_tx: ExtendedPrismaClient, input: Parameters<EventPublisher['enqueue']>[1]) => {
      validateInventoryPayload(input.eventName, input.payload);
    },
  );
  const complete = jest.fn(async (_tx: ExtendedPrismaClient, view: ShipmentView) => view);
  const command = { keyHash, fence: { hold: jest.fn(), complete } };
  const tx = {
    $queryRaw: jest.fn(),
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ now: AT }]),
  } as unknown as ExtendedPrismaClient;
  const prisma = {
    transaction: (work: (client: ExtendedPrismaClient) => Promise<ShipmentView>) => work(tx),
  } as unknown as PrismaService;
  const env: Partial<InventoryEnv> = {
    INVENTORY_OPERATOR_ROLES: [OPERATOR],
    INVENTORY_READER_ROLES: [],
    INVENTORY_CONSIGNEE_READER_ROLES: [CONSIGNEE_READER],
    INVENTORY_LOCK_TIMEOUT_MS: 1000,
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['parts', 'inventory'] }),
  };
  const find = jest
    .fn()
    .mockResolvedValue({ organizationId: OWNER, id: CREATED.originWarehouseId });
  const service = new ShipmentService(
    { ...repository, insertTrackingEvent, legsOf } as unknown as ShipmentRepository,
    { find } as unknown as WarehouseRepository,
    new InventoryAccess(env as InventoryEnv),
    { enqueue } as unknown as EventPublisher,
    new CommandRunner(prisma, {} as never, env as InventoryEnv),
    prisma,
  );
  const context = {
    requestId: 'req-sample',
    correlationId: 'corr-sample',
    authType: 'USER',
    roles: [OPERATOR],
    startedAt: 0,
    organizationId: OWNER,
    organizationIds: [OWNER, 'ORG_2'],
    userId: USER,
    platformUserId: true,
  } as RequestContext;
  function expectNoEffects(): void {
    expect(insertTrackingEvent).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(legsOf).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  }
  return {
    service,
    context,
    command,
    expectNoEffects,
    insertTrackingEvent,
    enqueue,
    complete,
    tx,
  };
}

describe('ShipmentService.list by order reference', () => {
  const orderReference = `ORD_${ULID}`;
  const consignee = CREATED.consigneeOrganizationId;

  it.each([
    { side: 'origin', organizationId: OWNER, role: OPERATOR },
    { side: 'consignee', organizationId: consignee, role: CONSIGNEE_READER },
  ])(
    'passes the exact reference and the authorized $side to the repository',
    async ({ side, organizationId, role }) => {
      const dispatched = {
        ...CREATED,
        status: 'DISPATCHED',
        version: 2,
        dispatchedAt: AT,
        updatedAt: AT,
      };
      const listVisible = jest.fn().mockResolvedValue([dispatched]);
      const p = setupService({ listVisible }, 'sample-list');
      const query = listShipmentsQuerySchema.parse({
        side,
        orderReference,
        status: 'DISPATCHED',
        cursor: 'next',
        limit: '20',
      });
      const result = await runWithContext(
        { ...p.context, organizationId, organizationIds: [OWNER, consignee], roles: [role] },
        () => p.service.list(query),
      );
      expect(listVisible).toHaveBeenCalledWith(
        { organizationId, asOrigin: side === 'origin', asConsignee: side === 'consignee' },
        { side, orderReference, status: 'DISPATCHED', cursor: 'next', limit: 20 },
      );
      expect(result.items).toEqual([
        expect.objectContaining({ id: ID, orderReference, status: 'DISPATCHED' }),
      ]);
    },
  );

  it('accepts the same opaque purchase order references as creation', () => {
    const reference = `PO_${ULID}`;
    expect(listShipmentsQuerySchema.parse({ orderReference: reference }).orderReference).toBe(
      reference,
    );
  });

  it.each([
    '',
    ID,
    orderReference.slice(1),
    orderReference + '%',
    [orderReference, orderReference],
  ])('rejects malformed or repeated references (%p)', (reference) => {
    expect(listShipmentsQuerySchema.safeParse({ orderReference: reference }).success).toBe(false);
  });

  it('does not turn a failed lookup into an empty page', async () => {
    const failure = new Error('inventory unavailable');
    const p = setupService({ listVisible: jest.fn().mockRejectedValue(failure) }, 'sample-list');
    const query = listShipmentsQuerySchema.parse({ orderReference });
    await expect(runWithContext(p.context, () => p.service.list(query))).rejects.toBe(failure);
    p.expectNoEffects();
  });
});

describe('ShipmentService.tracking', () => {
  const dispatched: ShipmentRow = {
    ...CREATED,
    status: 'DISPATCHED',
    version: 2,
    dispatchedAt: AT,
    updatedAt: AT,
  };
  const delivered: ShipmentRow = {
    ...dispatched,
    status: 'DELIVERED',
    version: 3,
    deliveredAt: AT,
  };
  const first: TrackingEventRow = {
    id: 'sample-created',
    shipmentId: ID,
    type: 'CREATED',
    shipmentVersion: 1,
    occurredAt: CREATED.createdAt,
    recordedAt: CREATED.createdAt,
  };
  const second: TrackingEventRow = {
    ...first,
    id: 'sample-dispatched',
    type: 'DISPATCHED',
    shipmentVersion: 2,
    occurredAt: AT,
    recordedAt: AT,
  };
  const third: TrackingEventRow = {
    ...second,
    id: 'sample-delivered',
    type: 'DELIVERED',
    shipmentVersion: 3,
  };
  const history = [first, second, third];
  const consignee = CREATED.consigneeOrganizationId;

  function tracking(shipment: ShipmentRow | null, events: TrackingEventRow[]) {
    const findTracked = jest.fn().mockResolvedValue(shipment && { shipment, events });
    const p = setupService({ findTracked }, 'sample-read');
    const read = (organizationId = OWNER, role = OPERATOR): Promise<TrackingView> =>
      runWithContext(
        { ...p.context, organizationId, organizationIds: [OWNER, consignee], roles: [role] },
        () => p.service.tracking(ID),
      );
    return { read, findTracked, expectNoEffects: p.expectNoEffects };
  }

  it.each([CREATED, dispatched, delivered])(
    'returns the complete $status history to the origin and consignee',
    async (shipment) => {
      const events = history.slice(0, shipment.version);
      const p = tracking(shipment, events);
      const expected = {
        shipmentId: ID,
        status: shipment.status,
        originWarehouseId: CREATED.originWarehouseId,
        consigneeOrganizationId: consignee,
        events: events.map(({ id, type, occurredAt, recordedAt }) => ({
          id,
          type,
          occurredAt: occurredAt.toISOString(),
          recordedAt: recordedAt.toISOString(),
        })),
      };
      await expect(p.read()).resolves.toStrictEqual(expected);
      await expect(p.read(consignee, CONSIGNEE_READER)).resolves.toStrictEqual(expected);
      expect(p.findTracked.mock.calls).toEqual([
        [{ organizationId: OWNER, asOrigin: true, asConsignee: false }, ID],
        [{ organizationId: consignee, asOrigin: false, asConsignee: true }, ID],
      ]);
      p.expectNoEffects();
    },
  );

  it.each([
    ['empty', []],
    ['missing creation', [second, third]],
    ['missing dispatch', [first, third]],
    ['missing delivery', [first, second]],
    ['extra event', [...history, third]],
    ['duplicate event', [first, first, third]],
    ['duplicate ID', [first, second, { ...third, id: first.id }]],
    ['missing event ID', [first, { ...second, id: '' }, third]],
    ['foreign event', [first, { ...second, shipmentId: 'sample-other' }, third]],
    ['reordered events', [second, first, third]],
    ['wrong type', [first, { ...second, type: 'CREATED' }, third]],
    ['wrong version', [first, second, { ...third, shipmentVersion: 2 }]],
  ] as const)('rejects %s without returning partial tracking', async (_label, events) => {
    const p = tracking(delivered, [...events]);
    await expect(p.read(consignee, CONSIGNEE_READER)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Shipment tracking history could not be verified',
    });
    p.expectNoEffects();
  });

  it.each([
    { ...delivered, status: dispatched.status },
    { ...delivered, version: 2 },
  ])('rejects inconsistent shipment $status at version $version', async (row) => {
    await expect(tracking(row, history).read()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('hides an absent shipment or a different shipment with its own coherent history', async () => {
    const other = { ...delivered, id: 'sample-other' };
    const events = history.map((event) => ({ ...event, shipmentId: other.id }));
    await expect(tracking(null, []).read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(tracking(other, events).read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('keeps each role on its own side even for a user in both organizations', async () => {
    const p = tracking(delivered, history);
    await expect(p.read(consignee, OPERATOR)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(p.read(OWNER, CONSIGNEE_READER)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(p.read(OWNER, 'SUPPLIER')).rejects.toMatchObject({
      code: 'INSUFFICIENT_ROLE',
    });
    expect(p.findTracked).toHaveBeenCalledTimes(2);
  });

  it('hides another organization’s shipment before checking its missing history', async () => {
    const p = tracking({ ...delivered, organizationId: 'ORG_3' }, []);
    await expect(p.read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('ShipmentService.create', () => {
  const dto: CreateShipmentDto = {
    originWarehouseId: CREATED.originWarehouseId,
    consigneeOrganizationId: CREATED.consigneeOrganizationId,
    orderReference: `ORD_${ULID}`,
    legs: [{ carrierName: 'Sample' }, { carrierName: 'Second' }],
  };

  function setupCreate(patch: Partial<ShipmentRow> = {}) {
    const insert = jest.fn(
      async (_tx: ExtendedPrismaClient, input: Parameters<ShipmentRepository['insert']>[1]) => ({
        ...CREATED,
        id: input.id,
        organizationId: input.organizationId,
        originWarehouseId: input.originWarehouseId,
        consigneeOrganizationId: input.consigneeOrganizationId,
        orderReference: input.orderReference,
        legCount: input.legCount,
        commandKeyHash: input.commandKeyHash,
        createdBy: input.actor,
        createdAt: AT,
        updatedAt: AT,
        ...patch,
      }),
    );
    const insertLeg = jest.fn(
      async (_tx: ExtendedPrismaClient, input: Parameters<ShipmentRepository['insertLeg']>[1]) =>
        input,
    );
    const p = setupService({ insert, insertLeg }, CREATED.commandKeyHash);
    const invoke = (request = dto): Promise<ShipmentView> =>
      runWithContext(p.context, () => p.service.create(request, p.command));
    return { ...p, insert, insertLeg, invoke };
  }

  it('rejects a missing insert result before writing any leg', async () => {
    const insert = jest.fn().mockResolvedValue(undefined);
    const insertLeg = jest.fn();
    const p = setupService({ insert, insertLeg }, CREATED.commandKeyHash);
    await expect(
      runWithContext(p.context, () => p.service.create(dto, p.command)),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insertLeg).not.toHaveBeenCalled();
    p.expectNoEffects();
  });

  it.each<Partial<ShipmentRow>>([
    { id: 'SHP_other' },
    { organizationId: 'ORG_2' },
    { originWarehouseId: 'WHS_other' },
    { consigneeOrganizationId: 'ORG-OTHER' },
    { orderReference: null },
    { legCount: 1 },
    { commandKeyHash: 'sample-other' },
    { createdBy: 'USR_2' },
    { status: 'DISPATCHED' },
    { version: 2 },
  ])('rejects a mismatched insert %j before writing any leg', async (patch) => {
    const p = setupCreate(patch);
    await expect(p.invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(p.insert).toHaveBeenCalledTimes(1);
    expect(p.insertLeg).not.toHaveBeenCalled();
    p.expectNoEffects();
  });

  it.each([dto.orderReference, undefined])(
    'tracks and enqueues once for order %s',
    async (orderReference) => {
      const p = setupCreate();
      const view = await p.invoke({ ...dto, orderReference });
      expect(p.insert).toHaveBeenCalledTimes(1);
      const id = p.insert.mock.calls[0]?.[1].id;
      expect(id).toMatch(/^SHP_/);
      expect(view).toMatchObject({ id, organizationId: OWNER, status: 'CREATED', version: 1 });
      expect(p.insertLeg).toHaveBeenCalledTimes(dto.legs.length);
      for (const [index, leg] of dto.legs.entries()) {
        expect(p.insertLeg).toHaveBeenNthCalledWith(
          index + 1,
          p.tx,
          expect.objectContaining({
            ...leg,
            shipmentId: id,
            organizationId: OWNER,
            sequence: index + 1,
          }),
        );
      }
      expect(p.insertTrackingEvent).toHaveBeenCalledTimes(1);
      const tracking = p.insertTrackingEvent.mock.calls[0]?.[1];
      expect(tracking).toMatchObject({
        shipmentId: id,
        organizationId: OWNER,
        type: 'CREATED',
        shipmentVersion: 1,
        commandKeyHash: CREATED.commandKeyHash,
        actor: USER,
      });
      expect(p.enqueue).toHaveBeenCalledTimes(1);
      expect(p.enqueue).toHaveBeenCalledWith(p.tx, {
        eventName: 'SHIPMENT_CREATED',
        aggregateId: id,
        organizationId: OWNER,
        occurredAt: AT,
        payload: {
          shipmentId: id,
          organizationId: OWNER,
          originWarehouseId: dto.originWarehouseId,
          consigneeOrganizationId: dto.consigneeOrganizationId,
          orderReference: orderReference ?? null,
          shipmentVersion: 1,
          legCount: dto.legs.length,
          trackingEventId: tracking?.id,
          createdBy: USER,
          createdAt: AT.toISOString(),
        },
      });
      expect(p.complete).toHaveBeenCalledWith(p.tx, view);
    },
  );
});

describe.each(transitions)('ShipmentService.$method', (transition) => {
  const { to, version, event } = transition;

  it.each([{ id: 'SHP_other' }, { organizationId: 'ORG_2' }])(
    'conceals a mismatched lock %j before advance',
    async (patch) => {
      const p = setup(transition);
      p.lock.mockResolvedValue({ ...p.locked, ...patch });
      await expect(p.invoke()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(p.advance).not.toHaveBeenCalled();
      p.expectNoEffects();
    },
  );

  it.each([
    { id: 'SHP_other' },
    { organizationId: 'ORG_2' },
    { consigneeOrganizationId: 'ORG_3' },
    { originWarehouseId: 'WHS_other' },
    { orderReference: null },
    { status: 'CREATED' },
    { version: version - 1 },
    { version: version + 1 },
  ])('rejects a mismatched advance %j before tracking', async (patch) => {
    const p = setup(transition);
    p.advance.mockResolvedValue({ ...p.advanced, ...patch });
    await expect(p.invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(p.advance).toHaveBeenCalledTimes(1);
    p.expectNoEffects();
  });

  it('rejects a lock outside the lifecycle even without an expected version', async () => {
    const p = setup(transition);
    p.lock.mockResolvedValue({ ...p.locked, version });
    await expect(p.invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(p.advance).not.toHaveBeenCalled();
    p.expectNoEffects();
  });

  it('refuses a stale version before advance', async () => {
    const p = setup(transition);
    await expect(p.invoke(version)).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    expect(p.advance).not.toHaveBeenCalled();
    p.expectNoEffects();
  });

  it('preserves the optimistic conflict on a lost update', async () => {
    const p = setup(transition);
    p.advance.mockResolvedValue(null);
    await expect(p.invoke()).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    p.expectNoEffects();
  });

  it('tracks and enqueues the same verified move once', async () => {
    const p = setup(transition);
    const view = await p.invoke(version - 1);
    expect(view).toMatchObject({ id: ID, organizationId: OWNER, status: to, version });
    expect(p.lock).toHaveBeenCalledWith(p.tx, OWNER, ID);
    expect(p.advance).toHaveBeenCalledTimes(1);
    expect(p.advance).toHaveBeenCalledWith(
      p.tx,
      expect.objectContaining({
        id: ID,
        organizationId: OWNER,
        status: p.locked.status,
        version: version - 1,
      }),
      to,
      USER,
      AT,
    );
    expect(p.insertTrackingEvent).toHaveBeenCalledTimes(1);
    const tracking = p.insertTrackingEvent.mock.calls[0]?.[1];
    expect(tracking).toMatchObject({
      organizationId: OWNER,
      shipmentId: ID,
      type: to,
      shipmentVersion: version,
      actor: USER,
      commandKeyHash: 'sample-move',
      correlationId: 'corr-sample',
      at: AT,
    });
    expect(p.enqueue).toHaveBeenCalledTimes(1);
    expect(p.enqueue).toHaveBeenCalledWith(p.tx, {
      eventName: event,
      aggregateId: ID,
      organizationId: OWNER,
      occurredAt: AT,
      payload: expect.objectContaining({
        shipmentId: ID,
        organizationId: OWNER,
        shipmentVersion: version,
        consigneeOrganizationId: CREATED.consigneeOrganizationId,
        trackingEventId: tracking?.id,
      }),
    });
    expect(p.complete).toHaveBeenCalledWith(p.tx, view);
  });
});
