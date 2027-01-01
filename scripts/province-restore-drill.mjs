// @ts-check
// Supplemental fixture stage for an isolated backup drill. The caller owns the
// fresh destination, process journal and cleanup, including on partial failure.
// Pass the drill's project and createProcessRunner().run. Never regenerate the
// independently trusted source manifests from the archives under test.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, open, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  DATABASES_SQL,
  matchRestoreTargets,
  summaryRegistry,
} from './backup-restore-drill-lib.mjs';
import { servicesFromLibrary } from './infra-preflight-lib.mjs';
import { prepareBundle } from './province-bundle-plan.mjs';

/**
 * @typedef {{profile: string, directory: string, restoreManifest: string, dumpManifest: string}} Bundle
 * @typedef {{database: string, bytes: number, sha256: string}} Dump
 * @typedef {{service: string, database: string}} Target
 * @typedef {(command: string, argv: string[], options: {input: string | Buffer, database: string, privateOutput: true}) => Promise<string>} DrillRun
 * @typedef {(command: string, argv: string[], options: {input: string, env: NodeJS.ProcessEnv, timeout: number, privateOutput: true}) => Promise<string>} PlannerRun
 * @typedef {{phase: string, database?: string}} RestoreCheck
 * @typedef {{pin: string, profileDigest: string, revision: string}} Binding
 * @typedef {Binding & {candidate: Binding, databases: string[], dumpManifestSha256: string}} RestoreInputs
 * @typedef {{project: string, run: DrillRun, runPlanner?: PlannerRun, startFresh?: () => Promise<void>, onCheck?: (check: RestoreCheck) => void, onInputs?: (inputs: RestoreInputs) => void}} Drill
 * @typedef {{binding: Binding, requiredRestores: Target[]}} RecoveryPlan
 * @typedef {import('./province-rollback-drill.mjs').ProvinceFault | 'planned-rollback'} RestoreAction
 * @typedef {Record<string, string[][]>} Transactions
 */

const planner = fileURLToPath(new URL('./province-bundle-plan.mjs', import.meta.url));
export const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_FIXTURE_BYTES = 64 * 1024 * 1024;
const PRIVATE_WRITE = { flag: 'wx', mode: 0o600, flush: true };
const REWARD_FAILURE = 'Province reward journal restore drill failed.';
const CHECK_TIMEOUT_MS = 60_000;
const DRILL_PROJECT = /^restore-drill-[a-f0-9]{16}$/;

// Only these descriptions and registry names can reach the public recovery checklist.
// In particular, never replay instructions or diagnostics read from a private report.
const DATABASE_NAMES = summaryRegistry(servicesFromLibrary()).databases;
const INSURANCE_CHECK = 'insurance evidence check';
const RECONCILIATION_CHECK = 'payment reconciliation check';
const TRANSACTION_CHECK = 'transaction check';
const STOCK_CHECK = 'stock reservation check';
const SHIPMENT_CHECK = 'shipment check';
const RECEIPT_CHECK = 'purchase receipt check';
const FULFILMENT_CHECK = 'purchase fulfilment check';
export const ROLLBACK_VERIFICATION = 'rollback verification';
export const RECOVERY_VERIFICATION = 'recovery verification';
const DATABASE_CHECKS = new Map([
  [
    'preflight',
    'Verify the pinned profile, revision and archive digests against the independently trusted manifests.',
  ],
  [
    'destination setup',
    'Check the disposable PostgreSQL project and its ownership. Never drop or reuse an existing database.',
  ],
  [
    'destination check',
    'Check the target inventory against the restore plan and require every database to be empty before import.',
  ],
  [
    'archive restore',
    'Treat the entire restore as incomplete, including databases that passed readback. Never resume a partial import. Check archive integrity and target capacity.',
  ],
  [
    'tenant marker check',
    'Check both tenant markers for missing, extra or swapped rows and the correct database and revision. Never patch marker rows.',
  ],
  [
    TRANSACTION_CHECK,
    'Compare both tenants’ transaction fingerprints with the pinned snapshot. Never edit restored transactions to force a match.',
  ],
  [
    STOCK_CHECK,
    'Compare the supplier’s stock item, warehouse and consumed reservation with the pinned purchase. Never reserve or consume stock again or replay dispatch.',
  ],
  [
    SHIPMENT_CHECK,
    'Compare the original shipment, origin warehouse, consignee and delivery evidence with the pinned purchase. Never replay dispatch or delivery.',
  ],
  [
    RECEIPT_CHECK,
    'Check the buyer’s receipt and supplier fulfilment against the same completed order in the pinned snapshot. Never replay dispatch or confirm receipt again.',
  ],
  [
    FULFILMENT_CHECK,
    'Compare both owners’ pinned purchase links for the same buyer, supplier, order, product and quantity. Never replay dispatch or regenerate evidence from the target.',
  ],
  [
    RECONCILIATION_CHECK,
    'Compare both tenants’ payment evidence with the pinned snapshot. Verify each intent names a wallet in the same organization and currency. Check the linked ledger account and the wallet’s ledger, pending and available balances against the snapshot. Verify each task belongs to its tenant’s payment intent and each resolution names the same tenant, task and intent. Check DONE tasks for a resolution, actor and completion time. Each approved resolution must reference a DONE task. Never patch restored rows or regenerate fingerprints from them.',
  ],
  [
    INSURANCE_CHECK,
    'Check both tenants for missing or swapped insurance policy and claim fingerprints against the pinned snapshot. Check sale and renewal idempotency records and recovery bindings included in each policy fingerprint. Keep unfinished sales unresolved. They do not prove issuance. Keep unfinished renewals unresolved as well. Require completed evidence for both endpoints in each tenant. Check the claim submission receipts retained at snapshot time in each claim fingerprint. Never resubmit a request, even after a timeout. Check claim document fingerprints, including removal timestamps. Check referenced asset fingerprints, owners and ownership generations. Verify each claim links to a policy and each document to a claim for the same tenant and asset. Never rebuild evidence from the restored database.',
  ],
]);
const RECOVERY_CHECKS = new Map([
  [
    ROLLBACK_VERIFICATION,
    'After the initial database readback, recheck the previous build pin, service database bindings and allowed and denied routes.',
  ],
  [
    RECOVERY_VERIFICATION,
    'After the final database readback, verify the restored build pin and final recovery evidence against the trusted manifests.',
  ],
  [
    'cleanup',
    'Check the final report and confirm no owned processes, volumes or containers remain.',
  ],
]);

/** @param {RestoreCheck} check @param {boolean} [cleaned] @returns {RestoreCheck & {steps: string[]}} */
export function provinceRestoreFailure({ phase, database }, cleaned = false) {
  const databaseAction = DATABASE_CHECKS.get(phase);
  const action = databaseAction ?? RECOVERY_CHECKS.get(phase);
  return {
    phase: action ? phase : 'incomplete run',
    ...(databaseAction && database && DATABASE_NAMES.has(database) ? { database } : {}),
    steps: [
      'Keep the isolated target offline. Preserve the source archives and trusted manifests unchanged.',
      action ?? 'Inspect the original private report and confirm where verification stopped.',
      ...(phase === TRANSACTION_CHECK && database === SUPPLIER
        ? [
            'Check each tenant’s supplier and qualification against the pinned submission and decision, including the reviewer and decision time. Never replay registration, submission or review.',
            'Compare capability declarations with the pinned registration. Keep declarer details private. Never replay a declaration.',
            'Check each submission’s local attachment rows against the pinned snapshot. Keep document identifiers and labels private. Never fetch the documents.',
            'Compare supplier status with the pinned suspension and reinstatement history. Never replay either action or copy private reasons into the report.',
          ]
        : []),
      ...(!cleaned
        ? [
            'After the run stops, verify ownership and use --cleanup-from with its original private report for the isolated target only. Stop if ownership or cleanup is uncertain.',
          ]
        : []),
      'After confirmed cleanup, retry all databases on a fresh empty isolated target with a new private report.',
      'For a CLI retry, keep the pinned revision and RASTA_PROVINCE_PROFILE. Replace the paths in `scripts/backup-restore-drill --report NEW_PRIVATE_REPORT --province-fixtures ORIGINAL_ARCHIVES --trusted-manifests ORIGINAL_TRUSTED_DIR`. Repeat the original --province-fault or --province-planned-rollback option if supplied.',
      'Require a fresh final report confirming both tenants in every database, all applicable transaction fingerprints, rollback, recovery verification and cleanup before considering any rehearsal restart.',
    ],
  };
}

/** @param {RestoreCheck} check @returns {Error & {provinceFailure: ReturnType<typeof provinceRestoreFailure>}} */
function restoreError(check) {
  const provinceFailure = provinceRestoreFailure(check);
  return Object.assign(
    new Error(`Province restore drill failed during ${provinceFailure.phase}.`),
    {
      provinceFailure,
    },
  );
}

export const EMPTY_SQL = `SELECT json_build_array(current_database(), NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
));`;
// Read the entire synthetic fixture so unexpected tenants and duplicate rows fail the exact match.
export const MARKERS_SQL = `SELECT json_build_array(current_database(),
  json_agg(json_build_array(organization_id, marker) ORDER BY organization_id COLLATE "C"))
FROM public.province_restore_marker;`;

export const TENANTS = Object.freeze(['ORG-DRILL-A', 'ORG-DRILL-B']);
export const SNAPSHOT_FORMAT = 'province-postgres-v1';
const MARKETPLACE = 'rasta_marketplace';
const INVENTORY = 'rasta_inventory';
const PROCUREMENT = 'rasta_procurement';
const ECONOMIC = 'rasta_economic';
const ASSET = 'rasta_asset';
const SUPPLIER = 'rasta_supplier';
// In the combined drill each tenant buys from the other. The shipment's
// order reference is the link. Free-form tracking references are not IDs.
const PURCHASE_RECEIPT_SQL = `
  (SELECT CASE WHEN bool_and((
       o.status = 'COMPLETED' AND o.supplier_organization_id = t.fulfilled_by_organization_id
       AND o.fulfilled_at = t.fulfilled_at AND btrim(t.fulfilled_by) <> ''
       AND o.receipt_confirmed_at BETWEEN o.fulfilled_at AND o.completed_at
       AND btrim(o.receipt_confirmed_by) <> ''
     ) IS TRUE) THEN encode(sha256(convert_to(jsonb_agg(jsonb_build_array(
       to_jsonb(t), o.receipt_confirmed_at, o.receipt_confirmed_by
     ) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.fulfillment t
     LEFT JOIN public."order" o ON o.organization_id = t.organization_id AND o.id = t.order_id
     WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(o.id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.fulfillment f
       WHERE f.organization_id = l.organization_id AND f.order_id = l.order_id
     )) THEN encode(sha256(convert_to(jsonb_agg(jsonb_build_array(
       l.organization_id, o.supplier_organization_id, l.order_id, l.product_id, l.quantity
     ) ORDER BY l.order_id COLLATE "C", l.product_id COLLATE "C", l.quantity)::text, 'UTF8')), 'hex') END
     FROM public.order_line l
     LEFT JOIN public."order" o ON o.organization_id = l.organization_id AND o.id = l.order_id
     WHERE l.organization_id = tenant),`;
const INVENTORY_SQL = `
SET TIME ZONE 'UTC';
SET DateStyle = 'ISO, YMD';
SET bytea_output = 'hex';
SELECT json_build_array(current_database(), json_agg(json_build_array(tenant,
  (SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex')
     FROM public.stock_item t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and((
       t.status = 'CONSUMED' AND t.quantity > 0 AND t.holder_organization_id = t.organization_id
       AND t.ended_at IS NOT NULL AND btrim(t.ended_by) <> '' AND btrim(t.order_reference) <> ''
       AND EXISTS (
         SELECT 1 FROM public.stock_item i
         WHERE i.organization_id = t.organization_id AND i.warehouse_id = t.warehouse_id AND i.id = t.stock_item_id
       )
     ) IS TRUE) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.stock_reservation t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and((
       t.status = 'DELIVERED' AND t.consignee_organization_id <> t.organization_id
       AND btrim(t.consignee_organization_id) <> ''
       AND t.dispatched_at <= t.delivered_at AND btrim(t.dispatched_by) <> '' AND btrim(t.delivered_by) <> ''
       AND EXISTS (
         SELECT 1 FROM public.stock_reservation r
         WHERE r.organization_id = t.organization_id AND r.warehouse_id = t.origin_warehouse_id
           AND r.order_reference = t.order_reference
       )
     ) IS TRUE) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.shipment t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(s.id IS NOT NULL) THEN encode(sha256(convert_to(jsonb_agg(jsonb_build_array(
       s.consignee_organization_id, r.organization_id, r.order_reference, i.product_id, r.quantity
     ) ORDER BY r.order_reference COLLATE "C", i.product_id COLLATE "C", r.quantity)::text, 'UTF8')), 'hex') END
     FROM public.stock_reservation r
     JOIN public.stock_item i ON i.organization_id = r.organization_id AND i.warehouse_id = r.warehouse_id
       AND i.id = r.stock_item_id
     LEFT JOIN public.shipment s ON s.organization_id = r.organization_id AND s.origin_warehouse_id = r.warehouse_id
       AND s.order_reference = r.order_reference
     WHERE r.organization_id = tenant)
) ORDER BY tenant COLLATE "C"))
FROM (VALUES ('ORG-DRILL-A'), ('ORG-DRILL-B')) AS tenants(tenant);`;
// In the synthetic parts snapshot each resolved return has a refund case.
// The owners independently hash the same ordered references in their last
// column. No customer fields or individual references leave either database.
// Match RETURN_STATUSES_HOLDING_UNITS in marketplace: resolved units still
// count. Rejected and cancelled lines remain subject to validation and hashing.
/** @param {boolean} [purchaseFulfilment] @returns {string} */
function marketplaceSql(purchaseFulfilment = false) {
  return `
SET TIME ZONE 'UTC';
SET DateStyle = 'ISO, YMD';
SET bytea_output = 'hex';
SELECT json_build_array(current_database(), json_agg(json_build_array(tenant,
  (SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex')
     FROM public."order" t WHERE t.organization_id = tenant),
  (SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex')
     FROM public.order_line t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public."order" o
       WHERE o.organization_id = t.organization_id AND o.id = t.order_id
         AND o.supplier_organization_id = t.supplier_organization_id AND o.status = 'COMPLETED'
         AND o.economic_transaction_id IS NOT NULL AND o.economic_settlement_id IS NOT NULL
         AND o.completed_at IS NOT NULL AND o.currency = 'IRR'
         AND o.total_amount_minor = (
           SELECT sum(p.line_total_minor) FROM public.order_line p
           WHERE p.organization_id = o.organization_id AND p.order_id = o.id
           HAVING bool_and(p.quantity > 0 AND p.currency = o.currency AND p.unit_price_minor >= 0
                           AND p.unit_price_minor::numeric * p.quantity = p.line_total_minor)
         )
     ) AND EXISTS (
       SELECT 1 FROM public.return_line l
       WHERE l.organization_id = t.organization_id AND l.return_request_id = t.id
     ) AND EXISTS (
       SELECT 1 FROM public.return_status_history h
       WHERE h.organization_id = t.organization_id AND h.return_request_id = t.id
         AND h.version = t.version AND h.to_status = t.status
     ) AND (t.status <> 'RESOLVED' OR (t.resolved_at IS NOT NULL AND t.return_shipment_id IS NOT NULL)))
     THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.return_request t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.return_request r
       JOIN public.order_line l ON l.organization_id = r.organization_id AND l.order_id = r.order_id
       WHERE r.organization_id = t.organization_id AND r.id = t.return_request_id
         AND l.id = t.order_line_id AND l.product_id = t.product_id
         AND t.quantity > 0 AND t.quantity <= l.quantity
     )) AND NOT EXISTS (
       SELECT 1 FROM public.return_request r
       JOIN public.return_line x ON x.organization_id = r.organization_id AND x.return_request_id = r.id
       JOIN public.order_line l ON l.organization_id = r.organization_id AND l.order_id = r.order_id
         AND l.id = x.order_line_id
       WHERE r.organization_id = tenant AND r.status NOT IN ('REJECTED', 'CANCELLED')
       GROUP BY r.organization_id, r.order_id, x.order_line_id, l.quantity
       HAVING sum(x.quantity) > l.quantity
     ) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.return_line t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.return_request r
       WHERE r.organization_id = t.organization_id AND r.id = t.return_request_id
         AND t.version BETWEEN 1 AND r.version
     ) AND ((t.version = 1 AND t.from_status IS NULL AND t.to_status = 'REQUESTED') OR EXISTS (
       SELECT 1 FROM public.return_status_history h
       WHERE h.organization_id = t.organization_id AND h.return_request_id = t.return_request_id
         AND h.version = t.version - 1 AND h.to_status = t.from_status
     ))) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.return_status_history t WHERE t.organization_id = tenant),${purchaseFulfilment ? PURCHASE_RECEIPT_SQL : ''}
  (SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(
       r.organization_id, r.id, r.order_id, r.supplier_organization_id,
       o.economic_transaction_id, o.economic_settlement_id, o.currency, o.total_amount_minor::text
     ) ORDER BY r.id COLLATE "C")::text, 'UTF8')), 'hex')
     FROM public.return_request r
     JOIN public."order" o ON o.organization_id = r.organization_id AND o.id = r.order_id
     WHERE r.organization_id = tenant AND r.status = 'RESOLVED')
) ORDER BY tenant COLLATE "C"))
FROM (VALUES ('ORG-DRILL-A'), ('ORG-DRILL-B')) AS tenants(tenant);`;
}
// ADR-070 §4. Keep the stand-alone drill compatible with the quotation
// sealing scheme and the receipt table's bounds without loading bid keys.
export const QUOTATION_RECEIPTS = Object.freeze({
  genesis: 'rasta.quotation.receipt.genesis.v1',
  link: 'rasta.quotation.receipt.v1',
  maxSequence: 10_000,
  maxRevision: 20,
});

// Only fixed SQL expressions below. Each UTF-8 field is prefixed by its
// byte length as a big-endian uint32, as in @rasta/sealing.
/** @param {...string} fields @returns {string} */
function quotationHashSql(...fields) {
  const bytes = fields.map((field) => `convert_to(${field}, 'UTF8')`);
  const framed = bytes.map((value) => `int4send(octet_length(${value})) || ${value}`);
  return `encode(sha256(${framed.join(' || ')}), 'hex')`;
}

const GENESIS_SQL = quotationHashSql(`'${QUOTATION_RECEIPTS.genesis}'`, 't.rfq_id');
const LINK_SQL = quotationHashSql(
  `'${QUOTATION_RECEIPTS.link}'`,
  't.rfq_id',
  't.previous_receipt',
  't.quotation_id',
  't.revision::text',
  `to_char(t.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  't.ciphertext_sha256',
  't.content_commitment',
);

// Demands may be ungrouped. Every RFQ, including one without bids, requires
// a source aggregation for the same buyer and product.
const MATCHING_AGGREGATION_SQL = `EXISTS (
       SELECT 1 FROM public.demand_aggregation a
       WHERE a.organization_id = t.organization_id AND a.id = t.aggregation_id
         AND a.product_id = t.product_id
     )`;

// Check every quotation against its buyer's RFQ and its latest receipt,
// including bids with no PO. Rank all receipts before looking up their owners:
// an orphan must invalidate the digest, never disappear through an inner join.
// Each issued PO also needs its winning bid and one immutable line with the
// exact terms. A broken link invalidates the tenant without opening sealed bids.
const PROCUREMENT_SQL = `
SET TIME ZONE 'UTC';
SET DateStyle = 'ISO, YMD';
SET bytea_output = 'hex';
SELECT json_build_array(current_database(), json_agg(json_build_array(tenant,
  (SELECT CASE WHEN bool_and(t.aggregation_id IS NULL OR ${MATCHING_AGGREGATION_SQL})
     THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.demand_request t WHERE t.organization_id = tenant),
  (SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex')
     FROM public.demand_aggregation t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(${MATCHING_AGGREGATION_SQL})
     THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.rfq t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.rfq r
       WHERE r.organization_id = t.organization_id AND r.id = t.rfq_id
     ) AND EXISTS (
       SELECT 1 FROM public.quotation_receipt h
       WHERE h.organization_id = t.organization_id AND h.rfq_id = t.rfq_id
         AND h.quotation_id = t.id AND h.revision = t.revision
         AND h.received_at = t.received_at AND h.ciphertext_sha256 = t.ciphertext_sha256
         AND h.content_commitment = t.content_commitment
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.quotation t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.quotation q
       JOIN public.rfq r ON r.organization_id = q.organization_id AND r.id = q.rfq_id
       JOIN public.purchase_order_line l ON l.organization_id = t.organization_id AND l.purchase_order_id = t.id
       WHERE q.organization_id = t.organization_id AND q.id = t.quotation_id AND q.rfq_id = t.rfq_id
         AND q.supplier_organization_id = t.supplier_organization_id
         AND q.status = 'SUBMITTED' AND q.withdrawn_at IS NULL
         AND r.status = 'AWARDED' AND t.status = 'ISSUED'
         AND l.quantity = r.total_quantity AND l.quantity > 0 AND l.unit_price_minor > 0
         AND t.amount_minor = l.quantity::numeric * l.unit_price_minor
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.purchase_order t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN count(*) = count(DISTINCT t.purchase_order_id) AND bool_and(EXISTS (
       SELECT 1 FROM public.purchase_order p
       WHERE p.organization_id = t.organization_id AND p.id = t.purchase_order_id
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.purchase_order_id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.purchase_order_line t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and((
       t.seq = t.expected_seq AND t.seq BETWEEN 1 AND ${QUOTATION_RECEIPTS.maxSequence}
       AND t.revision = t.expected_revision AND t.revision BETWEEN 1 AND ${QUOTATION_RECEIPTS.maxRevision}
       AND t.revision <= q.revision AND t.eligible_as_of IS NOT NULL
       AND t.received_at >= r.issued_at AND t.received_at < r.quotation_closing_at
       AND t.received_at >= COALESCE(t.prior_received_at, q.submitted_at)
       AND (t.revision > 1 OR t.received_at = q.submitted_at)
       AND t.ciphertext_sha256 ~ '^[0-9a-f]{64}$' AND t.content_commitment ~ '^[0-9a-f]{64}$'
       AND t.previous_receipt = CASE WHEN t.seq = 1 THEN ${GENESIS_SQL} ELSE t.prior_receipt END
       AND t.receipt <> t.previous_receipt AND t.receipt = ${LINK_SQL}
     ) IS TRUE) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t.original) ORDER BY t.rfq_id COLLATE "C", t.seq)::text, 'UTF8')), 'hex') END
     FROM (
       SELECT t AS original, t.*, row_number() OVER chain AS expected_seq,
              lag(t.receipt) OVER chain AS prior_receipt,
              row_number() OVER revisions AS expected_revision,
              lag(t.received_at) OVER revisions AS prior_received_at
       FROM public.quotation_receipt t WHERE t.organization_id = tenant
       WINDOW chain AS (PARTITION BY t.organization_id, t.rfq_id ORDER BY t.seq),
              revisions AS (PARTITION BY t.organization_id, t.rfq_id, t.quotation_id ORDER BY t.seq)
     ) t
     LEFT JOIN public.quotation q ON q.organization_id = t.organization_id AND q.rfq_id = t.rfq_id AND q.id = t.quotation_id
     LEFT JOIN public.rfq r ON r.organization_id = t.organization_id AND r.id = t.rfq_id)
) ORDER BY tenant COLLATE "C"))
FROM (VALUES ('ORG-DRILL-A'), ('ORG-DRILL-B')) AS tenants(tenant);`;
// Check both directions. Each reserved rule needs exactly one detail, and
// every detail must come from that tenant's evaluation of the same order.
// NO_RULE can coexist with evaluated orders but cannot supply detail evidence.
const PURCHASE_REWARD_SQL = `,
  (SELECT CASE WHEN bool_and((
       t.event_id IS NOT NULL AND t.subject_user_id IS NOT NULL AND t.occurred_at IS NOT NULL
       AND ((t.outcome = 'EVALUATED' AND cardinality(t.rule_ids) > 0)
         OR (t.outcome = 'NO_RULE' AND cardinality(t.rule_ids) = 0))
       AND (SELECT count(*) = cardinality(t.rule_ids)
                   AND count(DISTINCT d.rule_id) = cardinality(t.rule_ids)
            FROM public.reward_purchase_reservation_detail d
            WHERE d.organization_id = t.organization_id AND d.trigger_event = t.trigger_event
              AND d.source_reference = t.source_reference AND d.rule_id = ANY(t.rule_ids))
     ) IS TRUE) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.source_reference COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.reward_source_evaluation t WHERE t.organization_id = tenant
       AND t.trigger_event = 'ORDER_COMPLETED' AND t.origin = 'EVENT'),
  (SELECT CASE WHEN bool_and((
       t.trigger_event = 'ORDER_COMPLETED' AND btrim(t.rule_id) <> ''
       AND t.points > 0 AND btrim(t.period_key) <> ''
       AND EXISTS (
         SELECT 1 FROM public.reward_source_evaluation e
         WHERE e.organization_id = t.organization_id AND e.trigger_event = t.trigger_event
           AND e.source_reference = t.source_reference AND t.rule_id = ANY(e.rule_ids)
           AND e.origin = 'EVENT' AND e.outcome = 'EVALUATED'
       )
     ) IS TRUE) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.source_reference COLLATE "C", t.rule_id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.reward_purchase_reservation_detail t WHERE t.organization_id = tenant)`;

// Retain the complete case and its settlement and transaction, including
// pending cases without a journal. LEFT JOIN keeps detached references in
// the aggregate so even one missing owner invalidates the tenant's evidence.
const RETURN_REFUND_SQL = `
CROSS JOIN LATERAL (
  SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(to_jsonb(r), to_jsonb(s), to_jsonb(x))
           ORDER BY r.id COLLATE "C")::text, 'UTF8')), 'hex') AS records,
         CASE WHEN bool_and(x.id IS NOT NULL) THEN encode(sha256(convert_to(jsonb_agg(jsonb_build_array(
           r.organization_id, r.source_reference, x.source_reference, s.payee_organization_id,
           r.transaction_id, r.settlement_id, s.currency, s.gross_amount_minor::text
         ) ORDER BY r.source_reference COLLATE "C")::text, 'UTF8')), 'hex') END AS links
  FROM public.settlement_reversal r
  LEFT JOIN public.settlement s
    ON s.organization_id = r.organization_id AND s.id = r.settlement_id
    AND s.transaction_id = r.transaction_id AND s.payer_organization_id = r.organization_id
    AND s.currency = 'IRR' AND s.gross_amount_minor > 0
    AND s.gross_amount_minor = s.commission_amount_minor::numeric + s.net_amount_minor
  LEFT JOIN public."transaction" x
    ON x.organization_id = s.organization_id AND x.id = s.transaction_id
    AND x.counterparty_organization_id = s.payee_organization_id
    AND x.transaction_type = 'MARKETPLACE_ORDER' AND x.source_type = 'ORDER'
    AND x.status IN ('SETTLED', 'PARTIALLY_REVERSED', 'REVERSED')
    AND x.currency = s.currency AND x.gross_amount_minor = s.gross_amount_minor
    AND x.commission_amount_minor = s.commission_amount_minor AND x.net_amount_minor = s.net_amount_minor
  WHERE r.organization_id = tenant AND r.source_type = 'RETURN_REQUEST'
) AS refund`;

// A settlement journal can span tenants. Its ID is global, while the
// account must belong to the leg's own organization and currency.
// Validate all legs of each owned or referenced journal, including headers
// with no legs. Pin the tenant's own entries and each header they reference
// once, even when another organization posted the journal.
// Empty aggregates stay NULL so absent payment evidence cannot pass preflight.
// Check every link inside the aggregate. Filtering out a detached row could
// leave a matching digest for the remaining rows.
// Pin each referenced wallet once in the intent digest. Its account binding
// and exact minor-unit balances never leave the database as separate fields.
// Automatic closure needs no operator proposal. Only an approved proposal
// requires its linked task to be DONE (ADR-064).
/** @param {{purchaseRewards?: boolean, returnRefunds?: boolean}} [options] @returns {string} */
function economicSql({ purchaseRewards = false, returnRefunds = false } = {}) {
  return `
SET TIME ZONE 'UTC';
SET DateStyle = 'ISO, YMD';
SET bytea_output = 'hex';
SELECT json_build_array(current_database(), json_agg(json_build_array(tenant,
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.wallet w
       JOIN public.ledger_account a ON a.organization_id = w.organization_id
         AND a.id = w.ledger_account_id AND a.currency = w.currency
         AND a.purpose = 'WALLET' AND a.account_type = 'LIABILITY'
       WHERE w.organization_id = t.organization_id AND w.id = t.wallet_id AND w.currency = t.currency
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text || (
       SELECT jsonb_agg(jsonb_build_array(w.id, w.ledger_account_id, w.ledger_balance_minor::text,
         w.pending_balance_minor::text, w.available_balance_minor::text) ORDER BY w.id COLLATE "C")::text
       FROM public.wallet w
       WHERE w.organization_id = tenant AND w.id IN (
         SELECT p.wallet_id FROM public.payment_intent p WHERE p.organization_id = tenant
       )
     ), 'UTF8')), 'hex') END
     FROM public.payment_intent t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.payment_intent p
       WHERE p.organization_id = t.organization_id AND p.id = t.payment_intent_id
         AND (t.status <> 'DONE' OR (t.done_at IS NOT NULL
           AND trim(t.resolution) <> '' AND trim(t.resolved_by) <> ''))
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.payment_reconciliation_task t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.payment_reconciliation_task k
       JOIN public.payment_intent p ON p.organization_id = k.organization_id AND p.id = k.payment_intent_id
       WHERE k.organization_id = t.organization_id AND k.id = t.task_id
         AND k.payment_intent_id = t.payment_intent_id
         AND (t.status <> 'APPROVED' OR k.status = 'DONE')
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.payment_reconciliation_resolution t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.journal j WHERE j.id = t.journal_id
     ) AND EXISTS (
       SELECT 1 FROM public.ledger_account a
       WHERE a.organization_id = t.organization_id AND a.id = t.account_id AND a.currency = t.currency
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text || (
       SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id COLLATE "C")::text
       FROM public.journal j
       WHERE j.id IN (
         SELECT e.journal_id FROM public.ledger_entry e WHERE e.organization_id = tenant
       )
     ), 'UTF8')), 'hex') END
     FROM public.ledger_entry t WHERE t.organization_id = tenant
     HAVING NOT EXISTS (
       SELECT 1
       FROM (
         SELECT j.id FROM public.journal j WHERE j.organization_id = tenant
         UNION
         SELECT e.journal_id FROM public.ledger_entry e WHERE e.organization_id = tenant
       ) journals
       LEFT JOIN public.ledger_entry leg ON leg.journal_id = journals.id
       LEFT JOIN public.ledger_account a ON a.organization_id = leg.organization_id
         AND a.id = leg.account_id AND a.currency = leg.currency
       GROUP BY journals.id
       HAVING count(leg.id) < 2 OR count(DISTINCT leg.currency) <> 1
         OR count(a.id) <> count(*)
         OR count(*) FILTER (WHERE leg.amount_minor > 0 AND leg.direction IN ('DEBIT', 'CREDIT')) <> count(*)
         OR sum(leg.amount_minor) FILTER (WHERE leg.direction = 'DEBIT')
            IS DISTINCT FROM sum(leg.amount_minor) FILTER (WHERE leg.direction = 'CREDIT')
     ))${purchaseRewards ? PURCHASE_REWARD_SQL : ''}${returnRefunds ? ', refund.records, refund.links' : ''}
) ORDER BY tenant COLLATE "C"))
FROM (VALUES ('ORG-DRILL-A'), ('ORG-DRILL-B')) AS tenants(tenant)${returnRefunds ? RETURN_REFUND_SQL : ''};`;
}

export const CLAIM_SUBMISSION_ENDPOINT = 'POST /v1/assets/{id}/insurance-claims';

// The 44-byte protected offer has two zero padding bits in its last base64url
// character. An open v3 claim ends in a UUIDv4 nonce until the outcome is sealed.
const PRICED_CLAIM_PREFIX = '^v3[.][0-9a-f]{64}[.][A-Za-z0-9_-]{58}[AEIMQUYcgkosw048][.]';
const COMPLETED_PRICED_CLAIM = PRICED_CLAIM_PREFIX + '[0-9a-f]{64}$';
const UNFINISHED_PRICED_CLAIM =
  PRICED_CLAIM_PREFIX + '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

// Ownership never transfers in this fixture. Check every policy against its
// asset, then hash each referenced asset once even if multiple policies use it.
// A broken link invalidates the entire child digest. Include document_removed_at
// on retained references to deleted files.
// Both fixture endpoints need completed evidence per tenant. An unfinished
// sale or renewal keeps its v3 protected offer and UUIDv4 nonce in the digest.
// Hash whole rows in primary-key order so swapping a well-formed recovery tag,
// offer, nonce, seal or outcome changes the pin without disclosing any of them.
// Claims outlive their submission receipts. Bind exactly the completed rows
// retained in the snapshot, including an explicit empty set after pruning.
// Never filter by the rehearsal clock. Later reviews can change updated_at.
const INSURANCE_SQL = `
SET TIME ZONE 'UTC';
SET DateStyle = 'ISO, YMD';
SET bytea_output = 'hex';
SELECT json_build_array(current_database(), json_agg(json_build_array(tenant,
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.asset a
       WHERE a.organization_id = t.organization_id AND a.id = t.asset_id
         AND a.ownership_generation = t.ownership_generation
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text || (
       SELECT jsonb_agg(to_jsonb(i) ORDER BY i.endpoint COLLATE "C", i.key COLLATE "C")::text
       FROM public.idempotency_key i
       WHERE i.organization_id = tenant
         AND i.endpoint IN ('insurance:new-sale:fixture:v1', 'insurance:renewal:fixture:v1')
       HAVING count(DISTINCT i.endpoint) FILTER (WHERE i.state = 'COMPLETED') = 2
         AND bool_and((
           i.key COLLATE "C" ~ '^[0-9a-f]{64}$' AND i.request_hash COLLATE "C" ~ '^[0-9a-f]{64}$'
           AND (
             (i.state = 'COMPLETED' AND i.response_status = 200
              AND i.response_body->>'status' IN ('SIMULATED', 'TIMED_OUT', 'UNVERIFIED')
              AND (
                i.claim_token COLLATE "C" ~ '^v2[.][0-9a-f]{64}[.][0-9a-f]{64}$'
                OR i.claim_token COLLATE "C" ~ '${COMPLETED_PRICED_CLAIM}'
              ))
             OR (i.state = 'IN_PROGRESS'
                 AND i.response_status IS NULL AND i.response_body IS NULL
                 AND i.claim_token COLLATE "C" ~ '${UNFINISHED_PRICED_CLAIM}')
           )
         ) IS TRUE)
     ), 'UTF8')), 'hex') END
     FROM public.insurance_policy t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.insurance_policy p
       WHERE p.organization_id = t.organization_id AND p.id = t.policy_id AND p.asset_id = t.asset_id
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text || (
       SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.key COLLATE "C")::text, '[]')
       FROM public.idempotency_key i
       WHERE i.organization_id = tenant AND i.endpoint = '${CLAIM_SUBMISSION_ENDPOINT}'
         AND i.state = 'COMPLETED'
       HAVING count(*) = 0 OR bool_and((
         i.key <> '' AND i.request_hash COLLATE "C" ~ '^[0-9a-f]{64}$'
         AND i.claim_token COLLATE "C" ~ '^claim-v1:[0-9a-f]{64}$'
         AND i.response_status = 201
         AND i.response_body->>'updatedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
         AND EXISTS (
           SELECT 1 FROM public.insurance_claim c
           WHERE c.organization_id = i.organization_id AND c.id = i.response_body->>'id'
             AND i.response_body = jsonb_build_object(
               'id', c.id, 'createdAt', to_char(c.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
               'updatedAt', i.response_body->>'updatedAt'
             )
         )
       ) IS TRUE)
     ), 'UTF8')), 'hex') END
     FROM public.insurance_claim t WHERE t.organization_id = tenant),
  (SELECT CASE WHEN bool_and(EXISTS (
       SELECT 1 FROM public.insurance_claim c
       WHERE c.organization_id = t.organization_id AND c.id = t.claim_id AND c.asset_id = t.asset_id
     )) THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex') END
     FROM public.insurance_claim_document t WHERE t.organization_id = tenant),
  (SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex')
     FROM public.asset t WHERE t.organization_id = tenant
       AND EXISTS (
         SELECT 1 FROM public.insurance_policy p
         WHERE p.organization_id = t.organization_id AND p.asset_id = t.id
       ))
) ORDER BY tenant COLLATE "C"))
FROM (VALUES ('ORG-DRILL-A'), ('ORG-DRILL-B')) AS tenants(tenant);`;

// The first digest binds the supplier to all declarations and suspensions.
// Read every declaration in the tenant, including unreviewed capabilities,
// and validate its parent before hashing so an orphan cannot disappear.
// Each rehearsal tenant must show a reinstatement. Only the final episode
// may remain open. Include private reasons in the hash, never in the output.
// A human decision lives on the qualification itself. Pin all submissions
// (including pending ones) and require at least one decided record per tenant.
// Require attachments on each rehearsal submission. Hash the entire tenant's
// evidence set with the submissions, including the parent links. A left join
// keeps orphaned rows visible to validation. Only digests leave the database.
const SUPPLIER_SQL = `
SELECT json_build_array(current_database(), json_agg(json_build_array(tenant,
  (SELECT CASE WHEN btrim(t.id) <> ''
     THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text || (
       SELECT CASE WHEN count(e.reinstated_at) > 0 AND count(DISTINCT e.id) = count(*)
         AND ((t.status = 'ACTIVE' AND count(*) = count(e.reinstated_at))
           OR (t.status = 'SUSPENDED' AND count(*) = count(e.reinstated_at) + 1))
         AND bool_and((
           e.supplier_id = t.id AND btrim(e.id) <> '' AND btrim(e.reason) <> ''
           AND btrim(e.suspended_by) <> '' AND btrim(e.suspended_correlation_id) <> ''
           AND e.suspended_at >= t.registered_at
           AND (
             (e.reinstated_at IS NULL AND e.next_start IS NULL AND e.reinstated_by IS NULL
               AND e.reinstated_correlation_id IS NULL AND e.reinstatement_note IS NULL)
             OR (e.reinstated_at >= e.suspended_at AND btrim(e.reinstated_by) <> ''
               AND btrim(e.reinstated_correlation_id) <> '' AND btrim(e.reinstatement_note) <> ''
               AND (e.next_start IS NULL OR e.reinstated_at <= e.next_start))
           )
         ) IS TRUE)
         THEN jsonb_agg(to_jsonb(e) - 'next_start' ORDER BY e.id COLLATE "C") END
       FROM (
         SELECT h.*, lead(h.suspended_at) OVER (
           ORDER BY h.suspended_at, h.reinstated_at NULLS LAST, h.id COLLATE "C"
         ) AS next_start FROM public.suspension h WHERE h.organization_id = t.organization_id
       ) e
     )::text || (
       SELECT CASE WHEN count(*) > 0 AND count(DISTINCT c.id) = count(*)
         AND count(DISTINCT c.capability) = count(*)
         AND bool_and((
           c.supplier_id = t.id AND btrim(c.id) <> ''
           AND c.capability IN ('GOODS_SUPPLY', 'WORKSHOP_SERVICE', 'CONTRACTING')
           AND btrim(c.declared_by) <> '' AND c.declared_by = t.registered_by
           AND c.declared_at = t.registered_at
         ) IS TRUE)
         THEN jsonb_agg(to_jsonb(c) ORDER BY c.id COLLATE "C") END
       FROM public.supplier_capability c WHERE c.organization_id = t.organization_id
     )::text, 'UTF8')), 'hex') END
     FROM public.supplier t WHERE t.organization_id = tenant
     GROUP BY t.id, t.organization_id, t.status, t.registered_at, t.registered_by),
  (SELECT CASE WHEN bool_and((
       btrim(t.id) <> '' AND t.capability IS NOT NULL AND btrim(t.submitted_by) <> ''
       AND t.submitted_at IS NOT NULL AND btrim(t.submitted_correlation_id) <> ''
       AND EXISTS (
         SELECT 1 FROM public.supplier s
         WHERE s.organization_id = t.organization_id AND s.id = t.supplier_id
       )
       AND (
         SELECT count(*) > 0 AND count(DISTINCT d.document_id) = count(*)
         FROM public.qualification_evidence d
         WHERE d.organization_id = t.organization_id AND d.qualification_id = t.id
       )
       AND (
         (t.state = 'SUBMITTED' AND t.decided_by IS NULL AND t.decided_at IS NULL
           AND t.decided_correlation_id IS NULL AND t.decision_note IS NULL AND t.rejection_reason IS NULL)
         OR (t.state IN ('APPROVED', 'REJECTED') AND btrim(t.decided_by) <> ''
           AND t.decided_by <> t.submitted_by AND t.decided_at >= t.submitted_at
           AND btrim(t.decided_correlation_id) <> ''
           AND (t.state = 'REJECTED' OR t.rejection_reason IS NULL))
       )
     ) IS TRUE)
     THEN encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text || (
       SELECT CASE WHEN count(DISTINCT e.id) = count(*) AND bool_and((
         btrim(e.id) <> '' AND btrim(e.document_id) <> ''
         AND (e.label IS NULL OR btrim(e.label) <> '')
         AND e.attached_by = q.submitted_by AND e.attached_at = q.submitted_at
       ) IS TRUE)
       THEN jsonb_agg(to_jsonb(e) ORDER BY e.id COLLATE "C") END
       FROM public.qualification_evidence e
       LEFT JOIN public.qualification q ON q.organization_id = e.organization_id AND q.id = e.qualification_id
       WHERE e.organization_id = tenant
     )::text, 'UTF8')), 'hex') END
     FROM public.qualification t WHERE t.organization_id = tenant),
  (SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(
       q.organization_id, q.supplier_id, q.id, q.capability, q.state, q.decided_by,
       q.decided_at, q.decided_correlation_id, q.decision_note, q.rejection_reason
     ) ORDER BY q.id COLLATE "C")::text, 'UTF8')), 'hex')
     FROM public.qualification q WHERE q.organization_id = tenant AND q.state IN ('APPROVED', 'REJECTED'))
) ORDER BY tenant COLLATE "C"))
FROM (VALUES ('ORG-DRILL-A'), ('ORG-DRILL-B')) AS tenants(tenant);`;

// The isolated source runner saves the second element of each result under
// transactions[database] before export. Only digests leave PostgreSQL.
// Require non-null digests for every selected check and both tenants.
/** @type {ReadonlyMap<string, {columns: number, sql: string, purchaseRewards?: boolean, returnRefunds?: boolean, purchaseFulfilment?: boolean}>} */
export const TRANSACTION_CHECKS = new Map([
  [MARKETPLACE, { columns: 6, sql: marketplaceSql() }],
  [PROCUREMENT, { columns: 7, sql: PROCUREMENT_SQL }],
  [ECONOMIC, { columns: 4, sql: economicSql() }],
  [ASSET, { columns: 4, sql: INSURANCE_SQL }],
  [SUPPLIER, { columns: 3, sql: SUPPLIER_SQL }],
]);

// Derive the evidence required from shared services from the validated profile.
// An archive cannot opt out by omitting tables or submitting fewer digests.
/** @param {import('./province-bundle-plan.mjs').BundlePlan} plan @returns {typeof TRANSACTION_CHECKS} */
export function transactionChecksFor({ modules, services }) {
  const owners = new Set(services.map((service) => 'rasta_' + service.replaceAll('-', '_')));
  if (!modules.includes('insurance')) owners.delete(ASSET);
  const checks = new Map([...TRANSACTION_CHECKS].filter(([database]) => owners.has(database)));
  if (modules.includes('parts')) {
    if (!checks.has(MARKETPLACE) || !checks.has(ECONOMIC)) throw new Error();
    const purchaseFulfilment = modules.includes('inventory');
    if (purchaseFulfilment) {
      if (!owners.has(INVENTORY)) throw new Error();
      checks.set(MARKETPLACE, { columns: 8, sql: marketplaceSql(true), purchaseFulfilment });
      checks.set(INVENTORY, { columns: 4, sql: INVENTORY_SQL });
    }
    const options = {
      purchaseRewards: modules.includes('rewards'),
      returnRefunds: true,
      purchaseFulfilment,
    };
    checks.set(ECONOMIC, {
      columns: options.purchaseRewards ? 8 : 6,
      sql: economicSql(options),
      ...options,
    });
  }
  return checks;
}

/**
 * Trusted restore-manifest.json for a snapshot is compact JSON containing the
 * original planner output as a string and a hash of the exact dump-manifest.json
 * bytes. Require canonical serialization to reject shadowed keys at every depth.
 * @param {string} raw @param {string} dumps @param {Binding} binding
 * @returns {{restoreManifest: string, transactions: Transactions}}
 */
function snapshot(raw, dumps, binding) {
  if (Buffer.byteLength(raw) > MAX_MANIFEST_BYTES || Buffer.byteLength(dumps) > MAX_MANIFEST_BYTES)
    throw new Error();
  const parsed = JSON.parse(raw);
  const { restoreManifest, transactions } = parsed;
  if (
    raw.trim() !== JSON.stringify(parsed) ||
    !isDeepStrictEqual(parsed, {
      format: SNAPSHOT_FORMAT,
      revision: binding.revision,
      dumpManifestSha256: createHash('sha256').update(dumps).digest('hex'),
      restoreManifest,
      transactions,
    }) ||
    !/^[a-f0-9]{40}$/.test(binding.revision)
  )
    throw new Error();
  return { restoreManifest, transactions };
}

/** @param {unknown} rows @param {number} columns @returns {boolean} */
function validFingerprints(rows, columns) {
  return (
    Array.isArray(rows) &&
    rows.length === TENANTS.length &&
    rows.every(
      (row, i) =>
        Array.isArray(row) &&
        row.length === columns + 1 &&
        row[0] === TENANTS[i] &&
        row.slice(1).every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)),
    )
  );
}

// Identify a failed stage without including any returned values in the report.
const PAYMENT_COLUMNS = 3;
const STOCK_COLUMNS = 2;
const RECEIPT_COLUMN = 6; // After the tenant and five marketplace table digests.
const RECEIPT_COLUMNS = 2; // The confirmation and the common purchase link.
/** @param {unknown} rows @param {number} columns @param {number} [start] @returns {unknown[] | undefined} */
function stageEvidence(rows, columns, start = 1) {
  if (!Array.isArray(rows)) return;
  const evidence = rows.map((row) =>
    Array.isArray(row) ? [row[0], ...row.slice(start, start + columns)] : null,
  );
  return validFingerprints(evidence, columns) ? evidence : undefined;
}

/**
 * Preserve the raw input for the planner's duplicate-key and shape checks.
 * @param {string} profile
 * @param {string[]} args
 * @param {string} input
 * @param {PlannerRun} [run]
 * @returns {Promise<Target[]>}
 */
async function verify(profile, args, input, run) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_MANIFEST_BYTES)
    throw new Error('Invalid manifest.');
  const options = {
    env: { RASTA_PROVINCE_PROFILE: profile },
    input,
    timeout: CHECK_TIMEOUT_MS,
  };
  if (run) {
    const output = await run(process.execPath, [planner, ...args], {
      ...options,
      privateOutput: true,
    });
    if (Buffer.byteLength(output) > MAX_MANIFEST_BYTES) throw new Error();
    return JSON.parse(output).restoreTargets;
  }
  const result = spawnSync(process.execPath, [planner, ...args], {
    ...options,
    encoding: 'utf8',
    maxBuffer: MAX_MANIFEST_BYTES,
  });
  if (result.status !== 0 || result.error || result.stderr) throw new Error('Verification failed.');
  return JSON.parse(result.stdout).restoreTargets;
}

/**
 * @param {string} path
 * @param {(stat: import('node:fs').Stats) => boolean} accept
 * @returns {Promise<Buffer>}
 */
async function readFixtureBytes(path, accept) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !accept(stat)) throw new Error('Invalid dump.');
    const bytes = stat.size;
    const input = Buffer.alloc(bytes);
    for (let offset = 0; offset < bytes;) {
      const { bytesRead } = await file.read(input, offset, bytes - offset, offset);
      if (!bytesRead) throw new Error('Truncated dump.');
      offset += bytesRead;
    }
    if ((await file.stat()).size !== bytes) throw new Error('Changed dump.');
    return input;
  } finally {
    await file.close();
  }
}

/**
 * Pin bounded, verified bytes before any destination command. A replacement
 * between the planner check and opening a file must also match the source hash.
 * @param {string} directory
 * @param {Dump} dump
 * @returns {Promise<Buffer>}
 */
export async function pinDump(directory, { database, bytes, sha256 }) {
  const input = await readFixtureBytes(
    join(directory, database + '.dump'),
    (s) => s.size === bytes,
  );
  if (createHash('sha256').update(input).digest('hex') !== sha256) throw new Error('Changed dump.');
  return input;
}

/**
 * The fixture store closes SQLite after each operation. Only copy this idle,
 * private database, never a live database or an operator-supplied path.
 * @param {string} journal
 * @returns {Promise<void>}
 */
async function restoreDisposableJournal(journal) {
  const backup = journal + '.backup';
  /** @param {import('node:fs').Stats} stat */
  const privateFile = (stat) =>
    (stat.mode & 0o077) === 0 && stat.size > 0 && stat.size <= MAX_FIXTURE_BYTES;
  const source = await readFixtureBytes(journal, privateFile);
  await writeFile(backup, source, PRIVATE_WRITE);
  await unlink(journal);
  const restored = await readFixtureBytes(backup, privateFile);
  if (!restored.equals(source)) throw new Error();
  await writeFile(journal, restored, PRIVATE_WRITE);
}

/**
 * Seed an isolated settlement and apply its full refund before the backup.
 * Both tenants use the same buyer, order and reversal IDs but different credits.
 * @param {string} organizationId
 * @param {number} points
 */
async function compensatedPurchase(organizationId, points) {
  const { PurchasePostingFixtureStore, PurchasePostingSimulation } =
    await import('../services/economic-service/dist/reward/purchase-posting-simulation.js');
  const { getContext, runWithContext } = await import('../packages/nest-common/dist/index.js');
  const { correlationId, requestId, startedAt } = getContext();
  const userId = 'USR-TEST-BUYER';
  const ruleId = 'RWR_00000000000000000000000001';
  const suffix = '1'.repeat(26);
  const orderId = 'ORD_' + suffix;
  const settlementId = 'STL_' + suffix;
  const reversalId = 'SRV_' + suffix;
  const scope = { organizationId };
  const order = { organizationId, userId, orderId };
  const purchase = { ...order, settlementId };
  const source = /** @type {const} */ ({
    organizationId,
    triggerEvent: 'ORDER_COMPLETED',
    sourceReference: orderId,
  });
  const detail = { ruleId, points, periodKey: '2026-03' };
  // The reversal source retains the original grants independently of the restored journal.
  const reader = {
    /** @param {TemplateStringsArray} _sql @param {{values: unknown[]}} params */
    async $queryRaw(_sql, { values }) {
      if (getContext().organizationId !== organizationId || !values.includes(organizationId))
        return [];
      if (values.includes(reversalId))
        return [{ reversalId, orderId, settlementId, status: 'APPLIED' }];
      if (!values.includes(orderId) || !values.includes(settlementId)) return [];
      return [
        {
          status: 'REVERSED',
          cases: ['APPLIED'],
          fullyReversed: true,
          grants: structuredClone(grants),
          evaluation: { userId, rules: [{ ruleId, reservedPoints: points }] },
        },
      ];
    },
  };
  const db =
    /** @type {import('../services/economic-service/dist/reward/purchase-reversal-simulation.js').ReversalReader} */ (
      /** @type {unknown} */ (reader)
    );
  const store = new PurchasePostingFixtureStore(db);
  const added = await store.complete(
    order,
    {
      organizationId,
      settlementId,
      transactionId: 'TXN_' + suffix,
      journalId: 'JRN_' + suffix,
      settledAt: '2026-03-31T23:59:59Z',
      payerOrganizationId: organizationId,
      payeeOrganizationId: 'ORG-TEST-SUPPLIER',
      grossAmountMinor: '100',
      commissionAmountMinor: '1',
      netAmountMinor: '99',
      currency: 'IRR',
    },
    async () => ({
      settlementId,
      decision: { eligible: true, source, userId, candidates: [detail] },
      evaluation: {
        ...source,
        origin: 'EVENT',
        outcome: 'EVALUATED',
        subjectUserId: userId,
        ruleIds: [ruleId],
      },
      details: [detail],
    }),
    (key) => ({ ...key, status: 'SETTLED', cases: [], fullyReversed: false }),
  );
  const grants = store
    .reversal(purchase)
    ?.postedGrants(purchase)
    ?.map((grant) => ({ ...grant, userId }));
  if (added !== points || grants?.length !== 1) throw new Error();

  const refund = {
    eventId: 'test-applied',
    eventName: 'SETTLEMENT_REVERSAL_APPLIED',
    eventVersion: 1,
    producer: 'economic-service',
    aggregateType: 'SettlementReversal',
    aggregateId: reversalId,
    tenantId: organizationId,
    correlationId,
    occurredAt: '2026-04-01T00:00:00.000Z',
    actor: { type: 'SYSTEM', id: 'economic-service' },
    payload: { reversalId, status: 'APPLIED' },
  };
  // Only the reversal reader is available. Recovery cannot re-evaluate a purchase.
  /** @param {InstanceType<typeof PurchasePostingFixtureStore>} postings */
  const simulate = (postings) =>
    new PurchasePostingSimulation(
      async () => null,
      () => null,
      postings,
      async () => null,
    );
  const original = simulate(store);
  if (!isDeepStrictEqual(await original.deliver(refund), { compensatedGrants: 1 }))
    throw new Error();
  const checkpoint = original.checkpointTenant(scope);
  if (!checkpoint || checkpoint.postings.length !== 1) throw new Error();

  /**
   * @param {string} record
   * @param {import('../packages/nest-common/dist/index.js').RequestContext} foreign
   */
  const verify = async (record, foreign) => {
    const foreignId = foreign.organizationId;
    if (!foreignId || foreignId === organizationId) throw new Error();
    /** @type {unknown} */
    const saved = JSON.parse(record);
    const restored = PurchasePostingFixtureStore.restoreTenant(db, scope, saved);
    if (!restored) throw new Error();
    const simulation = simulate(restored);
    const buyer = /** @type {const} */ ({
      correlationId,
      requestId,
      startedAt,
      organizationId,
      organizationIds: [organizationId],
      authType: 'USER',
      platformUserId: true,
      userId,
      roles: ['DRIVER'],
    });
    const expected = {
      originalPoints: String(points),
      compensationPoints: String(-points),
      netPoints: '0',
    };
    const read = () => simulation.myStatement(orderId);
    const checkStatement = () => {
      if (
        !isDeepStrictEqual(simulation.checkpointTenant(scope), checkpoint) ||
        !isDeepStrictEqual(runWithContext(buyer, read), expected) ||
        runWithContext({ ...buyer, userId: 'USR-TEST-OTHER' }, read) !== null ||
        runWithContext(
          { ...buyer, organizationId: foreignId, organizationIds: [foreignId] },
          read,
        ) !== null
      )
        throw new Error();
    };

    checkStatement();
    // Schema-valid evidence must still match the original grant and tenant.
    const damaged = structuredClone(checkpoint);
    damaged.postings[0].offsets[0].points = String(-points - 1);
    if (
      PurchasePostingFixtureStore.restoreTenant(db, scope, damaged) !== null ||
      runWithContext(foreign, () => PurchasePostingFixtureStore.restoreTenant(db, scope, saved)) !==
        null ||
      runWithContext(foreign, () =>
        PurchasePostingFixtureStore.restoreTenant(db, { organizationId: foreignId }, saved),
      ) !== null ||
      (await runWithContext(foreign, () => simulation.deliver(refund))) !== null ||
      !isDeepStrictEqual(await simulation.deliver(refund), { compensatedGrants: 0 })
    )
      throw new Error();
    checkStatement();
  };
  return { record: JSON.stringify(checkpoint), verify };
}

/**
 * Freeze a capped award, then revoke it in the next period. The local owner
 * keeps the source evidence independently of the journal being restored.
 * @param {string} organizationId
 * @param {number} points
 */
async function compensatedIssuance(organizationId, points) {
  const { IssuancePostingFixtureStore, IssuancePostingSimulation } =
    await import('../services/economic-service/dist/reward/issuance-posting-simulation.js');
  const { insuranceIssuanceEvidenceSchema } = await import('../packages/contracts/dist/index.js');
  const { getContext, runWithContext } = await import('../packages/nest-common/dist/index.js');
  const { correlationId, requestId, startedAt } = getContext();
  const provinceId = 'test-restore';
  const scope = { organizationId };
  const issuanceId = 'test-restore-issuance';
  const beneficiaryUserId = 'USR-TEST-OWNER';
  const delivery = { organizationId, issuanceId };
  const key = { ...delivery, beneficiaryUserId };
  const asOf = new Date('2026-04-02T00:00:00.000Z');
  const revokedAt = '2026-04-01T00:00:00.000Z';
  let evidence = insuranceIssuanceEvidenceSchema.parse({
    ...key,
    kind: 'NEW_SALE',
    issuedAt: '2026-03-31T23:59:59.000Z',
    status: 'ISSUED',
    verified: true,
    simulated: false,
    revokedAt: null,
  });
  let confirmations = 0;
  const owner = {
    profile: { provinceId, modules: ['insurance', 'rewards'] },
    /** @param {string} tenantId @param {string} id */
    async readIssuance(tenantId, id) {
      const caller = getContext();
      if (
        caller.authType !== 'SERVICE' ||
        caller.callerService !== 'economic-service' ||
        !caller.roles.includes('SYSTEM') ||
        caller.organizationId !== organizationId ||
        tenantId !== organizationId ||
        id !== issuanceId
      )
        return null;
      confirmations++;
      return { ...evidence };
    },
  };
  const rule = {
    organizationId,
    ruleId: 'test-restore-rule',
    source: 'FIXTURE',
    status: 'ACTIVE',
    kind: evidence.kind,
    validFrom: evidence.issuedAt,
    validTo: null,
    points: 50,
    periodType: 'MONTH',
    periodCap: 100,
  };
  const usage = {
    organizationId,
    beneficiaryUserId,
    ruleId: rule.ruleId,
    periodKey: '2026-03',
    usedPoints: rule.periodCap - points,
  };
  const store = new IssuancePostingFixtureStore(owner, () => ({ rule, usage }));
  const original = new IssuancePostingSimulation(store);
  const award = await original.deliverIssuance(delivery, asOf);
  if (
    !confirmations ||
    !isDeepStrictEqual(award, { status: 'SIMULATED', addedPoints: points, frozenPoints: points })
  )
    throw new Error();
  evidence = insuranceIssuanceEvidenceSchema.parse({ ...evidence, status: 'REVOKED', revokedAt });
  const beforeRevocation = confirmations;
  const revocation = await original.deliverRevocation(delivery, asOf);
  if (
    confirmations === beforeRevocation ||
    !isDeepStrictEqual(revocation, { status: 'SIMULATED', addedPoints: -points })
  )
    throw new Error();
  const checkpoint = original.checkpointTenant(scope, provinceId);
  const offset = { issuanceId, ruleId: rule.ruleId, revokedAt, points: -points };
  if (
    !checkpoint ||
    checkpoint.awards.length !== 1 ||
    checkpoint.retained.length ||
    !isDeepStrictEqual(checkpoint.awards[0].evidence.original, {
      ...key,
      issuedAt: evidence.issuedAt,
      kind: evidence.kind,
      source: rule.source,
      ruleId: rule.ruleId,
      frozenPoints: points,
    }) ||
    !isDeepStrictEqual(checkpoint.awards[0].evidence.offsets, [
      { organizationId, beneficiaryUserId, ...offset },
    ])
  )
    throw new Error();

  /**
   * @param {string} record
   * @param {import('../packages/nest-common/dist/index.js').RequestContext} foreign
   */
  const verify = async (record, foreign) => {
    const foreignId = foreign.organizationId;
    if (!foreignId || foreignId === organizationId) throw new Error();
    /** @param {unknown} snapshot */
    const restore = (snapshot, tenant = scope) =>
      IssuancePostingFixtureStore.restore(owner, tenant, snapshot, asOf);
    /** @type {unknown} */
    const saved = JSON.parse(record);
    const restored = restore(saved);
    if (!restored) throw new Error();
    const simulation = new IssuancePostingSimulation(restored);
    const beneficiary = /** @type {const} */ ({
      correlationId,
      requestId,
      startedAt,
      organizationId,
      organizationIds: [organizationId],
      authType: 'USER',
      platformUserId: true,
      userId: beneficiaryUserId,
      roles: ['DRIVER'],
    });
    const expected = {
      originalPoints: String(points),
      compensationPoints: String(-points),
      remainingPoints: '0',
    };
    const read = () => simulation.myStatement(issuanceId);
    const checkBalance = () => {
      const balance = simulation.reversal(key)?.balance(key);
      const summary = simulation.summary({ organizationId, beneficiaryUserId });
      if (
        !isDeepStrictEqual(simulation.checkpointTenant(scope, provinceId), checkpoint) ||
        !isDeepStrictEqual(balance, { netPoints: 0, offsets: [offset] }) ||
        !isDeepStrictEqual(summary, {
          originalPoints: BigInt(points),
          compensationPoints: -BigInt(points),
          remainingPoints: 0n,
        }) ||
        !isDeepStrictEqual(runWithContext(beneficiary, read), expected) ||
        runWithContext({ ...beneficiary, userId: 'USR-TEST-OTHER' }, read) !== null ||
        runWithContext(
          { ...beneficiary, organizationId: foreignId, organizationIds: [foreignId] },
          read,
        ) !== null
      )
        throw new Error();
    };

    checkBalance();
    const damaged = structuredClone(checkpoint);
    damaged.awards[0].evidence.offsets[0].points = -points - 1;
    const mixed = structuredClone(checkpoint);
    mixed.awards[0].evidence.offsets[0].organizationId = foreignId;
    if (
      restore(damaged) !== null ||
      restore(mixed) !== null ||
      runWithContext(foreign, () => restore(saved)) !== null ||
      runWithContext(foreign, () => restore(saved, { organizationId: foreignId })) !== null ||
      !isDeepStrictEqual(
        await runWithContext(foreign, () => simulation.deliverRevocation(delivery, asOf)),
        { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' },
      )
    )
      throw new Error();
    const beforeReplay = confirmations;
    const replay = await simulation.deliverRevocation(delivery, asOf);
    if (
      confirmations === beforeReplay ||
      !isDeepStrictEqual(replay, { status: 'REPLAY', addedPoints: 0 })
    )
      throw new Error();
    checkBalance();
  };
  return { record: JSON.stringify(checkpoint), verify };
}

/**
 * Separate, opt-in storage drill. Build economic-service first, then run
 * NODE_ENV=test RASTA_PROVINCE_REWARD_JOURNAL_DRILL=1 node scripts/province-restore-drill.mjs
 * All records and reversal evidence are synthetic. Only counts leave the drill.
 * @returns {Promise<{tenants: number, pendingDeliveries: number, purchasePostings: number, issuancePostings: number}>}
 */
export async function restoreRewardJournalDrill() {
  try {
    if (process.env.NODE_ENV !== 'test') throw new Error();
    const { createPendingFixtureDirectory, openPendingFixtureStore, pendingFixtureFile } =
      await import('../services/economic-service/dist/reward/fixture-store.js');
    const { createSystemContext, runWithContext } =
      await import('../packages/nest-common/dist/index.js');
    const records = await Promise.all(
      TENANTS.map(async (organizationId, index) => {
        const context = createSystemContext({
          organizationId,
          callerService: 'economic-service',
          correlationId: 'test-reward-restore',
        });
        const points = index === 0 ? 5 : 7;
        return {
          organizationId,
          context,
          completed: `completed/${organizationId}`,
          pending: index === 0 ? `pending/${organizationId}/تحویل` : null,
          purchases: await runWithContext(context, () =>
            compensatedPurchase(organizationId, points),
          ),
          issuances: await runWithContext(context, () =>
            compensatedIssuance(organizationId, index === 0 ? 13 : 17),
          ),
        };
      }),
    );
    const directory = createPendingFixtureDirectory();
    try {
      const store = openPendingFixtureStore(directory);
      for (const { context, organizationId, completed, pending, purchases, issuances } of records) {
        runWithContext(context, () => {
          if (
            !store.create(organizationId, completed) ||
            !store.savePostings(organizationId, completed, {
              purchases: { expected: null, record: purchases.record },
              issuances: { expected: null, record: issuances.record },
            }) ||
            !store.remove(organizationId, completed) ||
            (pending !== null && !store.create(organizationId, pending))
          )
            throw new Error();
        });
      }

      await restoreDisposableJournal(join(directory, pendingFixtureFile));
      const reopened = openPendingFixtureStore(directory);
      const counts = { tenants: 0, pendingDeliveries: 0, purchasePostings: 0, issuancePostings: 0 };
      for (const { context, organizationId, pending, purchases, issuances } of records) {
        await runWithContext(context, async () => {
          const saved = reopened.readPurchases(organizationId);
          const savedIssuance = reopened.readIssuances(organizationId);
          if (
            reopened.read(organizationId) !== pending ||
            saved !== purchases.record ||
            savedIssuance !== issuances.record
          )
            throw new Error();
          // Even with the exact pending revision, a different tenant cannot
          // acknowledge it or claim the other tenant's empty delivery slot.
          for (const other of records) {
            const id = other.organizationId;
            if (id === organizationId) continue;
            if (
              reopened.read(id) !== null ||
              reopened.readPurchases(id) !== undefined ||
              reopened.readIssuances(id) !== undefined ||
              (other.pending === null
                ? reopened.create(id, other.completed)
                : reopened.remove(id, other.pending))
            )
              throw new Error();
            await purchases.verify(saved, other.context);
            await issuances.verify(savedIssuance, other.context);
          }
          counts.tenants++;
          if (pending !== null) counts.pendingDeliveries++;
          counts.purchasePostings++;
          counts.issuancePostings++;
        });
      }
      return counts;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  } catch {
    // Keep storage errors, private paths and all record contents out of operator output.
    throw new Error(REWARD_FAILURE);
  }
}

/**
 * Only synthetic custom-format archives with public.province_restore_marker
 * (organization_id text, marker text) belong here. The expected marker for
 * each of the two fixture tenants is "<database>/<organization_id>".
 * Versioned snapshots append "/<full git revision>" to both markers.
 * @param {Bundle} bundle
 * @param {Drill} drill
 * @param {RestoreAction} [action] Explicit actions require a versioned snapshot.
 * @returns {Promise<{databases: string[]} & Partial<Awaited<ReturnType<typeof import('./province-rollback-drill.mjs').rollbackProvinceDrill>>>>}
 */
export async function restoreProvinceDrill(bundle, drill, action) {
  /** @type {RestoreCheck} */
  let current = { phase: 'preflight' };
  let versioned;
  try {
    if (Buffer.byteLength(bundle.restoreManifest) > MAX_MANIFEST_BYTES) throw new Error();
    versioned = Object.hasOwn(JSON.parse(bundle.restoreManifest), 'format');
    if (
      action !== undefined &&
      (!versioned || !['misrouted', 'exposed', '503', 'planned-rollback'].includes(action))
    )
      throw new Error();
  } catch {
    throw restoreError(current);
  }
  if (versioned) {
    const { rollbackProvinceDrill } = await import('./province-rollback-drill.mjs');
    // Rollback replaces errors with its own closed messages. Track the check
    // independently so even the last readback retains its recovery instructions.
    /** @type {Drill} */
    const observed = {
      ...drill,
      onCheck(check) {
        current = check;
        drill.onCheck?.(check);
      },
    };
    try {
      const report = await rollbackProvinceDrill(undefined, action ?? 'misrouted', {
        restore: (plan, candidate) => restoreProvinceFixtures(bundle, observed, plan, candidate),
      });
      const planned = action === 'planned-rollback';
      if (
        current.phase !== RECOVERY_VERIFICATION ||
        report.restored !== 'previous' ||
        !report.recovery ||
        !report.restartRecommendation ||
        'replaced' in report.recovery !== planned ||
        'rejected' in report.recovery === planned
      )
        throw new Error('Missing recovery evidence.');
      return { databases: report.recovery.databases, ...report };
    } catch (error) {
      // Preserve rollback's closed errors, including any stop and manual recovery instructions.
      if (!(error instanceof Error)) throw restoreError(current);
      throw Object.assign(error, { provinceFailure: provinceRestoreFailure(current) });
    }
  }
  const { databases } = await restoreProvinceFixtures(bundle, drill);
  return { databases };
}

/**
 * Keep the readback and runner private to this process. A combined drill must
 * use a fresh destination and the profile pinned before assembling the runtime.
 * @param {Bundle} bundle
 * @param {Drill} drill
 * @param {RecoveryPlan} [plan]
 * @param {Binding} [candidate] Isolated build to compare on a fresh rehearsal.
 * @returns {Promise<{databases: string[], dumpManifestSha256: string, markerDigest: string, recheck: (scope?: 'insurance' | 'economic') => Promise<void>}>}
 */
export async function restoreProvinceFixtures(
  { profile, directory, restoreManifest, dumpManifest },
  { project, run, runPlanner, startFresh, onCheck, onInputs },
  plan,
  candidate,
) {
  /** @type {RestoreCheck} */
  let current = { phase: 'preflight' };
  /** @param {string} phase @param {string} [database] @returns {void} */
  function checking(phase, database) {
    current = Object.freeze({ phase, database });
    onCheck?.(current);
  }
  try {
    if (
      typeof project !== 'string' ||
      !DRILL_PROJECT.test(project) ||
      typeof profile !== 'string' ||
      typeof directory !== 'string'
    )
      throw new Error();
    const binding = plan?.binding;
    const selection = await prepareBundle({ RASTA_PROVINCE_PROFILE: profile });
    if ('error' in selection || (binding && selection.digest !== binding.profileDigest))
      throw new Error();
    const checks = transactionChecksFor(selection.plan);
    const source = binding && snapshot(restoreManifest, dumpManifest, binding);
    if (!source && checks.has(INVENTORY)) {
      checking(FULFILMENT_CHECK, INVENTORY);
      throw new Error();
    }
    for (const [database, { columns, purchaseRewards, purchaseFulfilment }] of checks) {
      if (!source && database !== ASSET && database !== SUPPLIER && !purchaseRewards) continue;
      const evidence = source?.transactions?.[database];
      if (!validFingerprints(evidence, columns)) {
        if (database === ASSET) checking(INSURANCE_CHECK, ASSET);
        else if (database === INVENTORY)
          checking(stageEvidence(evidence, STOCK_COLUMNS) ? SHIPMENT_CHECK : STOCK_CHECK, database);
        else if (database === MARKETPLACE && purchaseFulfilment)
          checking(
            stageEvidence(evidence, RECEIPT_COLUMNS, RECEIPT_COLUMN)
              ? TRANSACTION_CHECK
              : RECEIPT_CHECK,
            database,
          );
        else if (source && database === ECONOMIC && !stageEvidence(evidence, PAYMENT_COLUMNS))
          checking(RECONCILIATION_CHECK, ECONOMIC);
        else if (purchaseRewards || database === SUPPLIER) checking(TRANSACTION_CHECK, database);
        throw new Error();
      }
    }
    if (source) {
      if (!checks.size || Object.keys(source.transactions).length !== checks.size)
        throw new Error();
      // Check the pinned source before creating a destination. Each readback
      // must then independently reproduce both of these exact tenant digests.
      if (checks.get(ECONOMIC)?.returnRefunds) {
        for (const index of TENANTS.keys()) {
          // Each buyer's purchase must match the opposite tenant's dispatch.
          // The last marketplace column remains the independent refund link.
          if (
            checks.has(INVENTORY) &&
            source.transactions[MARKETPLACE][index].at(-2) !==
              source.transactions[INVENTORY][TENANTS.length - 1 - index].at(-1)
          ) {
            checking(FULFILMENT_CHECK, INVENTORY);
            throw new Error();
          }
          if (
            source.transactions[MARKETPLACE][index].at(-1) !==
            source.transactions[ECONOMIC][index].at(-1)
          ) {
            checking(TRANSACTION_CHECK, ECONOMIC);
            throw new Error();
          }
        }
      }
      restoreManifest = source.restoreManifest;
    }
    const targets = await verify(
      profile,
      ['--check-restore-manifest'],
      restoreManifest,
      runPlanner,
    );
    const checked = await verify(
      profile,
      ['--check-dump-manifest', directory],
      dumpManifest,
      runPlanner,
    );
    if (!targets.length || !isDeepStrictEqual(targets, checked)) throw new Error();
    if (
      plan !== undefined &&
      (!binding ||
        !isDeepStrictEqual(targets, plan.requiredRestores) ||
        typeof startFresh !== 'function' ||
        ![...checks.keys()].every((db) => targets.some((target) => target.database === db)) ||
        !/^[a-f0-9]{64}$/.test(binding.pin) ||
        JSON.parse(restoreManifest).profileDigest !== binding.profileDigest ||
        JSON.parse(dumpManifest).profileDigest !== binding.profileDigest)
    )
      throw new Error();
    /** @type {Dump[]} */
    const dumps = JSON.parse(dumpManifest).dumps;
    if (dumps.reduce((sum, dump) => sum + dump.bytes, 0) > MAX_FIXTURE_BYTES) throw new Error();
    const dumpManifestSha256 = createHash('sha256').update(dumpManifest).digest('hex');
    // Both trusted inventories now agree with the pinned plan. These are inputs
    // for a local recheck, never evidence that an archive passed or was restored.
    if (binding && candidate)
      onInputs?.({
        candidate,
        pin: binding.pin,
        profileDigest: binding.profileDigest,
        revision: binding.revision,
        databases: targets.map(({ database }) => database),
        dumpManifestSha256,
      });
    const archives = [];
    for (const { database } of targets) {
      checking('preflight', database);
      const dump = dumps.find((entry) => entry.database === database);
      if (!dump) throw new Error();
      archives.push({ database, input: await pinDump(directory, dump) });
    }

    const destination = ['exec', '-i', project + '-restored'];
    /** @param {string} input @param {string} database @returns {Promise<unknown>} */
    const query = async (input, database) =>
      JSON.parse(
        await run(
          'docker',
          [
            ...destination,
            'psql',
            '-X',
            '-qAt',
            '-w',
            '-v',
            'ON_ERROR_STOP=1',
            '-U',
            'rasta',
            '-d',
            database,
          ],
          { database, input, privateOutput: true },
        ),
      );

    if (startFresh) {
      checking('destination setup');
      await startFresh();
      if (!isDeepStrictEqual(await query(DATABASES_SQL, 'postgres'), [])) throw new Error();
      for (const { database } of targets) {
        checking('destination setup', database);
        // createdb takes a positional name and fails if it already exists.
        // Never drop or reuse a previous destination, even an empty one.
        await run(
          'docker',
          [
            ...destination,
            'createdb',
            '--no-password',
            '-U',
            'rasta',
            '--template=template0',
            '--',
            database,
          ],
          { database, input: '', privateOutput: true },
        );
      }
    }
    checking('destination check');
    const checkInventory = async () =>
      matchRestoreTargets(
        targets.map(({ service }) => service),
        await query(DATABASES_SQL, 'postgres'),
      );
    await checkInventory();
    for (const { database } of targets) {
      checking('destination check', database);
      if (!isDeepStrictEqual(await query(EMPTY_SQL, database), [database, true])) throw new Error();
    }

    /** @param {string} database @returns {Promise<unknown>} */
    async function readMarkers(database) {
      checking('tenant marker check', database);
      const actual = await query(MARKERS_SQL, database);
      const expected = TENANTS.map((id) => [
        id,
        database + '/' + id + (binding ? '/' + binding.revision : ''),
      ]);
      if (!isDeepStrictEqual(actual, [database, expected])) throw new Error();
      const check = checks.get(database);
      if (source && check) {
        if (database === INVENTORY) checking(STOCK_CHECK, database);
        else checking(database === ASSET ? INSURANCE_CHECK : TRANSACTION_CHECK, database);
        const records = await query(check.sql, database);
        const trusted = source.transactions[database];
        if (!isDeepStrictEqual(records, [database, trusted])) {
          if (Array.isArray(records) && records[0] === database) {
            /** @param {number} columns @param {number} [start] */
            const matches = (columns, start) =>
              isDeepStrictEqual(
                stageEvidence(records[1], columns, start),
                stageEvidence(trusted, columns, start),
              );
            if (database === ECONOMIC && !matches(PAYMENT_COLUMNS))
              checking(RECONCILIATION_CHECK, database);
            else if (database === INVENTORY && matches(STOCK_COLUMNS))
              checking(SHIPMENT_CHECK, database);
            else if (
              database === MARKETPLACE &&
              check.purchaseFulfilment &&
              !matches(RECEIPT_COLUMNS, RECEIPT_COLUMN)
            )
              checking(RECEIPT_CHECK, database);
          }
          throw new Error();
        }
        return [actual, records];
      }
      return actual;
    }

    const markers = [];
    for (const { database, input } of archives) {
      checking('archive restore', database);
      await run(
        'docker',
        [
          ...destination,
          'pg_restore',
          '--format=custom',
          '--exit-on-error',
          '--single-transaction',
          '--no-owner',
          '--no-acl',
          '--no-tablespaces',
          '--no-password',
          '-U',
          'rasta',
          '-d',
          database,
        ],
        { database, input, privateOutput: true },
      );
      markers.push(await readMarkers(database));
    }
    // Drop the database name only once every marker and transaction check has passed.
    if (plan) checking(ROLLBACK_VERIFICATION);
    return {
      databases: targets.map(({ database }) => database),
      dumpManifestSha256,
      markerDigest: createHash('sha256')
        .update(JSON.stringify([binding, markers]))
        .digest('hex'),
      async recheck(scope) {
        try {
          const prior = current;
          checking('destination check');
          await checkInventory();
          if (scope === 'economic') {
            if (!source || !checks.has(ECONOMIC)) {
              checking(TRANSACTION_CHECK, ECONOMIC);
              throw new Error();
            }
            await readMarkers(ECONOMIC);
            // A pre-boot check cannot establish full recovery.
            checking(prior.phase, prior.database);
            return;
          } else if (scope === 'insurance') {
            if (!source || !checks.has(ASSET)) {
              checking(INSURANCE_CHECK, ASSET);
              throw new Error();
            }
            await readMarkers(ASSET);
          } else {
            for (const { database } of targets) await readMarkers(database);
          }
          checking(RECOVERY_VERIFICATION);
        } catch {
          throw restoreError(current);
        }
      },
    };
  } catch {
    // Child output, paths, marker values and manifest contents stay private.
    throw restoreError(current);
  }
}

if (import.meta.main) {
  if (process.env.RASTA_PROVINCE_REWARD_JOURNAL_DRILL === '1') {
    try {
      const rewardJournal = await restoreRewardJournalDrill();
      process.stdout.write(JSON.stringify({ rewardJournal }) + '\n');
    } catch {
      process.stderr.write(REWARD_FAILURE + '\n');
      process.exitCode = 1;
    }
  } else {
    process.stderr.write('An isolated backup drill runner is required.\n');
    process.exitCode = 1;
  }
}
