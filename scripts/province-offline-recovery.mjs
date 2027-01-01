// @ts-check
// The rollback CLI imports the synthetic fixture adapter. Direct invocation
// exports a reverse proposal or checks a local review for the previous profile.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DATABASES_SQL, readRegularFile } from './backup-restore-drill-lib.mjs';
import { assertPrivateDirectory } from './backup-restore-drill-recovery.mjs';
import { prepareBundle } from './province-bundle-plan.mjs';
import {
  CLAIM_SUBMISSION_ENDPOINT,
  EMPTY_SQL,
  MARKERS_SQL,
  QUOTATION_RECEIPTS,
  SNAPSHOT_FORMAT,
  TENANTS,
  pinDump,
  restoreProvinceFixtures,
  transactionChecksFor,
} from './province-restore-drill.mjs';

const MAX_ROWS_BYTES = 64 * 1024;
const CONFIRM_TIMEOUT_MS = 60_000;
const RECHECK = 'recheck';

const READ_ROWS = {
  maxBytes: MAX_ROWS_BYTES,
  noFollow: true,
  /** @param {import('node:fs').Stats} stat */
  inspect(stat) {
    if (stat.nlink !== 1) throw new Error();
  },
};
const PRIVATE_FILE = /** @type {const} */ ({ flag: 'wx', mode: 0o600 });
const FIRST_RIAL = BigInt(Number.MAX_SAFE_INTEGER) + 2n;
const MARKETPLACE = 'rasta_marketplace';
const INVENTORY = 'rasta_inventory';
const PROCUREMENT = 'rasta_procurement';
const ASSET = 'rasta_asset';
const SUPPLIER = 'rasta_supplier';
const SUPPLIER_CAPABILITIES = new Set(['GOODS_SUPPLY', 'WORKSHOP_SERVICE', 'CONTRACTING']);
const ECONOMIC = 'rasta_economic';
const LEDGER_INDEX = 3;
const PURCHASE_TRIGGER = 'ORDER_COMPLETED';

/**
 * One bounded confirmation in the CLI's current disposable session. Only
 * the allowlisted route is shown. Never echo input or pass it to the child.
 * @param {string} route
 * @param {boolean} guided
 * @returns {Promise<boolean>}
 */
export async function confirmHealthRecheck(route, guided) {
  process.stderr.write(
    `STOPPED — تمرین محلی متوقف شد. مسیر ${route} در نسخهٔ قبلی پاسخ 503 داد.\n`,
  );
  const input = process.stdin;
  // Unattended ordinary drills must not treat a pipeline as operator consent.
  if (!guided && !input.isTTY) return false;
  process.stderr.write(
    `راه‌اندازی و اعمال مجدد تغییرات مجاز نیست. برای یک بار بررسی دوبارهٔ داده‌ها و مسیرها تا ${CONFIRM_TIMEOUT_MS / 1000} ثانیه ${RECHECK} را وارد کنید. برای پایان، Enter بزنید.\n`,
  );
  let cancelled = false;
  const stop = () => {
    cancelled = true;
    input.destroy();
  };
  const timeout = setTimeout(stop, CONFIRM_TIMEOUT_MS);
  process.once('SIGINT', stop);
  try {
    let reply = '';
    const line = RECHECK + '\n';
    const windowsLine = RECHECK + '\r\n';
    for await (const chunk of input) {
      if (cancelled || chunk.length > windowsLine.length) return false;
      reply += chunk.toString('utf8');
      if (reply === line || reply === windowsLine) return true;
      if (!line.startsWith(reply) && !windowsLine.startsWith(reply)) return false;
    }
    return false;
  } finally {
    clearTimeout(timeout);
    process.off('SIGINT', stop);
  }
}

/** @param {string | Buffer} value @returns {string} */
function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

// The offline bundle uses only Node built-ins. Match @rasta/sealing's
// length-prefixed public receipt fields without handling any bid envelope.
/** @param {...string} fields @returns {string} */
function receiptHash(...fields) {
  const hash = createHash('sha256');
  for (const field of fields) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(Buffer.byteLength(field));
    hash.update(length).update(field);
  }
  return hash.digest('hex');
}

/**
 * @typedef {{rfqId: string, previousReceipt: string, quotationId: string, revision: number,
 *   receivedAt: string, ciphertextSha256: string, contentCommitment: string}} QuotationLink
 * @param {QuotationLink} link @returns {string}
 */
function linkedReceipt(link) {
  return receiptHash(
    QUOTATION_RECEIPTS.link,
    link.rfqId,
    link.previousReceipt,
    link.quotationId,
    String(link.revision),
    link.receivedAt,
    link.ciphertextSha256,
    link.contentCommitment,
  );
}

/**
 * @param {string} organizationId @param {string} rfqId @param {string} quotationId
 * @returns {(QuotationLink & {organizationId: string, seq: number, eligibleAsOf: string, receipt: string})[]}
 */
function quotationHistory(organizationId, rfqId, quotationId) {
  let previousReceipt = receiptHash(QUOTATION_RECEIPTS.genesis, rfqId);
  return ['2026-01-02T09:00:00.001Z', '2026-01-02T09:05:00.020Z', '2026-01-02T09:10:00.300Z'].map(
    (receivedAt, index) => {
      const revision = index + 1;
      const link = {
        organizationId,
        rfqId,
        seq: revision,
        quotationId,
        revision,
        receivedAt,
        eligibleAsOf: receivedAt,
        ciphertextSha256: digest(`sealed/${quotationId}/${revision}`),
        contentCommitment: digest(`commitment/${quotationId}/${revision}`),
        previousReceipt,
      };
      const receipt = linkedReceipt(link);
      previousReceipt = receipt;
      return { ...link, receipt };
    },
  );
}

// Physical resolution and a request for a refund are distinct. The synthetic
// case is open, with no awarded amount or reversal journal.
/** @param {string} organizationId @param {number} i @param {string} amountMinor @param {boolean} [purchaseFulfilment] */
export function returnJourney(organizationId, i, amountMinor, purchaseFulfilment = false) {
  const supplierOrganizationId = purchaseFulfilment
    ? TENANTS[TENANTS.length - 1 - i]
    : 'supplier-' + i;
  const fulfilledAt = '2026-11-29T12:00:00.000Z';
  const productId = 'product-' + i;
  const orderId = 'order-' + i;
  const orderLineId = 'line-' + i;
  const returnRequestId = 'return-' + i;
  const transactionId = 'transaction-' + i;
  const settlementId = 'settlement-' + i;
  const statuses = ['REQUESTED', 'AUTHORIZED', 'IN_TRANSIT', 'RECEIVED', 'INSPECTED', 'RESOLVED'];
  const events = statuses.map((toStatus, index) => ({
    organizationId,
    id: returnRequestId + '-event-' + index,
    returnRequestId,
    version: index + 1,
    fromStatus: statuses[index - 1] ?? null,
    toStatus,
  }));
  const amounts = {
    currency: 'IRR',
    grossAmountMinor: amountMinor,
    commissionAmountMinor: '0',
    netAmountMinor: amountMinor,
  };
  return {
    marketplace: [
      {
        organizationId,
        id: orderId,
        supplierOrganizationId,
        status: 'COMPLETED',
        ...(purchaseFulfilment && {
          fulfilledAt,
          receiptConfirmedAt: '2026-11-30T12:00:00.000Z',
          receiptConfirmedBy: 'synthetic-buyer-' + i,
        }),
        completedAt: '2026-12-01T00:00:00.000Z',
        economicTransactionId: transactionId,
        economicSettlementId: settlementId,
        currency: amounts.currency,
        totalAmountMinor: amountMinor,
      },
      {
        organizationId,
        id: orderLineId,
        orderId,
        productId,
        quantity: 1,
        currency: amounts.currency,
        unitPriceMinor: amountMinor,
        lineTotalMinor: amountMinor,
      },
      {
        organizationId,
        id: returnRequestId,
        orderId,
        supplierOrganizationId,
        status: 'RESOLVED',
        version: events.length,
        returnShipmentId: 'shipment-' + i,
        resolvedAt: '2026-12-03T00:00:00.000Z',
        reason: 'private synthetic return ' + i,
      },
      {
        organizationId,
        id: 'return-line-' + i,
        returnRequestId,
        orderLineId,
        productId,
        quantity: 1,
      },
      { organizationId, events },
      ...(purchaseFulfilment
        ? [
            {
              organizationId,
              id: 'fulfilment-' + i,
              orderId,
              fulfilledAt,
              fulfilledBy: 'synthetic-seller-' + i,
              fulfilledByOrganizationId: supplierOrganizationId,
            },
          ]
        : []),
    ],
    refund: {
      organizationId,
      id: 'reversal-' + i,
      transactionId,
      settlementId,
      sourceType: 'RETURN_REQUEST',
      sourceReference: returnRequestId,
      status: 'OPEN',
      grossMinor: null,
      commissionMinor: null,
      netMinor: null,
      journalId: null,
      settlement: {
        organizationId,
        id: settlementId,
        transactionId,
        payerOrganizationId: organizationId,
        payeeOrganizationId: supplierOrganizationId,
        ...amounts,
      },
      transaction: {
        organizationId,
        id: transactionId,
        counterpartyOrganizationId: supplierOrganizationId,
        transactionType: 'MARKETPLACE_ORDER',
        sourceType: 'ORDER',
        sourceReference: orderId,
        status: 'SETTLED',
        ...amounts,
      },
    },
  };
}

// Synthetic historical records only. A restored decision is read back from
// the qualification row, never submitted to the service for a second review.
/** @param {string} organizationId @param {number} i @returns {(FixtureRow & Record<string, unknown>)[]} */
export function supplierJourney(organizationId, i) {
  const supplierId = 'supplier-' + i;
  const registeredBy = 'registrar-' + i;
  const registeredAt = '2026-11-01T00:00:00.000Z';
  // Each registration includes a claim with no qualification decision.
  const capabilities = ['GOODS_SUPPLY', i === 0 ? 'WORKSHOP_SERVICE' : 'CONTRACTING'];
  const rejected = i === 1;
  /** @param {string} prefix @param {string} submittedAt */
  function submission(prefix, submittedAt) {
    const qualificationId = prefix + 'qualification-' + i;
    const submittedBy = prefix + 'applicant-' + i;
    return {
      organizationId,
      supplierId,
      id: qualificationId,
      submittedBy,
      submittedAt,
      submittedCorrelationId: prefix + 'submission-' + i,
      evidence: [0, 1].map((index) => ({
        id: prefix + 'attachment-' + i + '-' + index,
        organizationId,
        qualificationId,
        documentId: prefix + 'private-document-' + i + '-' + index,
        label: index === 0 ? 'برچسب خصوصی مدرک آزمایشی ' + i : null,
        attachedBy: submittedBy,
        attachedAt: submittedAt,
      })),
    };
  }
  // Supplier status is independent of the qualification decision.
  const suspended = i === 0;
  const reinstatedAt = '2026-11-05T00:00:00.000Z';
  const suspendedAgainAt = '2026-11-06T00:00:00.000Z';
  /** @param {boolean} open @returns {FixtureRow & Record<string, unknown>} */
  function episode(open) {
    const id = 'suspension-' + i + (open ? '-2' : '-1');
    return {
      organizationId,
      supplierId,
      id,
      reason: 'دلیل خصوصی تعلیق آزمایشی ' + id,
      suspendedBy: 'suspender-' + i,
      suspendedAt: open ? suspendedAgainAt : '2026-11-04T00:00:00.000Z',
      suspendedCorrelationId: 'suspend-' + id,
      reinstatedBy: open ? null : 'reinstater-' + i,
      reinstatedAt: open ? null : reinstatedAt,
      reinstatedCorrelationId: open ? null : 'reinstate-' + id,
      reinstatementNote: open ? null : 'توضیح خصوصی رفع تعلیق آزمایشی ' + i,
    };
  }
  return [
    {
      organizationId,
      id: supplierId,
      displayName: 'تأمین‌کننده آزمایشی ' + i,
      status: suspended ? 'SUSPENDED' : 'ACTIVE',
      registeredBy,
      registeredAt,
      registeredCorrelationId: 'registration-' + i,
      updatedAt: suspended ? suspendedAgainAt : reinstatedAt,
      capabilities: capabilities.map((capability, index) => ({
        id: 'declaration-' + i + '-' + index,
        organizationId,
        supplierId,
        capability,
        declaredBy: registeredBy,
        declaredAt: registeredAt,
      })),
    },
    {
      ...submission('', '2026-11-02T00:00:00.000Z'),
      capability: capabilities[0],
      state: rejected ? 'REJECTED' : 'APPROVED',
      statement: 'درخواست آزمایشی ' + i,
      decidedBy: 'reviewer-' + i,
      decidedAt: '2026-11-03T00:00:00.000Z',
      decidedCorrelationId: 'decision-' + i,
      decisionNote: 'یادداشت خصوصی آزمایشی ' + i,
      rejectionReason: rejected ? 'نقص مدرک آزمایشی' : null,
    },
    {
      ...submission('pending-', '2026-11-03T12:00:00.000Z'),
      capability: capabilities[1],
      state: 'SUBMITTED',
      statement: 'درخواست آزمایشی در انتظار بررسی ' + i,
      decidedBy: null,
      decidedAt: null,
      decidedCorrelationId: null,
      decisionNote: null,
      rejectionReason: null,
    },
    episode(false),
    ...(suspended ? [episode(true)] : []),
  ];
}

// Synthetic database row for both local transports. The same opaque key may
// belong to different tenants. No service call or replay is involved.
/**
 * @typedef {{organization_id: string, endpoint: string, key: string, request_hash: string,
 *   claim_token: string, state: string, response_status: number,
 *   response_body: {id: string, createdAt: string, updatedAt: string},
 *   created_at: string, expires_at: string}} ClaimSubmissionReceipt
 * @param {string} organizationId @param {string} claimId @returns {ClaimSubmissionReceipt}
 */
export function claimSubmissionReceipt(organizationId, claimId) {
  const submitted = '2026-12-01T00:00:00.123Z';
  return {
    organization_id: organizationId,
    endpoint: CLAIM_SUBMISSION_ENDPOINT,
    key: 'fixture-submission',
    request_hash: rowDigest([organizationId, 'synthetic-request', claimId]),
    claim_token: 'claim-v1:' + rowDigest([organizationId, 'synthetic-binding', claimId]),
    state: 'COMPLETED',
    response_status: 201,
    response_body: { id: claimId, createdAt: submitted, updatedAt: submitted },
    created_at: '2026-12-01T00:00:00.000Z',
    expires_at: '2026-12-02T00:00:00.456Z',
  };
}

// Each tenant has its own synthetic rows in the selected check's table order.
// No payment processor or workflow participates in this byte-for-byte check.
/** @typedef {{purchaseRewards?: boolean, returnRefunds?: boolean, purchaseFulfilment?: boolean}} EvidenceOptions */
/** @param {string} database @param {EvidenceOptions} options */
function transactions(database, { purchaseRewards, returnRefunds, purchaseFulfilment }) {
  return TENANTS.map((organizationId, i) => {
    const amountMinor = (FIRST_RIAL + BigInt(i)).toString();
    switch (database) {
      case SUPPLIER:
        return supplierJourney(organizationId, i);
      case MARKETPLACE:
        return returnJourney(organizationId, i, amountMinor, purchaseFulfilment).marketplace;
      case INVENTORY: {
        // Stock and outbound shipments belong to the seller. The other
        // tenant is the consignee, and owns the corresponding order.
        const buyer = TENANTS.length - 1 - i;
        const warehouseId = 'warehouse-' + i;
        const stockItemId = 'stock-' + i;
        const orderReference = 'order-' + buyer;
        return [
          { organizationId, id: stockItemId, warehouseId, productId: 'product-' + buyer },
          {
            organizationId,
            id: 'reservation-' + i,
            warehouseId,
            stockItemId,
            holderOrganizationId: organizationId,
            orderReference,
            quantity: 1,
            status: 'CONSUMED',
            endedAt: '2026-11-29T10:00:00.000Z',
            endedBy: 'synthetic-picker-' + i,
          },
          {
            organizationId,
            id: 'outbound-' + i,
            originWarehouseId: warehouseId,
            consigneeOrganizationId: TENANTS[buyer],
            orderReference,
            status: 'DELIVERED',
            version: 3,
            dispatchedAt: '2026-11-29T11:00:00.000Z',
            dispatchedBy: 'synthetic-dispatcher-' + i,
            deliveredAt: '2026-11-30T11:00:00.000Z',
            deliveredBy: 'synthetic-carrier-' + i,
          },
        ];
      }
      case PROCUREMENT: {
        const quantity = i + 2;
        const rfqId = 'rfq-' + i;
        const quotationId = 'quote-' + i;
        const supplierOrganizationId = 'supplier-' + i;
        const purchaseOrderId = 'po-' + i;
        const receipts = quotationHistory(organizationId, rfqId, quotationId);
        const latest = receipts[receipts.length - 1];
        // The synthetic quotation is per unit. Preserve every rial in the
        // original snapshot even above JavaScript's safe integer range.
        const unitPriceMinor = amountMinor;
        return [
          { organizationId, id: 'request-' + i },
          { organizationId, id: 'group-' + i, requestId: 'request-' + i, quantity },
          {
            organizationId,
            id: rfqId,
            groupId: 'group-' + i,
            status: 'AWARDED',
            issuedAt: '2026-01-02T08:00:00.000Z',
            quotationClosingAt: '2026-01-02T10:00:00.000Z',
            totalQuantity: quantity,
          },
          {
            organizationId,
            id: quotationId,
            rfqId,
            supplierOrganizationId,
            status: 'SUBMITTED',
            withdrawnAt: null,
            submittedAt: receipts[0].receivedAt,
            revision: latest.revision,
            receivedAt: latest.receivedAt,
            ciphertextSha256: latest.ciphertextSha256,
            contentCommitment: latest.contentCommitment,
            amountMinor,
          },
          {
            organizationId,
            id: purchaseOrderId,
            rfqId,
            quotationId,
            supplierOrganizationId,
            status: 'ISSUED',
            amountMinor: (BigInt(quantity) * BigInt(unitPriceMinor)).toString(),
          },
          { organizationId, purchaseOrderId, quantity, unitPriceMinor },
          receipts,
        ];
      }
      case ECONOMIC: {
        const account = { organizationId, id: 'account-' + i, currency: 'IRR' };
        const wallet = { organizationId, id: 'wallet-' + i, currency: 'IRR' };
        const payments = [
          {
            organizationId,
            id: 'intent-' + i,
            walletId: wallet.id,
            amountMinor,
            currency: wallet.currency,
            wallet,
          },
          { organizationId, id: 'task-' + i, paymentIntentId: 'intent-' + i },
          {
            organizationId,
            id: 'resolution-' + i,
            taskId: 'task-' + i,
            paymentIntentId: 'intent-' + i,
          },
          {
            organizationId,
            account,
            journal: { organizationId, id: 'journal-' + i },
            // Each of the two tenants pays the other once. Both legs refer
            // to the payer's journal and use their own tenant's account.
            entries: TENANTS.map((_, payer) => ({
              organizationId,
              id: 'entry-' + i + '-' + payer,
              journalId: 'journal-' + payer,
              accountId: account.id,
              currency: account.currency,
              direction: payer === i ? 'DEBIT' : 'CREDIT',
              amountMinor: (FIRST_RIAL + BigInt(payer)).toString(),
            })),
          },
        ];
        const refunds = returnRefunds
          ? [returnJourney(organizationId, i, amountMinor, purchaseFulfilment).refund]
          : [];
        if (!purchaseRewards) return [...payments, ...refunds];
        const order = {
          organizationId,
          triggerEvent: PURCHASE_TRIGGER,
          sourceReference: 'order-' + i,
        };
        const ruleIds = ['rule-1', 'rule-2'];
        const reservation = {
          ...order,
          origin: 'EVENT',
          eventId: 'event-' + i,
          outcome: 'EVALUATED',
          ruleIds,
          subjectUserId: 'synthetic-buyer-' + i,
          occurredAt: '2026-12-01T00:00:00.000Z',
        };
        const details = ruleIds.map((ruleId, index) => ({
          ...order,
          ruleId,
          points: i + index + 1,
          periodKey: '2026-12',
        }));
        return [...payments, reservation, details, ...refunds];
      }
      case ASSET: {
        const assetId = 'asset-' + i;
        const ownershipGeneration = 0;
        const policyId = 'policy-' + i;
        const claimId = 'claim-' + i;
        const receipt = claimSubmissionReceipt(organizationId, claimId);
        const documents = [null, '2026-12-02T12:00:00.123Z'].map((documentRemovedAt, index) => ({
          organizationId,
          id: 'attachment-' + i + '-' + index,
          claimId,
          assetId,
          documentId: 'document-' + i + '-' + index,
          documentRemovedAt,
          createdAt: '2026-12-01T12:00:00.000Z',
          createdBy: 'creator-' + i,
        }));
        return [
          {
            organizationId,
            id: policyId,
            assetId,
            ownershipGeneration,
            premiumMinor: amountMinor,
            validFrom: '2026-01-01T00:00:00.000Z',
            validTo: '2027-01-01T00:00:00.000Z',
          },
          {
            organizationId,
            id: claimId,
            assetId,
            policyId,
            claimedAmountMinor: amountMinor,
            createdAt: receipt.response_body.createdAt,
          },
          documents,
          { organizationId, id: assetId, ownershipGeneration, name: 'machine-' + i },
          [receipt],
        ];
      }
      default:
        throw new Error();
    }
  });
}

/**
 * @typedef {{organizationId: string, triggerEvent: string, sourceReference: string}} OrderKey
 * @typedef {OrderKey & {origin: string, outcome: string, ruleIds: string[], eventId: string, subjectUserId: string, occurredAt: string}} Reservation
 * @typedef {OrderKey & {ruleId: string, points: number, periodKey: string}} ReservationDetail
 * @typedef {{organizationId: string, id?: string, assetId?: string, policyId?: string, paymentIntentId?: string, taskId?: string}} FixtureRow
 * @typedef {FixtureRow | Reservation | ReservationDetail[] | FixtureRow[] | ClaimSubmissionReceipt[]} FixtureTable
 */

// Each synthetic tenant has one evaluated purchase. Match the complete set
// of rules, even when two tenants use the same rule IDs.
/** @param {FixtureTable[]} tables @param {string} organizationId @returns {void} */
function checkPurchaseReservation(tables, organizationId) {
  const [, , , , reservation, details] = tables;
  if (
    !reservation ||
    !('ruleIds' in reservation) ||
    reservation.organizationId !== organizationId ||
    reservation.triggerEvent !== PURCHASE_TRIGGER ||
    !reservation.sourceReference ||
    reservation.origin !== 'EVENT' ||
    reservation.outcome !== 'EVALUATED' ||
    !reservation.eventId ||
    !reservation.subjectUserId ||
    !reservation.occurredAt ||
    !Array.isArray(reservation.ruleIds) ||
    !reservation.ruleIds.length ||
    !Array.isArray(details) ||
    details.length !== reservation.ruleIds.length
  )
    throw new Error();
  const remaining = new Set(reservation.ruleIds);
  for (const detail of details) {
    if (
      !('ruleId' in detail) ||
      detail.organizationId !== organizationId ||
      detail.triggerEvent !== reservation.triggerEvent ||
      detail.sourceReference !== reservation.sourceReference ||
      !detail.ruleId.trim() ||
      !remaining.delete(detail.ruleId) ||
      !Number.isInteger(detail.points) ||
      detail.points <= 0 ||
      !detail.periodKey.trim()
    )
      throw new Error();
  }
}

/** @param {unknown} row @returns {string} */
function rowDigest(row) {
  return digest(JSON.stringify(row));
}

/** @param {unknown} row @param {string} organizationId @returns {row is FixtureRow & {id: string} & Record<string, unknown>} */
function tenantRow(row, organizationId) {
  return (
    row !== null &&
    typeof row === 'object' &&
    'id' in row &&
    typeof row.id === 'string' &&
    row.id.trim() !== '' &&
    'organizationId' in row &&
    row.organizationId === organizationId
  );
}

/** @param {unknown} value @returns {value is string} */
function nonempty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** @param {unknown} value @returns {number} */
function utcMillis(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

// Validate archived episodes in order without repairing or replaying them.
// Require a completed cycle per rehearsal tenant and at most one open tail.
/** @param {FixtureRow & Record<string, unknown>} supplier @param {FixtureTable[]} episodes @returns {void} */
function checkSuspensions(supplier, episodes) {
  const seen = new Set();
  let previousEnd = utcMillis(supplier.registeredAt);
  let open = false;
  let closed = 0;
  for (const episode of episodes) {
    if (
      open ||
      !tenantRow(episode, supplier.organizationId) ||
      episode.supplierId !== supplier.id ||
      seen.has(episode.id) ||
      !nonempty(episode.reason) ||
      !nonempty(episode.suspendedBy) ||
      !nonempty(episode.suspendedCorrelationId)
    )
      throw new Error();
    seen.add(episode.id);
    const start = utcMillis(episode.suspendedAt);
    if (!(start >= previousEnd)) throw new Error();
    open = episode.reinstatedAt === null;
    if (open) {
      if (
        episode.reinstatedBy !== null ||
        episode.reinstatedCorrelationId !== null ||
        episode.reinstatementNote !== null
      )
        throw new Error();
    } else {
      previousEnd = utcMillis(episode.reinstatedAt);
      if (
        !(previousEnd >= start) ||
        !nonempty(episode.reinstatedBy) ||
        !nonempty(episode.reinstatedCorrelationId) ||
        !nonempty(episode.reinstatementNote)
      )
        throw new Error();
      closed++;
    }
  }
  if (!closed || supplier.status !== (open ? 'SUSPENDED' : 'ACTIVE')) throw new Error();
}

// A declaration belongs to the registration, whether or not anyone has
// reviewed that capability. Preserve every row without relying on read order.
/**
 * @param {FixtureRow & Record<string, unknown>} supplier
 * @param {FixtureTable[]} episodes
 * @param {Set<string>} declarationIds
 * @returns {string}
 */
function supplierDigest(supplier, episodes, declarationIds) {
  const { capabilities, ...registration } = supplier;
  if (!nonempty(supplier.registeredBy) || !Array.isArray(capabilities) || !capabilities.length)
    throw new Error();
  const kinds = new Set();
  const declarations = [];
  for (const row of capabilities) {
    if (
      !tenantRow(row, supplier.organizationId) ||
      row.supplierId !== supplier.id ||
      declarationIds.has(row.id) ||
      !nonempty(row.capability) ||
      !SUPPLIER_CAPABILITIES.has(row.capability) ||
      kinds.has(row.capability) ||
      row.declaredBy !== supplier.registeredBy ||
      row.declaredAt !== supplier.registeredAt
    )
      throw new Error();
    declarationIds.add(row.id);
    kinds.add(row.capability);
    declarations.push(row);
  }
  declarations.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return rowDigest([registration, episodes, declarations]);
}

// The supplier service writes references in the submission transaction.
// Pin those local rows only. Never resolve a document or expose its label.
/** @param {FixtureRow & Record<string, unknown>} submission @param {Set<string>} evidenceIds @returns {void} */
function checkQualificationEvidence(submission, evidenceIds) {
  const { evidence } = submission;
  if (!Array.isArray(evidence) || !evidence.length) throw new Error();
  const documents = new Set();
  for (const row of evidence) {
    if (
      !tenantRow(row, submission.organizationId) ||
      row.qualificationId !== submission.id ||
      evidenceIds.has(row.id) ||
      !nonempty(row.documentId) ||
      documents.has(row.documentId) ||
      (row.label !== null && !nonempty(row.label)) ||
      row.attachedBy !== submission.submittedBy ||
      row.attachedAt !== submission.submittedAt
    )
      throw new Error();
    evidenceIds.add(row.id);
    documents.add(row.documentId);
  }
}

// Each synthetic tenant has one decided submission and one awaiting review.
// Pin both submissions with their evidence, but only the independent decision.
/**
 * @param {string} organizationId
 * @param {FixtureTable[]} tables
 * @param {{declarations: Set<string>, qualifications: Set<string>, evidence: Set<string>}} ids
 * @returns {string[]}
 */
function supplierEvidence(organizationId, tables, ids) {
  const [supplier, qualification, pending, ...episodes] = tables;
  if (
    !tenantRow(supplier, organizationId) ||
    !tenantRow(qualification, organizationId) ||
    !tenantRow(pending, organizationId)
  )
    throw new Error();
  for (const submission of [qualification, pending]) {
    if (
      submission.supplierId !== supplier.id ||
      ids.qualifications.has(submission.id) ||
      !nonempty(submission.capability) ||
      !SUPPLIER_CAPABILITIES.has(submission.capability) ||
      !nonempty(submission.submittedBy) ||
      !nonempty(submission.submittedCorrelationId) ||
      !Number.isFinite(utcMillis(submission.submittedAt))
    )
      throw new Error();
    ids.qualifications.add(submission.id);
    checkQualificationEvidence(submission, ids.evidence);
  }
  if (
    pending.state !== 'SUBMITTED' ||
    pending.decidedBy !== null ||
    pending.decidedAt !== null ||
    pending.decidedCorrelationId !== null ||
    pending.decisionNote !== null ||
    pending.rejectionReason !== null
  )
    throw new Error();
  if (
    (qualification.state !== 'APPROVED' && qualification.state !== 'REJECTED') ||
    !nonempty(qualification.decidedBy) ||
    qualification.decidedBy === qualification.submittedBy ||
    !nonempty(qualification.decidedCorrelationId) ||
    !(utcMillis(qualification.decidedAt) >= utcMillis(qualification.submittedAt)) ||
    (qualification.state !== 'REJECTED' && qualification.rejectionReason !== null)
  )
    throw new Error();
  checkSuspensions(supplier, episodes);
  const decision = [
    organizationId,
    supplier.id,
    qualification.id,
    qualification.capability,
    qualification.state,
    qualification.decidedBy,
    qualification.decidedAt,
    qualification.decidedCorrelationId,
    qualification.decisionNote,
    qualification.rejectionReason,
  ];
  return [
    organizationId,
    supplierDigest(supplier, episodes, ids.declarations),
    rowDigest([qualification, pending]),
    rowDigest(decision),
  ];
}

// Each synthetic tenant has one RFQ and one quotation. Preserve the archived
// order, including all superseded revisions. Never sort or repair a broken link.
/**
 * @param {string} organizationId @param {unknown} rfq @param {unknown} quotation
 * @param {unknown} receipts @returns {string | null}
 */
export function quotationReceiptDigest(organizationId, rfq, quotation, receipts) {
  if (
    !tenantRow(rfq, organizationId) ||
    !tenantRow(quotation, organizationId) ||
    quotation.rfqId !== rfq.id ||
    !Array.isArray(receipts) ||
    !receipts.length ||
    receipts.length > QUOTATION_RECEIPTS.maxRevision ||
    receipts.length !== quotation.revision
  )
    return null;
  const hex = /^[0-9a-f]{64}$/;
  let previous = receiptHash(QUOTATION_RECEIPTS.genesis, rfq.id);
  const closesAt = utcMillis(rfq.quotationClosingAt);
  let earliest = utcMillis(rfq.issuedAt);
  for (const [index, row] of receipts.entries()) {
    const receivedAt = utcMillis(row?.receivedAt);
    if (
      !row ||
      row.organizationId !== organizationId ||
      row.rfqId !== rfq.id ||
      row.quotationId !== quotation.id ||
      row.seq !== index + 1 ||
      row.revision !== index + 1 ||
      !(receivedAt >= earliest && receivedAt < closesAt) ||
      !Number.isFinite(utcMillis(row.eligibleAsOf)) ||
      (index === 0 && row.receivedAt !== quotation.submittedAt) ||
      !nonempty(row.ciphertextSha256) ||
      !hex.test(row.ciphertextSha256) ||
      !nonempty(row.contentCommitment) ||
      !hex.test(row.contentCommitment) ||
      row.previousReceipt !== previous ||
      row.receipt === previous ||
      row.receipt !== linkedReceipt(row)
    )
      return null;
    previous = row.receipt;
    earliest = receivedAt;
  }
  const latest = receipts[receipts.length - 1];
  return latest.receivedAt === quotation.receivedAt &&
    latest.ciphertextSha256 === quotation.ciphertextSha256 &&
    latest.contentCommitment === quotation.contentCommitment
    ? rowDigest(receipts)
    : null;
}

// Each synthetic buyer has one winning quotation and one issued line. Check
// their relationship on readback even if the source pinned inconsistent rows.
/** @param {unknown} records @returns {void} */
function checkIssuedPurchaseOrders(records) {
  if (!Array.isArray(records) || records.length !== TENANTS.length) throw new Error();
  for (const [index, org] of TENANTS.entries()) {
    const tables = records[index];
    if (!Array.isArray(tables)) throw new Error();
    const [, , rfq, quotation, order, line] = tables;
    if (
      !tenantRow(rfq, org) ||
      rfq.status !== 'AWARDED' ||
      !tenantRow(quotation, org) ||
      quotation.rfqId !== rfq.id ||
      quotation.status !== 'SUBMITTED' ||
      quotation.withdrawnAt !== null ||
      !nonempty(quotation.supplierOrganizationId) ||
      !tenantRow(order, org) ||
      order.status !== 'ISSUED' ||
      order.rfqId !== rfq.id ||
      order.quotationId !== quotation.id ||
      order.supplierOrganizationId !== quotation.supplierOrganizationId
    )
      throw new Error();

    const unitPriceMinor = quotation.amountMinor;
    if (
      !line ||
      line.organizationId !== org ||
      line.purchaseOrderId !== order.id ||
      !Number.isSafeInteger(line.quantity) ||
      line.quantity <= 0 ||
      line.quantity !== rfq.totalQuantity ||
      typeof unitPriceMinor !== 'string' ||
      !/^[1-9]\d*$/.test(unitPriceMinor) ||
      line.unitPriceMinor !== unitPriceMinor ||
      order.amountMinor !== (BigInt(line.quantity) * BigInt(unitPriceMinor)).toString()
    )
      throw new Error();
  }
}

/** @param {unknown} start @param {unknown} end @returns {boolean} */
function inSequence(start, end) {
  return nonempty(start) && nonempty(end) && Date.parse(start) <= Date.parse(end);
}

/** @param {unknown} start @param {unknown} end @returns {boolean} */
function validPolicyPeriod(start, end) {
  if (typeof start !== 'string' || typeof end !== 'string') return false;
  const from = new Date(start);
  const to = new Date(end);
  // Match the policy owner's UTC serialization. Parsing alone can roll an impossible date forward.
  return from < to && from.toISOString() === start && to.toISOString() === end;
}

/** @param {readonly unknown[][]} records @returns {string[][]} */
export function insuranceFingerprints(records) {
  // Attachment primary keys span all tenants, but only within this snapshot.
  /** @type {Set<string>} */
  const attachmentIds = new Set();
  return records.map((tables, index) => {
    const org = TENANTS[index];
    return [org, ...insuranceEvidence(org, tables, attachmentIds)];
  });
}

// A pruned receipt set is valid only when the source pin also covered [].
/** @param {FixtureRow & Record<string, unknown>} claim @param {unknown} receipts @returns {string} */
function claimFingerprint(claim, receipts) {
  if (!Array.isArray(receipts) || !Number.isFinite(utcMillis(claim.createdAt))) throw new Error();
  /** @type {Set<string>} */
  const keys = new Set();
  for (const receipt of receipts) {
    if (
      receipt?.organization_id !== claim.organizationId ||
      receipt.endpoint !== CLAIM_SUBMISSION_ENDPOINT ||
      receipt.state !== 'COMPLETED' ||
      !nonempty(receipt.key) ||
      keys.has(receipt.key) ||
      typeof receipt.request_hash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(receipt.request_hash) ||
      typeof receipt.claim_token !== 'string' ||
      !/^claim-v1:[0-9a-f]{64}$/.test(receipt.claim_token) ||
      receipt.response_status !== 201 ||
      receipt.response_body?.id !== claim.id ||
      receipt.response_body.createdAt !== claim.createdAt ||
      !Number.isFinite(utcMillis(receipt.response_body.updatedAt)) ||
      Object.keys(receipt.response_body).length !== 3 ||
      !Number.isFinite(utcMillis(receipt.created_at)) ||
      !Number.isFinite(utcMillis(receipt.expires_at))
    )
      throw new Error();
    keys.add(receipt.key);
  }
  const ordered = receipts.toSorted((a, b) =>
    Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)),
  );
  return rowDigest([claim, ordered]);
}

/** @param {string} org @param {unknown[]} tables @param {Set<string>} attachmentIds @returns {string[]} */
function insuranceEvidence(
  org,
  [policy, claim, documents, asset, receipts, ...extra],
  attachmentIds,
) {
  if (
    extra.length ||
    !tenantRow(policy, org) ||
    !nonempty(policy.assetId) ||
    !validPolicyPeriod(policy.validFrom, policy.validTo) ||
    !tenantRow(asset, org) ||
    asset.id !== policy.assetId ||
    !Number.isSafeInteger(asset.ownershipGeneration) ||
    asset.ownershipGeneration !== policy.ownershipGeneration ||
    !tenantRow(claim, org) ||
    claim.policyId !== policy.id ||
    claim.assetId !== policy.assetId ||
    !Array.isArray(documents) ||
    !documents.length
  )
    throw new Error();

  // A removed document still occupies its unique link to this tenant's claim.
  /** @type {Set<string>} */
  const documentIds = new Set();
  for (const row of documents) {
    if (
      !tenantRow(row, org) ||
      row.claimId !== claim.id ||
      row.assetId !== claim.assetId ||
      !nonempty(row.documentId) ||
      attachmentIds.has(row.id) ||
      documentIds.has(row.documentId) ||
      (row.documentRemovedAt !== null &&
        (!nonempty(row.documentRemovedAt) || !Number.isFinite(Date.parse(row.documentRemovedAt))))
    )
      throw new Error();
    attachmentIds.add(row.id);
    documentIds.add(row.documentId);
  }
  return [
    rowDigest(policy),
    claimFingerprint(claim, receipts),
    rowDigest(documents),
    rowDigest(asset),
  ];
}

/** @typedef {Map<string, unknown>} Deliveries */

// The verified plan reads inventory before marketplace. Keep observed times
// private to that pass, separate from source pins and any concurrent recheck.
/** @type {AsyncLocalStorage<Deliveries>} */
const readbackDeliveries = new AsyncLocalStorage();

// Hash the buyer's confirmation with the supplier's fulfilment. The final
// digest uses only the purchase fields independently available to both owners.
/** @param {string} org @param {unknown[]} tables @param {Deliveries} [deliveries] @returns {(string | null)[]} */
function receiptEvidence(org, [order, line, , , , fulfilment, ...extra], deliveries) {
  if (
    extra.length ||
    !tenantRow(order, org) ||
    !tenantRow(line, org) ||
    !tenantRow(fulfilment, org) ||
    fulfilment.orderId !== order.id ||
    fulfilment.fulfilledByOrganizationId !== order.supplierOrganizationId ||
    fulfilment.fulfilledAt !== order.fulfilledAt ||
    !nonempty(fulfilment.fulfilledBy) ||
    !nonempty(order.receiptConfirmedBy) ||
    !inSequence(order.fulfilledAt, order.receiptConfirmedAt) ||
    !inSequence(order.receiptConfirmedAt, order.completedAt)
  )
    return [null, null];
  const purchase = rowDigest([
    org,
    order.supplierOrganizationId,
    order.id,
    line.productId,
    line.quantity,
  ]);
  if (deliveries && !inSequence(deliveries.get(purchase), order.receiptConfirmedAt))
    return [null, null];
  return [rowDigest([fulfilment, order.receiptConfirmedAt, order.receiptConfirmedBy]), purchase];
}

/** @param {string} org @param {unknown[]} tables @param {Deliveries} [deliveries] @returns {(string | null)[]} */
function inventoryEvidence(org, [item, reservation, shipment, ...extra], deliveries) {
  if (
    !tenantRow(item, org) ||
    !tenantRow(reservation, org) ||
    reservation.holderOrganizationId !== org ||
    reservation.stockItemId !== item.id ||
    reservation.warehouseId !== item.warehouseId ||
    reservation.status !== 'CONSUMED' ||
    !nonempty(reservation.orderReference) ||
    !nonempty(reservation.endedBy) ||
    !nonempty(reservation.endedAt) ||
    typeof reservation.quantity !== 'number' ||
    !Number.isSafeInteger(reservation.quantity) ||
    reservation.quantity <= 0
  )
    return [null, null, null, null];
  const stock = [rowDigest(item), rowDigest(reservation)];
  if (
    extra.length ||
    !tenantRow(shipment, org) ||
    shipment.originWarehouseId !== reservation.warehouseId ||
    shipment.orderReference !== reservation.orderReference ||
    !nonempty(shipment.consigneeOrganizationId) ||
    shipment.consigneeOrganizationId === org ||
    shipment.status !== 'DELIVERED' ||
    !nonempty(shipment.dispatchedBy) ||
    !nonempty(shipment.deliveredBy) ||
    !inSequence(shipment.dispatchedAt, shipment.deliveredAt)
  )
    return [...stock, null, null];
  const purchase = rowDigest([
    shipment.consigneeOrganizationId,
    org,
    reservation.orderReference,
    item.productId,
    reservation.quantity,
  ]);
  deliveries?.set(purchase, shipment.deliveredAt);
  return [...stock, rowDigest(shipment), purchase];
}

// Derive the common digest from each owner's restored records independently.
// The dump never carries a precomputed link that could survive a reassignment.
/** @param {string} org @param {unknown[]} tables @returns {string} */
function returnReferences(org, [order, line, request, returned, history]) {
  if (
    !tenantRow(order, org) ||
    !tenantRow(line, org) ||
    !tenantRow(request, org) ||
    !tenantRow(returned, org) ||
    line.orderId !== order.id ||
    request.orderId !== order.id ||
    request.supplierOrganizationId !== order.supplierOrganizationId ||
    returned.returnRequestId !== request.id ||
    returned.orderLineId !== line.id ||
    returned.productId !== line.productId ||
    typeof returned.quantity !== 'number' ||
    typeof line.quantity !== 'number' ||
    !Number.isSafeInteger(returned.quantity) ||
    !Number.isSafeInteger(line.quantity) ||
    returned.quantity <= 0 ||
    returned.quantity > line.quantity ||
    order.status !== 'COMPLETED' ||
    !order.completedAt ||
    order.currency !== 'IRR' ||
    line.currency !== order.currency ||
    typeof line.unitPriceMinor !== 'string' ||
    BigInt(line.unitPriceMinor) < 0n ||
    (BigInt(line.unitPriceMinor) * BigInt(line.quantity)).toString() !== line.lineTotalMinor ||
    line.lineTotalMinor !== order.totalAmountMinor ||
    request.status !== 'RESOLVED' ||
    !request.returnShipmentId ||
    !request.resolvedAt ||
    !history ||
    typeof history !== 'object' ||
    !('organizationId' in history) ||
    history.organizationId !== org ||
    !('events' in history) ||
    !Array.isArray(history.events) ||
    history.events.length !== request.version
  )
    throw new Error();
  let previous = null;
  for (const [index, event] of history.events.entries()) {
    if (
      !tenantRow(event, org) ||
      event.returnRequestId !== request.id ||
      event.version !== index + 1 ||
      event.fromStatus !== previous ||
      (index === 0 && event.toStatus !== 'REQUESTED')
    )
      throw new Error();
    previous = event.toStatus;
  }
  if (previous !== request.status) throw new Error();
  return rowDigest([
    org,
    request.id,
    order.id,
    order.supplierOrganizationId,
    order.economicTransactionId,
    order.economicSettlementId,
    order.currency,
    order.totalAmountMinor,
  ]);
}

/** @param {string} org @param {unknown} refund @returns {string} */
function refundReferences(org, refund) {
  if (!tenantRow(refund, org) || refund.sourceType !== 'RETURN_REQUEST') throw new Error();
  const { settlement, transaction } = refund;
  if (
    !tenantRow(settlement, org) ||
    !tenantRow(transaction, org) ||
    settlement.id !== refund.settlementId ||
    settlement.transactionId !== refund.transactionId ||
    transaction.id !== refund.transactionId ||
    settlement.payerOrganizationId !== org ||
    transaction.counterpartyOrganizationId !== settlement.payeeOrganizationId ||
    transaction.transactionType !== 'MARKETPLACE_ORDER' ||
    transaction.sourceType !== 'ORDER' ||
    typeof transaction.status !== 'string' ||
    !['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED'].includes(transaction.status) ||
    settlement.currency !== 'IRR' ||
    typeof settlement.grossAmountMinor !== 'string' ||
    typeof settlement.commissionAmountMinor !== 'string' ||
    typeof settlement.netAmountMinor !== 'string' ||
    BigInt(settlement.grossAmountMinor) <= 0n ||
    BigInt(settlement.commissionAmountMinor) + BigInt(settlement.netAmountMinor) !==
      BigInt(settlement.grossAmountMinor) ||
    transaction.currency !== settlement.currency ||
    transaction.grossAmountMinor !== settlement.grossAmountMinor ||
    transaction.commissionAmountMinor !== settlement.commissionAmountMinor ||
    transaction.netAmountMinor !== settlement.netAmountMinor
  )
    throw new Error();
  return rowDigest([
    org,
    refund.sourceReference,
    transaction.sourceReference,
    settlement.payeeOrganizationId,
    transaction.id,
    settlement.id,
    settlement.currency,
    settlement.grossAmountMinor,
  ]);
}

// The wallet is a separate lookup in SQL. Only the intent itself is hashed.
/** @param {string} organizationId @param {readonly unknown[]} tables @returns {(string | null)[]} */
export function paymentFingerprints(organizationId, [intent, task, resolution]) {
  if (!tenantRow(intent, organizationId)) return [null, null, null];
  const { wallet, ...row } = intent;
  if (
    !tenantRow(wallet, organizationId) ||
    wallet.id !== row.walletId ||
    !nonempty(row.currency) ||
    wallet.currency !== row.currency
  )
    return [null, null, null];
  return reconciliationFingerprints(organizationId, [row, task, resolution]);
}

// The rollback gateway checks only opaque references between these three rows.
// Wallet identity and currency stay in the private restore.
/** @param {string} organizationId @param {readonly unknown[]} tables @returns {(string | null)[]} */
export function reconciliationFingerprints(organizationId, [intent, task, resolution]) {
  const validIntent = tenantRow(intent, organizationId);
  const validTask =
    validIntent && tenantRow(task, organizationId) && task.paymentIntentId === intent.id;
  const validResolution =
    validTask &&
    tenantRow(resolution, organizationId) &&
    resolution.taskId === task.id &&
    resolution.paymentIntentId === intent.id;
  return [
    validIntent ? rowDigest(intent) : null,
    validTask ? rowDigest(task) : null,
    validResolution ? rowDigest(resolution) : null,
  ];
}

// Both tenants' legs can reference the payer's journal. Pin each referenced
// header once, including its owner, alongside the tenant's own entries.
/** @param {readonly unknown[]} ledgers @returns {(string | null)[]} */
export function ledgerFingerprints(ledgers) {
  const journals = ledgers.flatMap((ledger, index) =>
    ledger &&
    typeof ledger === 'object' &&
    'journal' in ledger &&
    tenantRow(ledger.journal, TENANTS[index])
      ? [ledger.journal]
      : [],
  );
  const byId = new Map(journals.map((journal) => [journal.id, journal]));
  if (byId.size !== journals.length) return ledgers.map(() => null);
  return ledgers.map((ledger, index) => {
    const organizationId = TENANTS[index];
    if (
      !ledger ||
      typeof ledger !== 'object' ||
      !('organizationId' in ledger) ||
      ledger.organizationId !== organizationId ||
      !('account' in ledger) ||
      !('entries' in ledger)
    )
      return null;
    const { account, entries } = ledger;
    if (
      !tenantRow(account, organizationId) ||
      !nonempty(account.currency) ||
      !Array.isArray(entries) ||
      !entries.length
    )
      return null;
    /** @type {Set<string>} */
    const referenced = new Set();
    for (const leg of entries) {
      if (
        !tenantRow(leg, organizationId) ||
        !nonempty(leg.journalId) ||
        !byId.has(leg.journalId) ||
        leg.accountId !== account.id ||
        leg.currency !== account.currency
      )
        return null;
      referenced.add(leg.journalId);
    }
    const headers = [...referenced].sort().map((id) => byId.get(id));
    return rowDigest([entries, headers]);
  });
}

/**
 * @param {string} database
 * @param {FixtureTable[][]} records
 * @param {EvidenceOptions} options
 * @param {Deliveries} [deliveries]
 * @returns {(string | null)[][]}
 */
function fingerprints(
  database,
  records,
  { purchaseRewards, returnRefunds, purchaseFulfilment },
  deliveries,
) {
  if (database === ASSET) return insuranceFingerprints(records);
  if (database === SUPPLIER) {
    const ids = { declarations: new Set(), qualifications: new Set(), evidence: new Set() };
    return records.map((tables, index) => supplierEvidence(TENANTS[index], tables, ids));
  }
  const ledger =
    database === ECONOMIC
      ? ledgerFingerprints(records.map((tables) => tables?.[LEDGER_INDEX]))
      : [];
  return records.map((tables, index) => {
    const organizationId = TENANTS[index];
    if (database === INVENTORY)
      return [organizationId, ...inventoryEvidence(organizationId, tables, deliveries)];
    if (database === MARKETPLACE) {
      const evidence = purchaseFulfilment
        ? [
            ...tables.slice(0, 5).map(rowDigest),
            ...receiptEvidence(organizationId, tables, deliveries),
          ]
        : tables.map(rowDigest);
      return [organizationId, ...evidence, returnReferences(organizationId, tables)];
    }
    if (database === ECONOMIC) {
      if (!Array.isArray(tables)) return [organizationId];
      const payments = paymentFingerprints(organizationId, tables);
      // Absent payment rows can shift reward columns. Report the first broken link.
      if (payments.includes(null)) return [organizationId, ...payments];
      if (purchaseRewards) checkPurchaseReservation(tables, organizationId);
      const evidence = [
        organizationId,
        ...payments,
        ledger[index],
        ...tables.slice(LEDGER_INDEX + 1).map(rowDigest),
      ];
      if (returnRefunds) evidence.push(refundReferences(organizationId, tables.at(-1)));
      return evidence;
    }
    if (Array.isArray(tables[0])) throw new Error();
    if (database === PROCUREMENT) {
      const [, , rfq, quotation, , , receipts, ...extra] = tables;
      if (extra.length) throw new Error();
      return [
        tables[0].organizationId,
        ...tables.slice(0, 6).map(rowDigest),
        quotationReceiptDigest(organizationId, rfq, quotation, receipts),
      ];
    }
    return [tables[0].organizationId, ...tables.map(rowDigest)];
  });
}

/**
 * The disposable adapter only needs the previous plan when exercised
 * directly. The rollback runner supplies its candidate separately.
 * @typedef {import('./province-rollback-drill.mjs').RecoveryAdapter & {
 *   tenantCount: number,
 *   restore: (plan: import('./province-restore-drill.mjs').RecoveryPlan) => ReturnType<typeof restoreProvinceFixtures>
 * }} OfflineAdapter
 */

/**
 * @param {string} root @param {string} profile @param {string} revision
 * @returns {Promise<OfflineAdapter>}
 */
export async function offlineRecovery(root, profile, revision) {
  const selection = await prepareBundle({ RASTA_PROVINCE_PROFILE: profile });
  if ('error' in selection) throw new Error();
  const profileDigest = selection.digest;
  const checks = transactionChecksFor(selection.plan);
  const targets = selection.plan.services.map((service) => 'rasta_' + service.replaceAll('-', '_'));
  const directory = join(root, 'archives');
  const destination = join(root, 'restored');
  mkdirSync(directory);
  /** @type {Record<string, (string | null)[][]>} */
  const expected = {};
  const dumps = targets.map((database) => {
    const rows = TENANTS.map((id) => [id, database + '/' + id + '/' + revision]);
    const check = checks.get(database);
    const records = check && transactions(database, check);
    if (check && records) expected[database] = fingerprints(database, records, check);
    const archive = gzipSync(JSON.stringify({ rows, records }));
    // Bind the source before writing. Never derive evidence from a dump under test.
    const dump = { database, bytes: archive.length, sha256: digest(archive) };
    writeFileSync(join(directory, database + '.dump'), archive, PRIVATE_FILE);
    return dump;
  });
  const dumpManifest = JSON.stringify({ profileDigest, dumps });
  const restoreManifest = JSON.stringify({
    format: SNAPSHOT_FORMAT,
    revision,
    dumpManifestSha256: digest(dumpManifest),
    restoreManifest: JSON.stringify({ profileDigest, targets }),
    transactions: expected,
  });
  const bundle = { profile, directory, dumpManifest, restoreManifest };
  const project = 'restore-drill-' + randomBytes(8).toString('hex');

  // Never execute the supplied command or SQL. Restore only pinned gzip bytes
  // to a fresh directory, and reopen the destination on every readback.
  /** @type {import('./province-restore-drill.mjs').DrillRun} */
  const run = async (command, argv, { database, input, privateOutput }) => {
    const [action, , container, operation] = argv;
    if (
      command !== 'docker' ||
      action !== 'exec' ||
      container !== project + '-restored' ||
      argv.at(-1) !== database ||
      !privateOutput
    )
      throw new Error();
    if (database === 'postgres' && operation === 'psql' && input === DATABASES_SQL)
      return JSON.stringify(readdirSync(destination));
    if (!targets.includes(database)) throw new Error();
    const dir = join(destination, database);
    const file = join(dir, 'rows.json');
    if (operation === 'createdb' && input === '') {
      mkdirSync(dir);
      return '';
    }
    if (operation === 'pg_restore' && Buffer.isBuffer(input)) {
      writeFileSync(file, gunzipSync(input, { maxOutputLength: MAX_ROWS_BYTES }), PRIVATE_FILE);
      return '';
    }
    if (operation !== 'psql') throw new Error();
    if (input === EMPTY_SQL) return JSON.stringify([database, readdirSync(dir).length === 0]);
    const raw = readRegularFile(file, READ_ROWS);
    const { rows, records } = JSON.parse(raw);
    if (
      raw !== JSON.stringify({ rows, records }) ||
      (!checks.has(database) && records !== undefined)
    )
      throw new Error();
    if (input === MARKERS_SQL) return JSON.stringify([database, rows]);
    const check = checks.get(database);
    if (check && input === check.sql) {
      const observed = readbackDeliveries.getStore();
      if (!observed) throw new Error();
      if (database === PROCUREMENT) checkIssuedPurchaseOrders(records);
      const evidence = Array.isArray(records)
        ? fingerprints(database, records, check, observed)
        : null;
      return JSON.stringify([database, evidence]);
    }
    throw new Error();
  };
  const drill = {
    project,
    run,
    startFresh: async () => {
      mkdirSync(destination);
    },
  };
  // The adapter restores pinned bytes. Also require the retained backup to
  // remain usable after the restore and again after the previous build boots.
  async function checkArchives() {
    for (const dump of dumps) await pinDump(directory, dump);
  }
  let attempted = false;
  return {
    tenantCount: TENANTS.length,
    async restore(plan) {
      // Even concurrent calls or a failed first attempt must never reapply
      // an overlay to a destination that may already contain restored rows.
      if (attempted) throw new Error('Offline restore already attempted.');
      attempted = true;
      const restored = await readbackDeliveries.run(
        new Map(),
        restoreProvinceFixtures,
        bundle,
        drill,
        plan,
      );
      await checkArchives();
      return {
        ...restored,
        async recheck(scope) {
          await readbackDeliveries.run(new Map(), restored.recheck, scope);
          await checkArchives();
        },
      };
    },
  };
}

// With the original profile and its trusted manifests and dumps, keep stdout
// in private storage only on exit 0. The review binds every byte of this file.
// RASTA_PROVINCE_CHANGE_OUTPUT=reverse node scripts/province-offline-recovery.mjs < change.json > rasta-province-reverse.json
// For previous, use the upgraded profile, both sets of trusted manifests and dumps, plus
// RASTA_PROVINCE_REVERSE_REVIEW pointing to rasta-province-reverse-review.txt.
// RASTA_PROVINCE_CHANGE_OUTPUT=previous node scripts/province-offline-recovery.mjs < rasta-province-reverse.json
// A local comparison supplies no authorization, proof of origin or restore.
const REVIEW_LIMIT = 4096;
const REVERSE_OUTPUT = 'reverse';
const PREVIOUS_OUTPUT = 'previous';
const REVERSE_ERROR =
  'Reverse proposal withheld. Recheck the proposal and current province backup.';
const REVIEW_DUMP_LIMIT = 32 * 1024 * 1024;
const REVIEW_FORMAT = 'rasta-province-reverse-review-v1';
const REVIEW_PLAN_LINE = 4;
const GROUP_OR_OTHER_WRITE = 0o022;
const READ_REVIEW = {
  maxBytes: REVIEW_LIMIT,
  noFollow: true,
  /** @param {import('node:fs').Stats} stat */
  inspect(stat) {
    READ_ROWS.inspect(stat);
    if ((stat.uid !== 0 && stat.uid !== process.getuid?.()) || stat.mode & GROUP_OR_OTHER_WRITE)
      throw new Error();
  },
};
const REVIEW_ERROR =
  'Previous profile withheld. Recheck the exact reverse plan and destination backup against the local review.';
const CURRENT_BACKUP_ERROR = 'Invalid or mismatched current province backup.';
const READ_REVIEW_MANIFEST = { ...READ_REVIEW, maxBytes: MAX_ROWS_BYTES };

/**
 * Keep each input stable until both planner checks have finished.
 * @param {string} path
 * @param {number} [maxBytes]
 */
function pinReviewInput(path, maxBytes) {
  if (path.split(sep).includes('..') || realpathSync(path) !== resolve(path)) throw new Error();
  const before = lstatSync(path, { bigint: true });
  if (maxBytes === undefined ? !before.isDirectory() : !before.isFile() || before.size > maxBytes)
    throw new Error();
  return () => {
    const now = lstatSync(path, { bigint: true });
    return (
      now.dev === before.dev &&
      now.ino === before.ino &&
      now.ctimeNs === before.ctimeNs &&
      now.size === before.size
    );
  };
}

/**
 * Derive paths from a validated service list, never from manifest rows.
 * The browser limit applies only to the reviewed destination. The planner
 * streams original dumps and accepts any safe integer size.
 * @param {string} trusted
 * @param {string} directory
 * @param {readonly string[]} services
 * @param {number} dumpLimit
 * @returns {(() => boolean)[]}
 */
function pinBackupInputs(trusted, directory, services, dumpLimit) {
  return [
    pinReviewInput(trusted),
    pinReviewInput(join(trusted, 'dump-manifest.json'), MAX_ROWS_BYTES),
    pinReviewInput(join(trusted, 'restore-manifest.json'), MAX_ROWS_BYTES),
    pinReviewInput(directory),
    ...services.map((service) =>
      pinReviewInput(join(directory, 'rasta_' + service.replaceAll('-', '_') + '.dump'), dumpLimit),
    ),
  ];
}

/**
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} settings
 * @returns {Promise<(() => boolean)[] | null>}
 */
async function pinOriginalInputs(raw, settings) {
  const trusted = settings.RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS;
  const directory = settings.RASTA_PROVINCE_ORIGINAL_DUMPS;
  if (!trusted?.trim() || !directory?.trim()) return null;
  const { provinceId } = JSON.parse(settings.RASTA_PROVINCE_PROFILE ?? '');
  const { modules } = JSON.parse(raw);
  const original = await prepareBundle({
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules }),
  });
  if ('error' in original) return null;
  return pinBackupInputs(trusted, directory, original.plan.services, Number.MAX_SAFE_INTEGER);
}

/**
 * Reproduce ProvinceBackup's entire v1 companion, including its limitations.
 * @param {string} planDigest
 * @param {{database: string, bytes: number, sha256: string}[]} dumps
 */
function destinationReview(planDigest, dumps) {
  const rows = dumps.map(({ database, bytes, sha256 }) => [database, bytes, sha256]);
  rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const reference = digest(JSON.stringify([REVIEW_FORMAT, planDigest, rows]));
  const total = dumps.reduce((sum, dump) => sum + BigInt(dump.bytes), 0n);
  const fa = new Intl.NumberFormat('fa-IR');
  return [
    'گزارش تطبیق پشتیبان مقصد با طرح بازگشت رستا — نسخهٔ ۱',
    'اندازه و اثر انگشت همهٔ فایل‌های انتخابی با فهرست پشتیبان مقصد هم‌خوان است.',
    `حجم کل ${fa.format(dumps.length)} فایل بررسی‌شده ${fa.format(total)} بایت است.`,
    'اثر انگشت فایل طرح بازگشت (SHA-256)',
    planDigest,
    'شناسهٔ تطبیق طرح و مجموعهٔ پشتیبان مقصد (SHA-256)',
    reference,
    'برای مقایسه، طرح و همهٔ فایل‌ها را دوباره بررسی کنید. این گزارش اصالت یا تازگی فایل‌ها را ثابت نمی‌کند.',
    'این بررسی محلی موفقیت بازیابی، مجوز بازگشت یا فعال‌سازی ماژول‌ها را تأیید نمی‌کند.',
  ].join('\n');
}

/**
 * Compare the complete companion before asking the planner for a profile.
 * The manifest only supplies bounded comparison data here. The planner still
 * has to verify both backups, including the actual bytes of every dump.
 * @param {string} trusted
 * @param {string} manifest
 * @param {number} count
 * @param {string} planDigest
 */
function reviewSnapshot(trusted, manifest, count, planDigest) {
  if (assertPrivateDirectory(trusted, { what: 'manifest' }) !== resolve(trusted)) throw new Error();
  const contents = readRegularFile(manifest, READ_REVIEW_MANIFEST);
  /** @type {{dumps: Parameters<typeof destinationReview>[1]}} */
  const { dumps } = JSON.parse(contents);
  if (
    !Array.isArray(dumps) ||
    dumps.length !== count ||
    dumps.some(
      (row) =>
        typeof row?.database !== 'string' ||
        typeof row.sha256 !== 'string' ||
        !Number.isSafeInteger(row.bytes) ||
        row.bytes <= 0 ||
        row.bytes > REVIEW_DUMP_LIMIT,
    )
  )
    throw new Error();
  return { contents, report: destinationReview(planDigest, dumps) };
}

/**
 * The change planner must pass its own createPreviousProfile when calling
 * from its top-level CLI. Importing that pending entry point would wait on
 * the very export it is trying to finish.
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 * @param {typeof import('./province-change-plan.mjs').createPreviousProfile} [verifyPrevious]
 * @returns {Promise<{profile: string} | {error: string}>}
 */
export async function createReviewedPreviousProfile(raw, source, verifyPrevious) {
  const refused = { error: REVIEW_ERROR };
  try {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > REVIEW_LIMIT || raw !== raw.trim())
      return refused;
    const review = source.RASTA_PROVINCE_REVERSE_REVIEW;
    const trusted = source.RASTA_PROVINCE_TRUSTED_MANIFESTS;
    const directory = source.RASTA_PROVINCE_DUMPS;
    if (!review?.trim() || !trusted?.trim() || !directory?.trim()) return refused;
    const settings = {
      RASTA_PROVINCE_PROFILE: source.RASTA_PROVINCE_PROFILE,
      RASTA_PROVINCE_TRUSTED_MANIFESTS: trusted,
      RASTA_PROVINCE_DUMPS: directory,
      RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS: source.RASTA_PROVINCE_ORIGINAL_TRUSTED_MANIFESTS,
      RASTA_PROVINCE_ORIGINAL_DUMPS: source.RASTA_PROVINCE_ORIGINAL_DUMPS,
    };
    const active = await prepareBundle({ RASTA_PROVINCE_PROFILE: settings.RASTA_PROVINCE_PROFILE });
    if ('error' in active) return refused;
    const manifest = join(trusted, 'dump-manifest.json');
    const unchanged = [
      pinReviewInput(review, REVIEW_LIMIT),
      ...pinBackupInputs(trusted, directory, active.plan.services, REVIEW_DUMP_LIMIT),
    ];
    const report = readRegularFile(review, READ_REVIEW);
    const planDigest = digest(raw);
    if (report.split('\n')[REVIEW_PLAN_LINE] !== planDigest) return refused;
    let snapshot;
    try {
      snapshot = reviewSnapshot(trusted, manifest, active.plan.services.length, planDigest);
    } catch {
      return { error: CURRENT_BACKUP_ERROR };
    }
    if (report !== snapshot.report) return refused;

    // Let the planner report its precise proposal or backup error even if a
    // pin failed. A successful export still requires every original pin.
    const original = await pinOriginalInputs(raw, settings).catch(() => null);
    const verify =
      verifyPrevious ?? (await import('./province-change-plan.mjs')).createPreviousProfile;
    const previous = await verify(raw, settings);
    if ('error' in previous) return previous;
    if (!original) return refused;
    if (readRegularFile(manifest, READ_REVIEW_MANIFEST) !== snapshot.contents) return refused;
    if (readRegularFile(review, READ_REVIEW) !== report) return refused;
    if (![...unchanged, ...original].every((check) => check())) return refused;
    return previous;
  } catch {
    return refused;
  }
}

/** @param {string | undefined} output @param {{error: string}} refused */
async function localExport(output, refused) {
  if (
    process.argv.length !== 2 ||
    process.stdin.isTTY ||
    (output !== PREVIOUS_OUTPUT && output !== REVERSE_OUTPUT)
  )
    return refused;
  const input = Buffer.alloc(REVIEW_LIMIT);
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > REVIEW_LIMIT) return refused;
    input.set(chunk, bytes - chunk.length);
  }
  const raw = input.toString('utf8', 0, bytes);
  if (output === REVERSE_OUTPUT) {
    const { createReverseSelection } = await import('./province-change-plan.mjs');
    return createReverseSelection(raw, process.env);
  }
  return createReviewedPreviousProfile(raw, process.env);
}

if (import.meta.main) {
  const output = process.env.RASTA_PROVINCE_CHANGE_OUTPUT;
  const refused = { error: output === REVERSE_OUTPUT ? REVERSE_ERROR : REVIEW_ERROR };
  const result = await localExport(output, refused).catch(() => refused);
  if ('error' in result) {
    process.stderr.write(result.error + '\n');
    process.exitCode = 1;
  } else if ('selection' in result) {
    process.stdout.write(result.selection);
  } else process.stdout.write(result.profile + '\n');
}
