import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import type {
  ReturnShipmentRepository,
  ReturnShipmentRow,
  ReturnTrackingEventRow,
} from './return-shipment.repository';
import { ReturnShipmentService } from './return-shipment.service';

const id = 'RSP_00000000000000000000000001';
const otherId = 'RSP_00000000000000000000000002';
const destination = 'ORG-supplier';
const sender = 'ORG-buyer';
const destinationRole = 'SUPPLIER';
const senderRole = 'PROCUREMENT_USER';
const bothRoles = [destinationRole, senderRole];
const at = new Date('2026-01-01T00:00:00Z');
const dispatch: ReturnTrackingEventRow = {
  id: 'dispatch',
  returnShipmentId: id,
  type: 'IN_TRANSIT',
  shipmentVersion: 1,
  occurredAt: at,
  recordedAt: at,
};
const receipt: ReturnTrackingEventRow = {
  ...dispatch,
  id: 'receipt',
  type: 'RECEIVED',
  shipmentVersion: 2,
};
const inspection: ReturnTrackingEventRow = {
  ...dispatch,
  id: 'inspection',
  type: 'INSPECTED',
  shipmentVersion: 3,
};
const resolution: ReturnTrackingEventRow = {
  ...dispatch,
  id: 'resolution',
  type: 'RESOLVED',
  shipmentVersion: 4,
};
const shipment: ReturnShipmentRow = {
  id,
  organizationId: destination,
  buyerOrganizationId: sender,
  destinationWarehouseId: 'warehouse',
  returnRequestId: 'request',
  orderId: 'order',
  carrierName: null,
  carrierReference: null,
  lineCount: 1,
  status: 'IN_TRANSIT',
  createdAt: at,
  createdBy: 'dispatcher',
  receivedAt: null,
  inspectedAt: null,
  inspectionNote: null,
  inspectionReportDocumentId: null,
  resolvedAt: null,
  updatedAt: at,
  version: 1,
};

function fixture(organizationId: string, roles: string[], row: ReturnShipmentRow | null) {
  const config: Partial<InventoryEnv> = {
    RASTA_PROVINCE_PROFILE: JSON.stringify({
      provinceId: 'test',
      modules: ['parts', 'inventory', 'return-shipments'],
    }),
    INVENTORY_OPERATOR_ROLES: [],
    INVENTORY_READER_ROLES: [destinationRole],
    INVENTORY_CONSIGNEE_READER_ROLES: [senderRole],
  };
  const env = config as InventoryEnv;
  const context = {
    organizationId,
    organizationIds: [organizationId, destination, sender],
    roles,
    authType: 'USER',
    userId: 'USR_1',
    platformUserId: true,
    requestId: 'req-test',
    correlationId: 'corr-test',
    startedAt: 0,
  } as RequestContext;
  const tx = {};
  const readEvents = jest.fn(() => [dispatch]);
  const line = {
    id: 'item',
    orderLineId: 'line',
    productId: 'part',
    expectedQuantity: 1,
    receivedQuantity: null,
  };
  const repo = {
    inSnapshot: (read: (client: typeof tx) => Promise<unknown>) => read(tx),
    findVisible: jest.fn().mockResolvedValue(row),
    findTracked: jest.fn().mockResolvedValue(
      row && {
        shipment: row,
        get events() {
          return readEvents();
        },
      },
    ),
    linesOf: jest.fn().mockResolvedValue(new Map([[id, [line]]])),
    dispositionsOf: jest.fn().mockResolvedValue(new Map()),
  };
  const service = new ReturnShipmentService(
    repo as unknown as ReturnShipmentRepository,
    {} as never,
    new InventoryAccess(env),
    {} as never,
    {} as never,
    env,
    {} as never,
  );
  return {
    repo,
    tx,
    readEvents,
    invoke: (method: 'get' | 'tracking') => runWithContext(context, () => service[method](id)),
  };
}

describe.each(['get', 'tracking'] as const)('return shipment %s', (method) => {
  it.each([
    { reason: 'missing shipment', org: destination, roles: bothRoles, row: null },
    {
      reason: 'substituted shipment ID for destination',
      org: destination,
      roles: [destinationRole],
      row: { ...shipment, id: otherId },
    },
    {
      reason: 'substituted shipment ID for sender',
      org: sender,
      roles: [senderRole],
      row: { ...shipment, id: otherId },
    },
    { reason: 'foreign active organization', org: 'ORG-other', roles: bothRoles, row: shipment },
    {
      reason: 'destination with sender grant',
      org: destination,
      roles: [senderRole],
      row: shipment,
    },
    {
      reason: 'sender with destination grant',
      org: sender,
      roles: [destinationRole],
      row: shipment,
    },
  ])('hides $reason before reading details', async ({ org, roles, row }) => {
    const readStatus = jest.fn(() => shipment.status);
    const guarded = row && Object.defineProperty({ ...row }, 'status', { get: readStatus });
    const { invoke, repo, readEvents } = fixture(org, roles, guarded);
    await expect(invoke(method)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: 'ReturnShipment not found',
      details: undefined,
      internalContext: { resourceType: 'ReturnShipment', id },
    });
    expect(repo.linesOf).not.toHaveBeenCalled();
    expect(repo.dispositionsOf).not.toHaveBeenCalled();
    expect(readStatus).not.toHaveBeenCalled();
    expect(readEvents).not.toHaveBeenCalled();
  });

  it.each([
    { org: destination, roles: [destinationRole] },
    { org: sender, roles: [senderRole] },
    { org: destination, roles: bothRoles },
    { org: sender, roles: bothRoles },
  ])('allows $org with $roles', async ({ org, roles }) => {
    const { invoke, repo, tx } = fixture(org, roles, shipment);
    const view = await invoke(method);
    const reader = {
      organizationId: org,
      asDestination: roles.includes(destinationRole),
      asSender: roles.includes(senderRole),
    };
    if (method === 'get') {
      expect(repo.findVisible).toHaveBeenCalledWith(reader, id, tx);
      expect(repo.linesOf).toHaveBeenCalledWith([shipment], tx);
      expect(repo.dispositionsOf).toHaveBeenCalledWith([shipment], tx);
      expect(view).toMatchObject({ id, lines: [{ productId: 'part' }], dispositions: [] });
    } else {
      expect(repo.findTracked).toHaveBeenCalledWith(reader, id);
      expect(view).toMatchObject({ returnShipmentId: id, events: [{ id: 'dispatch' }] });
    }
  });
});

describe('return shipment tracking history', () => {
  const history = [dispatch, receipt, inspection, resolution];
  const inspected: ReturnShipmentRow = { ...shipment, status: 'INSPECTED', version: 3 };

  it.each(history)(
    'projects the complete prefix through $type',
    async ({ type, shipmentVersion }) => {
      const row = { ...shipment, status: type, version: shipmentVersion };
      const { invoke, readEvents } = fixture(sender, [senderRole], row);
      const events = history.slice(0, shipmentVersion);
      readEvents.mockReturnValue(events);
      await expect(invoke('tracking')).resolves.toStrictEqual({
        returnShipmentId: id,
        status: type,
        destinationWarehouseId: row.destinationWarehouseId,
        buyerOrganizationId: sender,
        events: events.map((event) => ({
          id: event.id,
          type: event.type,
          occurredAt: at.toISOString(),
          recordedAt: at.toISOString(),
        })),
      });
      expect(readEvents).toHaveBeenCalledTimes(1);
    },
  );

  it.each<[string, ReturnShipmentRow, ReturnTrackingEventRow[]]>([
    ['empty history', shipment, []],
    ['missing receipt', inspected, [dispatch, inspection]],
    ['missing latest event', inspected, [dispatch, receipt]],
    ['extra event', inspected, history],
    ['duplicate event', inspected, [dispatch, dispatch, inspection]],
    ['reordered events', inspected, [receipt, dispatch, inspection]],
    ['duplicate ID', inspected, [dispatch, receipt, { ...inspection, id: dispatch.id }]],
    ['missing ID', inspected, [dispatch, { ...receipt, id: '' }, inspection]],
    ['foreign event', inspected, [dispatch, { ...receipt, returnShipmentId: otherId }, inspection]],
    ['duplicate version', inspected, [dispatch, { ...receipt, shipmentVersion: 1 }, inspection]],
    ['version gap', inspected, [dispatch, receipt, { ...inspection, shipmentVersion: 4 }]],
    [
      'wrong intermediate state',
      inspected,
      [dispatch, { ...receipt, type: 'RESOLVED' }, inspection],
    ],
    ['wrong shipment status', { ...inspected, status: 'RECEIVED' }, history.slice(0, 3)],
    ['wrong shipment version', { ...inspected, version: 2 }, history.slice(0, 3)],
  ])('rejects %s before projecting any event', async (_reason, row, events) => {
    const { invoke, readEvents } = fixture(destination, [destinationRole], row);
    const readTimestamp = jest.fn(() => at);
    readEvents.mockReturnValue(
      events.map((event) =>
        Object.defineProperty({ ...event }, 'occurredAt', { get: readTimestamp }),
      ),
    );
    await expect(invoke('tracking')).rejects.toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Return shipment tracking history could not be verified',
      clientSafe: false,
      details: undefined,
      internalContext: undefined,
    });
    expect(readTimestamp).not.toHaveBeenCalled();
  });
});
