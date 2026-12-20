import { orderSaga, type SagaStatus } from './workflows';

// Run the real wait loop offline. Each timer expires at the next condition,
// while the order can advance between the read and the locked activity.
jest.mock('@temporalio/workflow', () => ({
  defineQuery: jest.fn(),
  defineSignal: jest.fn(),
  setHandler: jest.fn(),
  patched: () => true,
  workflowInfo: () => ({ continueAsNewSuggested: false, historyLength: 1, historySize: 1 }),
  proxyActivities: () => ({
    readOrder: () => mockReadOrder(),
    recordReminder: (id: string, stage: string) => mockRecordReminder(id, stage),
  }),
  CancellationScope: class {
    cancel = jest.fn();
    run = (fn: () => Promise<void>): Promise<void> => fn();
  },
  sleep: () => mockSleep(),
  condition: async (ready: () => boolean) => {
    await Promise.resolve();
    expect(ready()).toBe(true);
  },
}));

const mockReadOrder = jest.fn<Promise<{ status: string }>, []>();
const mockRecordReminder = jest.fn<Promise<boolean | undefined>, [string, string]>();
const mockSleep = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);

it('carries each waiting stage and counts only recorded windows across a rollover', async () => {
  const status: SagaStatus = {
    phase: 'AWAITING_CONFIRMATION',
    remindersRecorded: 2,
    settlementAttempts: 0,
    deferredSteps: [],
  };
  const stages = ['FUNDS_HELD', 'CONFIRMED', 'AWAITING_RECEIPT_CONFIRMATION'] as const;
  for (const stage of stages) {
    // Entry into the wait and its check after the timer.
    mockReadOrder.mockResolvedValueOnce({ status: stage }).mockResolvedValueOnce({ status: stage });
  }
  mockReadOrder.mockResolvedValueOnce({ status: 'COMPLETED' });
  mockRecordReminder
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(undefined) // historical void completion
    .mockResolvedValueOnce(true);

  await orderSaga({
    orderId: 'ORD_1',
    fulfillmentWindowDays: 2,
    receiptWindowDays: 3,
    reminderIntervalDays: 1,
    resume: { status, waitingIn: stages[0], activitySequence: 4 },
  });

  expect(mockRecordReminder.mock.calls).toEqual(stages.map((stage) => ['ORD_1', stage]));
  // Only the two recorded windows advance their deadlines.
  expect(mockSleep).toHaveBeenCalledTimes(stages.length + 2);
  expect(status.remindersRecorded).toBe(4);
  expect(status.settlementAttempts).toBe(0);
});
