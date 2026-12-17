import type { EconomicEnv } from '../config/env';
import { commissionAppliedPayloadV2, ECONOMIC_EVENTS } from '../events/events';
import type { Commission } from '../generated/prisma';
import type { LedgerService } from '../ledger/ledger.service';
import { commissionApplicationsTotal } from '../observability/metrics';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { CommissionService } from './commission.service';
import { NO_ACTIVE_RULE_DECISION } from './rule-engine';

type RecordInput = Parameters<CommissionService['record']>[1];
const applied: RecordInput = {
  transactionId: 'TX_PARTS',
  organizationId: 'payee',
  transactionType: 'MARKETPLACE_ORDER',
  businessLine: 'PARTS',
  decision: {
    ruleId: 'CMR_PARTS',
    rateBasisPoints: 100,
    amountMinor: 9007199254740993n,
    matched: true,
    outcome: 'RULE_APPLIED',
  },
  grossAmountMinor: 900719925474099300n,
  currency: 'IRR',
  journalId: 'JRN_SETTLEMENT',
  appliedAt: new Date('2026-01-02T03:04:05.678Z'),
};
const unpriced: RecordInput = {
  ...applied,
  businessLine: null,
  decision: NO_ACTIVE_RULE_DECISION,
};

function fixture(result: (data: Commission) => unknown) {
  const create = jest.fn(async ({ data }: { data: Commission }) => result(data));
  const tx = { commission: { create } } as unknown as ExtendedPrismaClient;
  const enqueue = jest.fn();
  const count = jest.spyOn(commissionApplicationsTotal, 'inc').mockImplementation(() => undefined);
  const service = new CommissionService(
    {} as PrismaService,
    { enqueue } as unknown as LedgerService,
    {} as EconomicEnv,
  );
  return { service, tx, create, enqueue, count };
}

describe('CommissionService.record', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([applied, unpriced])(
    'announces the confirmed $decision.outcome row once',
    async (input) => {
      const { service, tx, create, enqueue, count } = fixture((data) => ({
        ...data,
        appliedAt: new Date(data.appliedAt),
      }));
      const { id } = await service.record(tx, input);
      expect(id).toMatch(/^CMS_[0-9A-HJKMNP-TV-Z]{26}$/);
      const { transactionId, organizationId, businessLine, currency, decision } = input;
      const terms = {
        transactionId,
        organizationId,
        businessLine,
        currency,
        ruleId: decision.ruleId,
        outcome: decision.outcome,
        rateBasisPoints: decision.rateBasisPoints,
      };
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith({
        data: {
          ...terms,
          id,
          journalId: input.journalId,
          grossAmountMinor: input.grossAmountMinor,
          amountMinor: decision.amountMinor,
          appliedAt: input.appliedAt,
        },
      });
      expect(count).toHaveBeenCalledTimes(1);
      expect(count).toHaveBeenCalledWith({
        service: 'economic-service',
        type: input.transactionType,
        business_line: businessLine ?? 'NONE',
        matched: String(decision.matched),
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(tx, {
        eventName: ECONOMIC_EVENTS.COMMISSION_APPLIED,
        aggregateId: id,
        organizationId,
        payload: commissionAppliedPayloadV2.parse({
          ...terms,
          commissionId: id,
          grossAmountMinor: input.grossAmountMinor.toString(),
          amountMinor: decision.amountMinor.toString(),
          appliedAt: input.appliedAt.toISOString(),
        }),
      });
    },
  );

  const mismatches: [string, (data: Commission) => unknown, RecordInput?][] = [
    ['missing row', () => undefined],
    ['null row', () => null],
    ['commission', (row) => ({ ...row, id: 'CMS_OTHER' })],
    ['payee', (row) => ({ ...row, organizationId: 'other-tenant' })],
    ['transaction', (row) => ({ ...row, transactionId: 'TX_OTHER' })],
    ['rule', (row) => ({ ...row, ruleId: 'CMR_OTHER' })],
    ['journal', (row) => ({ ...row, journalId: 'JRN_OTHER' })],
    ['business line', (row) => ({ ...row, businessLine: 'PROCUREMENT' })],
    ['outcome', (row) => ({ ...row, outcome: 'NO_ACTIVE_RULE' })],
    ['rate', (row) => ({ ...row, rateBasisPoints: row.rateBasisPoints + 1 })],
    ['gross', (row) => ({ ...row, grossAmountMinor: row.grossAmountMinor + 1n })],
    ['commission amount', (row) => ({ ...row, amountMinor: row.amountMinor - 1n })],
    ['currency', (row) => ({ ...row, currency: 'USD' })],
    ['instant', (row) => ({ ...row, appliedAt: new Date(row.appliedAt.getTime() + 1) })],
    ['invalid date', (row) => ({ ...row, appliedAt: new Date(NaN) })],
    ['timestamp string', (row) => ({ ...row, appliedAt: row.appliedAt.toISOString() })],
    ['absent null rule', (row) => ({ ...row, ruleId: undefined }), unpriced],
    ['absent null line', (row) => ({ ...row, businessLine: undefined }), unpriced],
    ['unpriced fee', (row) => ({ ...row, amountMinor: 1n }), unpriced],
  ];

  it.each(mismatches)(
    'rejects a divergent insert (%s) before effects',
    async (_, result, input = applied) => {
      const { service, tx, create, enqueue, count } = fixture(result);
      await expect(service.record(tx, input)).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Inconsistent commission insert',
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(count).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    },
  );
});
