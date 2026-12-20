import { runWithContext } from '@rasta/nest-common';
import { ulid } from 'ulid';
import type { MarketplaceEnv } from '../config/env';
import { validateMarketplacePayload } from '../events/events';
import { ID_PREFIX, newId, type EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import type { ReturnRepository, ReturnRequestRow } from './return.repository';
import { ReturnService } from './return.service';

const order = {
  id: newId(ID_PREFIX.order),
  organizationId: `ORG_${ulid()}`,
  supplierOrganizationId: `ORG_${ulid()}`,
  status: 'COMPLETED',
  completedAt: new Date(),
};
const sold = [1, 2].map(() => ({
  id: newId(ID_PREFIX.orderLine),
  productId: newId(ID_PREFIX.product),
  quantity: 3,
}));
const dto = {
  reason: 'قطعه با مشخصات سفارش مطابقت ندارد',
  lines: sold.map(({ id }, index) => ({ orderLineId: id, quantity: index + 1 })),
};
const key = 'return-filing-key';

function asBuyer<T>(work: () => T): T {
  return runWithContext(
    {
      requestId: 'request',
      correlationId: 'correlation',
      startedAt: 0,
      authType: 'USER',
      organizationId: order.organizationId,
      organizationIds: [order.organizationId],
      userId: 'actor',
      roles: ['ORGANIZATION_ADMIN'],
    },
    work,
  );
}

type Line = ReturnRequestRow['lines'][number];
type Reread = (row: ReturnRequestRow) => ReturnRequestRow | null;

function fixture(reread: Reread = (row) => row) {
  let saved: ReturnRequestRow;
  const repo = {
    lockOrder: jest.fn().mockResolvedValue(order),
    findOrderParties: jest.fn().mockResolvedValue(order),
    orderLines: jest.fn().mockResolvedValue(sold),
    insertRequest: (_tx: unknown, data: Omit<ReturnRequestRow, 'lines'>) => {
      saved = { ...data, lines: [] };
    },
    insertLine: (_tx: unknown, data: Line) => {
      saved.lines.unshift({ ...data });
    },
    insertHistory: jest.fn(),
    findWithLines: jest.fn(async () => reread(saved)),
    findRecordedReturn: jest.fn(async () => ({
      ...saved,
      status: 'AUTHORIZED',
      version: 2,
      authorizedBy: 'seller',
      authorizedAt: new Date(),
    })),
  };
  const tx = { returnLine: { findMany: jest.fn().mockResolvedValue([]) } };
  const commit = jest.fn();
  const transaction = async (work: (client: object) => Promise<unknown>) => {
    const result = await work(tx);
    commit();
    return result;
  };
  const enqueue = jest.fn();
  const record = jest.fn();
  const service = new ReturnService(
    { transaction } as unknown as PrismaService,
    repo as unknown as ReturnRepository,
    { enqueue } as unknown as EventPublisher,
    { MARKETPLACE_RETURN_WINDOW_DAYS: 30 } as MarketplaceEnv,
    { shipmentOf: jest.fn(), withdraw: jest.fn() },
  );
  const file = () => asBuyer(() => service.request(order.id, dto, key, record));
  return { file, service, repo, tx, commit, enqueue, record };
}

function changeLine(change: Partial<Line>): Reread {
  return (row) => ({
    ...row,
    lines: row.lines.map((line, index) => (index === 0 ? { ...line, ...change } : line)),
  });
}

describe('filing a return binds both outputs to the locked order and inserts', () => {
  it.each<[string, Reread]>([
    ['missing request', () => null],
    [
      'foreign return',
      (row) => ({ ...row, id: 'other', organizationId: 'foreign', reason: 'خصوصی' }),
    ],
    ['generated ID', (row) => ({ ...row, id: 'other' })],
    ['order', (row) => ({ ...row, orderId: 'other' })],
    ['buyer', (row) => ({ ...row, organizationId: 'foreign' })],
    ['supplier', (row) => ({ ...row, supplierOrganizationId: 'foreign' })],
    ['actor', (row) => ({ ...row, requestedBy: 'other' })],
    ['command', (row) => ({ ...row, commandKeyHash: 'other' })],
    ['reason', (row) => ({ ...row, reason: 'خصوصی' })],
    ['correlation', (row) => ({ ...row, requestedCorrelationId: 'other' })],
    ['timestamp', (row) => ({ ...row, requestedAt: new Date(0) })],
    ['status', (row) => ({ ...row, status: 'AUTHORIZED' })],
    ['version', (row) => ({ ...row, version: 2 })],
    ['decision', (row) => ({ ...row, authorizedBy: 'other' })],
    ['shipment', (row) => ({ ...row, returnShipmentId: 'other' })],
    ['reservation', (row) => ({ ...row, dispatchReservationId: 'other' })],
    ['line tenant', changeLine({ organizationId: 'foreign' })],
    ['line parent', changeLine({ returnRequestId: 'other' })],
    ['line ID', changeLine({ id: 'other' })],
    ['order line', changeLine({ orderLineId: 'other' })],
    ['product', changeLine({ productId: 'other' })],
    ['quantity', changeLine({ quantity: 3 })],
    ['missing line', (row) => ({ ...row, lines: row.lines.slice(1) })],
    ['extra line', (row) => ({ ...row, lines: row.lines.concat(row.lines) })],
    ['duplicate line', (row) => ({ ...row, lines: row.lines.map(() => row.lines[0]!) })],
  ])('aborts before enqueue and receipt on a mismatched %s', async (_name, reread) => {
    const { file, repo, enqueue, record, commit } = fixture(reread);
    await expect(file()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Filed return could not be verified',
    });
    expect(repo.insertHistory).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('refuses another locked order of the same buyer before writing', async () => {
    const { file, repo } = fixture();
    repo.lockOrder.mockResolvedValue({ ...order, id: 'other' });
    await expect(file()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(repo.orderLines).not.toHaveBeenCalled();
  });

  it('accepts reordered lines and replays the original receipt after authorization', async () => {
    const { file, service, tx, enqueue, record, commit } = fixture();
    const view = await file();
    expect(view).toMatchObject({
      reason: dto.reason,
      status: 'REQUESTED',
      version: 1,
      lines: dto.lines.toReversed(),
    });
    expect(record).toHaveBeenCalledWith(tx, view);
    const event = enqueue.mock.calls[0][1];
    expect(event).toMatchObject({
      eventName: 'RETURN_REQUESTED',
      aggregateId: view.id,
      organizationId: order.organizationId,
    });
    expect(event.payload).not.toHaveProperty('reason');
    expect(validateMarketplacePayload('RETURN_REQUESTED', event.payload)).toMatchObject({
      returnRequestId: view.id,
      lines: view.lines,
    });
    await asBuyer(() => service.assertRequestReplayVisible(order.id, dto, key, view));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
  });
});
