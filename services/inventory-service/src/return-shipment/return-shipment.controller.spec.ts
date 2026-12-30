import { RastaError } from '@rasta/nest-common';
import type { IdempotencyStore } from '../shared/idempotency';
import type { ReturnDispatchFenceService } from './dispatch-fence';
import { listReturnShipmentsQuerySchema } from './dto';
import { InternalReturnRequestController } from './internal-return-request.controller';
import { ReturnShipmentController } from './return-shipment.controller';
import type { ReturnShipmentService } from './return-shipment.service';

const profile = (...modules: string[]): string => JSON.stringify({ provinceId: 'ir+01', modules });
const selected = (provinceId: string): string =>
  JSON.stringify({ provinceId, modules: ['parts', 'inventory', 'return-shipments'] });
const headers = { 'idempotency-key': 'key-abcdefgh' };
const query = listReturnShipmentsQuerySchema.parse({});
const shipment = { id: 'shipment' };
const dispatch = {
  returnRequestId: 'request',
  orderId: 'order',
  buyerOrganizationId: 'buyer',
  destinationWarehouseId: 'warehouse',
  lines: [{ orderLineId: 'line', productId: 'product', quantity: 1 }],
};
const withdrawal = { reservationId: 'reservation' };

function fixture(raw: string | undefined) {
  const env = { RASTA_PROVINCE_PROFILE: raw };
  const shipments = {
    list: jest.fn().mockResolvedValue({ items: [shipment] }),
    get: jest.fn(),
    tracking: jest.fn(),
    dispatch: jest.fn().mockResolvedValue(shipment),
    assertDestination: jest.fn(),
    assertCanMove: jest.fn(),
    assertReplay: jest.fn(),
  };
  const fence = {
    receiptEvidence: jest.fn(),
    mirrorFacts: jest.fn(),
    shipmentOf: jest.fn(),
    withdraw: jest.fn(),
  };
  const execute = jest.fn();
  const controller = new ReturnShipmentController(
    shipments as unknown as ReturnShipmentService,
    { execute } as unknown as IdempotencyStore,
    env,
  );
  const internal = new InternalReturnRequestController(
    fence as unknown as ReturnDispatchFenceService,
    env,
  );
  return { controller, internal, shipments, fence, execute };
}

describe('return shipment deployment selection', () => {
  it.each([
    undefined,
    '{',
    selected(''),
    selected(' یزد'),
    selected('ir+01\n'),
    selected('ir\u00a001'),
    selected('ir\u000001'),
    selected('ir\u008001'),
    selected('ir\u202e01'),
    profile('parts'),
    profile('parts', 'inventory'),
    profile('inventory', 'return-shipments'),
    profile('parts', 'return-shipments'),
    profile('parts', 'inventory', 'return-shipments', 'rfq'),
    profile('parts', 'inventory', 'return-shipments', 'parts'),
    profile('parts', 'inventory', 'return-shipments', 'unknown'),
  ])('refuses reads, commands, replays and internal calls before any work for %p', async (raw) => {
    const { controller, internal, shipments, fence, execute } = fixture(raw);
    const { id } = shipment;
    for (const call of [
      () => controller.list(query),
      () => controller.get(id),
      () => controller.tracking(id),
      () => controller.create(dispatch, headers),
      () => controller.receive(id, { expectedVersion: 1, lines: [] }, headers),
      () => controller.inspect(id, { expectedVersion: 2 }, headers),
      () => controller.resolve(id, { expectedVersion: 3, dispositions: [] }, headers),
      () => internal.receiptEvidence(dispatch.returnRequestId),
      () => internal.mirrorFacts(dispatch.returnRequestId),
      () => internal.shipmentOf(dispatch.returnRequestId),
      () => internal.withdraw(dispatch.returnRequestId, withdrawal),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    for (const operation of [...Object.values(shipments), ...Object.values(fence), execute]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  async function checkReplay(provinceId: string): Promise<void> {
    const { controller, internal, shipments, fence, execute } = fixture(selected(provinceId));
    execute
      .mockImplementationOnce(
        async (_path, _request, _body, _status, work: () => Promise<unknown>) => ({
          result: await work(),
        }),
      )
      .mockImplementation(
        async (
          _path,
          _request,
          _body,
          _status,
          _work,
          check: (stored: typeof shipment) => Promise<void>,
        ) => {
          await check(shipment);
          return { result: shipment };
        },
      );
    await expect(controller.list(query)).resolves.toEqual({ items: [shipment] });
    await expect(controller.create(dispatch, headers)).resolves.toEqual(shipment);
    await expect(controller.create(dispatch, headers)).resolves.toEqual(shipment);
    shipments.assertReplay.mockRejectedValueOnce(
      RastaError.notFound('ReturnShipment', shipment.id),
    );
    await expect(controller.create(dispatch, headers)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(shipments.assertReplay).toHaveBeenCalledWith(
      { status: 'IN_TRANSIT', dto: dispatch },
      expect.any(String),
      shipment,
    );
    expect(shipments.dispatch).toHaveBeenCalledTimes(1);
    await internal.receiptEvidence(dispatch.returnRequestId);
    expect(fence.receiptEvidence).toHaveBeenCalledWith(dispatch.returnRequestId);
    await internal.receiptEvidence(dispatch.returnRequestId, { includeDispatch: 'true' });
    expect(fence.receiptEvidence).toHaveBeenLastCalledWith(dispatch.returnRequestId, true);
    await internal.mirrorFacts(dispatch.returnRequestId);
    expect(fence.mirrorFacts).toHaveBeenCalledWith(dispatch.returnRequestId);
    await internal.shipmentOf(dispatch.returnRequestId);
    await internal.withdraw(dispatch.returnRequestId, withdrawal);
    expect(fence.shipmentOf).toHaveBeenCalledWith(dispatch.returnRequestId);
    expect(fence.withdraw).toHaveBeenCalledWith(dispatch.returnRequestId, withdrawal);
  }

  it.each([
    'test',
    'یزد',
    'ir.yazd',
    'ir.یزد',
    'region:01',
    'ir+01',
    'ir..yazd',
    '.یزد',
    'ir.yazd.',
    'ir/یزد',
  ])(
    'passes selected operations through for %s and rechecks movement authority before replay',
    checkReplay,
  );
});
