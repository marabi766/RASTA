import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { AggregationSetting } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import type { IdempotencyStore } from '../shared/idempotency';
import { AggregationSettingController } from './setting.controller';
import type { DatabaseClock } from '../shared/clock';
import type { AggregationSettingView, RecordAggregationSettingDto } from './dto';
import { AggregationSettingRepository } from './setting.repository';
import { AggregationSettingService } from './setting.service';

const organizationId = 'ORG-A';
const actor: RequestContext = {
  requestId: 'req-1',
  correlationId: 'corr-1',
  startedAt: 0,
  authType: 'USER',
  userId: 'USR_1',
  subject: 'user',
  platformUserId: true,
  roles: ['OPERATOR'],
  organizationId,
  organizationIds: [organizationId],
};
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_AGGREGATION_SETTING_ROLES: ['OPERATOR'],
  PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
  PROCUREMENT_AGGREGATION_WINDOW_HOURS: 48,
  PROCUREMENT_AGGREGATION_MIN_QUANTITY: 5,
  PROCUREMENT_AGGREGATION_SHORTFALL_POLICY: 'EXTEND',
} as ProcurementEnv;
const own: AggregationSetting = {
  organizationId,
  version: 3,
  windowHours: 24,
  minQuantity: 17,
  shortfallPolicy: 'REFER',
  recordedAt: new Date('2026-01-01T00:00:00Z'),
  recordedBy: 'USR_2',
  correlationId: 'corr-previous',
};
const foreign = { ...own, organizationId: 'ORG-B' };
const change: RecordAggregationSettingDto = {
  expectedCurrentVersion: own.version,
  windowHours: 12,
  minQuantity: 20,
  shortfallPolicy: 'CLOSE',
};
const now = new Date('2026-01-02T00:00:00Z');

function fixture(row: AggregationSetting | null) {
  const read = jest.fn().mockResolvedValue(row);
  const readInTransaction = jest.fn().mockResolvedValue(row);
  const create = jest.fn(async ({ data }: { data: AggregationSetting }) => ({
    ...data,
    recordedAt: new Date(data.recordedAt),
  }));
  const commit = jest.fn();
  const tx = {
    aggregationSetting: { findFirst: readInTransaction, create },
  } as unknown as ExtendedPrismaClient;
  const prisma = {
    client: { aggregationSetting: { findFirst: read } },
    transaction: async (work: (client: ExtendedPrismaClient) => Promise<unknown>) => {
      const result = await work(tx);
      commit();
      return result;
    },
  } as unknown as PrismaService;
  const enqueue = jest.fn();
  const fence = {
    hold: jest.fn(),
    complete: jest.fn(async (_tx: unknown, view: AggregationSettingView) => view),
  };
  const service = new AggregationSettingService(
    prisma,
    new AggregationSettingRepository(prisma),
    new ProcurementAccess(env),
    { enqueue } as unknown as EventPublisher,
    { now: async () => new Date(now) } as DatabaseClock,
    env,
  );
  return {
    service,
    read,
    readInTransaction,
    create,
    commit,
    enqueue,
    fence,
    current: () => runWithContext(actor, () => service.current()),
    snapshot: () => service.snapshotFor(tx, organizationId),
    record: (dto = change) => runWithContext(actor, () => service.record(dto, fence)),
  };
}

const inconsistent = { code: 'INTERNAL_ERROR', message: 'Inconsistent aggregation setting' };

it('does not disclose a foreign current setting', async () => {
  await expect(fixture(foreign).current()).rejects.toMatchObject(inconsistent);
});

it('does not snapshot a foreign setting or substitute defaults for it', async () => {
  await expect(fixture(foreign).snapshot()).rejects.toMatchObject(inconsistent);
});

it.each([own.version, null])(
  'rejects a foreign row before comparing expected version %s or advancing the claim',
  async (expectedCurrentVersion) => {
    const f = fixture(foreign);
    await expect(f.record({ ...change, expectedCurrentVersion })).rejects.toMatchObject(
      inconsistent,
    );
    expect(f.fence.hold).toHaveBeenCalledTimes(1);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.fence.complete).not.toHaveBeenCalled();
  },
);

it('displays and snapshots the current organization’s setting using the opening transaction', async () => {
  const f = fixture(own);
  const snapshot = {
    settingVersion: 3,
    windowHours: 24,
    minQuantity: 17,
    shortfallPolicy: 'REFER',
  };
  await expect(f.current()).resolves.toEqual({
    ...snapshot,
    recordedAt: own.recordedAt.toISOString(),
  });
  await expect(f.snapshot()).resolves.toEqual(snapshot);
  const query = { where: { organizationId }, orderBy: { version: 'desc' } };
  expect(f.read).toHaveBeenCalledWith(query);
  expect(f.readInTransaction).toHaveBeenCalledWith(query);
});

it('uses environment defaults when the organization has no setting', async () => {
  const f = fixture(null);
  const defaults = {
    settingVersion: null,
    windowHours: 48,
    minQuantity: 5,
    shortfallPolicy: 'EXTEND',
  };
  await expect(f.current()).resolves.toEqual({ ...defaults, recordedAt: null });
  await expect(f.snapshot()).resolves.toEqual(defaults);
});

it('preserves the version conflict for stale writes within the organization', async () => {
  const f = fixture(own);
  await expect(
    f.record({ ...change, expectedCurrentVersion: own.version - 1 }),
  ).rejects.toMatchObject({
    code: 'OPTIMISTIC_LOCK_FAILED',
  });
  expect(f.create).not.toHaveBeenCalled();
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.fence.complete).not.toHaveBeenCalled();
});

it.each([
  { organizationId: foreign.organizationId },
  { recordedBy: own.recordedBy },
  { version: 9 },
  { windowHours: own.windowHours },
  { minQuantity: 998 },
  { shortfallPolicy: own.shortfallPolicy },
  { recordedAt: new Date(now.getTime() + 1) },
  { correlationId: own.correlationId },
])('aborts before enqueue or receipt when the insert returns a different %j', async (patch) => {
  const f = fixture(own);
  f.create.mockImplementationOnce(async ({ data }) => ({ ...data, ...patch }));
  await expect(f.record()).rejects.toMatchObject(inconsistent);
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.fence.complete).not.toHaveBeenCalled();
  expect(f.commit).not.toHaveBeenCalled();
});

it('keeps the database instant independent of a mutated insert argument', async () => {
  const f = fixture(null);
  f.create.mockImplementationOnce(async ({ data }) => {
    data.recordedAt.setTime(own.recordedAt.getTime());
    return data;
  });
  await expect(f.record({ ...change, expectedCurrentVersion: null })).rejects.toMatchObject(
    inconsistent,
  );
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.fence.complete).not.toHaveBeenCalled();
  expect(f.commit).not.toHaveBeenCalled();
});

it('accepts a zero threshold returned in database integer form', async () => {
  const f = fixture(own);
  f.create.mockImplementationOnce(async ({ data }) => ({ ...data, minQuantity: 0 }));
  await expect(f.record({ ...change, minQuantity: -0 })).resolves.toMatchObject({ minQuantity: 0 });
  expect(f.commit).toHaveBeenCalledTimes(1);
});

it.each([
  { row: own, previousVersion: own.version, settingVersion: 4 },
  { row: null, previousVersion: null, settingVersion: 1 },
])(
  'records version $settingVersion after $previousVersion',
  async ({ row, previousVersion, settingVersion }) => {
    const f = fixture(row);
    const { windowHours, minQuantity, shortfallPolicy } = change;
    const view = {
      settingVersion,
      windowHours,
      minQuantity,
      shortfallPolicy,
      recordedAt: now.toISOString(),
    };
    await expect(f.record({ ...change, expectedCurrentVersion: previousVersion })).resolves.toEqual(
      view,
    );
    expect(f.readInTransaction).toHaveBeenCalledWith({
      where: { organizationId },
      orderBy: { version: 'desc' },
    });
    expect(f.create).toHaveBeenCalledWith({
      data: {
        organizationId,
        version: settingVersion,
        windowHours,
        minQuantity,
        shortfallPolicy,
        recordedAt: now,
        recordedBy: actor.userId,
        correlationId: actor.correlationId,
      },
    });
    expect(f.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventName: 'AGGREGATION_SETTING_CHANGED',
        aggregateId: organizationId,
        organizationId,
        occurredAt: now,
        payload: { ...view, organizationId, previousVersion, recordedBy: actor.userId },
      }),
    );
    expect(f.fence.complete).toHaveBeenCalledWith(expect.anything(), view);
    expect(f.commit).toHaveBeenCalledTimes(1);
  },
);

it('authenticates only verified writes and historical retries using the current credential', async () => {
  const f = fixture(own);
  let stored: AggregationSettingView | undefined;
  const execute = jest.fn(
    async (
      _endpoint: string,
      _key: unknown,
      _command: unknown,
      _status: number,
      work: (claim: typeof f.fence) => Promise<AggregationSettingView>,
      replay: { project(value: unknown): Promise<AggregationSettingView> },
    ) => {
      if (stored) return { result: await replay.project(stored) };
      stored = await work(f.fence);
      return { result: stored };
    },
  );
  const controller = new AggregationSettingController(f.service, {
    execute,
  } as unknown as IdempotencyStore);
  const post = (authorization?: string) =>
    runWithContext(actor, () =>
      controller.record(change, { 'idempotency-key': 'sub-key-0001', authorization }),
    );
  await expect(post()).rejects.toMatchObject({ status: 403 });
  expect(execute).not.toHaveBeenCalled();

  const first = await post('Bearer test-credential');
  expect(first).toEqual({
    windowHours: 12,
    minQuantity: 20,
    shortfallPolicy: 'CLOSE',
    settingVersion: 4,
    recordedAt: now.toISOString(),
    receiptTag: '1089053ea5f10ef10b2ad118b1cc508377b1fec48637ec062c9750ec6a909799',
  });
  expect(stored).not.toHaveProperty('receiptTag');
  const row = f.create.mock.calls[0]![0].data;
  f.read.mockResolvedValue(row);
  await expect(post('Bearer test-credential')).resolves.toEqual(first);
  const refreshed = await post('Bearer refreshed-credential');
  expect(refreshed).toEqual({ ...first, receiptTag: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(refreshed.receiptTag).not.toBe(first.receiptTag);
  expect(f.read).toHaveBeenCalledWith({ where: { organizationId, version: 4 } });
  for (const patch of [
    { organizationId: 'ORG-B' },
    { recordedBy: 'USR_2' },
    { recordedAt: own.recordedAt },
    { version: 5 },
    { windowHours: 13 },
    { minQuantity: 21 },
    { shortfallPolicy: 'REFER' },
  ]) {
    f.read.mockResolvedValueOnce({ ...row, ...patch });
    await expect(post('Bearer test-credential')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  }
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.fence.complete).toHaveBeenCalledTimes(1);
  expect(stored).not.toHaveProperty('receiptTag');
});
