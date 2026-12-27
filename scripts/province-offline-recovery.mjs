// @ts-check
// Private, synthetic input for the rollback CLI. No paths or backup bytes from
// the operator. The transport interprets only the fixture adapter's operations.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DATABASES_SQL, readRegularFile } from './backup-restore-drill-lib.mjs';
import { prepareBundle } from './province-bundle-plan.mjs';
import {
  EMPTY_SQL,
  MARKERS_SQL,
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
const ASSET = 'rasta_asset';
const ECONOMIC = 'rasta_economic';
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

// Each tenant has its own synthetic rows in the selected check's table order.
// No payment processor or workflow participates in this byte-for-byte check.
/** @param {string} database @param {boolean} [purchaseRewards] */
function transactions(database, purchaseRewards = false) {
  return TENANTS.map((organizationId, i) => {
    const amountMinor = (FIRST_RIAL + BigInt(i)).toString();
    switch (database) {
      case 'rasta_marketplace':
        return [
          { organizationId, id: 'order-' + i },
          { organizationId, id: 'line-' + i, orderId: 'order-' + i, amountMinor },
        ];
      case 'rasta_procurement': {
        const quantity = i + 2;
        const rfqId = 'rfq-' + i;
        const quotationId = 'quote-' + i;
        const supplierOrganizationId = 'supplier-' + i;
        const purchaseOrderId = 'po-' + i;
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
            totalQuantity: quantity,
          },
          {
            organizationId,
            id: quotationId,
            rfqId,
            supplierOrganizationId,
            status: 'SUBMITTED',
            withdrawnAt: null,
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
        ];
      }
      case ECONOMIC: {
        const payments = [
          { organizationId, id: 'intent-' + i, amountMinor, currency: 'IRR' },
          { organizationId, id: 'task-' + i, paymentIntentId: 'intent-' + i },
          {
            organizationId,
            id: 'resolution-' + i,
            taskId: 'task-' + i,
            paymentIntentId: 'intent-' + i,
          },
          { organizationId, id: 'journal-' + i, debitMinor: amountMinor, creditMinor: amountMinor },
        ];
        if (!purchaseRewards) return payments;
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
        return [...payments, reservation, details];
      }
      case ASSET: {
        const assetId = 'asset-' + i;
        const policyId = 'policy-' + i;
        return [
          { organizationId, id: policyId, assetId, premiumMinor: amountMinor },
          { organizationId, id: 'claim-' + i, assetId, policyId, claimedAmountMinor: amountMinor },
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
 * @typedef {FixtureRow | Reservation | ReservationDetail[]} FixtureTable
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

/** @param {FixtureTable} row @returns {string} */
function rowDigest(row) {
  return digest(JSON.stringify(row));
}

/** @param {unknown} row @param {string} organizationId @returns {row is FixtureRow & {id: string}} */
function tenantPaymentRow(row, organizationId) {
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

// Like the SQL, invalidate the digest of a broken link even if the supplied
// rows would otherwise hash to the expected bytes.
/** @param {string} organizationId @param {readonly unknown[]} tables @returns {(string | null)[]} */
export function paymentFingerprints(organizationId, [intent, task, resolution]) {
  const validIntent = tenantPaymentRow(intent, organizationId);
  const validTask =
    validIntent && tenantPaymentRow(task, organizationId) && task.paymentIntentId === intent.id;
  const validResolution =
    validTask &&
    tenantPaymentRow(resolution, organizationId) &&
    resolution.taskId === task.id &&
    resolution.paymentIntentId === intent.id;
  return [
    validIntent ? rowDigest(intent) : null,
    validTask ? rowDigest(task) : null,
    validResolution ? rowDigest(resolution) : null,
  ];
}

/**
 * @param {string} database
 * @param {FixtureTable[][]} records
 * @param {boolean} [purchaseRewards]
 * @returns {(string | null)[][]}
 */
function fingerprints(database, records, purchaseRewards = false) {
  return records.map((tables, index) => {
    if (database === ECONOMIC) {
      const organizationId = TENANTS[index];
      if (!Array.isArray(tables)) return [organizationId];
      const payments = paymentFingerprints(organizationId, tables);
      // Absent payment rows can shift reward columns. Report the first broken link.
      if (payments.includes(null)) return [organizationId, ...payments];
      if (purchaseRewards) checkPurchaseReservation(tables, organizationId);
      return [organizationId, ...payments, ...tables.slice(payments.length).map(rowDigest)];
    }
    if (Array.isArray(tables[0])) throw new Error();
    if (database === ASSET) {
      const [policy, claim] = tables;
      if (
        Array.isArray(claim) ||
        !('id' in policy && 'policyId' in claim) ||
        !policy.id ||
        !policy.assetId ||
        claim.organizationId !== policy.organizationId ||
        claim.policyId !== policy.id ||
        claim.assetId !== policy.assetId
      )
        throw new Error();
    }
    return [tables[0].organizationId, ...tables.map(rowDigest)];
  });
}

/**
 * @param {string} root @param {string} profile @param {string} revision
 * @returns {Promise<import('./province-rollback-drill.mjs').RecoveryAdapter & {tenantCount: number}>}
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
    const records = check && transactions(database, check.purchaseRewards);
    if (records) expected[database] = fingerprints(database, records, check?.purchaseRewards);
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
      const evidence = Array.isArray(records)
        ? fingerprints(database, records, check.purchaseRewards)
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
      const restored = await restoreProvinceFixtures(bundle, drill, plan);
      await checkArchives();
      return {
        ...restored,
        async recheck() {
          await restored.recheck();
          await checkArchives();
        },
      };
    },
  };
}
