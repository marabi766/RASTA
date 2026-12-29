import { ulid } from 'ulid';
import { parseProvinceProfile } from '@rasta/config';
import type { EventEnvelope } from '@rasta/contracts';
import {
  participationRuleChanged,
  recognitionRuleChanged,
  rewardGranted,
  rewardLevelChanged,
  rewardRuleChanged,
} from '../../test/reward-granted';
import { insuranceRecorded } from '../../test/insurance-recorded';
import { disputeFlows, disputeResolutions } from '../../test/order-fulfilled';
import { returnInTransit } from '../../test/return-in-transit';
import { returnInspected } from '../../test/return-inspected';
import { returnReceipts } from '../../test/return-receipts';
import { settlementCompleted, settlementRefused } from '../../test/settlement-completed';
import { emailTemplateForRule } from '../channels/email-templates';
import { CHANNEL_DEFAULTS } from '../preferences/defaults';
import { resolvePreference, type PreferenceRow } from '../preferences/precedence';
import { renderInApp } from '../rules/render';
import { rulesForProfile, SOURCE_TOPICS } from '../rules/rules';
import { decideIntake, ID_PREFIX, newId, PoisonEventError, POISON_REASONS } from './intake';

const delivery = Object.freeze({ topic: 'rasta.insurance.v1', partition: 0 });

describe('policy recording intake', () => {
  const event = insuranceRecorded('ORG-SEED-1', 0);

  it('deduplicates within one tenure, keeping only the link and ownership check', () => {
    const first = decideIntake(
      {
        ...event,
        payload: { ...event.payload, premiumMinor: '123456789', policyNumber: 'private' },
      },
      delivery,
    );
    const replay = decideIntake({ ...event, eventId: ulid(), streamSeq: 2 }, delivery);
    const returned = decideIntake(
      {
        ...event,
        eventId: ulid(),
        streamSeq: 3,
        payload: { ...event.payload, ownershipGeneration: 2 },
      },
      delivery,
    );
    if (first.kind !== 'INTENT' || replay.kind !== 'INTENT' || returned.kind !== 'INTENT') {
      throw new Error('expected recording intents');
    }
    expect(first.intent.contextData).toStrictEqual({
      assetId: 'AST-SEED-1',
      ownershipGeneration: 0,
    });
    expect(first.intent.dedupeKey).toBe(replay.intent.dedupeKey);
    expect(first.intent.dedupeKey).not.toBe(returned.intent.dedupeKey);
  });

  it.each([0, Number.MAX_SAFE_INTEGER])(
    'retains the exact ownership generation at the safe integer boundary %i',
    (ownershipGeneration) => {
      const intake = decideIntake(
        { ...event, payload: { ...event.payload, ownershipGeneration } },
        delivery,
      );
      expect(intake).toMatchObject({
        kind: 'INTENT',
        intent: { contextData: { ownershipGeneration } },
      });
    },
  );

  it.each([undefined, null, -1, 0.1, '1', Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid ownership generation %#',
    (ownershipGeneration) => {
      expect(() =>
        decideIntake(
          {
            ...event,
            payload: { ...event.payload, ownershipGeneration },
          },
          delivery,
        ),
      ).toThrow(PoisonEventError);
    },
  );

  it.each([
    { tenantId: 'ORG-SEED-2' },
    { eventVersion: 2 },
    { producer: 'other-service' },
    { aggregateType: 'Asset' },
    { aggregateId: 'INS_' + ulid() },
    { streamKey: 'INS_' + ulid() },
    { streamSeq: undefined },
    { streamSeq: 0 },
    { payload: { ...event.payload, assetId: '../private' } },
    { payload: { ...event.payload, policyId: 'invalid' } },
  ])('refuses mismatched policy or source %#', (overrides) => {
    expect(() => decideIntake({ ...event, ...overrides }, delivery)).toThrow(PoisonEventError);
  });

  it('requires the insurance topic and module', () => {
    expect(() => decideIntake(event, { ...delivery, topic: 'rasta.economic.v1' })).toThrow(
      PoisonEventError,
    );
    const parts = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    expect(decideIntake(event, delivery, parts)).toEqual({ kind: 'IGNORED' });
  });
});

describe('supplier return intake', () => {
  const rules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
  );
  const buyer = 'ORG_' + ulid();
  const supplier = 'ORG_' + ulid();
  const { requested } = returnReceipts(buyer, supplier, 'REQUESTED');
  const { returnRequestId, orderId, lines } = requested.payload;
  const transit = returnInTransit(buyer, supplier, orderId);
  const inspected = returnInspected(buyer, supplier);
  const inTransitAt = '2026-09-23T06:00:00.000Z';
  const source = { topic: SOURCE_TOPICS.marketplace, partition: 0, key: returnRequestId };
  const cases = [
    {
      event: requested,
      ruleKey: 'return.requested',
      title: 'درخواست مرجوعی جدید دریافت شد',
      body: 'برای بررسی درخواست خریدار، جزئیات مرجوعی را ببینید.',
    },
    {
      event: {
        ...transit,
        aggregateId: returnRequestId,
        streamKey: returnRequestId,
        occurredAt: inTransitAt,
        payload: { ...transit.payload, returnRequestId, lines, inTransitAt },
      },
      ruleKey: 'return.in-transit',
      title: 'مرسولهٔ مرجوعی در راه است',
      body: 'برای پیگیری مرسولهٔ ارسالی خریدار، جزئیات مرجوعی را ببینید.',
    },
    {
      event: {
        ...inspected,
        aggregateId: returnRequestId,
        streamKey: returnRequestId,
        payload: {
          ...inspected.payload,
          returnRequestId,
          orderId,
          lines,
          returnShipmentId: transit.payload.returnShipmentId,
        },
      },
      ruleKey: 'return.inspected',
      title: 'بازرسی کالای مرجوعی ثبت شد',
      body: 'برای پیگیری، صفحهٔ درخواست مرجوعی را ببینید.',
    },
  ];

  it.each(cases)(
    'routes $ruleKey with only the private return link',
    ({ event, ruleKey, title, body }) => {
      const result = decideIntake(event, source, rules);
      if (result.kind !== 'INTENT' || !result.additional) throw new Error('Expected both parties');
      const supplierKey = ruleKey + '-supplier';
      expect(result.intent).toMatchObject({
        organizationId: buyer,
        ruleKey,
        sourceEventId: event.eventId,
      });
      const { intent, rule } = result.additional;
      expect(intent).toMatchObject({
        organizationId: supplier,
        ruleKey: supplierKey,
        templateKey: supplierKey + '.in-app',
        sourceEventId: event.eventId + ':' + supplierKey,
        subjectType: 'ReturnRequest',
        subjectId: returnRequestId,
        sourcePartitionKey: returnRequestId,
      });
      expect(result.intent.contextData).toStrictEqual({ returnRequestId });
      expect(intent.contextData).toStrictEqual({ returnRequestId });
      expect(renderInApp(rule.template, intent.contextData)).toEqual({
        title,
        body,
        actionPath: '/returns/' + returnRequestId,
      });
    },
  );

  it('keeps each party and step distinct across partial retries and republished events', () => {
    const keys = new Set<string>();
    for (const { event } of cases) {
      const first = decideIntake(event, source, rules);
      if (first.kind !== 'INTENT' || !first.additional) throw new Error('Expected both parties');
      const retry = { ...source, topic: source.topic + '.retry' };
      for (const eventId of [event.eventId, ulid()]) {
        const replay = decideIntake({ ...event, eventId }, retry, rules);
        if (replay.kind !== 'INTENT' || !replay.additional)
          throw new Error('Expected both parties');
        expect(replay.intent.dedupeKey).toBe(first.intent.dedupeKey);
        expect(replay.additional.intent).toMatchObject({
          dedupeKey: first.additional.intent.dedupeKey,
          sourceEventId: eventId + ':' + first.additional.intent.ruleKey,
          sourceTopic: source.topic,
        });
      }
      keys.add(first.intent.dedupeKey);
      keys.add(first.additional.intent.dedupeKey);
    }
    expect(keys.size).toBe(cases.length * 2);
  });

  it.each(cases)('rejects misbound or redirected $ruleKey before routing', ({ event }) => {
    const { payload } = event;
    for (const override of [
      { tenantId: supplier },
      { tenantId: 'ORG-FOREIGN' },
      { payload: { ...payload, buyerOrganizationId: 'ORG-FOREIGN' } },
      { payload: { ...payload, supplierOrganizationId: buyer } },
      { payload: { ...payload, recipientOrganizationId: 'ORG-FOREIGN' } },
      { producer: 'inventory-service' },
      { eventId: 'invalid' },
      { eventVersion: 2 },
      { aggregateType: 'Order' },
      { aggregateId: orderId },
      { streamKey: orderId },
      { streamKey: undefined },
      { streamSeq: undefined },
      { streamSeq: 0 },
    ]) {
      expect(() => decideIntake({ ...event, ...override }, source, rules)).toThrow(
        PoisonEventError,
      );
    }
    expect(() => decideIntake(event, { ...source, key: orderId }, rules)).toThrow(PoisonEventError);
  });
});

it.each(disputeFlows)(
  'keeps separate replay keys for both parties from $scenario through $outcome',
  ({ events }) => {
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    const { opened, resolved } = events(buyer, supplier);
    expect(resolved.payload.disputeId).toBe(opened.payload.disputeId);

    const keysFor = (event: EventEnvelope, topic: string): readonly string[] => {
      const result = decideIntake(event, { topic, partition: 0, key: opened.aggregateId }, rules);
      if (result.kind !== 'INTENT' || !result.additional) throw new Error('Expected both parties');
      expect(result.intent.organizationId).toBe(buyer);
      expect(result.additional.intent.organizationId).toBe(supplier);
      return [result.intent.dedupeKey, result.additional.intent.dedupeKey];
    };
    const topic = SOURCE_TOPICS.marketplace;
    const keys = [opened, resolved].flatMap((event) => {
      const first = keysFor(event, topic);
      expect(keysFor({ ...event, eventId: ulid() }, topic + '.retry')).toEqual(first);
      return first;
    });
    expect(new Set(keys).size).toBe(4);
  },
);

describe.each(disputeResolutions)('$scenario intake', ({ makeEvent, outcome, ruleKey }) => {
  const rules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
  );
  const buyer = 'ORG_' + ulid();
  const supplier = 'ORG_' + ulid();
  const event = makeEvent(buyer, supplier);
  const source = { topic: SOURCE_TOPICS.marketplace, partition: 0, key: event.aggregateId };
  const supplierKey = 'order.dispute-resolved-supplier';

  it('routes only the decision and private order link to each party', () => {
    const payload = {
      ...event.payload,
      recipientOrganizationId: 'ORG-OTHER',
      totalAmountMinor: '918273646',
    };
    const result = decideIntake({ ...event, payload }, source, rules);
    if (result.kind !== 'INTENT' || !result.additional) throw new Error('Expected both parties');
    expect(result.intent).toMatchObject({
      organizationId: buyer,
      ruleKey,
      sourceEventId: event.eventId,
    });
    expect(result.additional.intent).toMatchObject({
      organizationId: supplier,
      ruleKey: supplierKey,
      sourceEventId: event.eventId + ':' + supplierKey,
    });
    const decision =
      outcome === 'SETTLE'
        ? 'روند انجام سفارش از سر گرفته شد.'
        : 'فرایند لغو سفارش آغاز شد. این پیام تأیید بازگشت وجه نیست.';
    for (const { intent, rule } of [result, result.additional]) {
      expect(intent.contextData).toStrictEqual({ orderId: event.aggregateId, outcome });
      expect(renderInApp(rule.template, intent.contextData)).toEqual({
        title: 'نتیجهٔ رسیدگی به اختلاف سفارش قطعات ثبت شد',
        body: decision + ' برای پیگیری، جزئیات سفارش را ببینید.',
        actionPath: '/orders/' + event.aggregateId,
      });
      expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
    }
  });

  it('requires supplier in-app consent separately from buyer and global preferences', () => {
    const result = decideIntake(event, source, rules);
    if (result.kind !== 'INTENT' || !result.additional) throw new Error('Expected both parties');
    const { rule } = result.additional;
    expect(rule).toMatchObject({
      recipientRoles: ['ORGANIZATION_ADMIN', 'SUPPLIER'],
      excludedRoles: ['AUDITOR'],
      requiresScopedOptIn: true,
    });
    const enabled = (...rows: PreferenceRow[]) =>
      resolvePreference(rows, rule, 'IN_APP', CHANNEL_DEFAULTS).enabled;
    const global = { scope: 'GLOBAL', scopeKey: null, channel: 'IN_APP', enabled: true } as const;
    const category = { ...global, scope: 'CATEGORY', scopeKey: 'SUPPLIERS' } as const;
    const specific = { ...global, scope: 'RULE', scopeKey: supplierKey } as const;
    expect(enabled()).toBe(false);
    expect(
      enabled(global, { ...category, scopeKey: 'ORDERS' }, { ...specific, scopeKey: ruleKey }),
    ).toBe(false);
    expect(enabled({ ...specific, channel: 'EMAIL' })).toBe(false);
    expect(enabled(category)).toBe(true);
    expect(enabled(specific)).toBe(true);
    expect(enabled(category, { ...specific, enabled: false })).toBe(false);
  });

  it('deduplicates retries per party and dispute, even with a fresh event ID', () => {
    const keys = (record: EventEnvelope, topic: string) => {
      const result = decideIntake(record, { ...source, topic }, rules);
      if (result.kind !== 'INTENT' || !result.additional) throw new Error('Expected both parties');
      return [result.intent.dedupeKey, result.additional.intent.dedupeKey] as const;
    };
    const first = keys(event, source.topic);
    expect(first[0]).not.toBe(first[1]);
    const replay = { ...event, eventId: ulid(), streamSeq: 2 };
    expect(keys(replay, source.topic + '.retry')).toEqual(first);
    const next = keys(
      { ...replay, payload: { ...event.payload, disputeId: 'DSP_' + ulid() } },
      source.topic,
    );
    expect(next[0]).not.toBe(first[0]);
    expect(next[1]).not.toBe(first[1]);
  });

  it('rejects mismatched parties or order streams before routing either receipt', () => {
    for (const override of [
      { tenantId: supplier },
      { payload: { ...event.payload, buyerOrganizationId: 'ORG_' + ulid() } },
      { payload: { ...event.payload, supplierOrganizationId: buyer } },
      { streamKey: 'ORD_' + ulid() },
      { streamSeq: undefined },
    ]) {
      expect(() => decideIntake({ ...event, ...override }, source, rules)).toThrow(
        PoisonEventError,
      );
    }
    expect(() => decideIntake(event, { ...source, key: 'ORD_' + ulid() }, rules)).toThrow(
      PoisonEventError,
    );
  });
});

describe('recorded settlement intake', () => {
  const rules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
  );
  const event = settlementCompleted('ORG-ONE', 'ORG-TWO');
  const source = { topic: 'rasta.economic.v1', partition: 0 };

  it('keeps separate private payer and payee receipts on the same transaction stream', () => {
    const first = decideIntake(event, source, rules);
    const replay = decideIntake(
      { ...event, eventId: ulid() },
      { ...source, topic: source.topic + '.retry' },
      rules,
    );
    if (
      first.kind !== 'INTENT' ||
      replay.kind !== 'INTENT' ||
      !first.additional ||
      !replay.additional
    )
      throw new Error('expected settlement intents');
    expect(first.intent).toMatchObject({
      organizationId: 'ORG-ONE',
      ruleKey: 'settlement.completed',
      sourceTopic: source.topic,
      sourcePartitionKey: event.streamKey,
      sourceStreamSeq: 2n,
      subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
      dedupeKey: replay.intent.dedupeKey,
    });
    expect(first.intent.contextData).toEqual({});
    const { intent, rule } = first.additional;
    expect(intent).toMatchObject({
      organizationId: 'ORG-TWO',
      ruleKey: 'settlement.completed-payee',
      sourceEventId: event.eventId + ':settlement.completed-payee',
      sourceTopic: source.topic,
      sourcePartitionKey: event.streamKey,
      sourceStreamSeq: 2n,
      subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
      dedupeKey: replay.additional.intent.dedupeKey,
    });
    expect(intent.contextData).toEqual({});
    expect(intent.subjectId).toBe(replay.additional.intent.subjectId);
    expect(intent.subjectId).not.toBe(first.intent.subjectId);
    expect(intent.dedupeKey).not.toBe(first.intent.dedupeKey);
    const payerOnly = {
      scope: 'RULE',
      scopeKey: first.rule.ruleKey,
      channel: 'IN_APP',
      enabled: true,
    } as const;
    expect(resolvePreference([payerOnly], rule, 'IN_APP', CHANNEL_DEFAULTS).enabled).toBe(false);
    expect(() => decideIntake(event, { ...source, key: event.aggregateId }, rules)).toThrow(
      PoisonEventError,
    );
    expect(() => decideIntake(event, delivery, rules)).toThrow(PoisonEventError);
  });

  it.each([
    { eventId: 'not-a-ulid' },
    { tenantId: 'ORG-TWO' },
    { producer: 'marketplace-service' },
    { eventVersion: 2 },
    { aggregateType: 'Transaction' },
    { aggregateId: 'STL_' + ulid() },
    { streamKey: 'TXN_' + ulid() },
    { streamKey: undefined },
    { streamSeq: undefined },
    { streamSeq: 0 },
    { payload: { ...event.payload, organizationId: 'ORG-OTHER' } },
    { payload: { ...event.payload, payerOrganizationId: 'ORG-OTHER' } },
    { payload: { ...event.payload, payeeOrganizationId: 'ORG-ONE' } },
    { payload: { ...event.payload, payeeOrganizationId: '' } },
    { payload: { ...event.payload, journalId: 'invalid' } },
    { payload: { ...event.payload, currency: 'USD' } },
    { payload: { ...event.payload, netAmountMinor: '9007199242395314' } },
    { payload: { ...event.payload, netAmountMinor: 'malformed' } },
    { payload: { ...event.payload, commissionAmountMinor: 12345678 } },
  ])('refuses conflicting scope or invalid ledger facts %#', (overrides) => {
    expect(() => decideIntake({ ...event, ...overrides }, source, rules)).toThrow(PoisonEventError);
  });
});

describe('refused settlement intake', () => {
  const rules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['procurement', 'rfq'] }),
  );
  const event = settlementRefused('ORG-ONE', 'ORG-TWO');
  const source = { topic: 'rasta.economic.v1', partition: 0 };

  it('deduplicates retries but keeps separate attempts at the same instant', () => {
    const first = decideIntake(event, source, rules);
    const replay = decideIntake(
      { ...event, eventId: ulid() },
      { ...source, topic: source.topic + '.retry' },
      rules,
    );
    const next = decideIntake({ ...event, eventId: ulid(), streamSeq: 3 }, source, rules);
    if (first.kind !== 'INTENT' || replay.kind !== 'INTENT' || next.kind !== 'INTENT')
      throw new Error('expected refusal intents');
    expect(first.additional).toBeUndefined();
    expect(first.intent).toMatchObject({
      organizationId: 'ORG-ONE',
      ruleKey: 'settlement.refused',
      sourceTopic: source.topic,
      sourcePartitionKey: event.aggregateId,
      sourceStreamSeq: 2n,
      subjectType: 'Transaction',
      subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
      dedupeKey: replay.intent.dedupeKey,
      severity: 'WARNING',
      classification: 'ROUTINE',
    });
    expect(first.intent.contextData).toEqual({});
    expect(next.intent.subjectId).toBe(first.intent.subjectId);
    expect(next.intent.dedupeKey).not.toBe(first.intent.dedupeKey);
    expect(() => decideIntake(event, delivery, rules)).toThrow(PoisonEventError);
  });

  it('accepts a service actor without exposing it or routing to it', () => {
    const payload = {
      ...event.payload,
      transactionType: 'PROCUREMENT_ORDER',
      businessLine: 'PROCUREMENT',
      refusedBy: 'economic-service',
    };
    const decision = decideIntake({ ...event, payload }, source, rules);
    if (decision.kind !== 'INTENT') throw new Error('expected a refusal intent');
    expect(decision.intent.organizationId).toBe(event.tenantId);
    expect(decision.intent.contextData).toEqual({});
  });

  it('does not link inbox subjects across payers for the same transaction key', () => {
    const tenantId = 'ORG-OTHER';
    const first = decideIntake(event, source, rules);
    const other = decideIntake(
      {
        ...event,
        eventId: ulid(),
        tenantId,
        payload: { ...event.payload, organizationId: tenantId, payerOrganizationId: tenantId },
      },
      source,
      rules,
    );
    if (first.kind !== 'INTENT' || other.kind !== 'INTENT') throw new Error('expected two intents');
    expect(other.intent.subjectId).not.toBe(first.intent.subjectId);
    expect(other.intent.dedupeKey).not.toBe(first.intent.dedupeKey);
  });

  it('reports the rejected field without disclosing the actor or transaction', () => {
    const payload = { ...event.payload, refusedBy: 'private-actor\u202e' };
    expect(() => decideIntake({ ...event, payload }, source, rules)).toThrow(
      new PoisonEventError(
        POISON_REASONS.PAYLOAD_INVALID,
        `SETTLEMENT_REFUSED ${event.eventId} payload rejected at refusedBy`,
      ),
    );
  });

  it.each([
    { tenantId: 'ORG-TWO' },
    { producer: 'marketplace-service' },
    { eventVersion: 2 },
    { aggregateType: 'Settlement' },
    { aggregateId: 'TXN_' + ulid() },
    { streamKey: 'TXN_' + ulid() },
    { streamKey: undefined },
    { streamSeq: undefined },
    { streamSeq: 0 },
    { streamSeq: Number.MAX_SAFE_INTEGER + 1 },
    { payload: { ...event.payload, organizationId: 'ORG-OTHER' } },
    { payload: { ...event.payload, payerOrganizationId: 'ORG-OTHER' } },
    { payload: { ...event.payload, payeeOrganizationId: 'ORG-ONE' } },
    { payload: { ...event.payload, payeeOrganizationId: 'invalid' } },
    { payload: { ...event.payload, transactionId: 'TXN_' + ulid() } },
    {
      aggregateId: 'invalid',
      streamKey: 'invalid',
      payload: { ...event.payload, transactionId: 'invalid' },
    },
    { payload: { ...event.payload, reason: 'SETTLED' } },
    { payload: { ...event.payload, transactionType: 'TOP_UP' } },
    { payload: { ...event.payload, businessLine: 'invalid' } },
    { payload: { ...event.payload, refusedAt: 'invalid' } },
    { payload: { ...event.payload, refusedBy: ' ' } },
    { payload: { ...event.payload, journalId: 'JRN_' + ulid() } },
    { payload: { ...event.payload, grossAmountMinor: '9007199254740993' } },
  ])('rejects mismatched scope, source or refusal facts %#', (overrides) => {
    expect(() => decideIntake({ ...event, ...overrides }, source, rules)).toThrow(PoisonEventError);
  });
});

describe('reward grant intake', () => {
  const rules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['rewards'] }),
  );
  const event = rewardGranted('ORG-ONE', 'USR-ONE');
  const source = { topic: 'rasta.economic.v1', partition: 0 };

  it('keeps one opaque subject on replay without retaining grant details', () => {
    const first = decideIntake(event, source, rules);
    const replay = decideIntake(
      { ...event, eventId: ulid() },
      { ...source, topic: source.topic + '.retry' },
      rules,
    );
    if (first.kind !== 'INTENT' || replay.kind !== 'INTENT')
      throw new Error('expected grant intents');
    expect(first.intent).toMatchObject({
      ruleKey: 'reward.granted',
      sourcePartitionKey: event.aggregateId,
      subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
      dedupeKey: replay.intent.dedupeKey,
    });
    expect(first.intent.contextData).toEqual({});
    expect(first.rule.matchesRecipient?.(first.intent, 'USR-ONE', ['DRIVER'])).toBe(true);
    expect(first.rule.matchesRecipient?.(first.intent, 'USR-TWO', ['DRIVER'])).toBe(false);
    expect(first.rule.matchesRecipient?.(first.intent, 'USR-ONE', ['DRIVER', 'AUDITOR'])).toBe(
      false,
    );
    expect(
      first.rule.matchesRecipient?.({ ...first.intent, organizationId: 'ORG-TWO' }, 'USR-ONE', [
        'DRIVER',
      ]),
    ).toBe(false);
  });

  it.each([
    { tenantId: 'ORG-TWO' },
    { producer: 'other-service' },
    { aggregateType: 'PaymentIntent' },
    { aggregateId: 'RWD_' + ulid() },
    { streamKey: 'RWD_' + ulid() },
    { streamSeq: undefined },
    { eventVersion: 2 },
    { payload: { ...event.payload, userId: 'invalid' } },
    { payload: { ...event.payload, userId: undefined } },
  ])('refuses invalid grant identity or origin %#', (overrides) => {
    expect(() => decideIntake({ ...event, ...overrides }, source, rules)).toThrow(PoisonEventError);
  });

  it('rejects a foreign topic and ignores grants for parts-only deployments', () => {
    expect(() => decideIntake(event, delivery, rules)).toThrow(PoisonEventError);
    const parts = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    expect(decideIntake(event, source, parts)).toEqual({ kind: 'IGNORED' });
  });
});

describe('reward rule receipts', () => {
  const rules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['rewards'] }),
  );
  const source = { topic: 'rasta.economic.v1', partition: 0 };
  const ruleId = 'RWR_' + ulid();
  const edit = rewardRuleChanged('ORG-ONE', 'USR-ONE', ruleId, 2);
  const { before, after } = edit.payload;

  it.each([
    [1, 'DRAFT_CREATED', 'پیش‌نویس قاعدهٔ پاداش خرید ثبت شد و غیرفعال است.'],
    [2, 'DRAFT_UPDATED', 'پیش‌نویس قاعدهٔ پاداش خرید ویرایش شد و همچنان غیرفعال است.'],
  ] as const)(
    'projects only a trusted purchase draft notice for sequence %i',
    (seq, notice, body) => {
      const event = rewardRuleChanged('ORG-ONE', 'USR-ONE', ruleId, seq);
      const decision = decideIntake(
        { ...event, payload: { ...event.payload, notice: 'ACTIVATED', userId: 'USR-TWO' } },
        source,
        rules,
      );
      if (decision.kind !== 'INTENT') throw new Error('Expected a rule receipt');
      const { intent, rule } = decision;
      expect(intent).toMatchObject({
        organizationId: 'ORG-ONE',
        ruleKey: 'reward.rule-changed',
        subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
        sourcePartitionKey: ruleId,
        sourceStreamSeq: BigInt(seq),
      });
      expect(intent.contextData).toEqual({ notice });
      expect(renderInApp(rule.template, intent.contextData)).toEqual({
        title: 'رسید تغییر قاعدهٔ پاداش',
        body,
        actionPath: '/rewards/rules',
      });
      const matches = rule.matchesRecipient!;
      expect(matches(intent, 'USR-ONE', ['SYSTEM_ADMIN'])).toBe(true);
      expect(matches(intent, 'USR-TWO', ['SYSTEM_ADMIN'])).toBe(false);
      expect(matches(intent, 'USR-ONE', ['ORGANIZATION_ADMIN'])).toBe(false);
      expect(matches(intent, 'USR-ONE', ['SYSTEM_ADMIN', 'AUDITOR'])).toBe(false);
      expect(matches({ ...intent, organizationId: 'ORG-TWO' }, 'USR-ONE', ['SYSTEM_ADMIN'])).toBe(
        false,
      );
    },
  );

  it.each([
    [null, 'ACTIVE', 'قاعدهٔ پاداش ثبت شد.'],
    ['ACTIVE', 'ACTIVE', 'قاعدهٔ پاداش ویرایش شد.'],
    ['INACTIVE', 'ACTIVE', 'قاعدهٔ پاداش فعال شد.'],
    ['ACTIVE', 'INACTIVE', 'قاعدهٔ پاداش غیرفعال شد.'],
  ])('describes a non-purchase change from %s to %s without exposing terms', (from, to, body) => {
    const terms = { ...after, triggerEvent: 'USAGE_RECORDED', creditPerPointMinor: '45678901' };
    const event = rewardRuleChanged('ORG-ONE', 'USR-ONE', ruleId, from ? 2 : 1);
    const payload = {
      ...event.payload,
      before: from ? { ...terms, status: from } : null,
      after: { ...terms, status: to },
    };
    const decision = decideIntake({ ...event, payload }, source, rules);
    if (decision.kind !== 'INTENT') throw new Error('Expected a rule receipt');
    const { intent, rule } = decision;
    const rendered = renderInApp(rule.template, intent.contextData);
    expect(rendered.body).toBe(body);
    const visible = JSON.stringify([intent.contextData, rendered]);
    for (const value of [
      ruleId,
      'USR-ONE',
      'private-',
      '98765',
      '76543',
      '45678901',
      '2026-10-01',
    ]) {
      expect(visible).not.toContain(value);
    }
  });

  it('ignores platform rules and disabled rewards even on the shared economic topic', () => {
    const parts = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    expect(decideIntake(edit, source, parts)).toEqual({ kind: 'IGNORED' });
    for (const seq of [1, 2]) {
      const global = rewardRuleChanged(null, 'USR-ONE', ruleId, seq);
      expect(decideIntake(global, source, rules)).toEqual({ kind: 'IGNORED' });
    }
  });

  it('checks both snapshots against the envelope and never trusts a top-level tenant', () => {
    const foreign = rewardRuleChanged('ORG-TWO', 'USR-ONE', ruleId, 2);
    const payload = { ...foreign.payload, organizationId: 'ORG-ONE' };
    expect(() => decideIntake({ ...edit, payload }, source, rules)).toThrow(
      POISON_REASONS.TENANT_MISMATCH,
    );
    expect(() => decideIntake(edit, delivery, rules)).toThrow(POISON_REASONS.PAYLOAD_INVALID);
  });

  it.each([
    { before: { ...before, organizationId: 'ORG-TWO' } },
    { before: { ...before, organizationId: null } },
    { after: { ...after, organizationId: 'ORG-TWO' } },
    { after: { ...after, organizationId: null } },
    { after: { ...after, organizationId: undefined } },
    { before: { ...before, triggerEvent: 'MAINTENANCE_COMPLETED' } },
    { after: { ...after, status: 'ACTIVE' } },
    { after: { ...after, creditPerPointMinor: '45678901' } },
    { after: { ...after, rewardType: 'CASHBACK' } },
    { before: null },
    { change: 'CREATED' },
    { change: 'ACTIVATED' },
    { changedAt: 'invalid' },
    { changedBy: 'private-actor' },
    { ruleId: 'RWR_private-rule' },
  ])('rejects incoherent rule changes without leaking payload values %#', (fields) => {
    const payload = { ...edit.payload, ...fields };
    const decide = (): unknown => decideIntake({ ...edit, payload }, source, rules);
    expect(decide).toThrow(POISON_REASONS.PAYLOAD_INVALID);
    expect(decide).not.toThrow(/private-|45678901|USR-ONE|ORG-TWO/);
  });

  it.each([
    { tenantId: undefined },
    { producer: 'other-service' },
    { eventVersion: 2 },
    { aggregateType: 'Reward' },
    { aggregateId: 'RWR_' + ulid() },
    { streamKey: 'RWR_' + ulid() },
    { streamSeq: undefined },
    { streamSeq: 0 },
    { streamSeq: 1.5 },
    { streamSeq: Number.MAX_SAFE_INTEGER + 1 },
  ])('rejects an invalid source or stream %#', (overrides) => {
    expect(() => decideIntake({ ...edit, ...overrides }, source, rules)).toThrow(PoisonEventError);
  });
});

describe.each([
  {
    event: participationRuleChanged('ORG-ONE', 'USR-ONE', 2),
    prefix: 'PRL_',
    ruleKey: 'reward.participation-rule-changed',
    title: 'رسید ثبت قاعدهٔ مشارکت',
    body: 'نسخهٔ جدید قاعدهٔ امتیاز مشارکت ثبت شد.',
  },
  {
    event: recognitionRuleChanged('ORG-ONE', 'USR-ONE', 2),
    prefix: 'RCR_',
    ruleKey: 'reward.recognition-rule-changed',
    title: 'رسید ثبت قاعدهٔ سطح و نشان‌ها',
    body: 'نسخهٔ جدید قاعدهٔ سطح و نشان‌ها ثبت شد.',
  },
])('$event.eventName receipts', ({ event, prefix, ruleKey, title, body }) => {
  const rules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['rewards'] }),
  );
  const source = { topic: 'rasta.economic.v1', partition: 0 };
  const { payload } = event;
  const { after } = payload;

  it('keeps only the acting tenant, rule and actor for a static private receipt', () => {
    const decision = decideIntake(event, source, rules);
    if (decision.kind !== 'INTENT') throw new Error('Expected a rule receipt');
    const { intent, rule } = decision;
    expect(rule.payloadSchema.parse(event)).toEqual({
      organizationId: 'ORG-ONE',
      ruleId: payload.ruleId,
      changedBy: 'USR-ONE',
    });
    expect(intent).toMatchObject({
      organizationId: 'ORG-ONE',
      ruleKey,
      subjectType: event.aggregateType,
      sourcePartitionKey: payload.ruleId,
      subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(intent.contextData).toEqual({});
    expect(renderInApp(rule.template, intent.contextData)).toEqual({
      title,
      body,
      actionPath: '/rewards/rules',
    });
    const matches = rule.matchesRecipient!;
    expect(matches(intent, 'USR-ONE', ['SYSTEM_ADMIN'])).toBe(true);
    expect(matches(intent, 'USR-TWO', ['SYSTEM_ADMIN'])).toBe(false);
    expect(matches({ ...intent, organizationId: 'ORG-TWO' }, 'USR-ONE', ['SYSTEM_ADMIN'])).toBe(
      false,
    );
    expect(
      matches({ ...intent, sourcePartitionKey: prefix + ulid() }, 'USR-ONE', ['SYSTEM_ADMIN']),
    ).toBe(false);
  });

  it.each([
    { tenantId: undefined },
    { tenantId: 'private-tenant' },
    { actor: undefined },
    { actor: { type: 'SERVICE', id: 'USR-ONE' } },
    { actor: { type: 'USER', id: 'USR-TWO' } },
    { anonymous: true },
    { producer: 'other-service' },
    { eventVersion: 2 },
    { aggregateType: 'RewardRule' },
    { aggregateId: prefix + ulid() },
    { streamKey: prefix + ulid() },
    { streamSeq: undefined },
    { streamSeq: 0 },
  ] as const)('rejects missing or inconsistent provenance %#', (overrides) => {
    const decide = (): unknown => decideIntake({ ...event, ...overrides }, source, rules);
    expect(decide).toThrow(PoisonEventError);
    expect(decide).not.toThrow(/private-|USR-ONE|USR-TWO/);
  });

  it('rejects a different source topic', () => {
    expect(() => decideIntake(event, delivery, rules)).toThrow(POISON_REASONS.PAYLOAD_INVALID);
  });

  it.each([
    { organizationId: 'ORG-TWO' },
    { after: { ...after, organizationId: 'ORG-TWO' } },
    { before: { ...payload.before, organizationId: 'ORG-TWO' } },
    { changedBy: undefined },
    { changedBy: 'USR-TWO' },
    { changedAt: 'private-date' },
    { ruleId: prefix + 'private-rule' },
    { change: 'UPDATED' },
    { before: null },
    { before: after },
    ...('contributions' in after
      ? [
          { after: { ...after, windowDays: 0 } },
          { after: { ...after, contributions: [] } },
          { after: { ...after, contributions: [{ ...after.contributions[0], weight: -98765 }] } },
        ]
      : [
          { after: { ...after, basis: 'private-basis' } },
          { after: { ...after, levels: [], badges: [] } },
          { after: { ...after, levels: [{ ...after.levels[0], rank: 0 }] } },
          { after: { ...after, badges: [{ ...after.badges[0], threshold: -76543 }] } },
          { after: { ...after, levels: [{ ...after.levels[0], organizationId: 'ORG-TWO' }] } },
        ]),
  ])('refuses substituted or malformed snapshots without disclosing terms %#', (fields) => {
    const decide = (): unknown =>
      decideIntake({ ...event, payload: { ...payload, ...fields } }, source, rules);
    expect(decide).toThrow(POISON_REASONS.PAYLOAD_INVALID);
    expect(decide).not.toThrow(
      /private-|98765|76543|ORDER_COMPLETED|PRIVATE_BADGE|USR-ONE|USR-TWO|ORG-TWO/,
    );
  });
});

it.each(['levels', 'badges'] as const)(
  'accepts the first unlabelled recognition version without %s',
  (empty) => {
    const event = recognitionRuleChanged('ORG-ONE', 'USR-ONE', 1);
    const after = { ...event.payload.after, [empty]: [], label: null };
    const decision = decideIntake(
      { ...event, payload: { ...event.payload, after } },
      { topic: 'rasta.economic.v1', partition: 0 },
      rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['rewards'] })),
    );
    expect(decision).toMatchObject({
      kind: 'INTENT',
      intent: { ruleKey: 'reward.recognition-rule-changed', organizationId: 'ORG-ONE' },
    });
  },
);

describe('reward level intake', () => {
  const rules = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['rewards'] }),
  );
  const source = { topic: 'rasta.economic.v1', partition: 0 };
  const event = rewardLevelChanged('ORG-ONE', 'USR-ONE', null, 'private-first', 1);

  it('binds an opaque subject to one tenant member and deduplicates per balance sequence', () => {
    const first = decideIntake(event, source, rules);
    const replay = decideIntake(
      { ...event, eventId: ulid() },
      { ...source, topic: source.topic + '.retry' },
      rules,
    );
    const next = decideIntake(
      rewardLevelChanged('ORG-ONE', 'USR-ONE', 'private-first', 'private-next', 2),
      source,
      rules,
    );
    if (first.kind !== 'INTENT' || replay.kind !== 'INTENT' || next.kind !== 'INTENT')
      throw new Error('expected level intents');
    expect(first.intent).toMatchObject({
      ruleKey: 'reward.level-changed',
      subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
      sourcePartitionKey: 'ORG-ONE:USR-ONE',
      dedupeKey: replay.intent.dedupeKey,
    });
    expect(first.intent.contextData).toEqual({});
    expect(next.intent.contextData).toEqual({});
    expect(next.intent.subjectId).toBe(first.intent.subjectId);
    expect(next.intent.dedupeKey).not.toBe(first.intent.dedupeKey);
    const matches = first.rule.matchesRecipient!;
    expect(matches(first.intent, 'USR-ONE', ['DRIVER'])).toBe(true);
    expect(matches(first.intent, 'USR-TWO', ['ORGANIZATION_ADMIN'])).toBe(false);
    expect(matches(first.intent, 'USR-ONE', ['DRIVER', 'AUDITOR'])).toBe(false);
    expect(matches({ ...first.intent, organizationId: 'ORG-TWO' }, 'USR-ONE', ['DRIVER'])).toBe(
      false,
    );
  });

  it.each([
    ['Gold', 'Gold'],
    [' Gold ', 'Gold'],
    ['e\u0301', 'é'],
  ])('accepts distinct ranks with equivalent labels %s and %s', (from, to) => {
    const change = rewardLevelChanged('ORG-ONE', 'USR-ONE', from, to, 2, 100);
    const decision = decideIntake(change, source, rules);
    if (decision.kind !== 'INTENT') throw new Error('Expected a level intent');
    expect(decision.intent.ruleKey).toBe('reward.level-changed');
    expect(decision.intent.contextData).toEqual({});
  });

  it.each([
    { from: undefined },
    { from: ' ' },
    { from: 1 },
    { to: null },
    { to: '  ' },
    { to: undefined },
    { userId: 'USR-TWO' },
    { userId: 'invalid' },
    { organizationId: 'ORG-TWO' },
    { totalPoints: -1 },
    { totalPoints: 1.1 },
    { changedAt: 'invalid' },
  ])('refuses malformed transitions or mismatched identities %#', (fields) => {
    expect(() =>
      decideIntake({ ...event, payload: { ...event.payload, ...fields } }, source, rules),
    ).toThrow(PoisonEventError);
  });

  it.each([
    { tenantId: 'ORG-TWO' },
    { producer: 'other-service' },
    { eventVersion: 2 },
    { aggregateType: 'Reward' },
    { aggregateId: 'ORG-ONE:USR-TWO' },
    { streamKey: 'ORG-TWO:USR-ONE' },
    { streamSeq: undefined },
    { streamSeq: 0 },
    { streamSeq: 1.5 },
    { streamSeq: Number.MAX_SAFE_INTEGER + 1 },
  ])('refuses invalid level change origin or sequence %#', (fields) => {
    expect(() => decideIntake({ ...event, ...fields }, source, rules)).toThrow(PoisonEventError);
  });
});

function envelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    eventId: ulid(),
    eventName: 'INSURANCE_EXPIRING',
    eventVersion: 1,
    occurredAt: '2026-09-17T06:00:00.000Z',
    producer: 'asset-service',
    producerVersion: '0.1.0',
    aggregateType: 'InsurancePolicy',
    aggregateId: 'POL_1',
    tenantId: 'ORG_A',
    correlationId: 'COR_1',
    causationId: 'CAU_1',
    payload: {
      assetId: 'AST-SEED-1',
      organizationId: 'ORG_A',
      policyId: 'POL_1',
      insurerName: 'Insurer',
      validTo: '2026-10-17T00:00:00.000Z',
      daysRemaining: 25,
    },
    ...overrides,
  };
}

describe('intake decision', () => {
  it('ignores an event no rule claims, writing nothing', () => {
    expect(decideIntake(envelope({ eventName: 'MAINTENANCE_CREATED' }), delivery)).toEqual({
      kind: 'IGNORED',
    });
  });

  it('names the original topic as the source of a record replayed on <topic>.retry (D-039)', () => {
    const decision = decideIntake(
      envelope({ streamKey: 'POL_1', streamSeq: 42 }),
      Object.freeze({ topic: 'rasta.insurance.v1.retry', partition: 1 }),
    );
    if (decision.kind !== 'INTENT') throw new Error('expected an intent');
    expect(decision.intent.sourceTopic).toBe('rasta.insurance.v1');
  });

  it('describes a full intent for a supported event', () => {
    const source = envelope({ streamKey: 'POL_1', streamSeq: 42 });
    const decision = decideIntake(source, delivery);
    if (decision.kind !== 'INTENT') throw new Error('expected an intent');

    const { intent } = decision;
    expect(intent.id).toMatch(new RegExp(`^${ID_PREFIX.intent}_`));
    expect(intent.organizationId).toBe('ORG_A');
    expect(intent.sourceEventId).toBe(source.eventId);
    expect(intent.sourceEventName).toBe('INSURANCE_EXPIRING');
    expect(intent.sourceTopic).toBe('rasta.insurance.v1');
    expect(intent.sourcePartitionKey).toBe('POL_1');
    expect(intent.sourceStreamSeq).toBe(42n);
    expect(intent.occurredAt.toISOString()).toBe('2026-09-17T06:00:00.000Z');
    expect(intent.correlationId).toBe('COR_1');
    expect(intent.causationId).toBe('CAU_1');
    expect(intent.ruleKey).toBe('insurance.expiring');
    expect(intent.templateKey).toBe('insurance.expiring.in-app');
    expect(intent.severity).toBe('WARNING');
    expect(intent.classification).toBe('ROUTINE');
    expect(intent.subjectType).toBe('InsurancePolicy');
    expect(intent.subjectId).toBe('POL_1');
    expect(intent.dedupeKey).toMatch(/^[0-9a-f]{64}$/);
    expect(intent.contextData).toEqual({
      assetId: 'AST-SEED-1',
      policyId: 'POL_1',
      insurerName: 'Insurer',
      validTo: '2026-10-17T00:00:00.000Z',
      daysRemaining: 25,
    });
    // organizationId is on the row, not in the context.
    expect(intent.contextData).not.toHaveProperty('organizationId');
    expect(intent.droppedContextKeys).toEqual(['organizationId']);
  });

  it('falls back to the aggregate id as the partition key and null sequence', () => {
    const decision = decideIntake(envelope(), delivery);
    if (decision.kind !== 'INTENT') throw new Error('expected an intent');
    expect(decision.intent.sourcePartitionKey).toBe('POL_1');
    expect(decision.intent.sourceStreamSeq).toBeNull();
    expect(decision.intent.causationId).toBe('CAU_1');
  });

  it('gives two distinct events about one fact in one band the same dedupe key', () => {
    // The 120-emission property at the envelope level: different eventId,
    // different occurredAt, same policy, same band → same key.
    const first = decideIntake(envelope({ eventId: ulid() }), delivery);
    const second = decideIntake(
      envelope({
        eventId: ulid(),
        occurredAt: '2026-09-17T12:00:00.000Z',
        payload: { ...(envelope().payload as object), daysRemaining: 20 },
      }),
      delivery,
    );
    if (first.kind !== 'INTENT' || second.kind !== 'INTENT') throw new Error('expected intents');
    expect(first.intent.sourceEventId).not.toBe(second.intent.sourceEventId);
    expect(first.intent.dedupeKey).toBe(second.intent.dedupeKey);
  });

  it('distinguishes an expiry warning from its reminder and deduplicates replayed expiry facts', () => {
    const policyId = `INS_${ulid()}`;
    const context = {
      assetId: 'AST-SEED-1',
      coverage: 'THIRD_PARTY',
      validTo: '2026-10-17T00:00:00.000Z',
    };
    const policy = { ...context, policyId, organizationId: 'ORG-SEED-1' };
    const reminder = envelope({
      aggregateId: policyId,
      tenantId: policy.organizationId,
      payload: { ...policy, insurerName: 'Insurer', daysRemaining: 30 },
    });
    const expiry = envelope({
      eventName: 'INSURANCE_EXPIRED',
      occurredAt: '2026-10-17T06:00:00.000Z',
      aggregateId: policyId,
      tenantId: policy.organizationId,
      payload: { ...policy, insurerName: 'Insurer' },
    });
    const earlier = decideIntake(reminder, delivery);
    const expired = decideIntake(expiry, delivery);
    const replay = decideIntake(
      { ...expiry, eventId: ulid(), occurredAt: '2026-10-18T06:00:00.000Z' },
      delivery,
    );
    if (earlier.kind !== 'INTENT' || expired.kind !== 'INTENT' || replay.kind !== 'INTENT') {
      throw new Error('expected intents');
    }

    expect(earlier.intent.subjectId).toBe(policyId);
    expect(expired.intent).toMatchObject({
      organizationId: policy.organizationId,
      subjectId: policyId,
      sourceEventName: 'INSURANCE_EXPIRED',
      ruleKey: 'insurance.expired',
      templateKey: 'insurance.expired.in-app',
      severity: 'WARNING',
    });
    expect(expired.intent.contextData).toStrictEqual(context);
    expect(expired.intent.dedupeKey).not.toBe(earlier.intent.dedupeKey);
    expect(replay.intent.sourceEventId).not.toBe(expired.intent.sourceEventId);
    expect(replay.intent.dedupeKey).toBe(expired.intent.dedupeKey);
  });

  describe('payment reconciliation resolution', () => {
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const paymentDelivery = { topic: 'rasta.economic.v1', partition: 0 };
    const paymentIntentId = 'PAY_TEST_1';
    const payload = {
      organizationId: 'ORG_A',
      paymentIntentId,
      simulated: true,
      kind: 'REFUND',
      marker: 'REFUND_UNKNOWN',
      providerRefund: 'NOT_FOUND',
      resolution: 'REFUND_NOT_REACHED',
      resolvedAt: '2026-09-17T06:00:00.000Z',
    };
    const source = envelope({
      eventName: 'PAYMENT_RECONCILIATION_RESOLVED',
      producer: 'economic-service',
      aggregateType: 'PaymentIntent',
      aggregateId: paymentIntentId,
      streamKey: paymentIntentId,
      streamSeq: 42,
      payload,
    });

    it('shares a dedupe key and source topic across original and retry deliveries', () => {
      const original = decideIntake(source, paymentDelivery, rules);
      const retry = decideIntake(source, { topic: 'rasta.economic.v1.retry', partition: 1 }, rules);
      if (original.kind !== 'INTENT' || retry.kind !== 'INTENT')
        throw new Error('expected intents');

      expect(retry.intent.dedupeKey).toBe(original.intent.dedupeKey);
      expect(retry.intent.sourceTopic).toBe(paymentDelivery.topic);
    });

    it('gives distinct stream sequences separate dedupe keys for the same payment and resolution', () => {
      const first = decideIntake(source, paymentDelivery, rules);
      const next = decideIntake(
        { ...source, eventId: ulid(), streamSeq: 43 },
        paymentDelivery,
        rules,
      );
      if (first.kind !== 'INTENT' || next.kind !== 'INTENT') throw new Error('expected intents');

      expect(first.intent.sourceStreamSeq).toBe(42n);
      expect(next.intent.sourceStreamSeq).toBe(43n);
      expect(next.intent.dedupeKey).not.toBe(first.intent.dedupeKey);
    });

    it('keeps only the resolution in notification context', () => {
      const decision = decideIntake(source, paymentDelivery, rules);
      if (decision.kind !== 'INTENT') throw new Error('expected an intent');

      expect(decision.intent.organizationId).toBe('ORG_A');
      expect(decision.intent.contextData).toStrictEqual({ resolution: 'REFUND_NOT_REACHED' });
    });

    it('ignores a resolution with nothing to reconcile', () => {
      const noOp = {
        ...source,
        payload: {
          ...payload,
          marker: null,
          providerRefund: null,
          resolution: 'NOTHING_TO_RECONCILE',
        },
      };

      expect(decideIntake(noOp, paymentDelivery, rules)).toEqual({ kind: 'IGNORED' });
    });
  });

  it('gives a new band a new dedupe key', () => {
    const wide = decideIntake(envelope(), delivery);
    const narrow = decideIntake(
      envelope({ payload: { ...(envelope().payload as object), daysRemaining: 3 } }),
      delivery,
    );
    if (wide.kind !== 'INTENT' || narrow.kind !== 'INTENT') throw new Error('expected intents');
    expect(wide.intent.dedupeKey).not.toBe(narrow.intent.dedupeKey);
  });

  describe('poison', () => {
    it('refuses an envelope with no tenant', () => {
      const { tenantId: _omitted, ...withoutTenant } = envelope();
      expect(() => decideIntake(withoutTenant as EventEnvelope, delivery)).toThrow(
        PoisonEventError,
      );
      try {
        decideIntake(withoutTenant as EventEnvelope, delivery);
      } catch (error) {
        expect((error as PoisonEventError).reason).toBe(POISON_REASONS.MISSING_TENANT);
      }
    });

    it('refuses a payload that fails the rule schema, naming paths and never values', () => {
      const bad = envelope({
        payload: { assetId: 'AST-SEED-1', daysRemaining: 'seven', secret: 'hunter2' },
      });
      let caught: PoisonEventError | undefined;
      try {
        decideIntake(bad, delivery);
      } catch (error) {
        caught = error as PoisonEventError;
      }
      expect(caught).toBeInstanceOf(PoisonEventError);
      expect(caught?.reason).toBe(POISON_REASONS.PAYLOAD_INVALID);
      expect(caught?.message).toContain('daysRemaining');
      expect(caught?.message).not.toContain('hunter2');
      expect(caught?.message).not.toContain('seven');
    });

    it('refuses a payload whose organization disagrees with the envelope tenant', () => {
      const crossed = envelope({
        payload: { ...(envelope().payload as object), organizationId: 'ORG_B' },
      });
      expect(() => decideIntake(crossed, delivery)).toThrow(/different organization/);
      try {
        decideIntake(crossed, delivery);
      } catch (error) {
        expect((error as PoisonEventError).reason).toBe(POISON_REASONS.TENANT_MISMATCH);
      }
    });
  });

  it('prefixes every id it mints', () => {
    for (const kind of Object.keys(ID_PREFIX) as (keyof typeof ID_PREFIX)[]) {
      expect(newId(kind)).toMatch(new RegExp(`^${ID_PREFIX[kind]}_[0-9A-HJKMNP-TV-Z]{26}$`));
    }
  });
});
