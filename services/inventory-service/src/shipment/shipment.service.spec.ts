import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import { validateInventoryPayload } from '../events/events';
import type { EventPublisher } from '../events/publisher';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { CommandRunner } from '../shared/command-runner';
import type { ShipmentView } from './dto';
import type { ShipmentRepository, ShipmentRow } from './shipment.repository';
import { ShipmentService } from './shipment.service';

const ULID = '01JBQ8ZZZZZZZZZZZZZZZZZZZZ';
const ID = `SHP_${ULID}`;
const OWNER = 'ORG_1';
const OPERATOR = 'ORGANIZATION_ADMIN';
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
  const command = { keyHash: 'sample-move', fence: { hold: jest.fn(), complete } };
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
    INVENTORY_CONSIGNEE_READER_ROLES: [],
    INVENTORY_LOCK_TIMEOUT_MS: 1000,
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['parts', 'inventory'] }),
  };
  const service = new ShipmentService(
    { lock, advance, insertTrackingEvent, legsOf } as unknown as ShipmentRepository,
    {} as never,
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
  const invoke = (expectedVersion?: number): Promise<ShipmentView> =>
    runWithContext(context, () => service[method](ID, { expectedVersion }, command));
  function expectNoEffects(): void {
    expect(insertTrackingEvent).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(legsOf).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  }
  return {
    invoke,
    lock,
    advance,
    locked,
    advanced,
    expectNoEffects,
    insertTrackingEvent,
    enqueue,
    complete,
    tx,
  };
}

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
