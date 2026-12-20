import { createHash, randomUUID } from 'node:crypto';
import { parseEnvelope, type PurchaseOrderApprovalActionPayload } from '@rasta/contracts';
import { runWithContext, type OutboxRow } from '@rasta/nest-common';
import { createEnqueueRequestAudit } from '../purchase-order/approval-request-audit';
import { AGGREGATE_OF, resolvePartitionKey } from './routing';
import {
  PROCUREMENT_EVENT_SCHEMAS,
  PROCUREMENT_EVENTS,
  demandIdsDigest,
  validateProcurementPayload,
  type ProcurementEventName,
} from './events';

const PRODUCT = 'PRD_01JABCDEFGHJKMNPQRSTVWXYZ0';
const RFQ = 'RFQ_01JABCDEFGHJKMNPQRSTVWXYZ2';
const AGGREGATION = 'AGG_01JABCDEFGHJKMNPQRSTVWXYZ3';
const AT = '2026-10-16T10:00:00.000Z';

const window = {
  aggregationId: 'AGG_1',
  organizationId: 'ORG_BUYER',
  productId: PRODUCT,
  totalQuantity: 12,
};

const QUOTATION = 'QOT_01JABCDEFGHJKMNPQRSTVWXYZ4';

const APPROVAL_REQUEST = {
  action: 'REQUESTED',
  organizationId: 'ORG-BUYER',
  rfqId: RFQ,
  approvalId: 'POA_01JABCDEFGHJKMNPQRSTVWXYZ3',
  actorId: 'USR_SELECTOR',
  requestedAt: AT,
  requestId: randomUUID(),
  correlationId: randomUUID(),
} satisfies PurchaseOrderApprovalActionPayload;

/** A quotation's receipt as published: digests and identifiers, never a price, answer or note. */
const QUOTATION_RECEIPT = {
  rfqId: RFQ,
  quotationId: QUOTATION,
  organizationId: 'ORG_BUYER',
  supplierOrganizationId: 'ORG_01JABCDEFGHJKMNPQRSTVWXYZ1',
  receivedAt: AT,
  contentCommitment: 'c'.repeat(64),
  ciphertextSha256: 'd'.repeat(64),
  previousReceipt: 'e'.repeat(64),
  receipt: 'f'.repeat(64),
  submittedBy: 'USR_2',
};

/** SHA-256 of the empty string: the digest of a window that ended with no live demand. */
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** One payload as published for every event. */
const PUBLISHED: Record<ProcurementEventName, Record<string, unknown>> = {
  DEMAND_SUBMITTED: {
    demandId: 'DMD_1',
    aggregationId: 'AGG_1',
    organizationId: 'ORG_BUYER',
    productId: PRODUCT,
    quantity: 5,
    aggregationOpened: true,
    closesAt: '2026-10-23T10:00:00.000Z',
    submittedBy: 'USR_1',
    submittedAt: AT,
  },
  DEMAND_WITHDRAWN: {
    demandId: 'DMD_1',
    aggregationId: 'AGG_1',
    organizationId: 'ORG_BUYER',
    productId: PRODUCT,
    quantity: 5,
    withdrawnBy: 'USR_1',
    withdrawnAt: AT,
  },
  RFQ_QUALIFICATION: {
    actorId: 'USR_2',
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    rfqVersion: 3,
    quotationId: 'QOT_1',
    outcome: 'QUALIFIED',
  },
  RFQ_SCORING: {
    actorId: 'USR_2',
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    rfqVersion: 3,
    quotationId: 'QOT_1',
    outcome: 'SCORED',
  },
  QUOTATIONS_EVALUATED: {
    actorId: 'USR_2',
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    rfqVersion: 4,
    quotationCount: 2,
    matrixDigest: 'a'.repeat(64),
  },
  RFQ_EVALUATION_DENIED: {
    actorId: 'USR_2',
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    rfqVersion: 3,
    refusalCode: 'CONFLICT',
  },
  QUOTATIONS_OPENED: {
    actorId: 'USR_2',
    proposedBy: 'USR_1',
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    rfqVersion: 3,
    quotationCount: 1,
    outcome: 'OPENED',
  },
  RFQ_ISSUE_DENIED: {
    aggregationId: 'AGG_1',
    organizationId: 'ORG_BUYER',
    actorId: 'USR_1',
    refusalCode: 'FORBIDDEN',
  },
  RFQ_BUYER_ACCESS_DENIED: {
    actorId: 'USR_1',
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    rfqVersion: 2,
    action: 'read',
    refusalCode: 'FORBIDDEN',
  },
  RFQ_BUYER_LIST_DENIED: {
    actorId: 'USR_1',
    organizationId: 'ORG_BUYER',
    refusalCode: 'UPSTREAM_UNAVAILABLE',
  },
  RFQ_CANCELLATION_DENIED: {
    actorId: 'USR_1',
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    rfqVersion: 2,
    refusalCode: 'FORBIDDEN',
  },
  RFQ_OPENING: {
    actorId: 'USR_1',
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    rfqVersion: 2,
    outcome: 'PROPOSED',
  },
  QUOTATION_ACCESSED: {
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    action: 'READ_OWN_RECEIPT',
    outcome: 'READ',
    accessedAt: AT,
  },
  DEMAND_AGGREGATED: {
    ...window,
    demandCount: 2,
    demandIdsSha256: demandIdsDigest(['DMD_1', 'DMD_2']),
    settingVersion: null,
    closedAt: AT,
  },
  AGGREGATION_WINDOW_EXTENDED: {
    ...window,
    previousClosesAt: '2026-10-09T10:00:00.000Z',
    closesAt: '2026-10-16T10:00:00.000Z',
    windows: 1,
    extensionCount: 1,
  },
  AGGREGATION_REFERRED: {
    ...window,
    demandCount: 1,
    demandIdsSha256: demandIdsDigest(['DMD_1']),
    closedAt: AT,
  },
  AGGREGATION_LAPSED: {
    ...window,
    totalQuantity: 0,
    demandCount: 0,
    demandIdsSha256: EMPTY_SHA256,
    reasonCode: 'NO_LIVE_DEMAND',
    closedAt: AT,
  },
  AGGREGATION_CANCELLED: {
    ...window,
    demandCount: 2,
    demandIdsSha256: demandIdsDigest(['DMD_1', 'DMD_2']),
    cancelledBy: 'USR_1',
    cancelledAt: AT,
  },
  PURCHASE_ORDER_POLICY_CHANGED: {
    organizationId: 'ORG-BUYER',
    policyId: 'POP_01JABCDEFGHJKMNPQRSTVWXYZ1',
    policyVersion: 1,
    version: 3,
    hierarchyVersion: 7,
    status: 'ACTIVE',
  },
  PURCHASE_ORDER_APPROVAL_ACTION: APPROVAL_REQUEST,
  AGGREGATION_SETTING_CHANGED: {
    organizationId: 'ORG_BUYER',
    settingVersion: 2,
    previousVersion: 1,
    windowHours: 72,
    minQuantity: 500,
    shortfallPolicy: 'REFER',
    recordedBy: 'USR_1',
    recordedAt: AT,
  },
  RFQ_ISSUED: {
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    aggregationId: AGGREGATION,
    rfqVersion: 1,
    productId: PRODUCT,
    totalQuantity: 12,
    procurementNature: 'INQUIRY',
    quotationClosingAt: '2026-10-30T10:00:00.000Z',
    invitedSupplierOrganizationIds: ['ORG_01JABCDEFGHJKMNPQRSTVWXYZ1'],
    criteriaCount: 1,
    criteriaDigest: 'b'.repeat(64),
    keyId: 'RFK_1',
    issuedBy: 'USR_1',
    issuedAt: AT,
  },
  RFQ_CLOSED: {
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    aggregationId: AGGREGATION,
    rfqVersion: 2,
    quotationClosingAt: '2026-10-30T10:00:00.000Z',
    trigger: 'SWEEPER',
    closedBy: null,
    closedAt: '2026-10-30T10:00:01.000Z',
    quotationCount: 0,
  },
  RFQ_CANCELLED: {
    rfqId: RFQ,
    organizationId: 'ORG_BUYER',
    aggregationId: AGGREGATION,
    rfqVersion: 2,
    previousStatus: 'PUBLISHED',
    reasonCode: 'BUYER_REQUEST',
    cancelledBy: 'USR_1',
    cancelledAt: AT,
  },
  QUOTATION_SUBMITTED: { ...QUOTATION_RECEIPT, revision: 1 },
  QUOTATION_REVISED: { ...QUOTATION_RECEIPT, revision: 2 },
  QUOTATION_WITHDRAWN: {
    rfqId: RFQ,
    quotationId: QUOTATION,
    organizationId: 'ORG_BUYER',
    supplierOrganizationId: 'ORG_01JABCDEFGHJKMNPQRSTVWXYZ1',
    revision: 2,
    withdrawnBy: 'USR_2',
    withdrawnAt: AT,
  },
};

/** What each event is keyed by: the aggregation, a setting's organization, an RFQ's id. */
const KEY_OF = (name: ProcurementEventName): string =>
  name === 'PURCHASE_ORDER_POLICY_CHANGED'
    ? 'ORG-BUYER'
    : name === 'AGGREGATION_SETTING_CHANGED' || name === 'RFQ_BUYER_LIST_DENIED'
      ? 'ORG_BUYER'
      : (name.startsWith('RFQ_') && name !== 'RFQ_ISSUE_DENIED') ||
          name === 'PURCHASE_ORDER_APPROVAL_ACTION' ||
          name.startsWith('QUOTATION_') ||
          name.startsWith('QUOTATIONS_')
        ? RFQ
        : 'AGG_1';

describe('the procurement events (ADR-070 § 9)', () => {
  it('have a schema and an aggregate for every registered event', () => {
    const names = [
      'DEMAND_SUBMITTED',
      'DEMAND_WITHDRAWN',
      'DEMAND_AGGREGATED',
      'AGGREGATION_WINDOW_EXTENDED',
      'AGGREGATION_REFERRED',
      'AGGREGATION_LAPSED',
      'AGGREGATION_CANCELLED',
      'AGGREGATION_SETTING_CHANGED',
      'PURCHASE_ORDER_POLICY_CHANGED',
      'PURCHASE_ORDER_APPROVAL_ACTION',
      'RFQ_ISSUED',
      'RFQ_CLOSED',
      'RFQ_CANCELLED',
      'QUOTATION_SUBMITTED',
      'QUOTATION_REVISED',
      'QUOTATION_WITHDRAWN',
      'QUOTATION_ACCESSED',
      'RFQ_ISSUE_DENIED',
      'RFQ_BUYER_ACCESS_DENIED',
      'RFQ_BUYER_LIST_DENIED',
      'RFQ_CANCELLATION_DENIED',
      'RFQ_OPENING',
      'RFQ_QUALIFICATION',
      'RFQ_SCORING',
      'QUOTATIONS_EVALUATED',
      'RFQ_EVALUATION_DENIED',
      'QUOTATIONS_OPENED',
    ];
    expect(Object.keys(PROCUREMENT_EVENTS)).toEqual(names);
    expect(Object.keys(PROCUREMENT_EVENT_SCHEMAS)).toEqual(names);
    expect(Object.keys(AGGREGATE_OF)).toEqual(names);
  });

  it.each(Object.keys(PUBLISHED) as ProcurementEventName[])(
    '%s accepts its published payload and selects the expected partition',
    (name) => {
      const payload = validateProcurementPayload(name, PUBLISHED[name]);
      expect(resolvePartitionKey(name, payload).key).toBe(KEY_OF(name));
    },
  );

  it.each(Object.keys(PUBLISHED) as ProcurementEventName[])(
    '%s refuses a field it does not publish: no note, reason or amount can ride along',
    (name) => {
      for (const extra of ['note', 'reason', 'amountMinor', 'unitPriceMinor']) {
        expect(() =>
          validateProcurementPayload(name, { ...PUBLISHED[name], [extra]: 'x' }),
        ).toThrow(/does not match its published contract/);
      }
    },
  );

  describe('purchase order approval request evidence', () => {
    const name = PROCUREMENT_EVENTS.PURCHASE_ORDER_APPROVAL_ACTION;
    const audit = APPROVAL_REQUEST;
    const actor = {
      authType: 'USER' as const,
      organizationId: audit.organizationId,
      organizationIds: [audit.organizationId],
      roles: ['ORGANIZATION_ADMIN'],
      requestId: audit.requestId,
      correlationId: audit.correlationId,
      startedAt: 0,
      userId: audit.actorId,
      platformUserId: true,
      issuer: 'issuer',
      subject: 'selector',
    };

    function fixture() {
      const enqueue = createEnqueueRequestAudit({ SERVICE_VERSION: '1.0.0' });
      const allocate = jest.fn().mockResolvedValue([{ allocated: 7n }]);
      const create = jest.fn<Promise<void>, [{ data: OutboxRow }]>().mockResolvedValue(undefined);
      const tx = {
        $queryRawUnsafe: allocate,
        outboxMessage: { create },
      } as unknown as Parameters<typeof enqueue>[0];
      return {
        allocate,
        create,
        write: (input: PurchaseOrderApprovalActionPayload) =>
          runWithContext(actor, () => enqueue(tx, input)),
      };
    }

    it('round-trips the writer’s approval aggregate on the RFQ stream', async () => {
      const { write, allocate, create } = fixture();
      await write(audit);
      expect(allocate).toHaveBeenCalledWith(expect.any(String), 'rasta.procurement.v1', RFQ);
      expect(create).toHaveBeenCalledTimes(1);
      const row = create.mock.calls[0]?.[0].data;
      const wire: unknown = JSON.parse(JSON.stringify(row?.payload));
      const envelope = parseEnvelope(wire, PROCUREMENT_EVENT_SCHEMAS[name]);
      expect(envelope).toMatchObject({
        eventName: name,
        aggregateType: 'PurchaseOrderApprovalRequest',
        aggregateId: audit.approvalId,
        tenantId: audit.organizationId,
        actor: { type: 'USER', id: audit.actorId },
        correlationId: audit.correlationId,
        occurredAt: AT,
        streamSeq: 7,
        streamKey: RFQ,
      });
      const payload = validateProcurementPayload(name, envelope.payload);
      expect(payload).toStrictEqual(audit);
      expect(row).toMatchObject({
        topic: 'rasta.procurement.v1',
        partitionKey: resolvePartitionKey(name, payload).key,
        aggregateType: AGGREGATE_OF[name],
        aggregateId: payload.approvalId,
        organizationId: payload.organizationId,
      });
    });

    it('refuses another tenant before allocating a sequence or writing evidence', async () => {
      const { write, allocate, create } = fixture();
      await expect(write({ ...audit, organizationId: 'ORG-OTHER' })).rejects.toThrow(
        'Invalid purchase order approval evidence',
      );
      expect(allocate).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });

    it('never falls back to another partition when the RFQ is missing', () => {
      expect(() =>
        resolvePartitionKey(name, {
          organizationId: audit.organizationId,
          aggregationId: AGGREGATION,
        }),
      ).toThrow(/no rfqId/);
    });

    it('rejects frozen quotation terms at the registry boundary', () => {
      const terms = {
        quotationId: QUOTATION,
        supplierOrganizationId: 'ORG-SELLER',
        unitPriceMinor: '100',
      };
      expect(() => validateProcurementPayload(name, { ...audit, terms })).toThrow(
        /does not match its published contract/,
      );
    });
  });

  it('keeps scoring decisions and denials free of scores, identities of suppliers and reasons', () => {
    const { quotationId, ...audit } = PUBLISHED.RFQ_SCORING;
    for (const payload of [
      PUBLISHED.RFQ_SCORING,
      { ...audit, quotationId, outcome: 'RECUSED' },
      { ...audit, outcome: 'DENIED', refusalCode: 'FORBIDDEN' },
    ]) {
      expect(validateProcurementPayload('RFQ_SCORING', payload)).toEqual(payload);
      for (const field of [
        'scoreScaled',
        'criterionCode',
        'reasonCode',
        'price',
        'supplierOrganizationId',
        'total',
        'subject',
      ])
        expect(() =>
          validateProcurementPayload('RFQ_SCORING', { ...payload, [field]: 'x' }),
        ).toThrow();
    }
  });

  it('never publishes ranks, scores, bids or a winner at evaluation', () => {
    for (const field of [
      'rows',
      'scores',
      'rank',
      'totalScaled',
      'selectedQuotationId',
      'supplierOrganizationId',
      'winner',
      'price',
    ]) {
      expect(() =>
        validateProcurementPayload('QUOTATIONS_EVALUATED', {
          ...PUBLISHED.QUOTATIONS_EVALUATED,
          [field]: 'x',
        }),
      ).toThrow();
    }
  });

  it('keeps prices, reasons and supplier identifiers out of qualification events', () => {
    for (const extra of [
      { price: '123' },
      { reasonCode: 'OTHER' },
      { supplierOrganizationId: 'ORG_2' },
    ]) {
      expect(() =>
        validateProcurementPayload('RFQ_QUALIFICATION', {
          ...PUBLISHED.RFQ_QUALIFICATION,
          ...extra,
        }),
      ).toThrow();
    }
    const denial = { ...PUBLISHED.RFQ_OPENING, outcome: 'DENIED', refusalCode: 'FORBIDDEN' };
    expect(() => validateProcurementPayload('RFQ_QUALIFICATION', denial)).not.toThrow();
    expect(() =>
      validateProcurementPayload('RFQ_QUALIFICATION', {
        ...denial,
        refusalCode: 'private detail',
      }),
    ).toThrow();
  });

  it('requires a closed platform error code for a denied opening', () => {
    const denial = { ...PUBLISHED.RFQ_OPENING, outcome: 'DENIED' };
    for (const payload of [denial, { ...denial, refusalCode: 'private detail' }]) {
      expect(() => validateProcurementPayload('RFQ_OPENING', payload)).toThrow();
    }
  });

  it('refuses an instant with an offset: UTC only', () => {
    expect(() =>
      validateProcurementPayload('DEMAND_SUBMITTED', {
        ...PUBLISHED.DEMAND_SUBMITTED,
        submittedAt: '2026-10-16T13:30:00+03:30',
      }),
    ).toThrow();
  });

  it('refuses a quantity that is not a whole positive number, and a product not of marketplace’s shape', () => {
    for (const quantity of [0, -1, 1.5, 2_147_483_648]) {
      expect(() =>
        validateProcurementPayload('DEMAND_SUBMITTED', { ...PUBLISHED.DEMAND_SUBMITTED, quantity }),
      ).toThrow();
    }
    expect(() =>
      validateProcurementPayload('DEMAND_SUBMITTED', {
        ...PUBLISHED.DEMAND_SUBMITTED,
        productId: 'SKU-1',
      }),
    ).toThrow();
  });

  it('carries a window’s total as a whole number up to MAX_QUANTITY (ADR-070 § 2)', () => {
    expect(() =>
      validateProcurementPayload('DEMAND_AGGREGATED', {
        ...PUBLISHED.DEMAND_AGGREGATED,
        totalQuantity: 2_147_483_647,
      }),
    ).not.toThrow();
    for (const totalQuantity of [2_147_483_648, -1, 1.5, '12']) {
      expect(() =>
        validateProcurementPayload('DEMAND_AGGREGATED', {
          ...PUBLISHED.DEMAND_AGGREGATED,
          totalQuantity,
        }),
      ).toThrow();
    }
  });

  it('names a window’s demands by count and digest, never by an unbounded list (ADR-070 § 9)', () => {
    for (const name of [
      'DEMAND_AGGREGATED',
      'AGGREGATION_REFERRED',
      'AGGREGATION_LAPSED',
      'AGGREGATION_CANCELLED',
    ] as const) {
      expect(() =>
        validateProcurementPayload(name, { ...PUBLISHED[name], demandIds: ['DMD_1'] }),
      ).toThrow();
      expect(() =>
        validateProcurementPayload(name, { ...PUBLISHED[name], demandIdsSha256: 'ABC' }),
      ).toThrow();
    }
  });

  it('digests the ids sorted and joined by a newline, whatever order they come in', () => {
    const expected = createHash('sha256').update('DMD_1\nDMD_2', 'utf8').digest('hex');
    expect(demandIdsDigest(['DMD_2', 'DMD_1'])).toBe(expected);
    expect(demandIdsDigest(['DMD_1', 'DMD_2'])).toBe(expected);
    expect(demandIdsDigest([])).toBe(EMPTY_SHA256);
  });

  it('a READY window names at least one demand; a lapsed one names its closed reason', () => {
    expect(() =>
      validateProcurementPayload('DEMAND_AGGREGATED', {
        ...PUBLISHED.DEMAND_AGGREGATED,
        demandCount: 0,
      }),
    ).toThrow();
    expect(() =>
      validateProcurementPayload('AGGREGATION_LAPSED', {
        ...PUBLISHED.AGGREGATION_LAPSED,
        reasonCode: 'BECAUSE',
      }),
    ).toThrow();
  });

  it('a cancellation names its demands and who cancelled, never why', () => {
    expect(() =>
      validateProcurementPayload('AGGREGATION_CANCELLED', {
        ...PUBLISHED.AGGREGATION_CANCELLED,
        demandCount: 0,
      }),
    ).toThrow();
    expect(() =>
      validateProcurementPayload('AGGREGATION_CANCELLED', {
        ...PUBLISHED.AGGREGATION_CANCELLED,
        cancelReason: 'no longer needed',
      }),
    ).toThrow();
  });
});

describe('routing', () => {
  it('says what each event is about: the demand or the aggregation', () => {
    expect(AGGREGATE_OF.DEMAND_SUBMITTED).toBe('DemandRequest');
    expect(AGGREGATE_OF.DEMAND_WITHDRAWN).toBe('DemandRequest');
    expect(AGGREGATE_OF.DEMAND_AGGREGATED).toBe('DemandAggregation');
  });

  it('refuses an event that names no aggregation to key it by', () => {
    expect(() => resolvePartitionKey('DEMAND_SUBMITTED', {})).toThrow(/no aggregationId/);
  });

  it('keys an RFQ’s events by the RFQ — with the aggregation it came from in the payload — and refuses one that names none (plan PR 6)', () => {
    for (const name of ['RFQ_ISSUED', 'RFQ_CLOSED', 'RFQ_CANCELLED'] as const) {
      expect(AGGREGATE_OF[name]).toBe('Rfq');
      expect(() => resolvePartitionKey(name, { aggregationId: AGGREGATION })).toThrow(/no rfqId/);
    }
  });

  it('an RFQ’s events carry no label, reason text or amount, and a close names its person only when a person closed it', () => {
    for (const extra of [{ criteria: [] }, { cancelReason: 'over budget' }, { amountMinor: '1' }]) {
      for (const name of ['RFQ_ISSUED', 'RFQ_CLOSED', 'RFQ_CANCELLED'] as const) {
        expect(() => validateProcurementPayload(name, { ...PUBLISHED[name], ...extra })).toThrow();
      }
    }
    expect(() =>
      validateProcurementPayload('RFQ_CLOSED', { ...PUBLISHED.RFQ_CLOSED, closedBy: 'USR_1' }),
    ).toThrow();
    expect(
      validateProcurementPayload('RFQ_CLOSED', {
        ...PUBLISHED.RFQ_CLOSED,
        trigger: 'MANUAL',
        closedBy: 'USR_1',
      }),
    ).toMatchObject({ trigger: 'MANUAL' });
  });

  it('keys a setting version by its organization, and refuses one that names none (plan PR 3)', () => {
    expect(AGGREGATE_OF.AGGREGATION_SETTING_CHANGED).toBe('AggregationSetting');
    expect(
      resolvePartitionKey('AGGREGATION_SETTING_CHANGED', { organizationId: 'ORG_1' }).key,
    ).toBe('ORG_1');
    expect(() => resolvePartitionKey('AGGREGATION_SETTING_CHANGED', {})).toThrow(
      /no organizationId/,
    );
  });

  it('a setting version names the one before it, null before the first, and no free text', () => {
    const first = {
      ...PUBLISHED.AGGREGATION_SETTING_CHANGED,
      settingVersion: 1,
      previousVersion: null,
    };
    expect(validateProcurementPayload('AGGREGATION_SETTING_CHANGED', first)).toEqual(first);
    for (const wrong of [
      { settingVersion: 1, previousVersion: 1 },
      { settingVersion: 3, previousVersion: 1 },
      { settingVersion: 2, previousVersion: null },
      { minQuantity: 2_147_483_648 },
      { windowHours: 8761 },
      { shortfallPolicy: 'WAIT' },
    ]) {
      expect(() =>
        validateProcurementPayload('AGGREGATION_SETTING_CHANGED', {
          ...PUBLISHED.AGGREGATION_SETTING_CHANGED,
          ...wrong,
        }),
      ).toThrow(/does not match its published contract/);
    }
  });
});
