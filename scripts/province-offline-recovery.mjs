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
  TRANSACTION_CHECKS,
  pinDump,
  restoreProvinceFixtures,
} from './province-restore-drill.mjs';

const MAX_ROWS_BYTES = 64 * 1024;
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
/** @param {string | Buffer} value @returns {string} */
function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

// Each tenant has its own synthetic rows in TRANSACTION_CHECKS table order.
// No payment processor or workflow participates in this byte-for-byte check.
/** @param {string} database */
function transactions(database) {
  return TENANTS.map((organizationId, i) => {
    const amountMinor = (FIRST_RIAL + BigInt(i)).toString();
    switch (database) {
      case 'rasta_marketplace':
        return [
          { organizationId, id: 'order-' + i },
          { organizationId, id: 'line-' + i, orderId: 'order-' + i, amountMinor },
        ];
      case 'rasta_procurement':
        return [
          { organizationId, id: 'request-' + i },
          { organizationId, id: 'group-' + i, requestId: 'request-' + i },
          { organizationId, id: 'rfq-' + i, groupId: 'group-' + i },
          { organizationId, id: 'quote-' + i, rfqId: 'rfq-' + i, amountMinor },
        ];
      case 'rasta_economic':
        return [
          { organizationId, id: 'intent-' + i, amountMinor, currency: 'IRR' },
          { organizationId, id: 'task-' + i, paymentIntentId: 'intent-' + i },
          { organizationId, id: 'resolution-' + i, taskId: 'task-' + i },
          { organizationId, id: 'journal-' + i, debitMinor: amountMinor, creditMinor: amountMinor },
        ];
      default:
        throw new Error();
    }
  });
}

/** @param {{organizationId: string}[][]} records @returns {string[][]} */
function fingerprints(records) {
  return records.map((tables) => [
    tables[0].organizationId,
    ...tables.map((row) => digest(JSON.stringify(row))),
  ]);
}

/**
 * @param {string} root @param {string} profile @param {string} revision
 * @returns {Promise<import('./province-rollback-drill.mjs').RecoveryAdapter & {tenantCount: number}>}
 */
export async function offlineRecovery(root, profile, revision) {
  const selection = await prepareBundle({ RASTA_PROVINCE_PROFILE: profile });
  if ('error' in selection) throw new Error();
  const profileDigest = selection.digest;
  const targets = selection.plan.services.map((service) => 'rasta_' + service.replaceAll('-', '_'));
  const directory = join(root, 'archives');
  const destination = join(root, 'restored');
  mkdirSync(directory);
  /** @type {Record<string, string[][]>} */
  const expected = {};
  const dumps = targets.map((database) => {
    const rows = TENANTS.map((id) => [id, database + '/' + id + '/' + revision]);
    const records = TRANSACTION_CHECKS.has(database) ? transactions(database) : undefined;
    if (records) expected[database] = fingerprints(records);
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
      TRANSACTION_CHECKS.has(database) !== (records !== undefined)
    )
      throw new Error();
    if (input === MARKERS_SQL) return JSON.stringify([database, rows]);
    if (input === TRANSACTION_CHECKS.get(database)?.sql)
      return JSON.stringify([database, fingerprints(records)]);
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
  return {
    tenantCount: TENANTS.length,
    async restore(plan) {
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
