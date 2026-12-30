import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseProvinceProfile } from '@rasta/config';
import { ulid } from 'ulid';
import { z } from 'zod';
import { inventoryOperatorRoles } from '../config/inventory-roles';
import { returnInspected } from '../../test/return-inspected';
import { cancellationCases, returnReceipts } from '../../test/return-receipts';
import { decideIntake, PoisonEventError } from '../intake/intake';
import { CHANNEL_DEFAULTS } from '../preferences/defaults';
import { resolvePreference } from '../preferences/precedence';
import { preferenceInputSchema } from '../preferences/preferences.dto';
import {
  FUNDS_HELD_RULE,
  FUNDS_RELEASED_RULE,
  INSPECTION_EXPIRING_RULE,
  INSURANCE_EXPIRED_RULE,
  INSURANCE_RECORDED_RULE,
  INSURANCE_CLAIM_OPENED_RULE,
  INSURANCE_CLAIM_DOCUMENT_ATTACHED_RULE,
  INSURANCE_CLAIM_REVIEW_STARTED_RULE,
  INSURANCE_CLAIM_DECIDED_RULE,
  INSURANCE_CLAIM_SETTLEMENT_RECORDED_RULE,
  INSURANCE_EXPIRING_RULE,
  MAINTENANCE_DUE_RULE,
  OFFER_PUBLISHED_RULE,
  OFFER_UPDATED_RULE,
  ORDER_CANCELLED_RULE,
  ORDER_CANCELLED_SUPPLIER_RULE,
  ORDER_COMPLETED_RULE,
  ORDER_COMPLETED_SUPPLIER_RULE,
  ORDER_CONFIRMED_RULE,
  ORDER_CONFIRMED_SUPPLIER_RULE,
  ORDER_CREATED_RULE,
  ORDER_CREATED_SUPPLIER_RULE,
  ORDER_DISPUTED_RULE,
  ORDER_DISPUTED_SUPPLIER_RULE,
  ORDER_DISPUTE_RESOLVED_RULE,
  ORDER_DISPUTE_RESOLVED_SUPPLIER_RULE,
  ORDER_FAILED_RULE,
  ORDER_FAILED_SUPPLIER_RULE,
  ORDER_FULFILLED_RULE,
  ORDER_FULFILLED_SUPPLIER_RULE,
  ORDER_FUNDS_HELD_RULE,
  ORDER_FUNDS_HELD_SUPPLIER_RULE,
  ORDER_RECEIPT_CONFIRMED_RULE,
  ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE,
  ORDER_SETTLEMENT_FAILED_RULE,
  ORDER_SETTLEMENT_FAILED_SUPPLIER_RULE,
  ORDER_SETTLEMENT_STARTED_RULE,
  ORDER_SETTLEMENT_STARTED_SUPPLIER_RULE,
  PAYMENT_AUTHORIZED_RULE,
  PAYMENT_CAPTURE_UNRECONCILED_RULE,
  PAYMENT_COMPLETED_RULE,
  PAYMENT_FAILED_RULE,
  PAYMENT_RECONCILIATION_ESCALATED_RULE,
  PAYMENT_RECONCILIATION_RESOLVED_RULE,
  PAYMENT_REFUNDED_RULE,
  PAYMENT_REFUND_FAILED_RULE,
  PAYMENT_REFUND_UNRECONCILED_RULE,
  PURCHASE_ORDER_ISSUED_RULE,
  QUOTATION_SUBMITTED_RULE,
  RETURN_AUTHORIZED_RULE,
  RETURN_AUTHORIZED_SUPPLIER_RULE,
  RETURN_CANCELLED_RULE,
  RETURN_CANCELLED_SUPPLIER_RULE,
  RETURN_INSPECTED_RULE,
  RETURN_INSPECTED_SUPPLIER_RULE,
  RETURN_IN_TRANSIT_RULE,
  RETURN_IN_TRANSIT_SUPPLIER_RULE,
  RETURN_RECEIVED_RULE,
  RETURN_RECEIVED_SUPPLIER_RULE,
  RETURN_REJECTED_RULE,
  RETURN_REJECTED_SUPPLIER_RULE,
  RETURN_REQUESTED_RULE,
  RETURN_REQUESTED_SUPPLIER_RULE,
  RETURN_RESOLVED_RULE,
  RETURN_RESOLVED_SUPPLIER_RULE,
  REVIEW_SUBMITTED_RULE,
  RFQ_CANCELLED_RULE,
  RFQ_ISSUED_RULE,
  REWARD_GRANTED_RULE,
  REWARD_LEVEL_CHANGED_RULE,
  REWARD_RULE_CHANGED_RULE,
  PARTICIPATION_RULE_CHANGED_RULE,
  RECOGNITION_RULE_CHANGED_RULE,
  RULES_BY_EVENT,
  RULES_BY_KEY,
  rulesByKey,
  ruleForEvent,
  ruleForKey,
  rulesForProfile,
  SETTLEMENT_COMPLETED_PAYEE_RULE,
  SETTLEMENT_COMPLETED_RULE,
  SETTLEMENT_REFUSED_RULE,
  SHIPMENT_DISPATCHED_RULE,
  STOCK_RESERVATION_EXPIRED_RULE,
  subscribedTopics,
  SUPPLIER_QUALIFIED_RULE,
  SUPPLIER_REJECTED_RULE,
  SUPPLIER_REINSTATED_RULE,
  SUPPLIER_SUSPENDED_RULE,
  TEMPLATE_CATALOGUE_VERSION,
  WALLET_OPENED_RULE,
  type NotificationRule,
} from './rules';
import { emailTemplateForRule } from '../channels/email-templates';
import { renderInApp, RenderError } from './render';

/**
 * The rule catalogue's contract — with itself, and with the producers whose
 * payloads it reads.
 *
 * Producer schemas cannot be imported (AGENTS.md A-02), so the second half of
 * this file reads the producers' source text and checks the field names this
 * catalogue depends on are still declared there. A rename upstream fails here
 * at unit-test speed rather than as a poison event in a dead-letter topic.
 */

const REPO_ROOT = join(__dirname, '..', '..', '..', '..');

function producerSource(relative: string): string {
  return readFileSync(join(REPO_ROOT, 'services', relative), 'utf8');
}

/** Producer contracts describe the input. Templates only see the projected output. */
function declaredObject(rule: NotificationRule, side: 'in' | 'out'): z.ZodObject {
  let schema: unknown = rule.payloadSchema;
  while (schema instanceof z.ZodPipe) schema = schema[side];
  if (!(schema instanceof z.ZodObject))
    throw new Error(`Missing ${side} schema for ${rule.ruleKey}`);
  return schema;
}

function declaredKeys(rule: NotificationRule, side: 'in' | 'out' = 'in'): string[] {
  return Object.keys(declaredObject(rule, side).shape);
}

const RULES = [
  FUNDS_HELD_RULE,
  FUNDS_RELEASED_RULE,
  INSURANCE_EXPIRING_RULE,
  INSURANCE_EXPIRED_RULE,
  INSURANCE_RECORDED_RULE,
  INSURANCE_CLAIM_OPENED_RULE,
  INSURANCE_CLAIM_DOCUMENT_ATTACHED_RULE,
  INSURANCE_CLAIM_REVIEW_STARTED_RULE,
  INSURANCE_CLAIM_DECIDED_RULE,
  INSURANCE_CLAIM_SETTLEMENT_RECORDED_RULE,
  INSPECTION_EXPIRING_RULE,
  MAINTENANCE_DUE_RULE,
  OFFER_PUBLISHED_RULE,
  OFFER_UPDATED_RULE,
  ORDER_CANCELLED_RULE,
  ORDER_CANCELLED_SUPPLIER_RULE,
  ORDER_COMPLETED_RULE,
  ORDER_COMPLETED_SUPPLIER_RULE,
  ORDER_CONFIRMED_RULE,
  ORDER_CONFIRMED_SUPPLIER_RULE,
  ORDER_CREATED_RULE,
  ORDER_CREATED_SUPPLIER_RULE,
  ORDER_DISPUTED_RULE,
  ORDER_DISPUTED_SUPPLIER_RULE,
  ORDER_DISPUTE_RESOLVED_RULE,
  ORDER_DISPUTE_RESOLVED_SUPPLIER_RULE,
  ORDER_FAILED_RULE,
  ORDER_FAILED_SUPPLIER_RULE,
  ORDER_FULFILLED_RULE,
  ORDER_FULFILLED_SUPPLIER_RULE,
  ORDER_FUNDS_HELD_RULE,
  ORDER_FUNDS_HELD_SUPPLIER_RULE,
  ORDER_RECEIPT_CONFIRMED_RULE,
  ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE,
  ORDER_SETTLEMENT_FAILED_RULE,
  ORDER_SETTLEMENT_FAILED_SUPPLIER_RULE,
  ORDER_SETTLEMENT_STARTED_RULE,
  ORDER_SETTLEMENT_STARTED_SUPPLIER_RULE,
  PAYMENT_AUTHORIZED_RULE,
  PAYMENT_COMPLETED_RULE,
  PAYMENT_FAILED_RULE,
  PAYMENT_REFUND_UNRECONCILED_RULE,
  PAYMENT_CAPTURE_UNRECONCILED_RULE,
  PAYMENT_RECONCILIATION_ESCALATED_RULE,
  PAYMENT_RECONCILIATION_RESOLVED_RULE,
  PAYMENT_REFUNDED_RULE,
  PAYMENT_REFUND_FAILED_RULE,
  RETURN_AUTHORIZED_RULE,
  RETURN_AUTHORIZED_SUPPLIER_RULE,
  RETURN_CANCELLED_RULE,
  RETURN_CANCELLED_SUPPLIER_RULE,
  RETURN_INSPECTED_RULE,
  RETURN_INSPECTED_SUPPLIER_RULE,
  RETURN_IN_TRANSIT_RULE,
  RETURN_IN_TRANSIT_SUPPLIER_RULE,
  RETURN_RECEIVED_RULE,
  RETURN_RECEIVED_SUPPLIER_RULE,
  RETURN_REJECTED_RULE,
  RETURN_REJECTED_SUPPLIER_RULE,
  RETURN_REQUESTED_RULE,
  RETURN_REQUESTED_SUPPLIER_RULE,
  RETURN_RESOLVED_RULE,
  RETURN_RESOLVED_SUPPLIER_RULE,
  REVIEW_SUBMITTED_RULE,
  RFQ_CANCELLED_RULE,
  RFQ_ISSUED_RULE,
  QUOTATION_SUBMITTED_RULE,
  PURCHASE_ORDER_ISSUED_RULE,
  SHIPMENT_DISPATCHED_RULE,
  STOCK_RESERVATION_EXPIRED_RULE,
  REWARD_GRANTED_RULE,
  REWARD_LEVEL_CHANGED_RULE,
  REWARD_RULE_CHANGED_RULE,
  PARTICIPATION_RULE_CHANGED_RULE,
  RECOGNITION_RULE_CHANGED_RULE,
  SETTLEMENT_COMPLETED_PAYEE_RULE,
  SETTLEMENT_COMPLETED_RULE,
  SETTLEMENT_REFUSED_RULE,
  SUPPLIER_QUALIFIED_RULE,
  SUPPLIER_REJECTED_RULE,
  SUPPLIER_SUSPENDED_RULE,
  SUPPLIER_REINSTATED_RULE,
  WALLET_OPENED_RULE,
] as const;

const supplierEvents = [
  'SUPPLIER_QUALIFIED',
  'SUPPLIER_REJECTED',
  'SUPPLIER_SUSPENDED',
  'SUPPLIER_REINSTATED',
];
const financeEvents = [
  'INSPECTION_EXPIRING',
  'SETTLEMENT_COMPLETED',
  'SETTLEMENT_REFUSED',
  'WALLET_OPENED',
  'FUNDS_HELD',
  'FUNDS_RELEASED',
  'PAYMENT_AUTHORIZED',
  'PAYMENT_COMPLETED',
  'PAYMENT_FAILED',
  'PAYMENT_REFUND_UNRECONCILED',
  'PAYMENT_REFUNDED',
  'PAYMENT_REFUND_FAILED',
  'PAYMENT_CAPTURE_UNRECONCILED',
  'PAYMENT_RECONCILIATION_RESOLVED',
  'PAYMENT_RECONCILIATION_ESCALATED',
];

describe('rule catalogue', () => {
  it('uses the owner operator role policy and rejects invalid or oversight roles', () => {
    expect(inventoryOperatorRoles({})).toEqual(['ORGANIZATION_ADMIN']);
    expect(
      inventoryOperatorRoles({ INVENTORY_OPERATOR_ROLES: ' UNION_ADMIN, UNION_ADMIN ' }),
    ).toEqual(['UNION_ADMIN']);
    for (const role of ['', 'UNKNOWN', 'AUDITOR', 'SYSTEM_ADMIN']) {
      const configured = role ? 'ORGANIZATION_ADMIN,' + role : role;
      expect(() => inventoryOperatorRoles({ INVENTORY_OPERATOR_ROLES: configured })).toThrow(
        'Invalid INVENTORY_OPERATOR_ROLES',
      );
    }
  });

  it.each([
    ORDER_CANCELLED_SUPPLIER_RULE,
    ORDER_COMPLETED_SUPPLIER_RULE,
    ORDER_CONFIRMED_SUPPLIER_RULE,
    ORDER_CREATED_SUPPLIER_RULE,
    ORDER_DISPUTED_SUPPLIER_RULE,
    ORDER_DISPUTE_RESOLVED_SUPPLIER_RULE,
    ORDER_FAILED_SUPPLIER_RULE,
    ORDER_FULFILLED_SUPPLIER_RULE,
    ORDER_FUNDS_HELD_SUPPLIER_RULE,
    ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE,
    ORDER_SETTLEMENT_FAILED_SUPPLIER_RULE,
    ORDER_SETTLEMENT_STARTED_SUPPLIER_RULE,
    RETURN_REQUESTED_SUPPLIER_RULE,
    RETURN_AUTHORIZED_SUPPLIER_RULE,
    RETURN_REJECTED_SUPPLIER_RULE,
    RETURN_CANCELLED_SUPPLIER_RULE,
    RETURN_IN_TRANSIT_SUPPLIER_RULE,
    RETURN_RECEIVED_SUPPLIER_RULE,
    RETURN_INSPECTED_SUPPLIER_RULE,
    RETURN_RESOLVED_SUPPLIER_RULE,
    REVIEW_SUBMITTED_RULE,
    RFQ_CANCELLED_RULE,
    RFQ_ISSUED_RULE,
    QUOTATION_SUBMITTED_RULE,
    PURCHASE_ORDER_ISSUED_RULE,
    STOCK_RESERVATION_EXPIRED_RULE,
    REWARD_GRANTED_RULE,
    REWARD_LEVEL_CHANGED_RULE,
    REWARD_RULE_CHANGED_RULE,
    PARTICIPATION_RULE_CHANGED_RULE,
    RECOGNITION_RULE_CHANGED_RULE,
    SUPPLIER_QUALIFIED_RULE,
    SUPPLIER_REJECTED_RULE,
    SUPPLIER_SUSPENDED_RULE,
    SUPPLIER_REINSTATED_RULE,
    INSURANCE_RECORDED_RULE,
    SETTLEMENT_COMPLETED_PAYEE_RULE,
    SETTLEMENT_COMPLETED_RULE,
    SETTLEMENT_REFUSED_RULE,
    WALLET_OPENED_RULE,
    FUNDS_HELD_RULE,
    FUNDS_RELEASED_RULE,
    PAYMENT_AUTHORIZED_RULE,
  ])('requires scoped in-app consent for $ruleKey and honours a more specific refusal', (rule) => {
    const enabled = {
      scope: 'GLOBAL',
      scopeKey: null,
      channel: 'IN_APP',
      enabled: true,
    } as const;
    const category = { ...enabled, scope: 'CATEGORY', scopeKey: rule.category } as const;
    const specific = { ...enabled, scope: 'RULE', scopeKey: rule.ruleKey } as const;
    const allowed = (rows: Parameters<typeof resolvePreference>[0]): boolean =>
      resolvePreference(rows, rule, 'IN_APP', CHANNEL_DEFAULTS).enabled;
    expect(preferenceInputSchema.parse(category)).toEqual(category);
    expect(allowed([])).toBe(false);
    expect(allowed([enabled])).toBe(false);
    const unrelated = rule.category === 'ORDERS' ? 'SUPPLIERS' : 'ORDERS';
    expect(allowed([{ ...category, scopeKey: unrelated }])).toBe(false);
    expect(allowed([{ ...category, scopeKey: 'EXPIRY' }])).toBe(rule.category === 'EXPIRY');
    expect(allowed([{ ...category, scopeKey: 'CLAIMS' }])).toBe(false);
    expect(allowed([category])).toBe(true);
    expect(allowed([specific])).toBe(true);
    expect(allowed([category, { ...specific, enabled: false }])).toBe(false);
    expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
  });

  it.each([
    ['RULE', 'order.created'],
    ['CATEGORY', 'ORDERS'],
    ['GLOBAL', null],
  ] as const)('honours %s opt-outs for order placement', (scope, scopeKey) => {
    const disabled = { scope, scopeKey, channel: 'IN_APP', enabled: false } as const;
    expect(
      resolvePreference([disabled], ORDER_CREATED_RULE, 'IN_APP', CHANNEL_DEFAULTS),
    ).toMatchObject({
      enabled: false,
      layer: scope,
      suppressionReason: 'PREFERENCE_OPT_OUT',
    });
  });

  describe.each([
    ORDER_CONFIRMED_RULE,
    RETURN_REQUESTED_RULE,
    RETURN_CANCELLED_RULE,
    RETURN_AUTHORIZED_RULE,
    RETURN_REJECTED_RULE,
    RETURN_IN_TRANSIT_RULE,
    RETURN_RECEIVED_RULE,
    RETURN_INSPECTED_RULE,
    RETURN_RESOLVED_RULE,
  ])('$ruleKey preferences', (rule) => {
    it.each([
      ['RULE', rule.ruleKey],
      ['CATEGORY', 'ORDERS'],
      ['GLOBAL', null],
    ] as const)('honours %s opt-outs', (scope, scopeKey) => {
      expect(resolvePreference([], rule, 'IN_APP', CHANNEL_DEFAULTS).enabled).toBe(true);
      const disabled = { scope, scopeKey, channel: 'IN_APP', enabled: false } as const;
      expect(resolvePreference([disabled], rule, 'IN_APP', CHANNEL_DEFAULTS)).toMatchObject({
        enabled: false,
        layer: scope,
        suppressionReason: 'PREFERENCE_OPT_OUT',
      });
    });
  });

  it.each([
    ORDER_CONFIRMED_RULE,
    RETURN_REQUESTED_RULE,
    RETURN_AUTHORIZED_RULE,
    RETURN_REJECTED_RULE,
    RETURN_CANCELLED_RULE,
    RETURN_IN_TRANSIT_RULE,
    RETURN_RECEIVED_RULE,
    RETURN_INSPECTED_RULE,
    RETURN_RESOLVED_RULE,
  ])(
    'keeps $ruleKey supplier consent separate from the buyer and excludes auditors',
    (buyerRule) => {
      const rule = buyerRule.additionalRecipient;
      if (!rule) throw new Error('Expected a supplier receipt');
      expect(rule).toMatchObject({
        ruleKey: buyerRule.ruleKey + '-supplier',
        category: 'SUPPLIERS',
        recipientRoles: ['ORGANIZATION_ADMIN', 'SUPPLIER'],
        excludedRoles: ['AUDITOR'],
        requiresScopedOptIn: true,
        mandatoryChannels: [],
      });
      const buyerOptIn = {
        scope: 'RULE',
        scopeKey: buyerRule.ruleKey,
        channel: 'IN_APP',
        enabled: true,
      } as const;
      expect(resolvePreference([buyerOptIn], rule, 'IN_APP', CHANNEL_DEFAULTS).enabled).toBe(false);
    },
  );

  describe('buyer and supplier return receipts', () => {
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const delivery = { topic: 'rasta.marketplace.v1', partition: 0 };
    const buyer = 'ORG-BUYER';
    const supplier = 'ORG-SUPPLIER';

    it.each(cancellationCases)(
      'distinguishes filing from cancellation at $cancelledFrom without disclosing line or actor data',
      ({ cancelledFrom, body }) => {
        const { requested, cancelled } = returnReceipts(buyer, supplier, cancelledFrom);
        const { returnRequestId } = requested.payload;
        const keys = new Set<string>();
        for (const [event, ruleKey, context, title, text] of [
          [
            requested,
            'return.requested',
            { returnRequestId },
            'درخواست مرجوعی ثبت شد',
            'برای پیگیری، صفحهٔ درخواست مرجوعی را ببینید.',
          ],
          [
            cancelled,
            'return.cancelled',
            { returnRequestId, cancelledFrom },
            'درخواست مرجوعی لغو شد',
            body,
          ],
        ] as const) {
          const decision = decideIntake(event, delivery, rules);
          if (decision.kind !== 'INTENT') throw new Error('Expected a buyer return receipt');
          const { rule, intent, additional } = decision;
          if (!additional) throw new Error('Expected a supplier return receipt');
          expect(rule.recipientRoles).toEqual(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER']);
          expect(emailTemplateForRule(ruleKey)).toBeUndefined();
          expect(intent).toMatchObject({
            organizationId: buyer,
            sourceEventId: event.eventId,
            ruleKey,
            subjectType: 'ReturnRequest',
            subjectId: returnRequestId,
          });
          expect(intent.contextData).toEqual(context);
          expect(renderInApp(rule.template, intent.contextData)).toEqual({
            title,
            body: text,
            actionPath: '/returns/' + returnRequestId,
          });
          const supplierKey = ruleKey + '-supplier';
          expect(emailTemplateForRule(supplierKey)).toBeUndefined();
          expect(additional.intent).toMatchObject({
            organizationId: supplier,
            sourceEventId: event.eventId + ':' + supplierKey,
            ruleKey: supplierKey,
            subjectType: 'ReturnRequest',
            subjectId: returnRequestId,
          });
          expect(additional.intent.contextData).toEqual({ returnRequestId });
          if (event === cancelled) {
            expect(renderInApp(additional.rule.template, additional.intent.contextData)).toEqual({
              title: 'درخواست مرجوعی لغو شد',
              body: 'خریدار درخواست را لغو کرد. پردازش این مرجوعی را متوقف کنید.',
              actionPath: '/returns/' + returnRequestId,
            });
          }
          expect(decideIntake({ ...event, eventId: ulid() }, delivery, rules)).toMatchObject({
            kind: 'INTENT',
            intent: { dedupeKey: intent.dedupeKey },
            additional: { intent: { dedupeKey: additional.intent.dedupeKey } },
          });
          keys.add(intent.dedupeKey);
          keys.add(additional.intent.dedupeKey);
        }
        expect(keys.size).toBe(4);
      },
    );

    it.each(cancellationCases)('rejects invalid facts for $cancelledFrom', ({ cancelledFrom }) => {
      const { requested, cancelled } = returnReceipts(buyer, supplier, cancelledFrom);
      for (const event of [requested, cancelled]) {
        const { payload } = event;
        for (const patch of [
          { tenantId: supplier },
          { producer: 'inventory-service' },
          { eventId: event.eventId + ':forged' },
          { eventVersion: 2 },
          { aggregateType: 'Order' },
          { aggregateId: payload.orderId },
          { streamKey: payload.orderId },
          { streamKey: undefined },
          { streamSeq: undefined },
          { streamSeq: 0 },
          { payload: { ...payload, supplierOrganizationId: buyer } },
          { payload: { ...payload, returnVersion: payload.returnVersion === 2 ? 3 : 2 } },
          { payload: { ...payload, note: 'PRIVATE-NOTE' } },
        ]) {
          expect(() => decideIntake({ ...event, ...patch }, delivery, rules)).toThrow(
            PoisonEventError,
          );
        }
      }
    });

    it('never renders a missing or unknown cancellation stage', () => {
      const { returnRequestId } = returnReceipts(buyer, supplier, 'REQUESTED').requested.payload;
      const { template } = RETURN_CANCELLED_RULE;
      expect(() => renderInApp(template, { returnRequestId })).toThrow(RenderError);
      expect(() => renderInApp(template, { returnRequestId, cancelledFrom: 'UNKNOWN' })).toThrow(
        RenderError,
      );
    });
  });

  describe('return inspection', () => {
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const delivery = { topic: 'rasta.marketplace.v1', partition: 0 };
    const event = returnInspected('ORG-BUYER', 'ORG-SUPPLIER');
    const { payload } = event;

    it('links both parties to the return with identical copy with or without a report', () => {
      for (const reportDocumentId of [payload.reportDocumentId, null]) {
        const decision = decideIntake(
          { ...event, payload: { ...payload, reportDocumentId } },
          delivery,
          rules,
        );
        if (decision.kind !== 'INTENT' || !decision.additional)
          throw new Error('Expected both parties');
        expect(decision.rule.recipientRoles).toEqual(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER']);
        for (const [{ rule, intent }, organizationId, ruleKey] of [
          [decision, payload.buyerOrganizationId, 'return.inspected'],
          [decision.additional, payload.supplierOrganizationId, 'return.inspected-supplier'],
        ] as const) {
          expect(emailTemplateForRule(ruleKey)).toBeUndefined();
          expect(intent).toMatchObject({
            organizationId,
            ruleKey,
            templateKey: ruleKey + '.in-app',
            subjectId: payload.returnRequestId,
            subjectType: 'ReturnRequest',
          });
          expect(intent.contextData).toStrictEqual({ returnRequestId: payload.returnRequestId });
          expect(renderInApp(rule.template, intent.contextData)).toEqual({
            title: 'بازرسی کالای مرجوعی ثبت شد',
            body: 'برای پیگیری، صفحهٔ درخواست مرجوعی را ببینید.',
            actionPath: '/returns/' + payload.returnRequestId,
          });
        }
      }
    });

    it('rejects mismatched sources, unsafe targets and invalid inspection facts', () => {
      for (const patch of [
        { tenantId: payload.supplierOrganizationId },
        { producer: 'inventory-service' },
        { aggregateId: payload.orderId },
        { streamKey: payload.returnShipmentId },
        { payload: { ...payload, supplierOrganizationId: payload.buyerOrganizationId } },
        { payload: { ...payload, returnVersion: 6 } },
        { payload: { ...payload, reportDocumentId: 'INVALID' } },
        { payload: { ...payload, note: 'PRIVATE-NOTE' } },
        {
          payload: { ...payload, returnRequestId: '../orders' },
          aggregateId: '../orders',
          streamKey: '../orders',
        },
      ]) {
        expect(() => decideIntake({ ...event, ...patch }, delivery, rules)).toThrow(
          PoisonEventError,
        );
      }
    });
  });

  it('honours the buyer’s ORDERS opt-out for failed orders', () => {
    const disabled = {
      scope: 'CATEGORY',
      scopeKey: 'ORDERS',
      channel: 'IN_APP',
      enabled: false,
    } as const;
    expect(resolvePreference([], ORDER_FAILED_RULE, 'IN_APP', CHANNEL_DEFAULTS).enabled).toBe(true);
    expect(
      resolvePreference([disabled], ORDER_FAILED_RULE, 'IN_APP', CHANNEL_DEFAULTS),
    ).toMatchObject({
      enabled: false,
      layer: 'CATEGORY',
      suppressionReason: 'PREFERENCE_OPT_OUT',
    });
  });

  it('indexes each supported event and rule key once', () => {
    expect([...RULES_BY_EVENT.keys()].sort()).toEqual([
      'FUNDS_HELD',
      'FUNDS_RELEASED',
      'INSPECTION_EXPIRING',
      'INSURANCE_CLAIM_DECIDED',
      'INSURANCE_CLAIM_DOCUMENT_ATTACHED',
      'INSURANCE_CLAIM_OPENED',
      'INSURANCE_CLAIM_REVIEW_STARTED',
      'INSURANCE_CLAIM_SETTLEMENT_RECORDED',
      'INSURANCE_EXPIRED',
      'INSURANCE_EXPIRING',
      'INSURANCE_RECORDED',
      'MAINTENANCE_DUE',
      'OFFER_PUBLISHED',
      'OFFER_UPDATED',
      'ORDER_CANCELLED',
      'ORDER_COMPLETED',
      'ORDER_CONFIRMED',
      'ORDER_CREATED',
      'ORDER_DISPUTED',
      'ORDER_DISPUTE_RESOLVED',
      'ORDER_FAILED',
      'ORDER_FULFILLED',
      'ORDER_FUNDS_HELD',
      'ORDER_RECEIPT_CONFIRMED',
      'ORDER_SETTLEMENT_FAILED',
      'ORDER_SETTLEMENT_STARTED',
      'PARTICIPATION_RULE_CHANGED',
      'PAYMENT_AUTHORIZED',
      'PAYMENT_CAPTURE_UNRECONCILED',
      'PAYMENT_COMPLETED',
      'PAYMENT_FAILED',
      'PAYMENT_RECONCILIATION_ESCALATED',
      'PAYMENT_RECONCILIATION_RESOLVED',
      'PAYMENT_REFUNDED',
      'PAYMENT_REFUND_FAILED',
      'PAYMENT_REFUND_UNRECONCILED',
      'PURCHASE_ORDER_ISSUED',
      'QUOTATION_SUBMITTED',
      'RECOGNITION_RULE_CHANGED',
      'RETURN_AUTHORIZED',
      'RETURN_CANCELLED',
      'RETURN_INSPECTED',
      'RETURN_IN_TRANSIT',
      'RETURN_RECEIVED',
      'RETURN_REJECTED',
      'RETURN_REQUESTED',
      'RETURN_RESOLVED',
      'REVIEW_SUBMITTED',
      'REWARD_GRANTED',
      'REWARD_LEVEL_CHANGED',
      'REWARD_RULE_CHANGED',
      'RFQ_CANCELLED',
      'RFQ_ISSUED',
      'SETTLEMENT_COMPLETED',
      'SETTLEMENT_REFUSED',
      'STOCK_RELEASED',
      'SUPPLIER_QUALIFIED',
      'SUPPLIER_REINSTATED',
      'SUPPLIER_REJECTED',
      'SUPPLIER_SUSPENDED',
      'WALLET_OPENED',
    ]);
    expect(RULES_BY_KEY.size).toBe(RULES.length);
    expect(ruleForEvent('BREAKDOWN_REPORTED')).toBeUndefined();
    expect(ruleForKey('nope')).toBeUndefined();
  });

  it.each([
    { modules: ['inventory'], events: ['INSPECTION_EXPIRING', 'STOCK_RELEASED'] },
    {
      modules: ['parts'],
      events: [
        ...financeEvents,
        'OFFER_PUBLISHED',
        'OFFER_UPDATED',
        'ORDER_CREATED',
        'ORDER_FUNDS_HELD',
        'ORDER_CONFIRMED',
        'ORDER_FULFILLED',
        'ORDER_RECEIPT_CONFIRMED',
        'ORDER_CANCELLED',
        'ORDER_COMPLETED',
        'REVIEW_SUBMITTED',
        'ORDER_FAILED',
        'ORDER_SETTLEMENT_STARTED',
        'ORDER_SETTLEMENT_FAILED',
        'ORDER_DISPUTED',
        'ORDER_DISPUTE_RESOLVED',
        'RETURN_REQUESTED',
        'RETURN_AUTHORIZED',
        'RETURN_REJECTED',
        'RETURN_CANCELLED',
        'RETURN_IN_TRANSIT',
        'RETURN_RECEIVED',
        'RETURN_INSPECTED',
        'RETURN_RESOLVED',
        ...supplierEvents,
      ],
    },
    {
      modules: ['procurement', 'rfq'],
      events: [
        ...financeEvents,
        ...supplierEvents,
        'RFQ_ISSUED',
        'RFQ_CANCELLED',
        'QUOTATION_SUBMITTED',
        'PURCHASE_ORDER_ISSUED',
      ],
    },
    {
      modules: ['rewards'],
      events: [
        ...financeEvents,
        'REWARD_GRANTED',
        'REWARD_LEVEL_CHANGED',
        'REWARD_RULE_CHANGED',
        'PARTICIPATION_RULE_CHANGED',
        'RECOGNITION_RULE_CHANGED',
      ],
    },
    { modules: ['procurement'], events: ['INSPECTION_EXPIRING', ...supplierEvents] },
    {
      modules: ['insurance'],
      events: [
        'INSURANCE_EXPIRING',
        'INSURANCE_EXPIRED',
        'INSURANCE_RECORDED',
        'INSURANCE_CLAIM_OPENED',
        'INSURANCE_CLAIM_DOCUMENT_ATTACHED',
        'INSURANCE_CLAIM_REVIEW_STARTED',
        'INSURANCE_CLAIM_DECIDED',
        'INSURANCE_CLAIM_SETTLEMENT_RECORDED',
        'INSPECTION_EXPIRING',
      ],
    },
  ])('subscribes only to active topics for $modules', ({ modules, events }) => {
    const rules = rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules }));
    expect([...rules.keys()]).toEqual(events);
    expect(rules.has(SHIPMENT_DISPATCHED_RULE.eventName)).toBe(false);
    expect(rulesByKey(rules).has(SHIPMENT_DISPATCHED_RULE.ruleKey)).toBe(
      modules.includes('inventory'),
    );
    expect(rulesByKey(rules).has('shipment.cursor')).toBe(false);
    expect(rulesByKey(rules).has(RETURN_REQUESTED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(RETURN_AUTHORIZED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(RETURN_REJECTED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(RETURN_CANCELLED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(RETURN_IN_TRANSIT_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(RETURN_RECEIVED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(RETURN_INSPECTED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(RETURN_RESOLVED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_CREATED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_FUNDS_HELD_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_CONFIRMED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_FAILED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_CANCELLED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_COMPLETED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_DISPUTED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_DISPUTE_RESOLVED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_FULFILLED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_SETTLEMENT_FAILED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(ORDER_SETTLEMENT_STARTED_SUPPLIER_RULE.ruleKey)).toBe(
      modules.includes('parts'),
    );
    expect(rulesByKey(rules).has(SETTLEMENT_COMPLETED_PAYEE_RULE.ruleKey)).toBe(
      events.includes('SETTLEMENT_COMPLETED'),
    );
    const topics = ['rasta.insurance.v1'];
    if (events.includes('PAYMENT_REFUND_UNRECONCILED')) topics.push('rasta.economic.v1');
    if (modules.includes('parts')) topics.push('rasta.marketplace.v1');
    if (modules.includes('parts') || modules.includes('procurement'))
      topics.push('rasta.supplier.v1');
    if (modules.includes('rfq')) topics.push('rasta.procurement.v1');
    if (modules.includes('inventory')) topics.push('rasta.inventory.v1');
    expect(subscribedTopics(rules)).toEqual(topics);
    expect(ruleForKey('maintenance.due')).toBe(MAINTENANCE_DUE_RULE);
  });

  it.each(RULES.map((rule) => [rule.ruleKey, rule] as const))(
    '%s: allowlist ⊆ payload, required variables ⊆ allowlist',
    (_key, rule) => {
      const declared = declaredKeys(rule, 'out');
      for (const key of rule.contextAllowlist) expect(declared).toContain(key);
      for (const variable of rule.template.requiredVariables) {
        expect(rule.contextAllowlist).toContain(variable);
      }
      expect(rule.template.version).toBe(TEMPLATE_CATALOGUE_VERSION);
      expect(rule.recipientRoles.length).toBeGreaterThan(0);
    },
  );

  it.each([
    ['REFUND', 'بازپرداخت عادی'],
    ['UNCREDITED_REFUND', 'به کیف پول واریز نشده'],
  ])('renders %s as a simulated admin warning without confirming funds release', (kind, label) => {
    const rule = PAYMENT_RECONCILIATION_ESCALATED_RULE;
    expect(rule.recipientRoles).toEqual(['ORGANIZATION_ADMIN']);
    expect(rule.contextAllowlist).toEqual(['kind']);
    expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
    const notice = renderInApp(rule.template, { kind });
    expect(notice.title).toContain('شبیه‌سازی‌شده');
    expect(notice.body).toContain(label);
    expect(notice.body).toContain('به معنی آزاد شدن وجه نیست');
    expect(notice.actionPath).toBe('/wallet');
    expect(() => renderInApp(rule.template, { kind: 'constructor' })).toThrow(RenderError);
  });

  it('never renders stored rule terms as a reward receipt', () => {
    const { template } = REWARD_RULE_CHANGED_RULE;
    expect(() => renderInApp(template, {})).toThrow(RenderError);
    for (const notice of ['private-label', 'constructor', '45678901']) {
      const render = (): unknown => renderInApp(template, { notice });
      expect(render).toThrow(RenderError);
      expect(render).not.toThrow(notice);
    }
  });

  it.each([PAYMENT_RECONCILIATION_RESOLVED_RULE, FUNDS_RELEASED_RULE])(
    'fails closed on unknown persisted resolution codes for $ruleKey',
    (rule) => {
      expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
      expect(rule.contextAllowlist).toEqual(['resolution']);
      expect(() => renderInApp(rule.template, {})).toThrow(RenderError);
      for (const resolution of ['UNRECOGNIZED', 'constructor']) {
        expect(() => renderInApp(rule.template, { resolution })).toThrow(RenderError);
      }
    },
  );

  it('never allowlists organizationId into context: the tenant lives on the row', () => {
    for (const rule of RULES) expect(rule.contextAllowlist).not.toContain('organizationId');
  });

  it('gives each rule a template whose placeholders are all declared', () => {
    function checkPlaceholders(text: string, declared: readonly string[]): void {
      for (const match of text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
        expect(declared).toContain(match[1]);
      }
    }

    for (const rule of RULES) {
      const { title, body, bodyWithoutDate, dateVariable, choice, actionPath, requiredVariables } =
        rule.template;
      checkPlaceholders(title, requiredVariables);
      checkPlaceholders(actionPath ?? '', requiredVariables);
      const bodyVariables = [...requiredVariables];
      if (choice?.labelWhenAbsent !== undefined) {
        expect(choice.labelWhenAbsent.trim()).not.toBe('');
        expect(rule.contextAllowlist).toContain(choice.variable);
        expect(requiredVariables).not.toContain(choice.variable);
        bodyVariables.push(choice.variable);
      }
      if (bodyWithoutDate && dateVariable) {
        expect(rule.contextAllowlist).toContain(dateVariable);
        expect(requiredVariables).not.toContain(dateVariable);
        checkPlaceholders(bodyWithoutDate, bodyVariables);
        bodyVariables.push(dateVariable);
      } else {
        expect(bodyWithoutDate).toBeUndefined();
      }
      checkPlaceholders(body, bodyVariables);
    }
  });

  it('only omits the placement date when absent and still requires the order reference', () => {
    const { template } = ORDER_CREATED_RULE;
    expect(() =>
      renderInApp(template, { orderId: 'ORD_1', promisedDeliveryAt: 'bad-date' }),
    ).toThrow(RenderError);
    expect(() => renderInApp(template, {})).toThrow(RenderError);
  });

  it.each([
    ['THIRD_PARTY', 'شخص ثالث'],
    ['COMPREHENSIVE', 'بدنه'],
    ['PASSENGER_ACCIDENT', 'حوادث سرنشین'],
    ['LIABILITY', 'مسئولیت'],
  ])('reports expired %s coverage in-app without confirming renewal', (coverage, label) => {
    const rule = INSURANCE_EXPIRED_RULE;
    expect(rule.recipientRoles).toEqual(['FLEET_MANAGER', 'ORGANIZATION_ADMIN']);
    expect(rule.category).toBe('EXPIRY');
    expect(rule.mandatoryChannels).toEqual([]);
    expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
    const notice = renderInApp(rule.template, {
      assetId: 'AST-SEED-1',
      coverage,
      validTo: '2026-10-17T06:00:00.000Z',
    });
    expect(notice.title).toBe('پوشش بیمهٔ ' + label + ' منقضی شد');
    expect(notice.body).toContain('دستگاه AST-SEED-1 در تاریخ 1405/07/25 به پایان رسید');
    expect(notice.body).toContain('این اعلان تمدید بیمه‌نامه را تأیید نمی‌کند');
    expect(notice.actionPath).toBe('/assets/AST-SEED-1');
  });

  it('renders each rule from a payload its producer would send', () => {
    const insurance = renderInApp(INSURANCE_EXPIRING_RULE.template, {
      assetId: 'AST_1',
      policyId: 'POL_1',
      insurerName: 'بیمه ایران',
      validTo: '2026-10-17',
      daysRemaining: 7,
    });
    expect(insurance.title).toBe('تاریخ انقضای بیمه‌نامهٔ دستگاه');
    expect(insurance.body).toContain('1405/07/25');
    expect(insurance.body).not.toMatch(/روز دیگر|منقضی می‌شود/);
    expect(insurance.body).toContain('AST_1');
    expect(insurance.actionPath).toBe('/assets/AST_1');

    const maintenance = renderInApp(MAINTENANCE_DUE_RULE.template, {
      assetId: 'AST_2',
      scheduleId: 'SCH_1',
      title: 'تعویض روغن',
      basis: 'HOURS',
      state: 'DUE_SOON',
      dueBy: null,
      dueAtMeter: '1200',
    });
    expect(maintenance.body).toContain('تعویض روغن');
  });

  it.each([
    [PAYMENT_AUTHORIZED_RULE, 'مجوز پرداخت شبیه‌سازی‌شده صادر شد'],
    [PAYMENT_COMPLETED_RULE, 'شارژ شبیه‌سازی‌شدهٔ کیف پول انجام شد'],
    [PAYMENT_FAILED_RULE, 'شارژ شبیه‌سازی‌شدهٔ کیف پول ناموفق بود'],
    [PAYMENT_CAPTURE_UNRECONCILED_RULE, 'پرداخت شبیه‌سازی‌شده نیاز به بررسی دارد'],
    [PAYMENT_REFUND_UNRECONCILED_RULE, 'بازپرداخت شبیه‌سازی‌شده در انتظار بررسی است'],
    [PAYMENT_REFUNDED_RULE, 'بازپرداخت شبیه‌سازی‌شده انجام شد'],
    [PAYMENT_REFUND_FAILED_RULE, 'بازپرداخت شبیه‌سازی‌شده ناموفق بود'],
  ] as const)('renders %s for organization administrators in the wallet only', (rule, title) => {
    expect(rule.recipientRoles).toEqual(['ORGANIZATION_ADMIN']);
    expect(rule.category).toBe('FINANCE');
    expect(rule.contextAllowlist).toEqual(rule === PAYMENT_FAILED_RULE ? ['reason'] : []);
    expect(emailTemplateForRule(rule.ruleKey)).toBeUndefined();
    expect(renderInApp(rule.template, {})).toMatchObject({
      title,
      body: expect.stringContaining('کیف پول سازمان'),
      actionPath: '/wallet',
    });
  });

  describe.each([PAYMENT_COMPLETED_RULE, PAYMENT_FAILED_RULE])('$ruleKey preferences', (rule) => {
    it.each([
      ['RULE', rule.ruleKey],
      ['CATEGORY', 'FINANCE'],
      ['GLOBAL', null],
    ] as const)('honours %s opt-outs', (scope, scopeKey) => {
      const disabled = { scope, scopeKey, channel: 'IN_APP', enabled: false } as const;
      expect(resolvePreference([], rule, 'IN_APP', CHANNEL_DEFAULTS).enabled).toBe(true);
      expect(resolvePreference([disabled], rule, 'IN_APP', CHANNEL_DEFAULTS)).toMatchObject({
        enabled: false,
        layer: scope,
        suppressionReason: 'PREFERENCE_OPT_OUT',
      });
    });
  });

  it('describes only a simulated top-up and keeps email off by default', () => {
    expect(renderInApp(PAYMENT_COMPLETED_RULE.template, {})).toStrictEqual({
      title: 'شارژ شبیه‌سازی‌شدهٔ کیف پول انجام شد',
      body: 'برای مشاهدهٔ جزئیات، گردش کیف پول سازمان را بررسی کنید.',
      actionPath: '/wallet',
    });
    expect(resolvePreference([], PAYMENT_COMPLETED_RULE, 'EMAIL', CHANNEL_DEFAULTS).enabled).toBe(
      false,
    );
  });

  describe('simulated top-up failure', () => {
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
    );
    const delivery = { topic: 'rasta.economic.v1.retry', partition: 0 };
    const failedAt = '2026-10-17T06:00:00.000Z';
    const event = {
      eventId: 'EVENT_SYNTHETIC_TOP_UP_FAILURE',
      eventName: 'PAYMENT_FAILED',
      eventVersion: 1,
      occurredAt: failedAt,
      producer: 'economic-service',
      producerVersion: '0.1.0',
      aggregateType: 'PaymentIntent',
      aggregateId: 'PAY_TEST',
      tenantId: 'ORG_TEST',
      correlationId: 'COR_TEST',
      streamKey: 'PAY_TEST',
      streamSeq: 1,
      payload: {
        organizationId: 'ORG_TEST',
        paymentIntentId: 'PAY_TEST',
        simulated: true,
        reason: 'INSUFFICIENT_FUNDS',
        failedAt,
        amountMinor: '92001234',
        currency: 'IRR',
        provider: 'mock',
        providerMessage: 'PRIVATE_DIAGNOSTIC',
      },
    };

    it('warns only the owning organization about a compensated simulated capture on replay', () => {
      const payload = { ...event.payload, reason: 'CAPTURE_COMPENSATED' };
      const compensated = { ...event, payload };
      const original = decideIntake(
        compensated,
        { ...delivery, topic: 'rasta.economic.v1' },
        rules,
      );
      if (original.kind !== 'INTENT') throw new Error('expected a compensation warning');
      expect(original.rule).toBe(PAYMENT_FAILED_RULE);
      expect(original.intent).toMatchObject({
        organizationId: 'ORG_TEST',
        subjectId: 'PAY_TEST',
        severity: 'WARNING',
      });
      expect(original.intent.contextData).toStrictEqual({ reason: 'COMPENSATED' });
      expect(renderInApp(original.rule.template, original.intent.contextData)).toStrictEqual({
        title: 'شارژ شبیه‌سازی‌شدهٔ کیف پول ناموفق بود',
        body: 'در شبیه‌سازی، مبلغ پرداخت به پرداخت‌کننده بازگردانده شد. وضعیت درخواست شارژ را در کیف پول سازمان بررسی کنید.',
        actionPath: '/wallet',
      });
      for (const replay of [compensated, { ...compensated, eventId: 'EVENT_RETRY' }]) {
        expect(decideIntake(replay, delivery, rules)).toMatchObject({
          kind: 'INTENT',
          intent: {
            dedupeKey: original.intent.dedupeKey,
            contextData: original.intent.contextData,
          },
        });
      }
      expect(() =>
        decideIntake({ ...compensated, tenantId: 'ORG_OTHER' }, delivery, rules),
      ).toThrow(PoisonEventError);
    });

    it('rejects unknown stored outcomes and never accepts a display marker from the producer', () => {
      for (const reason of ['UNKNOWN', 'constructor', null, false]) {
        expect(() => renderInApp(PAYMENT_FAILED_RULE.template, { reason })).toThrow(RenderError);
      }
      const payload = { ...event.payload, reason: 'COMPENSATED' };
      expect(() => decideIntake({ ...event, payload }, delivery, rules)).toThrow(PoisonEventError);
    });

    it('keeps financial and provider data out of the intent and notice', () => {
      const decision = decideIntake(event, delivery, rules);
      if (decision.kind !== 'INTENT') throw new Error('expected a top-up failure intent');
      expect(decision.rule).toBe(PAYMENT_FAILED_RULE);
      expect(decision.intent.contextData).toStrictEqual({});
      expect(renderInApp(decision.rule.template, decision.intent.contextData)).toStrictEqual({
        title: 'شارژ شبیه‌سازی‌شدهٔ کیف پول ناموفق بود',
        body: 'برای پیگیری، وضعیت درخواست شارژ را در کیف پول سازمان بررسی کنید.',
        actionPath: '/wallet',
      });
    });

    it.each([
      { tenantId: 'ORG_OTHER' },
      { producer: 'marketplace-service' },
      { eventVersion: 2 },
      { aggregateType: 'Wallet' },
      { aggregateId: 'PAY_OTHER' },
      { streamKey: 'PAY_OTHER' },
      { payload: { ...event.payload, simulated: false } },
      { payload: { ...event.payload, reason: 'PRIVATE_DIAGNOSTIC' } },
      { payload: { ...event.payload, failedAt: 'invalid' } },
    ])('rejects invalid source or payload %#', (patch) => {
      expect(() => decideIntake({ ...event, ...patch }, delivery, rules)).toThrow(PoisonEventError);
    });

    it('ignores failures outside economic profiles and leaves reconciliation to its own notice', () => {
      const disabled = rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: ['insurance'] }),
      );
      expect(decideIntake(event, delivery, disabled)).toEqual({ kind: 'IGNORED' });
      const payload = { ...event.payload, reason: 'CAPTURE_NOT_CREDITED' };
      expect(decideIntake({ ...event, payload }, delivery, rules)).toEqual({ kind: 'IGNORED' });
    });

    it('deduplicates retries per intent even when different attempts share a timestamp', () => {
      const key = (paymentIntentId: string, streamSeq: number): string => {
        const decision = decideIntake(
          {
            ...event,
            eventId: 'EVENT_' + streamSeq,
            aggregateId: paymentIntentId,
            streamKey: paymentIntentId,
            streamSeq,
            payload: { ...event.payload, paymentIntentId },
          },
          delivery,
          rules,
        );
        if (decision.kind !== 'INTENT') throw new Error('expected a top-up failure intent');
        return decision.intent.dedupeKey;
      };
      expect(key('PAY_TEST', 1)).toBe(key('PAY_TEST', 2));
      expect(key('PAY_TEST', 1)).not.toBe(key('PAY_OTHER', 1));
    });
  });

  it('accepts a refund-failure retry with empty context and renders the decline', () => {
    const failedAt = '2026-10-17T06:00:00.000Z';
    const decision = decideIntake(
      {
        eventId: 'EVENT_SYNTHETIC_REFUND_FAILURE',
        eventName: 'PAYMENT_REFUND_FAILED',
        eventVersion: 1,
        occurredAt: failedAt,
        producer: 'economic-service',
        producerVersion: '0.1.0',
        aggregateType: 'PaymentIntent',
        aggregateId: 'PAY_TEST',
        tenantId: 'ORG_TEST',
        correlationId: 'COR_TEST',
        causationId: 'CAU_TEST',
        streamKey: 'PAY_TEST',
        streamSeq: 2,
        payload: {
          organizationId: 'ORG_TEST',
          paymentIntentId: 'PAY_TEST',
          simulated: true,
          reason: 'PROVIDER_DECLINED',
          failedAt,
          providerRefundId: 'SYNTHETIC_PROVIDER_REFERENCE',
          providerMessage: 'SYNTHETIC_PROVIDER_DIAGNOSTIC',
        },
      },
      { topic: 'rasta.economic.v1.retry', partition: 0 },
      rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['parts'] })),
    );

    if (decision.kind !== 'INTENT') throw new Error('expected a refund-failure intent');
    expect(decision.rule).toBe(PAYMENT_REFUND_FAILED_RULE);
    expect(ruleForKey(decision.intent.ruleKey)).toBe(PAYMENT_REFUND_FAILED_RULE);
    expect(decision.intent.templateKey).toBe('payment.refund-failed.in-app');
    expect(decision.intent.contextData).toStrictEqual({});
    expect(renderInApp(decision.rule.template, decision.intent.contextData)).toStrictEqual({
      title: 'بازپرداخت شبیه‌سازی‌شده ناموفق بود',
      body: 'درخواست بازپرداخت رد شد. برای پیگیری، کیف پول سازمان را بررسی کنید.',
      actionPath: '/wallet',
    });
  });

  it('shows the same Tehran expiry before and after the recorded instant', () => {
    const context = Object.freeze({
      assetId: 'AST-SEED-1',
      insurerName: 'بیمه ایران',
      validTo: '2026-10-04T21:30:00.000Z',
      daysRemaining: 1,
    });
    jest.useFakeTimers({ now: new Date('2026-10-04T19:00:00Z') });
    try {
      const before = renderInApp(INSURANCE_EXPIRING_RULE.template, context);
      expect(before.body).toContain('1405/07/13');
      expect(before.body).not.toContain('روز دیگر');
      jest.setSystemTime(new Date('2026-10-05T03:30:00Z'));
      expect(renderInApp(INSURANCE_EXPIRING_RULE.template, context)).toEqual(before);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['', 'invalid', '2026-02-29', '2026-04-31T12:00:00Z', '2026-10-04T21:30:00', 42])(
    'rejects malformed insurance expiry %p at intake and on inbox replay',
    (validTo) => {
      const payload = {
        assetId: 'AST-SEED-1',
        organizationId: 'ORG_A',
        policyId: 'POL_1',
        insurerName: 'بیمه ایران',
        validTo,
        daysRemaining: 1,
      };
      const parsed = INSURANCE_EXPIRING_RULE.payloadSchema.safeParse(payload);
      expect(parsed.error?.issues).toMatchObject([{ path: ['validTo'] }]);
      expect(() => renderInApp(INSURANCE_EXPIRING_RULE.template, payload)).toThrow(RenderError);
    },
  );

  it('buckets expiry rules by band and the maintenance rule by state', () => {
    const insurance = (daysRemaining: number) =>
      INSURANCE_EXPIRING_RULE.dedupeBucket({
        assetId: 'a',
        organizationId: 'o',
        policyId: 'p',
        insurerName: 'i',
        validTo: '2026-10-17',
        daysRemaining,
      });
    expect(insurance(25)).toBe('band:30');
    expect(insurance(2)).toBe('band:3');

    const due = (state: string) =>
      MAINTENANCE_DUE_RULE.dedupeBucket({
        scheduleId: 's',
        assetId: 'a',
        organizationId: 'o',
        title: 't',
        basis: 'TIME',
        state,
        dueBy: null,
        dueAtMeter: null,
      });
    expect(due('DUE_SOON')).toBe('state:DUE_SOON');
    expect(due('OVERDUE')).toBe('state:OVERDUE');
  });

  it('accepts a payload with extra fields — a producer adding one is not a poison event', () => {
    const parsed = INSURANCE_EXPIRING_RULE.payloadSchema.safeParse({
      assetId: 'AST-SEED-1',
      organizationId: 'o',
      policyId: 'p',
      insurerName: 'i',
      validTo: '2026-10-17T00:00:00.000Z',
      daysRemaining: 3,
      newField: 'ignored',
    });
    expect(parsed.success).toBe(true);
  });
});

describe('the producers still declare the fields the catalogue reads', () => {
  const assetEvents = producerSource('asset-service/src/asset/events.ts');
  const maintenanceEvents = producerSource('maintenance-service/src/maintenance/events.ts');

  function fieldsOf(
    source: string,
    schemaName: string,
    scope: 'export' | 'local' = 'export',
  ): string[] {
    const declaration = scope === 'export' ? 'export const' : 'const';
    const block = source.match(
      // Chained schemas can put .object on its own indented line.
      new RegExp(
        `^${declaration} ${schemaName} = z\\n?( *)\\.object\\(\\{([\\s\\S]*?)^\\1\\}\\)`,
        'm',
      ),
    );
    if (!block) throw new Error(`${schemaName} not found in producer source`);
    const fields = (block[2] as string).replace(
      /\.\.\.(orderParties|offerTerms|stockItemFacts|reservationFacts),/g,
      (_, name: string) => {
        const shared = source.match(new RegExp('const ' + name + ' = \\{([\\s\\S]*?)\\};'));
        if (!shared) throw new Error(name + ' not found in producer source');
        return (shared[1] as string).replace(/^/gm, block[1] as string);
      },
    );
    const field = new RegExp(`^${block[1]}  (\\w+)[:,]`, 'gm');
    return [...fields.matchAll(field)].map((match) => match[1] as string);
  }

  it('matches the complete stock release payload including both shared fact sets', () => {
    const source = producerSource('inventory-service/src/events/events.ts');
    const payload = declaredObject(STOCK_RESERVATION_EXPIRED_RULE, 'in').shape['payload'];
    if (!(payload instanceof z.ZodObject)) throw new Error('Missing stock release payload');
    expect(Object.keys(payload.shape).sort()).toEqual(
      fieldsOf(source, 'stockReleasedPayload').sort(),
    );
  });

  it.each([
    ['supplierQualifiedPayload', SUPPLIER_QUALIFIED_RULE],
    ['supplierRejectedPayload', SUPPLIER_REJECTED_RULE],
    ['supplierSuspendedPayload', SUPPLIER_SUSPENDED_RULE],
    ['supplierReinstatedPayload', SUPPLIER_REINSTATED_RULE],
  ] as const)('%s', (schema, rule) => {
    const upstream = fieldsOf(producerSource('supplier-service/src/events/events.ts'), schema);
    for (const key of declaredKeys(rule)) expect(upstream).toContain(key);
  });

  it('REWARD_RULE_CHANGED', () => {
    const source = producerSource('economic-service/src/events/events.ts');
    const upstream = fieldsOf(source, 'rewardRuleChangedPayload');
    for (const key of declaredKeys(REWARD_RULE_CHANGED_RULE)) expect(upstream).toContain(key);
    const terms = fieldsOf(source, 'rewardRuleTerms', 'local');
    const snapshot = declaredObject(REWARD_RULE_CHANGED_RULE, 'in').shape['after'];
    if (!(snapshot instanceof z.ZodObject)) throw new Error('Missing reward rule snapshot');
    for (const key of Object.keys(snapshot.shape)) expect(terms).toContain(key);
  });

  it.each([
    { rule: PARTICIPATION_RULE_CHANGED_RULE, prefix: 'participation' },
    { rule: RECOGNITION_RULE_CHANGED_RULE, prefix: 'recognition' },
  ])('$rule.eventName', ({ rule, prefix }) => {
    const source = producerSource('economic-service/src/events/events.ts');
    const payload = declaredObject(rule, 'in').shape['payload'];
    if (!(payload instanceof z.ZodObject)) throw new Error('Missing rule payload');
    expect(Object.keys(payload.shape).sort()).toEqual(
      fieldsOf(source, prefix + 'RuleChangedPayload').sort(),
    );
    const terms = payload.shape['after'];
    if (!(terms instanceof z.ZodObject)) throw new Error('Missing rule snapshot');
    expect(Object.keys(terms.shape).sort()).toEqual(
      fieldsOf(source, prefix + 'RuleTerms', 'local').sort(),
    );
  });

  it('INSURANCE_EXPIRING', () => {
    const upstream = fieldsOf(assetEvents, 'insuranceExpiringPayload');
    for (const key of declaredKeys(INSURANCE_EXPIRING_RULE)) expect(upstream).toContain(key);
  });

  it('INSURANCE_CLAIM_OPENED', () => {
    const upstream = fieldsOf(assetEvents, 'insuranceClaimOpenedPayload');
    for (const key of declaredKeys(INSURANCE_CLAIM_OPENED_RULE)) expect(upstream).toContain(key);
  });

  it('INSURANCE_CLAIM_DOCUMENT_ATTACHED', () => {
    const upstream = fieldsOf(assetEvents, 'insuranceClaimDocumentAttachedPayload');
    expect(declaredKeys(INSURANCE_CLAIM_DOCUMENT_ATTACHED_RULE).sort()).toEqual(upstream.sort());
  });

  it('INSURANCE_CLAIM_REVIEW_STARTED', () => {
    const upstream = fieldsOf(assetEvents, 'insuranceClaimReviewStartedPayload');
    for (const key of declaredKeys(INSURANCE_CLAIM_REVIEW_STARTED_RULE))
      expect(upstream).toContain(key);
  });

  it('INSURANCE_CLAIM_SETTLEMENT_RECORDED', () => {
    const upstream = fieldsOf(assetEvents, 'insuranceClaimSettlementRecordedPayload');
    for (const key of declaredKeys(INSURANCE_CLAIM_SETTLEMENT_RECORDED_RULE))
      expect(upstream).toContain(key);
  });

  it('INSURANCE_CLAIM_DECIDED', () => {
    const upstream = fieldsOf(assetEvents, 'insuranceClaimDecidedPayload');
    for (const key of declaredKeys(INSURANCE_CLAIM_DECIDED_RULE)) expect(upstream).toContain(key);
  });

  it('INSURANCE_RECORDED', () => {
    const upstream = fieldsOf(assetEvents, 'insuranceRecordedPayload');
    for (const key of declaredKeys(INSURANCE_RECORDED_RULE)) expect(upstream).toContain(key);
  });

  it('INSURANCE_EXPIRED', () => {
    const upstream = fieldsOf(assetEvents, 'insuranceExpiredPayload');
    for (const key of declaredKeys(INSURANCE_EXPIRED_RULE)) expect(upstream).toContain(key);
  });

  it('INSPECTION_EXPIRING', () => {
    const upstream = fieldsOf(assetEvents, 'inspectionExpiringPayload');
    for (const key of declaredKeys(INSPECTION_EXPIRING_RULE)) expect(upstream).toContain(key);
  });

  it('matches the closed settlement refusal payload', () => {
    const source = producerSource('economic-service/src/events/events.ts');
    const fields = fieldsOf(source, 'settlementRefusedPayload');
    expect(declaredKeys(SETTLEMENT_REFUSED_RULE).sort()).toEqual(fields.sort());
  });

  it.each([
    ['settlementCompletedPayload', SETTLEMENT_COMPLETED_RULE],
    ['walletOpenedPayload', WALLET_OPENED_RULE],
    ['fundsHeldPayload', FUNDS_HELD_RULE],
    ['fundsReleasedPayload', FUNDS_RELEASED_RULE],
    ['paymentAuthorizedPayload', PAYMENT_AUTHORIZED_RULE],
    ['paymentCompletedPayload', PAYMENT_COMPLETED_RULE],
    ['paymentFailedPayload', PAYMENT_FAILED_RULE],
    ['paymentReconciliationEscalatedPayload', PAYMENT_RECONCILIATION_ESCALATED_RULE],
    ['paymentReconciliationResolvedPayload', PAYMENT_RECONCILIATION_RESOLVED_RULE],
    ['paymentCaptureUnreconciledPayload', PAYMENT_CAPTURE_UNRECONCILED_RULE],
    ['paymentRefundUnreconciledPayload', PAYMENT_REFUND_UNRECONCILED_RULE],
    ['paymentRefundedPayload', PAYMENT_REFUNDED_RULE],
    ['paymentRefundFailedPayload', PAYMENT_REFUND_FAILED_RULE],
  ] as const)('%s', (schema, rule) => {
    const upstream = fieldsOf(producerSource('economic-service/src/events/events.ts'), schema);
    for (const key of declaredKeys(rule)) expect(upstream).toContain(key);
  });

  it.each([
    ['offerPublishedPayload', OFFER_PUBLISHED_RULE],
    ['offerUpdatedPayload', OFFER_UPDATED_RULE],
    ['orderCancelledPayload', ORDER_CANCELLED_RULE],
    ['orderCompletedPayload', ORDER_COMPLETED_RULE],
    ['reviewSubmittedPayload', REVIEW_SUBMITTED_RULE],
    ['orderConfirmedPayload', ORDER_CONFIRMED_RULE],
    ['orderCreatedPayload', ORDER_CREATED_RULE],
    ['orderDisputedPayload', ORDER_DISPUTED_RULE],
    ['orderDisputeResolvedPayload', ORDER_DISPUTE_RESOLVED_RULE],
    ['orderFailedPayload', ORDER_FAILED_RULE],
    ['orderFulfilledPayload', ORDER_FULFILLED_RULE],
    ['orderFundsHeldPayload', ORDER_FUNDS_HELD_RULE],
    ['orderReceiptConfirmedPayload', ORDER_RECEIPT_CONFIRMED_RULE],
    ['orderSettlementFailedPayload', ORDER_SETTLEMENT_FAILED_RULE],
    ['orderSettlementStartedPayload', ORDER_SETTLEMENT_STARTED_RULE],
  ] as const)('%s', (schema, rule) => {
    const upstream = fieldsOf(producerSource('marketplace-service/src/events/events.ts'), schema);
    for (const key of declaredKeys(rule)) expect(upstream).toContain(key);
  });

  it('MAINTENANCE_DUE', () => {
    const upstream = fieldsOf(maintenanceEvents, 'maintenanceDuePayload');
    for (const key of declaredKeys(MAINTENANCE_DUE_RULE)) expect(upstream).toContain(key);
  });
});
