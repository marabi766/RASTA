import { runWithContext } from '@rasta/nest-common';
import { DISPATCH_FENCE_CALLER, ReturnDispatchFenceService } from './dispatch-fence';

const id = '01JBQ0000000000000000000AB';
const request = 'RET_' + id;
const supplier = 'ORG-SUP';
const row = {
  id: 'RSP_' + id,
  organizationId: supplier,
  returnRequestId: request,
  orderId: 'ORD_' + id,
  buyerOrganizationId: 'ORG-BUY',
  destinationWarehouseId: 'WHS_' + id,
  lineCount: 1,
  receivedAt: new Date(1000),
  resolvedAt: new Date(2000),
};
const line = { orderLineId: 'OLN_1', productId: 'PRD_1', expectedQuantity: 2, receivedQuantity: 1 };
const disposition = { orderLineId: 'OLN_1', disposition: 'SCRAP', quantity: 1 };
function fixture() {
  const tracking = [
    {
      type: 'RECEIVED',
      shipmentVersion: 2,
      occurredAt: row.receivedAt,
      id: 'RTK_' + id,
      recordedBy: 'USR-W',
    },
    {
      type: 'RESOLVED',
      shipmentVersion: 4,
      occurredAt: row.resolvedAt,
      id: 'RTK_' + id.slice(0, -1) + 'C',
      recordedBy: 'USR-R',
    },
  ];
  const findMany = jest.fn().mockResolvedValue(tracking);
  const tx = { returnTrackingEvent: { findMany } };
  const repository = {
    inSnapshot: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    findByRequest: jest.fn((_tx: unknown, org: string) => (org === supplier ? row : null)),
    linesOf: jest.fn(() => new Map([[row.id, [line]]])),
    dispositionsOf: jest.fn(() => new Map([[row.id, [disposition]]])),
  };
  const service = new ReturnDispatchFenceService(
    {} as never,
    repository as never,
    {} as never,
    {} as never,
  );
  const read = (organizationId?: string, callerService = DISPATCH_FENCE_CALLER) =>
    runWithContext(
      {
        requestId: 'req',
        correlationId: 'corr',
        startedAt: 0,
        authType: 'SERVICE',
        callerService,
        roles: [],
        organizationIds: [],
        ...(organizationId ? { organizationId } : {}),
      },
      () => service.mirrorFacts(request),
    );
  return { read, repository, tx, findMany };
}
describe('inventory mirror facts', () => {
  it('rejects unsigned scope or another service before querying', async () => {
    const f = fixture();
    await expect(f.read()).rejects.toMatchObject({ code: 'SERVICE_TENANT_CONTEXT_INVALID' });
    await expect(f.read(supplier, 'other')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.repository.findByRequest).not.toHaveBeenCalled();
  });
  it('reveals no shipment across supplier boundaries', async () => {
    const f = fixture();
    await expect(f.read('ORG-OTHER')).resolves.toEqual({ receipt: null, resolution: null });
    expect(f.repository.findByRequest).toHaveBeenCalledWith(f.tx, 'ORG-OTHER', request);
    expect(f.findMany).not.toHaveBeenCalled();
  });
  it('projects both event contracts in one scoped snapshot', async () => {
    const f = fixture();
    await expect(f.read(supplier)).resolves.toMatchObject({
      receipt: {
        lines: [line],
        receivedBy: 'USR-W',
        returnShipmentVersion: 2,
        receivedAt: row.receivedAt.toISOString(),
      },
      resolution: {
        dispositions: [disposition],
        resolvedBy: 'USR-R',
        returnShipmentVersion: 4,
        resolvedAt: row.resolvedAt.toISOString(),
      },
    });
    expect(f.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: supplier, returnShipmentId: row.id }),
      }),
    );
    expect(f.repository.linesOf).toHaveBeenCalledWith([row], f.tx);
    expect(f.repository.dispositionsOf).toHaveBeenCalledWith([row], f.tx);
  });
  it('fails closed without durable tracking evidence', async () => {
    const f = fixture();
    f.findMany.mockResolvedValue([]);
    await expect(f.read(supplier)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
