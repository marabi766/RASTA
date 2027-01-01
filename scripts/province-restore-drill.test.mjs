// @ts-check
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createProcessRunner, DATABASES_SQL } from './backup-restore-drill-lib.mjs';
import { fixtureGitEnv } from './fixture-git-env.mjs';
import { provinceBundlePlan } from './province-bundle-plan.mjs';
import {
  claimSubmissionReceipt,
  insuranceFingerprints,
  ledgerFingerprints,
  offlineRecovery,
  paymentFingerprints,
  quotationReceiptDigest,
  returnJourney,
  supplierJourney,
} from './province-offline-recovery.mjs';
import {
  provinceRestoreFailure,
  restoreProvinceDrill,
  restoreProvinceFixtures,
  TRANSACTION_CHECKS,
  transactionChecksFor,
} from './province-restore-drill.mjs';
import { rollbackProvinceDrill } from './province-rollback-drill.mjs';
import { profileDigest as digestProfile } from './province-start.mjs';

test('snapshot queries fingerprint each transaction table separately for both fixture tenants', () => {
  const tables = new Map([
    [
      'rasta_marketplace',
      ['"order"', 'order_line', 'return_request', 'return_line', 'return_status_history'],
    ],
    [
      'rasta_procurement',
      [
        'demand_request',
        'demand_aggregation',
        'rfq',
        'quotation',
        'purchase_order',
        'purchase_order_line',
        'quotation_receipt',
      ],
    ],
    [
      'rasta_economic',
      [
        'payment_intent',
        'payment_reconciliation_task',
        'payment_reconciliation_resolution',
        'ledger_entry',
      ],
    ],
    ['rasta_asset', ['insurance_policy', 'insurance_claim', 'insurance_claim_document', 'asset']],
    ['rasta_supplier', ['supplier', 'qualification']],
  ]);
  assert.deepEqual([...TRANSACTION_CHECKS.keys()], [...tables.keys()]);
  for (const [database, { sql, columns }] of TRANSACTION_CHECKS) {
    assert.match(sql, /VALUES \('ORG-DRILL-A'\), \('ORG-DRILL-B'\)/);
    const scoped = [...sql.matchAll(/FROM public\.(\S+) t WHERE t\.organization_id = tenant/g)];
    assert.deepEqual(
      scoped.map((match) => match[1]),
      tables.get(database),
    );
    const extraProjection = database === 'rasta_marketplace' || database === 'rasta_supplier';
    assert.equal(columns, scoped.length + Number(extraProjection));
    assert.equal(sql.match(/encode\(sha256\(convert_to\(jsonb_agg/g)?.length, columns);
    assert.deepEqual(
      [...sql.matchAll(/jsonb_agg\(to_jsonb\(t\) ORDER BY t\.(\w+) COLLATE "C"\)/g)].map(
        (match) => match[1],
      ),
      scoped
        .filter(([, table]) => table !== 'quotation_receipt')
        .map(([, table]) => (table === 'purchase_order_line' ? 'purchase_order_id' : 'id')),
    );
  }
  const procurement = TRANSACTION_CHECKS.get('rasta_procurement');
  assert.ok(procurement);
  assert.doesNotMatch(
    procurement.sql,
    /\b(?:insert|update|delete|merge|truncate|alter|drop|call|decrypt|pgp_sym_decrypt|wrapped_content_key|nonce|ciphertext)\b/i,
  );
  assert.match(
    procurement.sql,
    /jsonb_agg\(to_jsonb\(t\.original\) ORDER BY t\.rfq_id COLLATE "C", t\.seq\)/,
  );
  assert.match(
    procurement.sql,
    /q\.organization_id = t\.organization_id AND q\.id = t\.quotation_id AND q\.rfq_id = t\.rfq_id/,
  );
  assert.match(procurement.sql, /q\.supplier_organization_id = t\.supplier_organization_id/);
  assert.match(procurement.sql, /q\.status = 'SUBMITTED' AND q\.withdrawn_at IS NULL/);
  assert.match(procurement.sql, /r\.organization_id = q\.organization_id AND r\.id = q\.rfq_id/);
  assert.match(procurement.sql, /r\.status = 'AWARDED' AND t\.status = 'ISSUED'/);
  assert.match(
    procurement.sql,
    /l\.organization_id = t\.organization_id AND l\.purchase_order_id = t\.id/,
  );
  assert.match(
    procurement.sql,
    /l\.quantity = r\.total_quantity AND l\.quantity > 0 AND l\.unit_price_minor > 0/,
  );
  assert.match(procurement.sql, /t\.amount_minor = l\.quantity::numeric \* l\.unit_price_minor/);
  assert.match(procurement.sql, /count\(\*\) = count\(DISTINCT t\.purchase_order_id\)/);
  assert.match(
    procurement.sql,
    /p\.organization_id = t\.organization_id AND p\.id = t\.purchase_order_id/,
  );
  const insurance = TRANSACTION_CHECKS.get('rasta_asset');
  assert.ok(insurance);
  assert.match(
    insurance.sql,
    /CASE WHEN bool_and\(EXISTS \(\s*SELECT 1 FROM public\.asset a\s*WHERE a\.organization_id = t\.organization_id AND a\.id = t\.asset_id\s*AND a\.ownership_generation = t\.ownership_generation/,
  );
  assert.match(
    insurance.sql,
    /FROM public\.asset t WHERE t\.organization_id = tenant\)\s*\) ORDER BY tenant COLLATE "C"/,
  );
  assert.match(
    insurance.sql,
    /CASE WHEN bool_and\(EXISTS \(\s*SELECT 1 FROM public\.insurance_policy p/,
  );
  assert.match(
    insurance.sql,
    /p\.organization_id = t\.organization_id AND p\.id = t\.policy_id AND p\.asset_id = t\.asset_id/,
  );
  assert.match(
    insurance.sql,
    /CASE WHEN bool_and\(EXISTS \(\s*SELECT 1 FROM public\.insurance_claim c/,
  );
  assert.match(
    insurance.sql,
    /c\.organization_id = t\.organization_id AND c\.id = t\.claim_id AND c\.asset_id = t\.asset_id/,
  );
  // Both active and removed references must participate in the whole-row digest.
  assert.match(
    insurance.sql,
    /FROM public\.insurance_claim_document t WHERE t\.organization_id = tenant\)/,
  );
});

const planner = fileURLToPath(new URL('./province-bundle-plan.mjs', import.meta.url));
const project = 'restore-drill-0123456789abcdef';
const modules = ['parts', 'procurement', 'rfq'];
const profile = JSON.stringify({ provinceId: 'آزمایش', modules });
// Marker-only rehearsal is still supported for profiles without supplier,
// fulfilment, purchase rewards or insurance transaction requirements.
const markerProfile = JSON.stringify({ provinceId: 'آزمایش', modules: ['rewards'] });
const stocked = JSON.stringify({ provinceId: 'آزمایش', modules: [...modules, 'inventory'] });
const rewarded = JSON.stringify({ provinceId: 'آزمایش', modules: [...modules, 'rewards'] });
const insured = JSON.stringify({ provinceId: 'آزمایش', modules: [...modules, 'insurance'] });
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: fileURLToPath(new URL('../', import.meta.url)),
  env: fixtureGitEnv(),
  encoding: 'utf8',
}).trim();
// Both offline transports archive rows, never the expected fingerprints. Keep
// the same table order as TRANSACTION_CHECKS. JSON here is local to the fixture.
const tenants = ['ORG-DRILL-A', 'ORG-DRILL-B'];
const firstQuoteRial = BigInt(Number.MAX_SAFE_INTEGER) + 2n;
const paymentMinor = BigInt(Number.MAX_SAFE_INTEGER) + 10n;
const journeys = tenants.map((org, i) => returnJourney(org, i, paymentMinor.toString()));
const supplierJourneys = tenants.map(supplierJourney);
/** @typedef {{organizationId: string, id?: string, purchaseOrderId?: string} & Record<string, unknown>} TestRow */
// The SQL tests add pending submissions separately to isolate the decision fingerprint.
/** @param {TestRow[]} journey @returns {TestRow[]} */
function decidedSupplierRows([supplier, decided, , ...episodes]) {
  return [supplier, decided, ...episodes];
}
/** @type {Record<string, TestRow[][]>} */
const records = {
  rasta_supplier: supplierJourneys.map(decidedSupplierRows),
  rasta_marketplace: journeys.map(({ marketplace }) => marketplace),
  rasta_procurement: tenants.map((organizationId, i) => [
    { organizationId, id: 'request-' + i, aggregationId: 'group-' + i, productId: 'product-' + i },
    { organizationId, id: 'group-' + i, productId: 'product-' + i, quantity: i + 2 },
    {
      organizationId,
      id: 'rfq-' + i,
      aggregationId: 'group-' + i,
      productId: 'product-' + i,
      status: 'AWARDED',
      totalQuantity: i + 2,
    },
    {
      organizationId,
      id: 'quote-' + i,
      rfqId: 'rfq-' + i,
      supplierOrganizationId: 'supplier-' + i,
      status: 'SUBMITTED',
      withdrawnAt: null,
      amountRial: (firstQuoteRial + BigInt(i)).toString(),
    },
    {
      organizationId,
      id: 'po-' + i,
      rfqId: 'rfq-' + i,
      quotationId: 'quote-' + i,
      supplierOrganizationId: 'supplier-' + i,
      status: 'ISSUED',
      amountMinor: (BigInt(i + 2) * (firstQuoteRial + BigInt(i))).toString(),
    },
    {
      organizationId,
      purchaseOrderId: 'po-' + i,
      quantity: i + 2,
      unitPriceMinor: (firstQuoteRial + BigInt(i)).toString(),
    },
    { organizationId, rfqId: 'rfq-' + i, quotationId: 'quote-' + i, seq: 1, revision: 1 },
  ]),
  rasta_economic: tenants.map((organizationId, i) => [
    {
      organizationId,
      id: 'intent-' + i,
      walletId: 'wallet-' + i,
      simulated: true,
      amountMinor: paymentMinor.toString(),
      currency: 'IRR',
    },
    { organizationId, id: 'task-' + i, paymentIntentId: 'intent-' + i },
    {
      organizationId,
      id: 'resolution-' + i,
      paymentIntentId: 'intent-' + i,
      taskId: 'task-' + i,
      evidenceReference: 'private synthetic reference ' + i,
    },
    {
      organizationId,
      id: 'entry-' + i,
      journalId: 'synthetic-journal',
      accountId: 'account-' + i,
      direction: i === 0 ? 'DEBIT' : 'CREDIT',
      amountMinor: paymentMinor.toString(),
      currency: 'IRR',
    },
    journeys[i].refund,
  ]),
};

// An empty table for one tenant produces SQL NULL, never a hash of an empty row.
/** @overload @param {TestRow[][]} rows @returns {string[][]} */
/** @param {(TestRow | null)[][]} rows @returns {(string | null)[][]} */
function fingerprints(rows) {
  /** @param {unknown} row */
  const hash = (row) =>
    row === null ? null : createHash('sha256').update(JSON.stringify(row)).digest('hex');
  return rows.map((tables) => {
    const org = tables.find((row) => row !== null)?.organizationId ?? null;
    const evidence = [org, ...tables.map(hash)];
    const [order, qualification, request] = tables;
    const refund = tables.at(-1);
    if (order?.economicTransactionId && request) {
      evidence.push(
        hash([
          org,
          request.id,
          request.orderId,
          request.supplierOrganizationId,
          order.economicTransactionId,
          order.economicSettlementId,
          order.currency,
          order.totalAmountMinor,
        ]),
      );
    } else if (order?.registeredAt && qualification?.supplierId) {
      const decision = [
        org,
        qualification.supplierId,
        qualification.id,
        qualification.capability,
        qualification.state,
        qualification.decidedBy,
        qualification.decidedAt,
        qualification.decidedCorrelationId,
        qualification.decisionNote,
        qualification.rejectionReason,
      ];
      const { capabilities, ...registration } = order;
      const supplierPin = createHash('sha256')
        .update(JSON.stringify([registration]))
        .update(JSON.stringify(tables.slice(2)))
        .update(JSON.stringify(capabilities))
        .digest('hex');
      const { evidence: attachments, ...submission } = qualification;
      const submissionPin = createHash('sha256')
        .update(JSON.stringify([submission]))
        .update(JSON.stringify(attachments))
        .digest('hex');
      return [org, supplierPin, submissionPin, hash([decision])];
    } else if (refund?.sourceType === 'RETURN_REQUEST') {
      const { transaction, settlement } = /** @type {typeof journeys[number]['refund']} */ (refund);
      evidence.push(
        hash([
          org,
          refund.sourceReference,
          transaction.sourceReference,
          settlement.payeeOrganizationId,
          refund.transactionId,
          refund.settlementId,
          settlement.currency,
          settlement.grossAmountMinor,
        ]),
      );
    }
    return evidence;
  });
}
/** @param {typeof records} tables @param {ReturnType<typeof insuranceAttempts>} [attempts] @param {ReturnType<typeof claimReceipts>} [receipts] @returns {Record<string, string[][]>} */
function transactionEvidence(tables, attempts, receipts = []) {
  const evidence = Object.fromEntries(
    Object.entries(tables).map(([db, rows]) => [db, fingerprints(rows)]),
  );
  // Pin independently of the readback SQL, before any archive can be changed.
  if (attempts) {
    for (const [index, row] of evidence.rasta_asset.entries()) {
      const [policy, claim, , ...assets] = tables.rasta_asset[index];
      const scoped = attempts
        .filter((attempt) => attempt.organization_id === row[0])
        .sort((a, b) => a.endpoint.localeCompare(b.endpoint) || a.key.localeCompare(b.key));
      row[1] = createHash('sha256')
        .update(JSON.stringify([policy]))
        .update(JSON.stringify(scoped))
        .digest('hex');
      const retained = receipts
        .filter((receipt) => receipt.organization_id === row[0])
        .sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
      row[2] = createHash('sha256')
        .update(JSON.stringify([claim]))
        .update(JSON.stringify(retained))
        .digest('hex');
      // All assets share one tenant pin, independent of policy coverage or insertion order.
      assets.sort((a, b) => Buffer.compare(Buffer.from(a.id ?? ''), Buffer.from(b.id ?? '')));
      const assetPin = createHash('sha256').update(JSON.stringify(assets)).digest('hex');
      evidence.rasta_asset[index] = [...row.slice(0, 4), assetPin];
    }
  }
  return evidence;
}
const transactions = transactionEvidence(records);
const databases = [
  'asset',
  'audit',
  'document',
  'economic',
  'identity',
  'marketplace',
  'notification',
  'organization',
  'procurement',
  'supplier',
].map((name) => 'rasta_' + name);
const requiredRestores = databases.map((database) => ({
  service: database.slice('rasta_'.length),
  database,
}));
const stockedTargets = [
  ...requiredRestores,
  { service: 'inventory', database: 'rasta_inventory' },
].sort((a, b) => a.service.localeCompare(b.service));
const [first, second] = databases;
const last = databases[databases.length - 1];
const markerDatabases = databases.filter(
  (db) => !['rasta_marketplace', 'rasta_procurement', 'rasta_supplier'].includes(db),
);
const lastMarker = markerDatabases[markerDatabases.length - 1];
// Both offline transports return all rows, so require the same unfiltered SQL.
const markerReadback =
  /json_agg\(json_build_array\(organization_id, marker\) ORDER BY organization_id COLLATE "C"\)\)\s+FROM public\.province_restore_marker;$/;

/** @param {string} source @param {string[]} args @returns {string} */
function manifest(source, ...args) {
  return execFileSync(process.execPath, [planner, ...args], {
    env: { RASTA_PROVINCE_PROFILE: source },
    input: JSON.stringify([...(source === markerProfile ? markerDatabases : databases)].reverse()),
    encoding: 'utf8',
    timeout: 15_000,
  });
}

/** @param {import('node:test').TestContext} t @param {'clean' | 'swap' | 'extra' | 'missing'} [markers] */
function fixture(
  t,
  markers = 'clean',
  source = markerProfile,
  versioned = false,
  tables = records,
  receipts = tables.rasta_asset && claimReceipts(),
  attempts = tables.rasta_asset && insuranceAttempts(),
) {
  const root = mkdtempSync(join(process.cwd(), '.province-drill-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'archives');
  mkdirSync(directory);
  const trusted = versioned && transactionEvidence(tables, attempts, receipts);
  const targets = source === markerProfile ? markerDatabases : databases;
  for (const db of targets) {
    const rows = [
      ['ORG-DRILL-A', db + '/ORG-DRILL-A'],
      ['ORG-DRILL-B', db + '/ORG-DRILL-B'],
    ];
    if (db === first) {
      if (markers === 'swap') [rows[0][1], rows[1][1]] = [rows[1][1], rows[0][1]];
      if (markers === 'extra') rows.push(['ORG-DRILL-C', db + '/ORG-DRILL-C']);
      if (markers === 'missing') rows.pop();
    }
    if (versioned) for (const row of rows) row[1] += '/' + revision;
    const data = versioned
      ? { rows, records: tables[db], ...(db === 'rasta_asset' ? { attempts, receipts } : {}) }
      : rows;
    writeFileSync(join(directory, db + '.dump'), gzipSync(JSON.stringify(data)));
  }
  const bundle = {
    profile: source,
    directory,
    restoreManifest: manifest(source, '--create-restore-manifest'),
    dumpManifest: manifest(source, '--create-dump-manifest', directory),
  };
  if (versioned)
    bundle.restoreManifest = JSON.stringify({
      format: 'province-postgres-v1',
      revision,
      dumpManifestSha256: createHash('sha256').update(bundle.dumpManifest).digest('hex'),
      restoreManifest: bundle.restoreManifest,
      transactions: trusted,
    });

  // Only an offline gzip fixture transport runs. The real drill runner pipes
  // binary stdin to a local Node child, then readback inspects its output file.
  const runner = createProcessRunner({ report: {}, persist: () => {}, cwd: root, env: {} });
  const state = {
    inventory: [...targets].reverse(),
    calls: 0,
    /** @type {string[]} */
    restores: [],
    /** @type {string[]} */
    readbacks: [],
    replaceAfterCheck: false,
    failRestore: false,
  };
  /** @type {Parameters<typeof restoreProvinceDrill>[1]['run']} */
  const run = async (command, args, { database, input, privateOutput }) => {
    state.calls++;
    assert.equal(command, 'docker');
    assert.deepEqual(args.slice(0, 3), ['exec', '-i', project + '-restored']);
    assert.equal(privateOutput, true);
    if (args[3] === 'createdb') {
      assert.deepEqual(args.slice(-3), ['--template=template0', '--', database]);
      assert.ok(targets.includes(database) && !state.inventory.includes(database));
      state.inventory.push(database);
      return '';
    }
    assert.deepEqual(args.slice(-4), ['-U', 'rasta', '-d', database]);
    if (args[3] === 'pg_restore') {
      state.restores.push(database);
      assert.ok(targets.includes(database));
      assert.ok(Buffer.isBuffer(input));
      assert.ok(args.includes('--single-transaction') && args.includes('--exit-on-error'));
      assert.ok(!args.includes('--create') && !args.includes('--clean'));
      if (state.failRestore) throw new Error('private child diagnostic');
      return runner.run(
        process.execPath,
        [
          '-e',
          `
        const fs = require('node:fs');
        const rows = require('node:zlib').gunzipSync(fs.readFileSync(0));
        fs.writeFileSync(process.argv[1], rows, { flag: 'wx' });
      `,
          database,
        ],
        { input, database, privateOutput },
      );
    }
    assert.equal(args[3], 'psql');
    assert.ok(typeof input === 'string');
    if (input === DATABASES_SQL) {
      assert.equal(database, 'postgres');
      if (state.replaceAfterCheck)
        writeFileSync(join(directory, targets.at(-1) + '.dump'), 'changed');
      return JSON.stringify(state.inventory);
    }
    assert.ok(targets.includes(database));
    const file = join(root, database);
    if (input.includes('pg_catalog.pg_class')) return JSON.stringify([database, !existsSync(file)]);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (input.includes('jsonb_agg')) {
      const check =
        database === 'rasta_economic'
          ? await economicCheck(source)
          : TRANSACTION_CHECKS.get(database);
      assert.equal(input, check?.sql);
      if (database === 'rasta_asset')
        return JSON.stringify([
          database,
          insuranceReadback(input, data.records, data.attempts, data.receipts),
        ]);
      if (database === 'rasta_procurement')
        return JSON.stringify([database, procurementReadback(input, data.records)]);
      if (database === 'rasta_supplier')
        return JSON.stringify([database, supplierReadback(input, data.records)]);
      return JSON.stringify([database, fingerprints(data.records)]);
    }
    assert.match(input, markerReadback);
    state.readbacks.push(database);
    return JSON.stringify([database, versioned ? data.rows : data]);
  };
  return { bundle, drill: { project, run }, state, root };
}

/** @param {ReturnType<typeof fixture>} source */
function disposable({ bundle, drill, state }) {
  return {
    /** @param {import('./province-restore-drill.mjs').RecoveryPlan} plan */
    restore: (plan) =>
      restoreProvinceFixtures(
        bundle,
        {
          ...drill,
          async startFresh() {
            assert.equal(state.calls, 0);
            state.inventory = [];
          },
        },
        plan,
      ),
  };
}

/** @param {import('node:test').TestContext} t @param {'misrouted' | 'exposed'} fault @param {boolean} [guided] @returns {Promise<void>} */
async function verifyPinnedRecovery(t, fault, guided = false) {
  const source = fixture(t, 'clean', profile, true);
  const { state, bundle, root } = source;
  const profileDigest = JSON.parse(
    JSON.parse(bundle.restoreManifest).restoreManifest,
  ).profileDigest;
  /** @type {string[]} */
  const slots = [];
  /** @type {string[]} */
  const prompts = [];
  let pin = '';
  let candidatePin = '';
  const report = await rollbackProvinceDrill(
    (dir) => {
      const active = JSON.parse(readFileSync(join(dir, 'active.json'), 'utf8'));
      slots.push(active.slot);
      if (!pin) pin = active.pin;
      if (active.slot === 'candidate') candidatePin = active.pin;
      if (active.slot === 'previous') assert.equal(active.pin, pin);
      const rows = databases.map((db) => {
        const data = JSON.parse(readFileSync(join(root, db), 'utf8'));
        const markers = [db, data.rows];
        assert.deepEqual(data.records, records[db]);
        if (data.records) {
          return [markers, [db, fingerprints(data.records)]];
        }
        return markers;
      });
      const digest = createHash('sha256')
        .update(JSON.stringify([{ pin, profileDigest, revision }, rows]))
        .digest();
      assert.deepEqual(readFileSync(join(dir, 'tenants.json')), digest);
    },
    fault,
    {
      ...disposable(source),
      unhealthyRestoredRoute: guided,
      async confirmHealthRecheck(route) {
        prompts.push(route);
        assert.deepEqual(slots, ['previous', 'candidate', 'previous']);
        assert.deepEqual(state.restores, databases);
        return true;
      },
    },
  );
  const quotation = '/v1/rfqs/R1/quotations/mine';
  assert.deepEqual(prompts, guided ? [quotation] : []);
  assert.deepEqual(report.healthRecheck, guided ? { route: quotation, status: 200 } : undefined);
  assert.deepEqual(slots, ['previous', 'candidate', 'previous']);
  assert.deepEqual(state.restores, databases);
  // Verify ledger links at each selection and again after the launcher check.
  assert.deepEqual(state.readbacks, [
    ...databases,
    ...Array(4).fill('rasta_economic'),
    ...Array(guided ? 3 : 1)
      .fill(databases)
      .flat(),
  ]);
  assert.notEqual(candidatePin, pin);
  assert.deepEqual(report.recovery, {
    pin,
    profileDigest,
    revision,
    databases,
    dumpManifestSha256: createHash('sha256').update(bundle.dumpManifest).digest('hex'),
    rejected: {
      pin: candidatePin,
      profileDigest: digestProfile({ provinceId: 'آزمایش', modules: [...modules, 'rewards'] }),
      revision,
    },
  });
  assert.deepEqual(report.disabled, ['/v1/rewards/me', '/v1/warehouses', '/v1/insurance-policies']);
  assert.equal(report.restored, 'previous');
  assert.equal(report.candidateStatus, 200);
  assert.equal(report.failedRoute, fault === 'exposed' ? '/v1/warehouses' : '/v1/rewards/me');
  assert.deepEqual(report.enabled, [
    '/v1/orders',
    '/v1/demand-requests',
    '/v1/aggregations',
    '/v1/rfqs',
    '/v1/rfqs/R1/quotations/mine',
  ]);
  const output = JSON.stringify(report);
  assert.doesNotMatch(output, /ORG-DRILL-|آزمایش|quote-|amountRial|900719925474099/);
  assertNoPurchaseOrderDetails(output);
  assertNoPaymentDetails(output);
  assertNoReturnDetails(output);
}

for (const fault of /** @type {const} */ (['misrouted', 'exposed'])) {
  test(`${fault} upgrade recovers the pinned build with all restored markers and routes`, (t) =>
    verifyPinnedRecovery(t, fault));
}

test('a stopped quotation route recovers from the same disposable restore after confirmation', (t) =>
  verifyPinnedRecovery(t, 'misrouted', true));

/** @param {string} output */
function assertNoPurchaseOrderDetails(output) {
  assert.doesNotMatch(output, /po-[01]|supplier-[01]|purchaseOrderId|unitPriceMinor|amountMinor/);
  assert.doesNotMatch(output, /contentCommitment|ciphertextSha256|previousReceipt|eligibleAsOf/);
  for (const [i, [, ...hashes]] of transactions.rasta_procurement.entries()) {
    const price = firstQuoteRial + BigInt(i);
    assert.ok(!output.includes(price.toString()));
    assert.ok(!output.includes((price * BigInt(i + 2)).toString()));
    for (const hash of hashes) assert.ok(!output.includes(hash));
  }
}

/** @param {string} output */
function assertNoPaymentDetails(output) {
  assert.doesNotMatch(
    output,
    /intent-[01]|wallet-[01]|task-[01]|resolution-[01]|entry-[01]|account-[01]|journal-[01]|walletId|accountId|journalId|ORG-DRILL-|detached|USD|synthetic-journal|private synthetic|amountMinor|evidenceReference/,
  );
  assert.ok(!output.includes(paymentMinor.toString()));
  for (const [, ...hashes] of transactions.rasta_economic)
    for (const hash of hashes) assert.ok(!output.includes(hash));
}

/** @param {string} output */
function assertNoReturnDetails(output) {
  assert.doesNotMatch(
    output,
    /ORG-DRILL-|private synthetic|return-(?:line-)?[01]|shipment-[01]|reversal-[01]|settlement-[01]|transaction-[01]|order-[01]|product-[01]|sourceReference|grossAmountMinor|returnRequestId|900719925474099/,
  );
  for (const database of ['rasta_marketplace', 'rasta_economic'])
    for (const [, ...hashes] of transactions[database])
      for (const hash of hashes) assert.ok(!output.includes(hash));
}

test('snapshot rejects cross-revision, cross-archive and incomplete source evidence before startup', async (t) => {
  const { bundle, drill, state } = fixture(t, 'clean', profile, true);
  const raw = bundle.restoreManifest;
  const trusted = JSON.parse(raw);
  const binding = {
    revision,
    pin: 'a'.repeat(64),
    profileDigest: JSON.parse(trusted.restoreManifest).profileDigest,
  };
  let started = false;
  for (const restoreManifest of [
    raw.replace(revision, '0'.repeat(40)),
    raw.replace(trusted.dumpManifestSha256, '0'.repeat(64)),
    raw.replace('{', '{"revision":"duplicate",'),
    raw.replace(JSON.stringify(transactions.rasta_procurement[0][1]), 'null'),
    raw.replace(JSON.stringify(transactions.rasta_procurement[1][2]), 'null'),
    raw.replace(JSON.stringify(transactions.rasta_procurement[0][3]), 'null'),
    raw.replace(JSON.stringify(transactions.rasta_procurement[0][5]), 'null'),
    raw.replace(JSON.stringify(transactions.rasta_procurement[1][6]), 'null'),
    raw.replace(JSON.stringify(transactions.rasta_procurement[0][7]), 'null'),
    raw.replace(
      JSON.stringify(transactions.rasta_procurement),
      JSON.stringify(transactions.rasta_procurement.map((row) => row.slice(0, 5))),
    ),
    raw.replace(
      JSON.stringify(transactions.rasta_procurement),
      JSON.stringify(transactions.rasta_procurement.map((row) => row.slice(0, 7))),
    ),
  ]) {
    await assert.rejects(
      restoreProvinceFixtures(
        { ...bundle, restoreManifest },
        {
          ...drill,
          async startFresh() {
            started = true;
          },
        },
        { binding, requiredRestores },
      ),
      { message: 'Province restore drill failed during preflight.' },
    );
  }
  assert.equal(started, false);
  assert.equal(state.calls, 0);
});

/** @param {string} source @returns {import('./province-restore-drill.mjs').RecoveryPlan} */
function recoveryPlan(source) {
  return {
    binding: { revision, pin: 'a'.repeat(64), profileDigest: digestProfile(JSON.parse(source)) },
    requiredRestores,
  };
}

const supplierFailure = {
  message: 'Province restore drill failed during transaction check.',
  provinceFailure: provinceRestoreFailure({
    phase: 'transaction check',
    database: 'rasta_supplier',
  }),
};

test('supplier evidence follows direct orders, grouped demands and confidential RFQ profiles', async (t) => {
  for (const enabled of [
    ['parts'],
    ['procurement'],
    ['procurement', 'rfq'],
    modules,
    ['rewards'],
    ['insurance'],
  ]) {
    const source = JSON.stringify({ provinceId: 'آزمایش', modules: enabled });
    const plan = await provinceBundlePlan({ RASTA_PROVINCE_PROFILE: source });
    assert.ok(!('error' in plan));
    assert.equal(
      plan.services.includes('supplier'),
      enabled.includes('parts') || enabled.includes('procurement'),
    );
    assert.deepEqual(
      transactionChecksFor(plan).get('rasta_supplier'),
      plan.services.includes('supplier') ? TRANSACTION_CHECKS.get('rasta_supplier') : undefined,
    );
    if (plan.services.includes('supplier')) {
      const targets = requiredRestores.filter(({ service }) => plan.services.includes(service));
      const { restored, supplierFile } = await offlineRestore(t, source, targets);
      const snapshot = JSON.parse(readFileSync(supplierFile, 'utf8'));
      assert.deepEqual(snapshot.records, supplierJourneys);
      assert.deepEqual(snapshot.records.map(decidedSupplierRows), records.rasta_supplier);
      // Removing only the unreviewed claim must invalidate every supplier profile.
      snapshot.records[1][0].capabilities.pop();
      writeFileSync(supplierFile, JSON.stringify(snapshot));
      await assert.rejects(restored.recheck(), supplierFailure);
    }
  }
});

test('supplier profiles refuse marker-only or incomplete tenant decision pins before startup', async (t) => {
  const { bundle, drill, state } = fixture(t, 'clean', profile, true);
  const trusted = JSON.parse(bundle.restoreManifest);
  let started = false;
  const runner = {
    ...drill,
    async startFresh() {
      started = true;
    },
  };
  const pins = transactions.rasta_supplier;
  assert.ok(pins.every((pin) => pin.length === 4));
  for (const evidence of [
    undefined,
    [pins[0]],
    pins.toReversed(),
    pins.map((row) => row.slice(0, 3)),
    [pins[0].with(1, ''), pins[1]],
    [pins[0].with(2, ''), pins[1]],
    pins.map((row) => [...row, row[1]]),
    [pins[0], pins[1].with(3, '')],
  ]) {
    const restoreManifest = JSON.stringify({
      ...trusted,
      transactions: { ...trusted.transactions, rasta_supplier: evidence },
    });
    await assert.rejects(
      restoreProvinceFixtures({ ...bundle, restoreManifest }, runner, recoveryPlan(profile)),
      supplierFailure,
    );
  }
  await assert.rejects(
    restoreProvinceDrill({ ...bundle, restoreManifest: trusted.restoreManifest }, runner),
    supplierFailure,
  );
  assert.equal(started, false);
  assert.equal(state.calls, 0);
});

// Run all three supplier aggregates over the restored fixture. Only SQL
// dialect and JSON formatting differ from the read-only PostgreSQL query.
/** @param {string} sql @param {TestRow[][]} rows @param {TestRow[]} [additionalSubmissions] @returns {(string | null)[][]} */
function supplierReadback(sql, rows, additionalSubmissions = []) {
  const db = new DatabaseSync(':memory:');
  try {
    const columns = sql
      .slice(sql.indexOf('(SELECT CASE'), sql.indexOf('\n) ORDER BY tenant'))
      .replaceAll('public.', '')
      .replaceAll('bool_and(', 'min(')
      .replaceAll('btrim(', 'trim(')
      .replaceAll('encode(sha256(convert_to(', 'sha256(')
      .replaceAll('::text ||', ' ||')
      .replaceAll("::text, 'UTF8')), 'hex')", ')')
      .replaceAll("to_jsonb(e) - 'next_start'", 'json(e.original)')
      .replaceAll('to_jsonb(e)', 'json(e.original)')
      .replaceAll('to_jsonb(c)', 'json(c.original)')
      .replaceAll('jsonb_agg(', 'json_group_array(')
      .replaceAll('jsonb_build_array(', 'json_array(')
      .replaceAll('to_jsonb(t)', 'json(t.original)')
      .replaceAll('COLLATE "C"', 'COLLATE BINARY');
    // PostgreSQL jsonb_agg returns NULL for an empty input.
    db.function('sha256', (value) =>
      typeof value === 'string' && value !== '[]'
        ? createHash('sha256').update(value).digest('hex')
        : null,
    );
    const query = db.prepare(`
      WITH tenants(tenant) AS (VALUES ($a), ($b)),
           supplier AS (
             SELECT json_remove(value, '$.capabilities') AS original, value ->> 'id' AS id,
                    value ->> 'organizationId' AS organization_id, value ->> 'registeredBy' AS registered_by,
                    value ->> 'registeredAt' AS registered_at, value ->> 'status' AS status
             FROM json_each($suppliers)
           ),
           supplier_capability AS (
             SELECT c.value AS original, c.value ->> 'id' AS id, c.value ->> 'organizationId' AS organization_id,
                    c.value ->> 'supplierId' AS supplier_id, c.value ->> 'capability' AS capability,
                    c.value ->> 'declaredBy' AS declared_by, c.value ->> 'declaredAt' AS declared_at
             FROM json_each($suppliers) s, json_each(s.value, '$.capabilities') c
           ),
           suspension AS (
             SELECT value AS original, value ->> 'id' AS id, value ->> 'organizationId' AS organization_id,
                    value ->> 'supplierId' AS supplier_id, value ->> 'reason' AS reason,
                    value ->> 'suspendedBy' AS suspended_by, value ->> 'suspendedAt' AS suspended_at,
                    value ->> 'suspendedCorrelationId' AS suspended_correlation_id,
                    value ->> 'reinstatedBy' AS reinstated_by, value ->> 'reinstatedAt' AS reinstated_at,
                    value ->> 'reinstatedCorrelationId' AS reinstated_correlation_id,
                    value ->> 'reinstatementNote' AS reinstatement_note
             FROM json_each($episodes)
           ),
           qualification AS (
             SELECT json_remove(value, '$.evidence') AS original, value ->> 'id' AS id, value ->> 'organizationId' AS organization_id,
                    value ->> 'supplierId' AS supplier_id, value ->> 'capability' AS capability,
                    value ->> 'state' AS state, value ->> 'submittedBy' AS submitted_by,
                    value ->> 'submittedAt' AS submitted_at, value ->> 'submittedCorrelationId' AS submitted_correlation_id,
                    value ->> 'decidedBy' AS decided_by, value ->> 'decidedAt' AS decided_at,
                    value ->> 'decidedCorrelationId' AS decided_correlation_id,
                    value ->> 'decisionNote' AS decision_note, value ->> 'rejectionReason' AS rejection_reason
             FROM json_each($qualifications)
           ),
           qualification_evidence AS (
             SELECT e.value AS original, e.value ->> 'id' AS id, e.value ->> 'organizationId' AS organization_id,
                    e.value ->> 'qualificationId' AS qualification_id, e.value ->> 'documentId' AS document_id,
                    e.value ->> 'label' AS label, e.value ->> 'attachedBy' AS attached_by,
                    e.value ->> 'attachedAt' AS attached_at
             FROM json_each($qualifications) q, json_each(q.value, '$.evidence') e
           )
      SELECT json_array(tenant, ${columns}) AS evidence FROM tenants ORDER BY tenant`);
    return query
      .all({
        a: tenants[0],
        b: tenants[1],
        suppliers: JSON.stringify(rows.map(([supplier]) => supplier)),
        qualifications: JSON.stringify([
          ...rows.map(([, submission]) => submission),
          ...additionalSubmissions,
        ]),
        episodes: JSON.stringify(rows.flatMap(([, , ...episodes]) => episodes)),
      })
      .map(({ evidence }) => JSON.parse(String(evidence)));
  } finally {
    db.close();
  }
}

test('supplier SQL pins all declarations in stable order independently of qualification decisions', () => {
  const check = TRANSACTION_CHECKS.get('rasta_supplier');
  assert.ok(check);
  const [a, b] = records.rasta_supplier;
  const [first, second] = transactions.rasta_supplier;
  const [goods, extra] = /** @type {TestRow[]} */ (a[0].capabilities);
  const [, foreign] = /** @type {TestRow[]} */ (b[0].capabilities);
  /** @param {TestRow[]} capabilities */
  const read = (capabilities) =>
    supplierReadback(check.sql, [a.with(0, { ...a[0], capabilities }), b]);
  assert.deepEqual(read([goods, extra]), [first, second]);
  assert.deepEqual(read([extra, goods]), [first, second]);
  for (const capabilities of [
    [],
    [goods, { ...extra, id: ' ' }],
    [goods, { ...extra, id: undefined }],
    [goods, { ...extra, id: goods.id }],
    [goods, { ...extra, capability: goods.capability }],
    [goods, { ...extra, capability: null }],
    [goods, { ...extra, capability: 'UNKNOWN' }],
    [goods, { ...extra, supplierId: null }],
    [goods, { ...extra, supplierId: b[0].id }],
    [goods, { ...extra, declaredBy: null }],
    [goods, { ...extra, declaredBy: foreign.declaredBy }],
    [goods, { ...extra, declaredAt: null }],
    [goods, { ...extra, declaredAt: a[1].submittedAt }],
  ]) {
    assert.deepEqual(read(capabilities), [[first[0], null, ...first.slice(2)], second]);
  }
  const [lost, orphan] = read([goods, { ...extra, organizationId: tenants[1] }]);
  assert.notEqual(lost[1], first[1]);
  assert.deepEqual(orphan, [second[0], null, ...second.slice(2)]);

  // These sets still satisfy the registration constraints. Only the source
  // digest can distinguish a lost or substituted claim from the original.
  for (const capabilities of [
    [goods],
    [extra],
    [goods, { ...extra, capability: foreign.capability }],
    [goods, { ...extra, id: 'replacement' }],
    [goods, extra, { ...extra, id: 'additional', capability: foreign.capability }],
  ]) {
    const [changed, intact] = read(capabilities);
    assert.match(changed[1] ?? '', /^[0-9a-f]{64}$/);
    assert.notEqual(changed[1], first[1]);
    assert.deepEqual(changed.with(1, first[1]), first);
    assert.deepEqual(intact, second);
  }
});

test('supplier recovery rejects deleted or substituted claims with intact decisions at restore and recheck', async (t) => {
  /** @param {unknown} error @returns {boolean} */
  function privateFailure(error) {
    assert.ok(error instanceof Error && 'provinceFailure' in error);
    assert.ok(!privateSupplierEvidence.test(String(error.stack) + JSON.stringify(error)));
    assert.equal(error.message, supplierFailure.message);
    assert.deepEqual(error.provinceFailure, supplierFailure.provinceFailure);
    return true;
  }
  const source = fixture(t, 'clean', profile, true);
  const restored = await disposable(source).restore(recoveryPlan(profile));
  await restored.recheck();
  assert.ok(!privateSupplierEvidence.test(JSON.stringify(restored)));
  const file = join(source.root, 'rasta_supplier');
  const original = JSON.parse(readFileSync(file, 'utf8'));
  const [a, b] = records.rasta_supplier;
  const [goods, extra] = /** @type {TestRow[]} */ (a[0].capabilities);
  const reordered = JSON.stringify({
    ...original,
    records: [a.with(0, { ...a[0], capabilities: [extra, goods] }), b],
  });
  writeFileSync(file, reordered);
  await restored.recheck();
  assert.ok(readFileSync(file, 'utf8') === reordered);
  for (const capabilities of [[goods], [goods, { ...extra, capability: 'CONTRACTING' }]]) {
    const rows = [a.with(0, { ...a[0], capabilities }), b];
    const changed = fixture(t, 'clean', profile, true, { ...records, rasta_supplier: rows });
    const manifest = JSON.parse(changed.bundle.restoreManifest);
    assert.deepEqual(
      manifest.transactions.rasta_supplier[0].slice(2),
      transactions.rasta_supplier[0].slice(2),
    );
    manifest.transactions.rasta_supplier = transactions.rasta_supplier;
    changed.bundle.restoreManifest = JSON.stringify(manifest);
    await assert.rejects(disposable(changed).restore(recoveryPlan(profile)), privateFailure);
    const damaged = JSON.stringify({ ...original, records: rows });
    writeFileSync(file, damaged);
    await assert.rejects(restored.recheck(), privateFailure);
    assert.ok(readFileSync(file, 'utf8') === damaged);
  }
});

test('supplier SQL pins all submissions and only complete decisions linked to the same tenant', () => {
  const check = TRANSACTION_CHECKS.get('rasta_supplier');
  assert.ok(check);
  assert.doesNotMatch(check.sql, /\b(?:insert|update|delete|merge|truncate|alter|drop|call)\b/i);
  const [[supplier, submission, ...episodes], other] = records.rasta_supplier;
  const [firstPin, otherPin] = transactions.rasta_supplier;
  assert.deepEqual(supplierReadback(check.sql, records.rasta_supplier), [firstPin, otherPin]);
  const withPending = supplierReadback(
    check.sql,
    records.rasta_supplier,
    supplierJourneys.map((journey) => journey[2]),
  );
  for (const [index, actual] of withPending.entries()) {
    const decidedOnly = transactions.rasta_supplier[index];
    assert.ok(actual[2]);
    assert.notEqual(actual[2], decidedOnly[2]);
    // Pending evidence changes only the submissions, never the decision.
    assert.deepEqual(actual.with(2, decidedOnly[2]), decidedOnly);
  }
  const [left, right] = /** @type {TestRow[]} */ (submission.evidence);
  const pending = {
    ...submission,
    id: 'pending',
    evidence: [
      { ...left, id: 'pending-attachment', qualificationId: 'pending', documentId: 'pending-doc' },
    ],
    state: 'SUBMITTED',
    decidedBy: null,
    decidedAt: null,
    decidedCorrelationId: null,
    decisionNote: null,
  };
  const [mixed] = supplierReadback(check.sql, records.rasta_supplier, [pending]);
  assert.equal(mixed[1], firstPin[1]);
  assert.notEqual(mixed[2], null);
  assert.notEqual(mixed[2], firstPin[2]);
  assert.equal(mixed[3], firstPin[3]);
  const [missing] = supplierReadback(check.sql, records.rasta_supplier, [
    { ...pending, evidence: [] },
  ]);
  assert.equal(missing[2], null);
  // Both submissions still have evidence from the same actor and time.
  // Moving just the parent link must change the submission fingerprint.
  const moved = { ...submission, evidence: [left, { ...right, qualificationId: pending.id }] };
  const [relinked] = supplierReadback(
    check.sql,
    [[supplier, moved, ...episodes], other],
    [pending],
  );
  assert.ok(relinked[2]);
  assert.notEqual(relinked[2], mixed[2]);
  assert.equal(relinked[3], mixed[3]);
  assert.equal(supplierReadback(check.sql, [[supplier, pending, ...episodes], other])[0][3], null);
  for (const change of [
    { supplierId: other[0].id },
    { organizationId: tenants[1] },
    { decidedBy: null },
    { decidedBy: submission.submittedBy },
    { decidedAt: supplier.registeredAt },
    { decidedCorrelationId: '' },
    { rejectionReason: 'private' },
    { state: 'SUBMITTED' },
  ]) {
    const [invalid] = supplierReadback(check.sql, [
      [supplier, { ...submission, ...change }, ...episodes],
      other,
    ]);
    assert.equal(invalid[1], firstPin[1]);
    assert.equal(invalid[2], null);
  }
});

test('supplier SQL binds private attachment rows to the tenant and submission in stable order', () => {
  const check = TRANSACTION_CHECKS.get('rasta_supplier');
  assert.ok(check);
  const [a, b] = records.rasta_supplier;
  const [first, second] = transactions.rasta_supplier;
  const [left, right] = /** @type {TestRow[]} */ (a[1].evidence);
  const [foreign] = /** @type {TestRow[]} */ (b[1].evidence);
  /** @param {TestRow[]} evidence */
  const read = (evidence) => supplierReadback(check.sql, [a.with(1, { ...a[1], evidence }), b]);
  assert.deepEqual(read([right, left]), [first, second]);

  for (const evidence of [
    [],
    [left, { ...right, id: ' ' }],
    [left, { ...right, id: left.id }],
    [left, { ...right, documentId: left.documentId }],
    [left, { ...right, documentId: null }],
    [left, { ...right, documentId: ' ' }],
    [left, { ...right, label: ' ' }],
    [left, { ...right, qualificationId: 'orphan' }],
    [left, { ...right, qualificationId: b[1].id }],
    [left, { ...right, attachedBy: foreign.attachedBy }],
    [left, { ...right, attachedAt: a[1].decidedAt }],
  ]) {
    assert.deepEqual(read(evidence), [[first[0], first[1], null, first[3]], second]);
  }
  const [lost, orphan] = read([left, { ...right, organizationId: tenants[1] }]);
  assert.notEqual(lost[2], first[2]);
  assert.equal(orphan[2], null);

  // These rows satisfy the local constraints. Only a comparison with the
  // independently pinned source can detect the changed private contents.
  for (const evidence of [
    [left],
    [left, { ...right, documentId: foreign.documentId }],
    [
      { ...left, documentId: right.documentId },
      { ...right, documentId: left.documentId },
    ],
    [{ ...left, label: foreign.label }, right],
    [left, { ...right, id: 'replacement' }],
    [left, right, { ...right, id: 'extra', documentId: 'extra-doc' }],
  ]) {
    const [changed, unaffected] = read(evidence);
    assert.ok(changed[2]);
    assert.notEqual(changed[2], first[2]);
    assert.deepEqual(changed.with(2, first[2]), first);
    assert.deepEqual(unaffected, second);
  }
});

// Corrupt the suspended supplier while keeping both qualification pins intact.
/** @param {TestRow[]} a @param {TestRow[]} b @returns {TestRow[][]} */
function brokenSuspensions(a, b) {
  const [supplier, submission, closed, open] = a;
  return [
    [supplier, submission],
    [supplier, submission, open],
    [supplier, submission, closed],
    [{ ...supplier, status: 'ACTIVE' }, submission, closed, open],
    [supplier, submission, b[2], open],
    [supplier, submission, closed, { ...open, supplierId: b[0].id }],
    [supplier, submission, closed, { ...open, organizationId: b[0].organizationId }],
    [supplier, submission, closed, { ...open, reinstatedBy: closed.reinstatedBy }],
    [supplier, submission, closed, { ...open, reinstatementNote: closed.reinstatementNote }],
    [
      supplier,
      submission,
      closed,
      { ...open, reinstatedCorrelationId: closed.reinstatedCorrelationId },
    ],
    [supplier, submission, closed, open, { ...open, id: 'second-open' }],
    ...[
      { id: '' },
      { id: open.id },
      { supplierId: b[0].id },
      { reason: ' ' },
      { suspendedBy: null },
      { suspendedCorrelationId: '' },
      { suspendedAt: null },
      { suspendedAt: '2026-10-31T23:59:59.000Z' },
      { reinstatedAt: null },
      { reinstatedAt: submission.decidedAt },
      { reinstatedAt: '2026-11-06T00:00:01.000Z' },
      { reinstatedBy: '' },
      { reinstatedCorrelationId: null },
      { reinstatementNote: ' ' },
    ].map((change) => [supplier, submission, { ...closed, ...change }, open]),
  ];
}

test('supplier SQL requires tenant-bound, nonoverlapping episodes consistent with status', () => {
  const check = TRANSACTION_CHECKS.get('rasta_supplier');
  assert.ok(check);
  assert.equal(check.columns, 3);
  const [a, b] = records.rasta_supplier;
  const [first, second] = transactions.rasta_supplier;
  // Row arrival order is immaterial. Re-suspension at the previous end is valid.
  assert.deepEqual(supplierReadback(check.sql, [[a[0], a[1], a[3], a[2]], b]), [first, second]);
  const boundary = a.with(3, { ...a[3], suspendedAt: a[2].reinstatedAt });
  assert.deepEqual(supplierReadback(check.sql, [boundary, b]), fingerprints([boundary, b]));
  for (const changed of brokenSuspensions(a, b)) {
    const [invalid] = supplierReadback(check.sql, [changed, b]);
    assert.deepEqual(invalid, [first[0], null, ...first.slice(2)]);
  }
  for (const changed of [b.slice(0, 2), b.with(0, { ...b[0], status: 'SUSPENDED' })]) {
    assert.deepEqual(supplierReadback(check.sql, [a, changed]), [
      first,
      [second[0], null, ...second.slice(2)],
    ]);
  }
  for (const change of [
    { reason: b[2].reason },
    { reinstatementNote: b[2].reinstatementNote },
    { suspendedBy: b[2].suspendedBy },
    { reinstatedCorrelationId: b[2].reinstatedCorrelationId },
  ]) {
    const changed = a.with(2, { ...a[2], ...change });
    const [pin, intact] = supplierReadback(check.sql, [changed, b]);
    assert.match(pin[1] ?? '', /^[0-9a-f]{64}$/);
    assert.notEqual(pin[1], first[1]);
    assert.deepEqual(pin.slice(2), first.slice(2));
    assert.deepEqual(intact, second);
  }
});

test('another tenant’s decision pin fails even with intact supplier and submission pins, without replay', async (t) => {
  const source = fixture(t, 'clean', profile, true);
  const trusted = JSON.parse(source.bundle.restoreManifest);
  const [a, b] = trusted.transactions.rasta_supplier;
  a[3] = b[3];
  source.bundle.restoreManifest = JSON.stringify(trusted);
  await assert.rejects(disposable(source).restore(recoveryPlan(profile)), supplierFailure);
  assert.deepEqual(source.state.restores, databases);
});

test('quotation evidence follows the procurement service selected by the profile', async () => {
  for (const enabled of [['parts'], ['parts', 'procurement'], modules]) {
    const plan = await provinceBundlePlan({
      RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'آزمایش', modules: enabled }),
    });
    assert.ok(!('error' in plan));
    assert.deepEqual(
      transactionChecksFor(plan).get('rasta_procurement'),
      enabled.includes('procurement') ? TRANSACTION_CHECKS.get('rasta_procurement') : undefined,
    );
  }
});

/** @param {string} sql @param {'asset' | 'demand_request' | 'rfq' | 'quotation' | 'quotation_receipt' | 'payment_intent' | 'payment_reconciliation_task' | 'payment_reconciliation_resolution' | 'ledger_entry' | 'return_line'} table @returns {string} */
function fixtureAggregate(sql, table) {
  const column = sql
    .split(/,\s*(?=\(SELECT |refund\.records)|\n\) ORDER BY tenant /)
    .find((part) => part.includes('FROM public.' + table + ' t WHERE'));
  assert.ok(column);
  // SQLite MIN over EXISTS (0 or 1) is bool_and. Exercise the economic digests
  // with SQLite JSON equivalents, keeping the large amounts inside SQL.
  const check = column.replaceAll('public.', '').replace('bool_and(', 'min(');
  if (table === 'quotation_receipt') {
    // Keep the windows, joins, byte framing and both hash computations.
    // SQLite receives UTC ISO text and only needs the count of accepted rows.
    return check
      .replace('SELECT t AS original, t.*', 'SELECT t.*')
      .replace(
        `encode(sha256(convert_to(jsonb_agg(to_jsonb(t.original) ORDER BY t.rfq_id COLLATE "C", t.seq)::text, 'UTF8')), 'hex')`,
        'count(*)',
      )
      .replaceAll(" AT TIME ZONE 'UTC'", '')
      .replaceAll('t.revision::text', 'CAST(t.revision AS TEXT)')
      .replaceAll(' ~ ', ' REGEXP ');
  }
  if (table === 'ledger_entry' || table === 'payment_intent') {
    return check
      .replace('encode(sha256(convert_to(', 'sha256(')
      .replace(", 'UTF8')), 'hex')", ')')
      .replaceAll('jsonb_agg(', 'json_group_array(')
      .replaceAll('jsonb_build_array(', 'json_array(')
      .replaceAll(/(w\.\w+_minor)::text/g, 'CAST($1 AS TEXT)')
      .replace(
        'to_jsonb(t)',
        table === 'payment_intent'
          ? 'json_array(t.id, t.organization_id, t.wallet_id, t.currency)'
          : 'json_array(t.id, t.journal_id, t.organization_id, t.account_id, t.currency, t.direction, t.amount_minor)',
      )
      .replace('to_jsonb(j)', 'json_array(j.id, j.organization_id, j.description)')
      .replaceAll('::text', '')
      .replaceAll('COLLATE "C"', 'COLLATE BINARY');
  }
  const digest = `encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text, 'UTF8')), 'hex')`;
  if (table === 'asset') {
    return check.replace(
      digest,
      `sha256(NULLIF(json_group_array(json(t.original) ORDER BY t.id COLLATE BINARY), '[]'))`,
    );
  }
  // The other fixtures only need counts in place of the PostgreSQL digest.
  return check.replace(digest, 'count(*)');
}

for (const [scenario, link, product, expected] of /** @type {const} */ ([
  ['retains grouped demands', 'group-a', 'part', 2],
  ['retains ungrouped demands', null, 'ungrouped-part', 2],
  ['rejects an orphaned demand', 'missing', 'part', null],
  ['rejects another tenant’s aggregation', 'group-b', 'part', null],
  ['rejects a different product on the same aggregation', 'group-a', 'other-part', null],
])) {
  test(`demand readback ${scenario}`, (t) => {
    const check = TRANSACTION_CHECKS.get('rasta_procurement');
    assert.ok(check);
    const expression = fixtureAggregate(check.sql, 'demand_request');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const readback = db.prepare(`
      WITH tenants(tenant) AS (VALUES ($a), ($b)),
           demand_aggregation(organization_id, id, product_id) AS (
             VALUES ($a, 'group-a', 'part'), ($a, 'other-group', 'other-part'), ($b, 'group-b', 'part')
           ),
           demand_request(organization_id, aggregation_id, product_id) AS (
             VALUES ($a, 'group-a', 'part'), ($a, $link, $product), ($b, 'group-b', 'part')
           )
      SELECT ${expression} AS evidence FROM tenants ORDER BY tenant`);
    const rows = readback.all({ a: tenants[0], b: tenants[1], link, product });
    assert.deepEqual(
      rows.map((row) => row.evidence),
      [expected, 1],
    );
  });
}

// Run the actual RFQ predicate on restored rows. The source manifest pins the
// raw fingerprints independently, even when the source itself has a bad link.
/** @param {string} sql @param {TestRow[][]} rows @returns {(string | null)[][]} */
function procurementReadback(sql, rows) {
  const db = new DatabaseSync(':memory:');
  try {
    const query = db.prepare(`
      WITH demand_aggregation AS (
             SELECT value ->> 'organizationId' AS organization_id, value ->> 'id' AS id,
                    value ->> 'productId' AS product_id FROM json_each($groups)
           ),
           rfq AS (
             SELECT value ->> 'organizationId' AS organization_id, value ->> 'id' AS id,
                    value ->> 'aggregationId' AS aggregation_id, value ->> 'productId' AS product_id
             FROM json_each($rfqs)
           )
      SELECT ${fixtureAggregate(sql, 'rfq')} AS evidence FROM (SELECT $org AS tenant)`);
    const groups = JSON.stringify(rows.map(([, group]) => group));
    const rfqs = JSON.stringify(rows.map(([, , rfq]) => rfq));
    return fingerprints(rows).map(([org, demand, group, rfq, ...others]) => {
      const evidence = query.get({ org, groups, rfqs })?.evidence;
      return [org, demand, group, evidence ? rfq : null, ...others];
    });
  } finally {
    db.close();
  }
}

test('a grouped purchase restores with the same buyer, product and source aggregation', async (t) => {
  const source = fixture(t, 'clean', profile, true);
  const restored = await disposable(source).restore(recoveryPlan(profile));
  const file = join(source.root, 'rasta_procurement');
  const { records: purchases } = JSON.parse(readFileSync(file, 'utf8'));
  for (const [i, org] of tenants.entries()) {
    const [demand, group, rfq, quotation, order, line] = purchases[i];
    for (const row of [demand, group, rfq, quotation, order, line])
      assert.equal(row.organizationId, org);
    assert.equal(group.id, 'group-' + i);
    assert.equal(group.productId, 'product-' + i);
    assert.equal(demand.productId, group.productId);
    assert.equal(demand.aggregationId, group.id);
    assert.equal(rfq.aggregationId, group.id);
    assert.equal(rfq.productId, group.productId);
    assert.equal(rfq.totalQuantity, group.quantity);
    assert.equal(quotation.rfqId, rfq.id);
    assert.equal(order.rfqId, rfq.id);
    assert.equal(order.quotationId, quotation.id);
    assert.equal(line.purchaseOrderId, order.id);
    assert.equal(line.quantity, group.quantity);
  }
  await restored.recheck();
});

for (const [fault, change] of /** @type {const} */ ([
  ['missing aggregation', { aggregationId: null }],
  ['orphaned aggregation', { aggregationId: 'missing' }],
  ['another buyer’s aggregation', { aggregationId: 'group-1', productId: 'product-1' }],
  ['different product', { productId: 'product-1' }],
])) {
  test(`RFQ with ${fault} stops restore despite matching quotation fingerprints`, async (t) => {
    const tables = structuredClone(records);
    const database = 'rasta_procurement';
    Object.assign(tables[database][0][2], change);
    const source = fixture(t, 'clean', profile, true, tables);
    const trusted = JSON.parse(source.bundle.restoreManifest).transactions[database];
    assert.deepEqual(trusted[0].slice(4), transactions.rasta_procurement[0].slice(4));
    const check = TRANSACTION_CHECKS.get(database);
    assert.ok(check);
    const actual = procurementReadback(check.sql, tables[database]);
    assert.deepEqual(actual[0], trusted[0].with(3, null));
    assert.deepEqual(actual[1], trusted[1]);
    await assert.rejects(disposable(source).restore(recoveryPlan(profile)), {
      message: 'Province restore drill failed during transaction check.',
      provinceFailure: provinceRestoreFailure({ phase: 'transaction check', database }),
    });
    assert.deepEqual(source.state.restores, databases.slice(0, databases.indexOf(database) + 1));
  });
}

test('one unquoted RFQ with a broken link invalidates only its buyer’s RFQ evidence', (t) => {
  const check = TRANSACTION_CHECKS.get('rasta_procurement');
  assert.ok(check);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const readback = db.prepare(`
    WITH tenants(tenant) AS (VALUES ($a), ($b)),
         demand_aggregation(organization_id, id, product_id) AS (
           VALUES ($a, 'first', 'other'), ($a, 'group-a', 'part'), ($b, 'group-b', 'part')
         ),
         rfq(organization_id, id, aggregation_id, product_id) AS (
           VALUES ($a, 'awarded', 'first', 'other'), ($a, 'open-a', $link, 'part'),
                  ($b, 'open-b', 'group-b', 'part')
         )
    SELECT ${fixtureAggregate(check.sql, 'rfq')} AS evidence FROM tenants ORDER BY tenant`);
  /** @param {string} link */
  const evidence = (link) =>
    readback.all({ a: tenants[0], b: tenants[1], link }).map((row) => row.evidence);
  assert.deepEqual(evidence('group-a'), [2, 1]);
  assert.deepEqual(evidence('group-b'), [null, 1]);
  assert.deepEqual(evidence('missing'), [null, 1]);
});

test('every unselected quotation needs its own tenant’s RFQ even without a purchase order', (t) => {
  const check = TRANSACTION_CHECKS.get('rasta_procurement');
  assert.ok(check);
  const expression = fixtureAggregate(check.sql, 'quotation');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const readback = db.prepare(`
    WITH tenants(tenant) AS (VALUES ($a), ($b)),
         rfq(organization_id, id) AS (VALUES ($a, 'awarded'), ($a, 'open-a'), ($b, 'open-b')),
         bids(organization_id, rfq_id) AS (VALUES ($a, 'awarded'), ($a, $link), ($b, 'open-b')),
         quotation AS (SELECT *, rfq_id AS id, 1 AS revision, 'time' AS received_at,
           'hash' AS ciphertext_sha256, 'commitment' AS content_commitment FROM bids),
         quotation_receipt AS (SELECT *, id AS quotation_id FROM quotation)
    SELECT ${expression} AS evidence FROM tenants ORDER BY tenant`);
  /** @param {string} link */
  const evidence = (link) =>
    readback.all({ a: tenants[0], b: tenants[1], link }).map((row) => row.evidence);
  assert.deepEqual(evidence('open-a'), [2, 1]);
  assert.deepEqual(evidence('missing'), [null, 1]);
  assert.deepEqual(evidence('open-b'), [null, 1]);
});

// Exercise the read-only PostgreSQL checks on public receipt fields only.
// SQLite concatenates text, so carry bytea as hex until the SHA-256 boundary.
/** @param {import('node:test').TestContext} t */
function receiptReadback(t) {
  const check = TRANSACTION_CHECKS.get('rasta_procurement');
  assert.ok(check);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('convert_to', (value, encoding) => {
    assert.equal(encoding, 'UTF8');
    return value === null ? null : Buffer.from(String(value)).toString('hex');
  });
  db.function('octet_length', (bytes) => String(bytes).length / 2);
  db.function('int4send', (length) => Number(length).toString(16).padStart(8, '0'));
  db.function('sha256', (bytes) =>
    bytes === null ? null : createHash('sha256').update(String(bytes), 'hex').digest('hex'),
  );
  db.function('encode', (bytes, encoding) => {
    assert.equal(encoding, 'hex');
    return bytes;
  });
  db.function('to_char', (instant, format) => {
    assert.equal(format, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    return instant;
  });
  db.function('regexp', (pattern, value) =>
    Number(new RegExp(String(pattern)).test(String(value))),
  );
  return db.prepare(`
    WITH tenants(tenant) AS (VALUES ($a), ($b)),
         rfq AS (
           SELECT value->>'organization_id' AS organization_id, value->>'id' AS id,
                  value->>'issued_at' AS issued_at, value->>'quotation_closing_at' AS quotation_closing_at
           FROM json_each($rfqs)
         ),
         quotation AS (
           SELECT value->>'organization_id' AS organization_id, value->>'rfq_id' AS rfq_id,
                  value->>'id' AS id, value->>'revision' AS revision,
                  value->>'submitted_at' AS submitted_at, value->>'received_at' AS received_at,
                  value->>'ciphertext_sha256' AS ciphertext_sha256, value->>'content_commitment' AS content_commitment
           FROM json_each($quotes)
         ),
         quotation_receipt AS (
           SELECT value->>'organization_id' AS organization_id, value->>'rfq_id' AS rfq_id,
                  value->>'quotation_id' AS quotation_id, value->>'seq' AS seq, value->>'revision' AS revision,
                  value->>'received_at' AS received_at, value->>'eligible_as_of' AS eligible_as_of,
                  value->>'ciphertext_sha256' AS ciphertext_sha256, value->>'content_commitment' AS content_commitment,
                  value->>'previous_receipt' AS previous_receipt, value->>'receipt' AS receipt
           FROM json_each($receipts)
         )
    SELECT ${fixtureAggregate(check.sql, 'quotation')} AS quotes,
           ${fixtureAggregate(check.sql, 'quotation_receipt')} AS links
    FROM tenants ORDER BY tenant`);
}

test('receipt SQL follows RFQ sequence across suppliers, per-quotation revisions and tenant ownership', (t) => {
  const query = receiptReadback(t);
  const [a, b] = tenants;
  const rfq = {
    organization_id: a,
    id: 'rfq-0',
    issued_at: '2026-01-02T09:00:00.001Z',
    quotation_closing_at: '2026-01-02T10:00:00.000Z',
  };
  // These links come from @rasta/sealing, independently of both drill implementations.
  /** @param {string} value */
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  const first = {
    organization_id: a,
    rfq_id: rfq.id,
    quotation_id: 'quote-0',
    seq: 1,
    revision: 1,
    received_at: rfq.issued_at,
    eligible_as_of: rfq.issued_at,
    ciphertext_sha256: sha('sealed/quote-0/1'),
    content_commitment: sha('commitment/quote-0/1'),
    previous_receipt: '116dd0d38d966794cec0ca136371fb142acb889248545e89952f590c79d1895e',
    receipt: '0290ffa78d76574715cd7d87e6a3b161465a56fa7b082f5cbc8dde208ad4e45c',
  };
  const other = {
    ...first,
    quotation_id: 'quote-2',
    seq: 2,
    received_at: '2026-01-02T09:05:00.020Z',
    ciphertext_sha256: sha('sealed/quote-2/1'),
    content_commitment: sha('commitment/quote-2/1'),
    previous_receipt: first.receipt,
    receipt: 'c4f2f17b09ccd0170eb6f5731988bc31b565ffd569d0e59d4895991541350484',
  };
  const latest = {
    ...first,
    seq: 3,
    revision: 2,
    received_at: '2026-01-02T09:10:00.300Z',
    ciphertext_sha256: sha('sealed/quote-0/2'),
    content_commitment: sha('commitment/quote-0/2'),
    previous_receipt: other.receipt,
    receipt: 'a7ec8c3135732a219a2289b75987d4e02cfcea95176f4014ac50809b1f00bcb0',
  };
  const separate = {
    ...first,
    rfq_id: 'rfq-1',
    quotation_id: 'quote-1',
    ciphertext_sha256: sha('sealed/quote-1/1'),
    content_commitment: sha('commitment/quote-1/1'),
    previous_receipt: 'd5c9df12f121ef9e7b88680936d0b506db7ee3f810f7c6a6d29c0561aa2762d2',
    receipt: '65c117253ff7e344e457a9fb38f74868cd974324b60586fbb9aa19b0937b6bda',
  };
  const rfqs = [rfq, { ...rfq, id: separate.rfq_id }];
  const receipts = [first, other, latest, separate];
  const quotes = [
    { ...latest, id: first.quotation_id, submitted_at: first.received_at },
    { ...other, id: other.quotation_id, submitted_at: other.received_at },
    { ...separate, id: separate.quotation_id, submitted_at: separate.received_at },
  ];
  // The other tenant has exactly the same identifiers and hashes. Its rows
  // cannot make up for a missing quotation, RFQ or receipt in this tenant.
  /** @param {object[]} local @param {object[]} original */
  const both = (local, original) =>
    JSON.stringify([...local, ...original.map((row) => ({ ...row, organization_id: b }))]);
  /** @param {object[]} links @param {object[]} [bids] @param {object[]} [requests] */
  function evidence(links, bids = quotes, requests = rfqs) {
    const [buyer, foreign] = query.all({
      a,
      b,
      rfqs: both(requests, rfqs),
      quotes: both(bids, quotes),
      receipts: both(links, receipts),
    });
    assert.deepEqual([foreign.quotes, foreign.links], [3, 4]);
    return [buyer.quotes, buyer.links];
  }
  assert.deepEqual(evidence(receipts), [3, 4]);
  assert.deepEqual(evidence([]), [null, null]);
  assert.deepEqual(evidence([first, other, separate]), [null, 3]);
  assert.deepEqual(evidence([first, latest, separate]), [null, null]);
  assert.deepEqual(evidence(receipts, quotes.slice(1)), [2, null]);
  assert.deepEqual(evidence(receipts, quotes, rfqs.slice(1)), [null, null]);
  assert.deepEqual(evidence(receipts, quotes.with(1, { ...quotes[1], rfq_id: separate.rfq_id })), [
    null,
    null,
  ]);
  for (const damaged of [
    receipts.with(2, { ...latest, seq: 4 }),
    receipts.with(1, { ...other, seq: 3 }).with(2, { ...latest, seq: 2 }),
    receipts.with(0, { ...first, previous_receipt: separate.previous_receipt }),
    receipts.with(0, { ...first, content_commitment: latest.content_commitment }),
    receipts.with(0, { ...first, ciphertext_sha256: latest.ciphertext_sha256 }),
    receipts.with(2, { ...latest, previous_receipt: first.receipt }),
    receipts.with(2, { ...latest, receipt: first.receipt }),
    // Authentic link hashes for a splice and for a different RFQ's genesis.
    receipts.with(2, {
      ...latest,
      previous_receipt: first.receipt,
      receipt: 'c5083a321c2eac660b36f29e11d2efbc1f46cec94c7bf39565e2922b18123c17',
    }),
    receipts.with(3, {
      ...separate,
      previous_receipt: first.previous_receipt,
      receipt: '9a989237752222ce333ca6b344c7e88fee72240cfbaaae4048bbfd169ec9f094',
    }),
    [first, other, { ...latest, receipt: null }, separate],
    [{ ...first, eligible_as_of: null }, other, latest, separate],
  ])
    assert.deepEqual(evidence(damaged), [3, null]);
  // A valid hash for revision three still cannot skip revision two.
  const skipped = {
    ...latest,
    revision: 3,
    ciphertext_sha256: sha('sealed/quote-0/3'),
    content_commitment: sha('commitment/quote-0/3'),
    receipt: '5a55fc9729a13c8f69463401f057fc87c511116a2eb08280b6d5b1d967ff1ce9',
  };
  assert.deepEqual(
    evidence(receipts.with(2, skipped), quotes.with(0, { ...quotes[0], ...skipped })),
    [3, null],
  );
  for (const change of [
    { ciphertext_sha256: first.ciphertext_sha256 },
    { content_commitment: first.content_commitment },
    { received_at: first.received_at },
  ])
    assert.deepEqual(evidence(receipts, quotes.with(0, { ...quotes[0], ...change })), [null, 4]);
  assert.deepEqual(evidence(receipts, quotes.with(0, { ...quotes[0], ...first })), [3, null]);
  assert.deepEqual(
    evidence(receipts, quotes.with(0, { ...quotes[0], submitted_at: other.received_at })),
    [3, null],
  );
  assert.deepEqual(
    evidence(receipts, quotes, rfqs.with(0, { ...rfq, quotation_closing_at: latest.received_at })),
    [3, null],
  );
});

test('a rejected demand digest stops restore without disclosing demand or bid details', (t) =>
  assertRejectedProcurementDigest(t, 'demand'));
test('a rejected RFQ digest stops restore without disclosing group or bid details', (t) =>
  assertRejectedProcurementDigest(t, 'rfq'));
test('a rejected quotation digest stops restore without disclosing sealed terms', (t) =>
  assertRejectedProcurementDigest(t, 'quotation'));
test('a rejected receipt digest stops restore without disclosing receipt details', (t) =>
  assertRejectedProcurementDigest(t, 'receipt'));

/** @param {import('node:test').TestContext} t @param {'demand' | 'rfq' | 'quotation' | 'receipt'} table */
async function assertRejectedProcurementDigest(t, table) {
  const source = fixture(t, 'clean', profile, true);
  const database = 'rasta_procurement';
  const { run } = source.drill;
  const [a, b] = transactions.rasta_procurement;
  const column = { demand: 1, rfq: 3, quotation: 4, receipt: 7 }[table];
  let privateReadback = false;
  source.drill.run = async (command, args, options) => {
    if (options.database !== database || options.input !== TRANSACTION_CHECKS.get(database)?.sql)
      return run(command, args, options);
    privateReadback = options.privateOutput === true;
    return JSON.stringify([database, [a, b.map((hash, i) => (i === column ? null : hash))]]);
  };
  await assert.rejects(disposable(source).restore(recoveryPlan(profile)), (error) => {
    assert.ok(error instanceof Error && 'provinceFailure' in error);
    assert.equal(error.message, 'Province restore drill failed during transaction check.');
    assert.deepEqual(
      error.provinceFailure,
      provinceRestoreFailure({ phase: 'transaction check', database }),
    );
    const output = error.message + JSON.stringify(error);
    assertNoPurchaseOrderDetails(output);
    assert.doesNotMatch(output, /request-[01]|group-[01]|product-[01]|aggregationId|productId/);
    assert.doesNotMatch(output, /ORG-DRILL-|rfq-[01]|quote-[01]|amountRial|[0-9a-f]{64}/);
    return true;
  });
  assert.ok(privateReadback);
  assert.deepEqual(source.state.restores, databases.slice(0, databases.indexOf(database) + 1));
}

/** @param {string} source */
async function economicCheck(source) {
  const plan = await provinceBundlePlan({ RASTA_PROVINCE_PROFILE: source });
  assert.ok(!('error' in plan));
  const check = transactionChecksFor(plan).get('rasta_economic');
  assert.ok(check);
  return check;
}

test('economic SQL checks every intent, task, resolution and ledger leg before hashing tenant rows', async () => {
  const base = TRANSACTION_CHECKS.get('rasta_economic');
  assert.ok(base);
  for (const { sql } of [base, await economicCheck(profile), await economicCheck(rewarded)]) {
    const query = sql.replace(/\s+/g, ' ');
    assert.doesNotMatch(query, /\b(?:insert|update|delete|merge|truncate|alter|drop|call|copy)\b/i);
    assert.match(query, /jsonb_agg\(to_jsonb\(j\) ORDER BY j\.id COLLATE "C"\)/);
    const guards = query.matchAll(/CASE WHEN bool_and\(EXISTS \( (.*?) \)\) THEN encode/g);
    assert.deepEqual(
      Array.from(guards, ([, condition]) => condition),
      [
        'SELECT 1 FROM public.wallet w ' +
          'JOIN public.ledger_account a ON a.organization_id = w.organization_id ' +
          'AND a.id = w.ledger_account_id AND a.currency = w.currency ' +
          "AND a.purpose = 'WALLET' AND a.account_type = 'LIABILITY' " +
          'WHERE w.organization_id = t.organization_id AND w.id = t.wallet_id AND w.currency = t.currency',
        'SELECT 1 FROM public.payment_intent p ' +
          'WHERE p.organization_id = t.organization_id AND p.id = t.payment_intent_id ' +
          "AND (t.status <> 'DONE' OR (t.done_at IS NOT NULL " +
          "AND trim(t.resolution) <> '' AND trim(t.resolved_by) <> ''))",
        'SELECT 1 FROM public.payment_reconciliation_task k ' +
          'JOIN public.payment_intent p ON p.organization_id = k.organization_id AND p.id = k.payment_intent_id ' +
          'WHERE k.organization_id = t.organization_id AND k.id = t.task_id ' +
          'AND k.payment_intent_id = t.payment_intent_id ' +
          "AND (t.status <> 'APPROVED' OR k.status = 'DONE')",
        'SELECT 1 FROM public.journal j WHERE j.id = t.journal_id ) AND EXISTS ( ' +
          'SELECT 1 FROM public.ledger_account a ' +
          'WHERE a.organization_id = t.organization_id AND a.id = t.account_id AND a.currency = t.currency',
      ],
    );
  }
});

const walletSnapshot = {
  link: 'wallet-0',
  account: 'account-0',
  id: 'account-0',
  type: 'LIABILITY',
  ledger: paymentMinor * 2n,
  pending: paymentMinor,
  available: paymentMinor,
  unrelated: 0n,
};

/** @param {import('node:test').TestContext} t @param {string} sql */
function walletEvidence(t, sql) {
  const expression = fixtureAggregate(sql, 'payment_intent');
  const db = new DatabaseSync(':memory:', { readOnly: true });
  t.after(() => db.close());
  db.function('sha256', (value) =>
    typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null,
  );
  const readback = db.prepare(`
    WITH tenants(tenant) AS (VALUES ($a), ($b)),
         ledger_account(organization_id, id, currency, purpose, account_type) AS (
           VALUES ($a, $id, 'IRR', 'WALLET', $type), ($b, 'account-1', 'IRR', 'WALLET', 'LIABILITY'),
                  ($a, 'account-0-usd', 'USD', 'WALLET', 'LIABILITY'),
                  ($a, 'account-0-escrow', 'IRR', 'ESCROW', 'LIABILITY')
         ),
         wallet(organization_id, id, currency, ledger_account_id, ledger_balance_minor,
                pending_balance_minor, available_balance_minor) AS (
           VALUES ($a, 'wallet-0', 'IRR', $account, $ledger, $pending, $available),
                  ($b, 'wallet-1', 'IRR', 'account-1', 1, 0, 1),
                  ($a, 'other', 'USD', 'account-0-usd', $unrelated, 0, $unrelated)
         ),
         payment_intent(organization_id, id, wallet_id, currency) AS (
           VALUES ($a, 'intent-0', 'wallet-0', 'IRR'), ($a, 'intent-0b', $link, 'IRR'),
                  ($b, 'intent-1', 'wallet-1', 'IRR')
         )
    SELECT ${expression} AS evidence FROM tenants ORDER BY tenant`);
  /** @param {Partial<typeof walletSnapshot>} [change] */
  return function evidence(change = {}) {
    return readback
      .all({ a: tenants[0], b: tenants[1], ...walletSnapshot, ...change })
      .map(({ evidence }) => {
        assert.ok(
          evidence === null || (typeof evidence === 'string' && /^[a-f0-9]{64}$/.test(evidence)),
        );
        return evidence;
      });
  };
}

test('one broken wallet or account link invalidates all intent evidence for just that tenant', async (t) => {
  const base = TRANSACTION_CHECKS.get('rasta_economic');
  assert.ok(base);
  for (const { sql } of [base, await economicCheck(profile), await economicCheck(rewarded)]) {
    const evidence = walletEvidence(t, sql);
    const [a, b] = evidence();
    assert.ok(a && b);
    assert.deepEqual(evidence({ unrelated: paymentMinor }), [a, b]);
    for (const change of [
      { link: 'missing' },
      { link: 'wallet-1' },
      { link: 'other' },
      { account: 'missing' },
      { account: 'account-1' },
      { account: 'account-0-usd' },
      { account: 'account-0-escrow' },
      { type: 'ASSET' },
    ]) {
      assert.deepEqual(evidence(change), [null, b]);
    }
    // Even an otherwise valid replacement account must change the pinned binding.
    const [replaced, unchanged] = evidence({ id: 'account-0-new', account: 'account-0-new' });
    assert.ok(replaced && replaced !== a);
    assert.equal(unchanged, b);
  }
});

for (const [scenario, change, tasks, resolutions] of /** @type {const} */ ([
  ['accepts pending review, requeue and automatic closure without a proposal', {}, 3, 2],
  ['rejects DONE without a resolution', { resolution: null }, null, 2],
  ['rejects DONE with a blank resolution', { resolution: '  ' }, null, 2],
  ['rejects DONE without an actor', { actor: null }, null, 2],
  ['rejects DONE with a blank actor', { actor: '  ' }, null, 2],
  ['rejects DONE without a completion time', { doneAt: null }, null, 2],
  ['rejects approval of an ESCALATED task', { review: 'APPROVED' }, 3, null],
  ['rejects approval of a PENDING task', { requeue: 'APPROVED' }, 3, null],
])) {
  test(`reconciliation readback ${scenario}`, async (t) => {
    const { sql } = await economicCheck(profile);
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const readback = db.prepare(`
      WITH tenants(tenant) AS (VALUES ($a), ($b)),
           payment_intent(organization_id, id) AS (
             VALUES ($a, 'first'), ($a, 'second'), ($b, 'third')
           ),
           payment_reconciliation_task(
             organization_id, id, payment_intent_id, status, resolution, resolved_by, done_at
           ) AS (
             VALUES ($a, 'auto', 'first', 'DONE', $resolution, $actor, $doneAt),
                    ($a, 'queued', 'first', 'PENDING', NULL, NULL, NULL),
                    ($a, 'review', 'second', 'ESCALATED', NULL, NULL, NULL),
                    ($b, 'closed', 'third', 'DONE', 'REFUNDED', 'approver', '2026-01-02T00:00:00Z')
           ),
           payment_reconciliation_resolution(organization_id, task_id, payment_intent_id, status) AS (
             VALUES ($a, 'queued', 'first', $requeue),
                    ($a, 'review', 'second', $review),
                    ($b, 'closed', 'third', 'APPROVED')
           )
      SELECT ${fixtureAggregate(sql, 'payment_reconciliation_task')} AS tasks,
             ${fixtureAggregate(sql, 'payment_reconciliation_resolution')} AS resolutions
      FROM tenants ORDER BY tenant`);
    const evidence = readback.all({
      a: tenants[0],
      b: tenants[1],
      resolution: 'NOTHING_TO_RECONCILE',
      actor: 'sweeper',
      doneAt: '2026-01-01T00:00:00Z',
      review: 'PENDING_APPROVAL',
      requeue: 'REJECTED',
      ...change,
    });
    assert.deepEqual(
      evidence.map((row) => [row.tasks, row.resolutions]),
      [
        [tasks, resolutions],
        [1, 1],
      ],
    );
  });
}

/** @param {import('node:test').TestContext} t */
function restoredLedger(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('sha256', (value) =>
    typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null,
  );
  db.exec(`
    CREATE TABLE journal(id TEXT PRIMARY KEY, organization_id TEXT, description TEXT);
    CREATE TABLE ledger_account(id TEXT PRIMARY KEY, organization_id TEXT, currency TEXT);
    CREATE TABLE ledger_entry(id TEXT PRIMARY KEY, journal_id TEXT, organization_id TEXT,
                              account_id TEXT, currency TEXT, direction TEXT, amount_minor INTEGER);
    INSERT INTO journal VALUES
      ('synthetic-journal', 'ORG-DRILL-A', 'private synthetic journal'), ('unrelated', 'platform', NULL);
    INSERT INTO ledger_account VALUES
      ('account-0', 'ORG-DRILL-A', 'IRR'), ('account-1', 'ORG-DRILL-B', 'IRR'),
      ('usd-0', 'ORG-DRILL-A', 'USD'), ('usd-1', 'ORG-DRILL-B', 'USD'), ('fees', 'platform', 'IRR');
  `);
  db.prepare(
    `INSERT INTO ledger_entry VALUES
    ('entry-0', 'synthetic-journal', $a, 'account-0', 'IRR', 'DEBIT', $minor),
    ('entry-1', 'synthetic-journal', $b, 'account-1', 'IRR', 'CREDIT', $minor)`,
  ).run({ a: tenants[0], b: tenants[1], minor: paymentMinor });
  /** @param {string} sql @param {'count' | 'pin'} [mode] */
  function evidence(sql, mode = 'count') {
    const expression = fixtureAggregate(sql, 'ledger_entry');
    const readback = db.prepare(`
      WITH tenants(tenant) AS (VALUES ($a), ($b))
      SELECT ${expression} AS pin, (SELECT count(*) FROM ledger_entry WHERE organization_id = tenant) AS legs
      FROM tenants ORDER BY tenant`);
    return readback
      .all({ a: tenants[0], b: tenants[1] })
      .map(({ pin, legs }) => (mode === 'count' && pin !== null ? legs : pin));
  }
  return { db, evidence };
}

for (const [scenario, change, expected] of /** @type {const} */ ([
  ['accepts a cross-book journal and ignores unrelated headers', '', [1, 1]],
  [
    'accepts a split settlement with a platform fee',
    `UPDATE ledger_entry SET amount_minor = amount_minor - 1 WHERE id = 'entry-1';
     INSERT INTO ledger_entry VALUES ('fee', 'synthetic-journal', 'platform', 'fees', 'IRR', 'CREDIT', 1);`,
    [1, 1],
  ],
  ['rejects a missing leg', "DELETE FROM ledger_entry WHERE id = 'entry-0'", [null, null]],
  ['rejects a missing header', "DELETE FROM journal WHERE id = 'synthetic-journal'", [null, null]],
  [
    'rejects an empty owned journal',
    "INSERT INTO journal VALUES ('empty', 'ORG-DRILL-A', NULL)",
    [null, 1],
  ],
  ['rejects non-positive legs', 'UPDATE ledger_entry SET amount_minor = 0', [null, null]],
  ['rejects a foreign account', "UPDATE ledger_entry SET account_id = 'account-0'", [null, null]],
  [
    'rejects two balanced currencies in one journal',
    `INSERT INTO ledger_entry VALUES
       ('usd-a', 'synthetic-journal', 'ORG-DRILL-A', 'usd-0', 'USD', 'DEBIT', 1),
       ('usd-b', 'synthetic-journal', 'ORG-DRILL-B', 'usd-1', 'USD', 'CREDIT', 1)`,
    [null, null],
  ],
  [
    'rejects opposite one-rial imbalances even when each book and the total net to zero',
    `INSERT INTO journal VALUES ('reverse', 'ORG-DRILL-B', NULL);
     INSERT INTO ledger_entry SELECT 'reverse-' || id, 'reverse', organization_id, account_id, currency,
       CASE direction WHEN 'DEBIT' THEN 'CREDIT' ELSE 'DEBIT' END, amount_minor FROM ledger_entry;
     UPDATE ledger_entry SET amount_minor = amount_minor - 1 WHERE organization_id = 'ORG-DRILL-A';`,
    [null, null],
  ],
])) {
  test(`restored ledger ${scenario}`, async (t) => {
    const { db, evidence } = restoredLedger(t);
    if (change) db.exec(change);
    const base = TRANSACTION_CHECKS.get('rasta_economic');
    assert.ok(base);
    for (const { sql } of [base, await economicCheck(profile), await economicCheck(rewarded)]) {
      assert.deepEqual(evidence(sql), expected);
    }
  });
}

// Economic evidence starts with tenant, intent, task, resolution, ledger.
const intentColumn = 1;
const ledgerColumn = 4;

test('restored ledger pins only the headers referenced by each tenant’s legs', async (t) => {
  const base = TRANSACTION_CHECKS.get('rasta_economic');
  assert.ok(base);
  for (const { sql } of [base, await economicCheck(profile), await economicCheck(rewarded)]) {
    const { db, evidence } = restoredLedger(t);
    db.exec(`
      INSERT INTO journal VALUES ('local', 'ORG-DRILL-A', 'private synthetic local');
      INSERT INTO ledger_entry VALUES
        ('local-0', 'local', 'ORG-DRILL-A', 'account-0', 'IRR', 'DEBIT', 1),
        ('local-1', 'local', 'ORG-DRILL-A', 'account-0', 'IRR', 'CREDIT', 1);
    `);
    const before = evidence(sql, 'pin');
    db.exec("UPDATE journal SET description = 'changed' WHERE id = 'unrelated'");
    assert.deepEqual(evidence(sql, 'pin'), before);
    db.exec("UPDATE journal SET description = 'changed' WHERE id = 'local'");
    const [a, b] = evidence(sql, 'pin');
    assert.notEqual(a, before[0]);
    assert.equal(b, before[1]);
    db.exec("UPDATE ledger_entry SET amount_minor = 2 WHERE journal_id = 'local'");
    const [changedA, unchangedB] = evidence(sql, 'pin');
    assert.notEqual(changedA, a);
    assert.equal(unchangedB, b);
    assert.deepEqual(evidence(sql), [3, 1]);
  }
});

/**
 * Feed the SQL aggregate through the same private readback used by restore and recheck.
 * @param {import('node:test').TestContext} t
 * @param {string} sql
 * @param {number} column
 * @param {() => import('node:sqlite').SQLOutputValue[]} readPins
 */
function pinnedEconomicRestore(t, sql, column, readPins) {
  const source = fixture(t, 'clean', profile, true);
  const before = readPins();
  const trusted = JSON.parse(source.bundle.restoreManifest);
  for (const [i, pin] of before.entries()) trusted.transactions.rasta_economic[i][column] = pin;
  source.bundle.restoreManifest = JSON.stringify(trusted);
  const { run } = source.drill;
  source.drill.run = async (command, args, options) => {
    const output = await run(command, args, options);
    if (options.database !== 'rasta_economic' || options.input !== sql) return output;
    assert.equal(options.privateOutput, true);
    const [database, rows] = JSON.parse(output);
    for (const [i, pin] of readPins().entries()) rows[i][column] = pin;
    return JSON.stringify([database, rows]);
  };
  return {
    before,
    state: source.state,
    restore: () => disposable(source).restore(recoveryPlan(profile)),
  };
}

for (const [field, change] of /** @type {const} */ ([
  ['ledger account', { account: 'account-0-escrow' }],
  ['ledger balance', { ledger: walletSnapshot.ledger - 1n }],
  ['pending balance', { pending: walletSnapshot.pending - 1n }],
  ['available balance', { available: walletSnapshot.available - 1n }],
  [
    'consistent one-rial increase',
    { ledger: walletSnapshot.ledger + 1n, available: walletSnapshot.available + 1n },
  ],
])) {
  test(`restore and recheck reject a wallet-only change (${field})`, async (t) => {
    const { sql } = await economicCheck(profile);
    const evidence = walletEvidence(t, sql);
    /** @type {Partial<typeof walletSnapshot>} */
    let wallet = {};
    const snapshot = () => pinnedEconomicRestore(t, sql, intentColumn, () => evidence(wallet));
    const clean = snapshot();
    const restored = await clean.restore();
    await restored.recheck('economic');
    await restored.recheck();
    const altered = snapshot();
    wallet = change;
    const [changed, unaffected] = evidence(wallet);
    assert.equal(unaffected, clean.before[1]);
    assert.notEqual(changed, clean.before[0]);
    if ('account' in change) assert.equal(changed, null);
    else assert.ok(changed);

    /** @param {unknown} error */
    function privateFailure(error) {
      assert.ok(error instanceof Error && 'provinceFailure' in error);
      assert.equal(error.message, reconciliationFailure.message);
      assert.deepEqual(error.provinceFailure, reconciliationFailure.provinceFailure);
      const output = JSON.stringify(restored) + error.message + JSON.stringify(error);
      assertNoPaymentDetails(output);
      for (const value of [
        ...clean.before,
        changed,
        walletSnapshot.ledger,
        ...Object.values(change),
      ])
        if (value !== null) assert.ok(!output.includes(String(value)));
      return true;
    }
    await assert.rejects(altered.restore(), privateFailure);
    await assert.rejects(restored.recheck('economic'), privateFailure);
    await assert.rejects(restored.recheck(), privateFailure);
    assert.deepEqual(clean.state.restores, databases);
  });
}

/** @param {import('node:test').TestContext} t @param {string} sql */
function crossBookFixture(t, sql) {
  const { db, evidence } = restoredLedger(t);
  const pinned = pinnedEconomicRestore(t, sql, ledgerColumn, () => evidence(sql, 'pin'));
  return { db, evidence, ...pinned };
}

for (const [field, change] of [
  ['owner', "UPDATE journal SET organization_id = 'ORG-DRILL-B' WHERE id = 'synthetic-journal'"],
  [
    'description',
    "UPDATE journal SET description = 'private synthetic change' WHERE id = 'synthetic-journal'",
  ],
]) {
  test(`restore and recheck reject a changed cross-book journal ${field} with identical balanced legs`, async (t) => {
    const { sql } = await economicCheck(profile);
    const clean = crossBookFixture(t, sql);
    const restored = await clean.restore();
    await restored.recheck('economic');
    assertNoPaymentDetails(JSON.stringify(restored));
    clean.db.exec(change);
    assert.deepEqual(clean.evidence(sql), [1, 1]);
    await assert.rejects(restored.recheck('economic'), economicFailure);
    for (const [i, pin] of clean.evidence(sql, 'pin').entries())
      assert.notEqual(pin, clean.before[i]);

    const altered = crossBookFixture(t, sql);
    altered.db.exec(change);
    await assert.rejects(altered.restore(), economicFailure);
  });
}

test('a new unbalanced platform leg blocks the first gateway boot with both tenant digests intact', async (t) => {
  const source = fixture(t, 'clean', profile, true);
  const { db, evidence } = restoredLedger(t);
  const { sql } = await economicCheck(profile);
  const { run } = source.drill;
  /** @type {ReturnType<typeof evidence>[]} */
  const reads = [];
  source.drill.run = async (command, args, options) => {
    const output = await run(command, args, options);
    if (options.database !== 'rasta_economic' || options.input !== sql) return output;
    const [database, rows] = JSON.parse(output);
    const counts = evidence(sql);
    reads.push(counts);
    for (const [i, count] of counts.entries()) {
      if (count === null) rows[i][ledgerColumn] = null;
    }
    return JSON.stringify([database, rows]);
  };
  await assert.rejects(
    rollbackProvinceDrill(
      () =>
        db.exec(`INSERT INTO ledger_entry VALUES
        ('fee', 'synthetic-journal', 'platform', 'fees', 'IRR', 'CREDIT', 1)`),
      'misrouted',
      disposable(source),
    ),
    { message: 'Province rollback drill failed during baseline.' },
  );
  assert.deepEqual(reads, [
    [1, 1],
    [null, null],
  ]);
});

/** @param {import('node:test').TestContext} t @param {string} sql */
function restoredReturnLines(t, sql) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  // Two of the three units have been returned. Reuse IDs across tenants and
  // orders, and fully return another line of the same order independently.
  const readback = db.prepare(`
    WITH tenants(tenant) AS (VALUES ($a), ($b)),
    order_line(organization_id, order_id, id, product_id, quantity) AS (VALUES
      ($a, 'order-0', 'line-0', 'product-0', 3),
      ($a, 'order-0', 'line-1', 'product-1', 3),
      ($a, 'order-1', 'line-0', 'product-0', 3),
      ($b, 'order-0', 'line-0', 'product-0', 3)),
    return_request(organization_id, id, order_id, status) AS (VALUES
      ($a, 'return-0', 'order-0', 'RESOLVED'),
      ($a, 'return-1', 'order-0', $status),
      ($a, 'return-2', 'order-1', 'AUTHORIZED'),
      ($b, 'return-0', 'order-0', 'RESOLVED')),
    return_line(organization_id, return_request_id, order_line_id, product_id, quantity) AS (VALUES
      ($a, 'return-0', 'line-0', 'product-0', 2),
      ($a, 'return-1', 'line-0', 'product-0', $units),
      ($a, 'return-0', 'line-1', 'product-1', 3),
      ($a, 'return-2', 'line-0', 'product-0', 3),
      ($b, 'return-0', 'line-0', 'product-0', 3))
    SELECT ${fixtureAggregate(sql, 'return_line')} AS evidence FROM tenants ORDER BY tenant`);
  /** @param {string} status @param {number} units @returns {import('node:sqlite').SQLOutputValue[]} */
  return function evidence(status, units) {
    return readback.all({ a: tenants[0], b: tenants[1], status, units }).map((row) => row.evidence);
  };
}

test('parts caps split returns per tenant, order and line in both marketplace profiles', async (t) => {
  const plan = await provinceBundlePlan({ RASTA_PROVINCE_PROFILE: stocked });
  assert.ok(!('error' in plan));
  for (const checks of [TRANSACTION_CHECKS, transactionChecksFor(plan)]) {
    const market = checks.get('rasta_marketplace');
    assert.ok(market);
    const evidence = restoredReturnLines(t, market.sql);
    for (const status of [
      'REQUESTED',
      'AUTHORIZED',
      'IN_TRANSIT',
      'RECEIVED',
      'INSPECTED',
      'RESOLVED',
    ]) {
      assert.deepEqual(evidence(status, 1), [4, 1], status);
      assert.deepEqual(evidence(status, 2), [null, 1], status);
    }
    for (const status of ['CANCELLED', 'REJECTED']) {
      assert.deepEqual(evidence(status, 3), [4, 1], status);
      assert.deepEqual(evidence(status, 4), [null, 1], status);
    }
  }
});

test('individually valid returns over the purchased total stop recovery at marketplace readback', async (t) => {
  const source = fixture(t, 'clean', profile, true);
  const database = 'rasta_marketplace';
  const market = TRANSACTION_CHECKS.get(database);
  assert.ok(market);
  const evidence = restoredReturnLines(t, market.sql);
  const { run } = source.drill;
  const returnLineColumn = 4; // tenant, order, order line, return request, return line
  /** @type {ReturnType<typeof evidence>[]} */
  const reads = [];
  source.drill.run = async (command, args, options) => {
    const output = await run(command, args, options);
    if (options.database !== database || options.input !== market.sql) return output;
    const [name, rows] = JSON.parse(output);
    const counts = evidence('REQUESTED', 2);
    reads.push(counts);
    for (const [i, count] of counts.entries()) {
      if (count === null) rows[i][returnLineColumn] = null;
    }
    return JSON.stringify([name, rows]);
  };
  await assert.rejects(disposable(source).restore(recoveryPlan(profile)), (error) => {
    assert.ok(error instanceof Error && 'provinceFailure' in error);
    assert.equal(error.message, 'Province restore drill failed during transaction check.');
    assert.deepEqual(
      error.provinceFailure,
      provinceRestoreFailure({ phase: 'transaction check', database }),
    );
    assertNoReturnDetails(error.message + JSON.stringify(error));
    return true;
  });
  assert.deepEqual(reads, [[null, 1]]);
  assert.deepEqual(source.state.restores, databases.slice(0, databases.indexOf(database) + 1));
});

test('parts binds a resolved return to its buyer, order, lines, history and refund in the two owners', async () => {
  const market = TRANSACTION_CHECKS.get('rasta_marketplace');
  assert.ok(market);
  const sql = market.sql.replace(/\s+/g, ' ');
  assert.match(
    sql,
    /o\.organization_id = t\.organization_id AND o\.id = t\.order_id AND o\.supplier_organization_id = t\.supplier_organization_id/,
  );
  assert.match(sql, /l\.organization_id = t\.organization_id AND l\.return_request_id = t\.id/);
  assert.match(sql, /p\.organization_id = o\.organization_id AND p\.order_id = o\.id/);
  assert.match(sql, /p\.unit_price_minor::numeric \* p\.quantity = p\.line_total_minor/);
  assert.match(
    sql,
    /h\.organization_id = t\.organization_id AND h\.return_request_id = t\.id AND h\.version = t\.version AND h\.to_status = t\.status/,
  );
  assert.match(sql, /l\.organization_id = r\.organization_id AND l\.order_id = r\.order_id/);
  assert.match(
    sql,
    /r\.organization_id = t\.organization_id AND r\.id = t\.return_request_id AND l\.id = t\.order_line_id AND l\.product_id = t\.product_id/,
  );
  assert.match(sql, /t\.quantity > 0 AND t\.quantity <= l\.quantity/);
  assert.match(
    sql,
    /h\.organization_id = t\.organization_id AND h\.return_request_id = t\.return_request_id AND h\.version = t\.version - 1 AND h\.to_status = t\.from_status/,
  );
  assert.match(sql, /r\.organization_id = tenant AND r\.status = 'RESOLVED'/);
  assert.doesNotMatch(sql, /settlement_reversal|public\."transaction"/);
  for (const source of [profile, rewarded]) {
    const check = await economicCheck(source);
    const query = check.sql.replace(/\s+/g, ' ');
    assert.equal(check.columns, source === profile ? 6 : 8);
    assert.match(
      query,
      /FROM public\.settlement_reversal r LEFT JOIN public\.settlement s ON s\.organization_id = r\.organization_id AND s\.id = r\.settlement_id AND s\.transaction_id = r\.transaction_id/,
    );
    assert.match(query, /s\.payer_organization_id = r\.organization_id/);
    assert.match(
      query,
      /x\.organization_id = s\.organization_id AND x\.id = s\.transaction_id AND x\.counterparty_organization_id = s\.payee_organization_id/,
    );
    assert.match(query, /x\.transaction_type = 'MARKETPLACE_ORDER' AND x\.source_type = 'ORDER'/);
    assert.match(query, /r\.organization_id = tenant AND r\.source_type = 'RETURN_REQUEST'/);
    assert.match(query, /CASE WHEN bool_and\(x\.id IS NOT NULL\)/);
    assert.doesNotMatch(query, /public\.return_request|public\."order"/);
  }
});

test('purchase reward SQL requires both modules and checks each tenant, order and rule in both directions', async () => {
  const base = TRANSACTION_CHECKS.get('rasta_economic');
  assert.doesNotMatch((await economicCheck(profile)).sql, /reward_purchase_reservation_detail/);
  assert.ok(base);
  assert.doesNotMatch(base.sql, /settlement_reversal/);
  assert.deepEqual(
    await economicCheck(JSON.stringify({ provinceId: 'آزمایش', modules: ['rewards'] })),
    base,
  );
  const { columns, sql } = await economicCheck(rewarded);
  assert.equal(columns, 8);
  assert.equal(sql.match(/encode\(sha256\(convert_to\(jsonb_agg/g)?.length, columns);
  assert.deepEqual(
    [...sql.matchAll(/FROM public\.(\S+) t WHERE t\.organization_id = tenant/g)].map(
      (match) => match[1],
    ),
    [
      'payment_intent',
      'payment_reconciliation_task',
      'payment_reconciliation_resolution',
      'ledger_entry',
      'reward_source_evaluation',
      'reward_purchase_reservation_detail',
    ],
  );
  assert.match(sql, /t\.trigger_event = 'ORDER_COMPLETED' AND t\.origin = 'EVENT'/);
  assert.match(sql, /t\.outcome = 'NO_RULE' AND cardinality\(t\.rule_ids\) = 0/);
  assert.match(sql, /t\.outcome = 'EVALUATED' AND cardinality\(t\.rule_ids\) > 0/);
  assert.match(sql, /t\.points > 0 AND btrim\(t\.period_key\) <> ''/);
  assert.match(sql, /count\(DISTINCT d\.rule_id\) = cardinality\(t\.rule_ids\)/);
  assert.match(
    sql,
    /d\.organization_id = t\.organization_id AND d\.trigger_event = t\.trigger_event/,
  );
  assert.match(
    sql,
    /d\.source_reference = t\.source_reference AND d\.rule_id = ANY\(t\.rule_ids\)/,
  );
  assert.match(
    sql,
    /e\.organization_id = t\.organization_id AND e\.trigger_event = t\.trigger_event/,
  );
  assert.match(
    sql,
    /e\.source_reference = t\.source_reference AND t\.rule_id = ANY\(e\.rule_ids\)/,
  );
  assert.match(sql, /ORDER BY t\.source_reference COLLATE "C", t\.rule_id COLLATE "C"/);
});

const reconciliationFailure = {
  message: 'Province restore drill failed during payment reconciliation check.',
  provinceFailure: provinceRestoreFailure({
    phase: 'payment reconciliation check',
    database: 'rasta_economic',
  }),
};
const economicFailure = {
  message: 'Province restore drill failed during transaction check.',
  provinceFailure: provinceRestoreFailure({
    phase: 'transaction check',
    database: 'rasta_economic',
  }),
};
const rewardedEvidence = transactions.rasta_economic.map((row, i) => [
  ...row.slice(0, 5),
  String(i).repeat(64),
  String(i + 2).repeat(64),
  ...row.slice(5),
]);

test('only parts with inventory require both owners’ tenant-scoped purchase evidence', async () => {
  for (const source of [
    profile,
    stocked,
    JSON.stringify({ provinceId: 'آزمایش', modules: ['inventory'] }),
  ]) {
    const plan = await provinceBundlePlan({ RASTA_PROVINCE_PROFILE: source });
    assert.ok(!('error' in plan));
    const checks = transactionChecksFor(plan);
    const marketplace = checks.get('rasta_marketplace');
    const inventory = checks.get('rasta_inventory');
    if (source !== stocked) {
      assert.equal(inventory, undefined);
      assert.equal(marketplace?.columns, source === profile ? 6 : undefined);
      continue;
    }
    assert.ok(marketplace && inventory);
    assert.equal(marketplace.columns, 8);
    assert.equal(inventory.columns, 4);
    for (const { sql, columns } of [marketplace, inventory]) {
      assert.equal(sql.match(/encode\(sha256\(convert_to\(jsonb_agg/g)?.length, columns);
      assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|CALL)\b/i);
    }
    assert.match(
      marketplace.sql,
      /o\.organization_id = t\.organization_id AND o\.id = t\.order_id/,
    );
    assert.match(
      marketplace.sql,
      /f\.organization_id = l\.organization_id AND f\.order_id = l\.order_id/,
    );
    assert.match(
      marketplace.sql,
      /o\.receipt_confirmed_at BETWEEN o\.fulfilled_at AND o\.completed_at/,
    );
    assert.match(
      inventory.sql,
      /i\.organization_id = r\.organization_id AND i\.warehouse_id = r\.warehouse_id/,
    );
    assert.match(
      inventory.sql,
      /s\.organization_id = r\.organization_id AND s\.origin_warehouse_id = r\.warehouse_id/,
    );
    assert.match(inventory.sql, /s\.order_reference = r\.order_reference/);
  }
});

test('missing or foreign purchase fingerprints stop recovery before destination startup', async (t) => {
  const { bundle, drill, state } = fixture(t, 'clean', profile, true);
  const trusted = JSON.parse(bundle.restoreManifest);
  /** @type {(string | null)[][]} */
  const marketplace = transactions.rasta_marketplace.map((row, i) =>
    row.toSpliced(-1, 0, 'c'.repeat(64), String(i).repeat(64)),
  );
  const hash = 'a'.repeat(64);
  /** @type {(string | null)[][]} */
  const [a, b] = tenants.map((org, i) => [org, hash, hash, hash, String(1 - i).repeat(64)]);
  let started = false;
  const target = {
    ...drill,
    async startFresh() {
      started = true;
    },
  };
  await assert.rejects(restoreProvinceFixtures({ ...bundle, profile: stocked }, target), {
    message: 'Province restore drill failed during purchase fulfilment check.',
  });
  const [firstBuyer, secondBuyer] = marketplace;
  for (const { phase, inventory = [a, b], purchases = marketplace } of [
    { phase: 'stock reservation check', inventory: null },
    { phase: 'stock reservation check', inventory: [a.with(1, null), b] },
    { phase: 'shipment check', inventory: [a, b.with(3, null)] },
    { phase: 'purchase fulfilment check', inventory: [a.with(-1, b[4]), b] },
    { phase: 'purchase receipt check', purchases: [firstBuyer.with(6, null), secondBuyer] },
    { phase: 'purchase receipt check', purchases: transactions.rasta_marketplace },
    { phase: 'transaction check', purchases: [firstBuyer, secondBuyer.with(-1, null)] },
  ]) {
    const restoreManifest = JSON.stringify({
      ...trusted,
      transactions: {
        ...transactions,
        rasta_marketplace: purchases,
        rasta_inventory: inventory ?? undefined,
      },
    });
    await assert.rejects(
      restoreProvinceFixtures({ ...bundle, profile: stocked, restoreManifest }, target, {
        ...recoveryPlan(stocked),
        requiredRestores: stockedTargets,
      }),
      { message: 'Province restore drill failed during ' + phase + '.' },
    );
  }
  assert.equal(started, false);
  assert.equal(state.calls, 0);
});

test('parts rejects incomplete return evidence and mismatched refund links before startup', async (t) => {
  const { bundle, drill, state } = fixture(t, 'clean', profile, true);
  const trusted = JSON.parse(bundle.restoreManifest);
  const [a, b] = transactions.rasta_marketplace;
  const [x, y] = transactions.rasta_economic;
  let started = false;
  const target = {
    ...drill,
    async startFresh() {
      started = true;
    },
  };
  const preflight = { message: 'Province restore drill failed during preflight.' };
  for (const { changed, expected = preflight } of [
    { changed: { rasta_marketplace: [a.slice(0, 3), b.slice(0, 3)] } },
    { changed: { rasta_marketplace: [a, [...b.slice(0, 4), null, ...b.slice(5)]] } },
    { changed: { rasta_economic: [x.slice(0, 5), y.slice(0, 5)] } },
    { changed: { rasta_economic: [x, [...y.slice(0, -2), null, y.at(-1)]] } },
    { changed: { rasta_economic: [x.with(-1, y[y.length - 1]), y] }, expected: economicFailure },
  ]) {
    const restoreManifest = JSON.stringify({
      ...trusted,
      transactions: { ...transactions, ...changed },
    });
    await assert.rejects(
      restoreProvinceFixtures({ ...bundle, restoreManifest }, target, recoveryPlan(profile)),
      expected,
    );
  }
  assert.equal(started, false);
  assert.equal(state.calls, 0);
});

test('preflight refuses missing or repeated tenant payment evidence before starting either profile', async (t) => {
  for (const source of [profile, rewarded]) {
    const { bundle, drill, state } = fixture(t, 'clean', source, true);
    const trusted = JSON.parse(bundle.restoreManifest);
    const [a, b] = source === rewarded ? rewardedEvidence : transactions.rasta_economic;
    let started = false;
    const target = {
      ...drill,
      async startFresh() {
        started = true;
      },
    };
    for (const evidence of [
      undefined,
      [a],
      [a, a],
      [a, [b[0], null, ...b.slice(2)]],
      [[...a.slice(0, 2), null, ...a.slice(3)], b],
      [a, [...b.slice(0, 3), null, ...b.slice(4)]],
    ]) {
      const restoreManifest = JSON.stringify({
        ...trusted,
        transactions: { ...transactions, rasta_economic: evidence },
      });
      await assert.rejects(
        restoreProvinceFixtures({ ...bundle, restoreManifest }, target, recoveryPlan(source)),
        reconciliationFailure,
      );
    }
    assert.equal(started, false);
    assert.equal(state.calls, 0);
  }
});

test('purchase reward preflight refuses marker-only, payment-only or partial evidence before startup', async (t) => {
  const { bundle, drill, state } = fixture(t, 'clean', rewarded, true);
  const trusted = JSON.parse(bundle.restoreManifest);
  const [a, b] = rewardedEvidence;
  let started = false;
  const target = {
    ...drill,
    async startFresh() {
      started = true;
    },
  };
  await assert.rejects(
    restoreProvinceFixtures({ ...bundle, restoreManifest: trusted.restoreManifest }, target),
    economicFailure,
  );
  for (const evidence of [
    transactions.rasta_economic,
    [a, b.toSpliced(6, 1)],
    [[...a.slice(0, 5), null, ...a.slice(6)], b],
    [a, b.with(6, 'private customer data')],
  ]) {
    const restoreManifest = JSON.stringify({
      ...trusted,
      transactions: { ...transactions, rasta_economic: evidence },
    });
    await assert.rejects(
      restoreProvinceFixtures({ ...bundle, restoreManifest }, target, recoveryPlan(rewarded)),
      economicFailure,
    );
  }
  assert.equal(started, false);
  assert.equal(state.calls, 0);
});

for (const database of ['rasta_marketplace', 'rasta_economic']) {
  test(`initial restore stops on broken return evidence in ${database}`, async (t) => {
    const source = fixture(t, 'clean', profile, true);
    const { run } = source.drill;
    source.drill.run = async (command, args, options) => {
      if (
        options.database === database &&
        typeof options.input === 'string' &&
        options.input.includes('jsonb_agg')
      ) {
        const file = join(source.root, database);
        const data = JSON.parse(readFileSync(file, 'utf8'));
        if (database === 'rasta_marketplace')
          data.records[0][3].orderLineId = data.records[1][1].id;
        else data.records[0].pop();
        writeFileSync(file, JSON.stringify(data));
      }
      return run(command, args, options);
    };
    await assert.rejects(disposable(source).restore(recoveryPlan(profile)), {
      message: economicFailure.message,
      provinceFailure: provinceRestoreFailure({ phase: 'transaction check', database }),
    });
    assert.deepEqual(source.state.restores, databases.slice(0, databases.indexOf(database) + 1));
  });
}

test('purchase reward readback stops at the economic database when only one tenant lacks details', async (t) => {
  const source = fixture(t, 'clean', rewarded, true);
  source.bundle.restoreManifest = JSON.stringify({
    ...JSON.parse(source.bundle.restoreManifest),
    transactions: { ...transactions, rasta_economic: rewardedEvidence },
  });
  const { sql } = await economicCheck(rewarded);
  const { run } = source.drill;
  let queried = false;
  source.drill.run = async (command, args, options) => {
    if (options.database !== 'rasta_economic' || options.input !== sql)
      return run(command, args, options);
    assert.equal(options.privateOutput, true);
    queried = true;
    const [a, b] = rewardedEvidence;
    return JSON.stringify([options.database, [a, [...b.slice(0, 6), null, ...b.slice(7)]]]);
  };
  await assert.rejects(disposable(source).restore(recoveryPlan(rewarded)), economicFailure);
  assert.ok(queried);
  assert.deepEqual(
    source.state.restores,
    databases.slice(0, databases.indexOf('rasta_economic') + 1),
  );
});

const saleEndpoint = 'insurance:new-sale:fixture:v1';
const renewalEndpoint = 'insurance:renewal:fixture:v1';
const insuranceEndpoints = [saleEndpoint, renewalEndpoint];
const firstSaleAssets = tenants.map((organizationId, i) => ({
  organizationId,
  id: 'first-sale-' + i,
  ownershipGeneration: i + 1,
  name: 'private-machine-' + i,
}));

function insuranceAttempts() {
  return [...insuranceAttemptsFor('v2'), ...insuranceAttemptsFor('v3')];
}

/**
 * @param {'v2' | 'v3' | 'unfinished'} kind
 * @returns {Array<{
 *   organization_id: string, endpoint: string, key: string, request_hash: string,
 *   created_at: string, expires_at: string, claim_token: string,
 *   state: 'COMPLETED' | 'IN_PROGRESS', response_status: 200 | null,
 *   response_body: {status: string, reference?: string} | null
 * }>}
 */
function insuranceAttemptsFor(kind) {
  /** @param {unknown} value */
  const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const reviewed = kind !== 'v2';
  const statuses = kind === 'unfinished' ? ['IN_PROGRESS'] : ['SIMULATED', 'TIMED_OUT'];
  if (kind === 'v3') statuses.push('UNVERIFIED');
  return tenants.flatMap((organizationId, tenant) =>
    insuranceEndpoints.flatMap((endpoint, endpointId) =>
      statuses.map((status, index) => {
        const renewal = endpoint === renewalEndpoint;
        // Reuse the same input key across tenants and endpoints, then scope each digest.
        const key = hash({ key: (reviewed ? 'reviewed-' : 'drill-') + status, organizationId });
        // Opaque fixture bytes stand in for the store's protected amounts.
        const offer = reviewed
          ? Buffer.alloc(
              44,
              Buffer.from([0xfb, 0xff, tenant, endpointId, index, Number(kind === 'unfinished')]),
            ).toString('base64url')
          : undefined;
        const requestHash = hash({ endpoint, key });
        const firstSale = !renewal && kind === 'unfinished' ? firstSaleAssets[tenant] : undefined;
        const tag = hash({
          assetId: firstSale?.id ?? 'asset-' + tenant,
          key,
          ownershipBinding: 'generation-' + (firstSale?.ownershipGeneration ?? tenant),
          renewalPolicyId: renewal ? 'policy-' + tenant : undefined,
          userId: 'user-' + tenant,
        });
        // A priced renewal also binds the adapter review to the ownership receipt.
        const recoveryTag =
          reviewed && renewal ? hash({ receiptBinding: 'receipt-' + tenant, tag }) : tag;
        const scope = {
          organization_id: organizationId,
          endpoint,
          key,
          request_hash: requestHash,
          created_at: '2026-12-01T00:00:00.000Z',
          expires_at: '9999-12-31T23:59:59.999Z',
        };
        if (status === 'IN_PROGRESS') {
          const nonce = '00000000-0000-4000-8000-0000000000' + tenant + endpointId;
          return {
            ...scope,
            claim_token: `v3.${recoveryTag}.${offer}.${nonce}`,
            state: 'IN_PROGRESS',
            response_status: null,
            response_body: null,
          };
        }
        const outcome =
          status === 'SIMULATED'
            ? {
                reference:
                  'SIM-00000000-0000-4000-8000-000000000' + tenant + endpointId + Number(reviewed),
                status,
              }
            : { status };
        const seal = hash({
          endpoint,
          key,
          offer,
          organizationId,
          outcome,
          recoveryTag,
          ...(renewal ? { renewal: true } : {}),
          requestHash,
          responseStatus: 200,
        });
        return {
          ...scope,
          claim_token: offer ? `v3.${recoveryTag}.${offer}.${seal}` : `v2.${recoveryTag}.${seal}`,
          state: 'COMPLETED',
          response_status: 200,
          response_body: outcome,
        };
      }),
    ),
  );
}

function claimReceipts() {
  return tenants.map((org, i) => claimSubmissionReceipt(org, 'claim-' + i));
}

/** @param {string} sql @param {TestRow[][]} rows @param {unknown[]} attempts @param {unknown[]} [receipts] */
function insuranceReadback(sql, rows, attempts, receipts = []) {
  // Run both correlated queries over the same idempotency rows. SQLite supplies
  // equivalents for PostgreSQL JSON, UTC fixture timestamps, collation and bool_and.
  /** @param {'policy' | 'claim'} table @returns {string} */
  function expression(table) {
    const end = sql.indexOf(' END\n     FROM public.insurance_' + table + ' t');
    const start = sql.lastIndexOf('encode(sha256(', end);
    assert.ok(start >= 0 && end > start);
    return sql
      .slice(start, end)
      .replace(
        'encode(sha256(convert_to(jsonb_agg(to_jsonb(t) ORDER BY t.id COLLATE "C")::text',
        'sha256($' + table,
      )
      .replace(", 'UTF8')), 'hex')", ')')
      .replaceAll(/i\.(\w+)/g, "(i.value ->> '$1')")
      .replace('public.idempotency_key i', 'json_each($attempts) i')
      .replace('public.insurance_claim c', 'json_each($claims) c')
      .replace('c.organization_id', "(c.value ->> 'organizationId')")
      .replaceAll('c.id', "(c.value ->> 'id')")
      .replace('c.created_at', "(c.value ->> 'createdAt')")
      .replace('jsonb_build_object(', 'json_object(')
      .replace('jsonb_agg(to_jsonb(i)', 'json_group_array(json(i.value)')
      .replace('::text', '')
      .replaceAll('COLLATE "C"', 'COLLATE BINARY')
      .replace('bool_and(', 'min(')
      .replaceAll(' ~ ', ' REGEXP ');
  }
  const db = new DatabaseSync(':memory:');
  try {
    db.function('sha256', (value) =>
      typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null,
    );
    db.function('regexp', (pattern, value) =>
      Number(typeof value === 'string' && new RegExp(String(pattern)).test(value)),
    );
    db.function('to_char', (instant, format) => {
      assert.equal(format, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
      return instant;
    });
    // Expose both tables so a policy-only filter would silently omit first-sale assets.
    const query = db.prepare(`WITH asset AS (
        SELECT value AS original, value ->> 'id' AS id, value ->> 'organizationId' AS organization_id
        FROM json_each($assets)
      ), insurance_policy AS (
        SELECT value ->> 'assetId' AS asset_id, value ->> 'organizationId' AS organization_id
        FROM json_each($policies)
      )
      SELECT ${expression('policy')} AS policy, ${expression('claim')} AS claim,
             ${fixtureAggregate(sql, 'asset')} AS assets
      FROM (SELECT $org AS tenant)`);
    return fingerprints(rows).map(([org, , , documents], index) => {
      const pin = query.get({
        org,
        assets: JSON.stringify(rows.flatMap((row) => row.slice(3))),
        policies: JSON.stringify(rows.map(([policy]) => policy)),
        policy: JSON.stringify([rows[index][0]]),
        claim: JSON.stringify([rows[index][1]]),
        claims: JSON.stringify(rows.map(([, claim]) => claim)),
        attempts: JSON.stringify([...attempts, ...receipts]),
      });
      assert.ok(pin);
      assert.ok(typeof pin.policy === 'string' || pin.policy === null);
      assert.ok(typeof pin.claim === 'string' || pin.claim === null);
      assert.ok(typeof pin.assets === 'string' || pin.assets === null);
      return [org, pin.policy, pin.claim, documents, pin.assets];
    });
  } finally {
    db.close();
  }
}

const insuranceFailure = {
  message: 'Province restore drill failed during insurance evidence check.',
  provinceFailure: provinceRestoreFailure({
    phase: 'insurance evidence check',
    database: 'rasta_asset',
  }),
};

test('insurance preflight requires trusted policy, claim, document and asset evidence for each tenant before startup', async (t) => {
  const { bundle, drill, state } = fixture(t, 'clean', insured, true);
  const trusted = JSON.parse(bundle.restoreManifest);
  /** @type {(string | null)[][]} */
  const [a, b] = tenants.map((tenant, i) => [
    tenant,
    String(i).repeat(64),
    String(i + 2).repeat(64),
    String(i + 4).repeat(64),
    String(i + 6).repeat(64),
  ]);
  let started = false;
  const target = {
    ...drill,
    async startFresh() {
      started = true;
    },
  };
  for (const evidence of [
    undefined,
    [a],
    [b, a],
    [a, a],
    [a, b.with(1, null)],
    [a.with(2, null), b],
    [a, b.with(2, 'private claim data')],
    [a.slice(0, 3), b.slice(0, 3)],
    [a, b.slice(0, 3)],
    [a.with(3, null), b],
    [a, b.with(3, 'private document data')],
    [a.slice(0, 4), b.slice(0, 4)],
    [a, b.slice(0, 4)],
    [a.with(4, null), b],
    [a, b.with(4, 'private asset data')],
    [a, [...b, b[2]]],
  ]) {
    const restoreManifest = JSON.stringify({
      ...trusted,
      transactions: { ...transactions, rasta_asset: evidence },
    });
    await assert.rejects(
      restoreProvinceFixtures({ ...bundle, restoreManifest }, target, recoveryPlan(insured)),
      insuranceFailure,
    );
  }
  await assert.rejects(
    restoreProvinceFixtures({ ...bundle, restoreManifest: trusted.restoreManifest }, target),
    insuranceFailure,
  );
  assert.equal(started, false);
  assert.equal(state.calls, 0);
});

function insuranceTables() {
  const policies = tenants.map((organizationId, i) => [
    {
      organizationId,
      id: 'policy-' + i,
      assetId: 'asset-' + i,
      ownershipGeneration: 0,
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2027-01-01T00:00:00.000Z',
    },
    {
      organizationId,
      id: 'claim-' + i,
      assetId: 'asset-' + i,
      policyId: 'policy-' + i,
      createdAt: '2026-12-01T00:00:00.123Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
    },
    {
      organizationId,
      id: 'attachment-' + i,
      assetId: 'asset-' + i,
      claimId: 'claim-' + i,
      documentId: 'document-' + i,
      documentRemovedAt: i === 0 ? null : '2026-12-02T12:00:00.123Z',
    },
    firstSaleAssets[i],
    { organizationId, id: 'asset-' + i, ownershipGeneration: 0, name: 'machine-' + i },
  ]);
  return { ...records, rasta_asset: policies };
}

test('insurance pins cover ordered sale and renewal attempts only for the matching tenant', () => {
  const check = TRANSACTION_CHECKS.get('rasta_asset');
  assert.ok(check);
  const tables = insuranceTables();
  const attempts = insuranceAttempts();
  const trusted = transactionEvidence(tables, attempts).rasta_asset;
  /** @param {unknown[]} rows */
  const read = (rows) => insuranceReadback(check.sql, tables.rasta_asset, rows);
  assert.deepEqual(
    read([
      ...attempts.toReversed(),
      { ...attempts[0], organization_id: 'unrelated', claim_token: null },
      { ...attempts[4], endpoint: 'POST /v1/assets', claim_token: null },
    ]),
    trusted,
  );

  for (const [index, attempt] of attempts.entries()) {
    const tenant = tenants.indexOf(attempt.organization_id);
    const other = 1 - tenant;
    const reduced = read(attempts.toSpliced(index, 1));
    assert.notEqual(reduced[tenant][1], trusted[tenant][1]);
    assert.deepEqual(reduced[other], trusted[other]);
    const remaining = attempts.filter(
      (row) => row.organization_id !== attempt.organization_id || row.endpoint !== attempt.endpoint,
    );
    assert.equal(read(remaining)[tenant][1], null);
    for (const change of [
      { claim_token: null },
      { claim_token: attempt.claim_token.split('.')[2] },
      { claim_token: attempt.claim_token.slice(0, -1) },
      { key: '' },
      { request_hash: null },
      { response_status: null },
      { response_body: {} },
      { state: 'IN_PROGRESS' },
    ]) {
      const damaged = read(attempts.map((row) => (row === attempt ? { ...row, ...change } : row)));
      assert.equal(damaged[tenant][1], null);
      assert.deepEqual(damaged[other], trusted[other]);
    }
  }
});

test('claim pins cover only retained completed submissions, ordered by key within each tenant', () => {
  const check = TRANSACTION_CHECKS.get('rasta_asset');
  assert.ok(check);
  assert.ok(check.sql.includes("i.endpoint = 'POST /v1/assets/{id}/insurance-claims'"));
  const tables = insuranceTables();
  const attempts = insuranceAttempts();
  const [a, b] = claimReceipts();
  const second = { ...a, key: 'Second-submission' };
  const trusted = transactionEvidence(tables, attempts, [a, b, second]).rasta_asset;
  /** @param {unknown[]} receipts */
  const read = (receipts) => insuranceReadback(check.sql, tables.rasta_asset, attempts, receipts);
  assert.deepEqual(
    read([
      b,
      a,
      second,
      { ...a, organization_id: 'unrelated', response_body: null },
      { ...b, endpoint: 'POST /v1/assets', response_body: null },
      { ...a, key: 'lease-key', state: 'IN_PROGRESS', response_status: null, response_body: null },
    ]),
    trusted,
  );
  const pruned = read([]);
  assert.deepEqual(pruned, transactionEvidence(tables, attempts, []).rasta_asset);
  assert.notEqual(pruned[0][2], trusted[0][2]);
  assert.deepEqual(read([a, second]), [trusted[0], pruned[1]]);
  const claimOnly = createHash('sha256')
    .update(JSON.stringify([tables.rasta_asset[0][1]]))
    .digest('hex');
  assert.notEqual(pruned[0][2], claimOnly);
  for (const change of [
    { key: '' },
    { claim_token: null },
    { claim_token: a.claim_token.slice(1) },
    { request_hash: null },
    { response_status: 200 },
    { response_body: b.response_body },
    { response_body: { ...a.response_body, createdAt: a.created_at } },
    { response_body: { ...a.response_body, updatedAt: null } },
    { response_body: { ...a.response_body, extra: true } },
  ]) {
    const damaged = read([{ ...a, ...change }, b, second]);
    assert.equal(damaged[0][2], null);
    assert.deepEqual(damaged[1], trusted[1]);
  }
  for (const rows of [
    [a, b],
    [{ ...a, key: 'other-submission' }, b, second],
    [{ ...a, request_hash: b.request_hash }, b, second],
    [{ ...a, claim_token: b.claim_token }, b, second],
    [{ ...a, expires_at: '2026-12-02T00:00:00.457Z' }, b, second],
  ]) {
    const damaged = read(rows);
    assert.notEqual(damaged[0][2], trusted[0][2]);
    assert.deepEqual(damaged[0].with(2, trusted[0][2]), trusted[0]);
    assert.deepEqual(damaged[1], trusted[1]);
  }
});

test('completed priced sales and renewals require seals with or without legacy claims', () => {
  const check = TRANSACTION_CHECKS.get('rasta_asset');
  assert.ok(check);
  const tables = insuranceTables();
  const legacy = insuranceAttemptsFor('v2');
  const priced = insuranceAttemptsFor('v3');
  /** @param {typeof legacy} rows */
  const read = (rows) => insuranceReadback(check.sql, tables.rasta_asset, rows);
  assert.deepEqual(read(legacy), transactionEvidence(tables, legacy).rasta_asset);
  assert.deepEqual(read(priced), transactionEvidence(tables, priced).rasta_asset);
  for (const endpoint of insuranceEndpoints) {
    const [attempt, other] = priced.filter((row) => row.endpoint === endpoint);
    const [, tag, offer, seal] = attempt.claim_token.split('.');
    const mixed = [...legacy, attempt];
    const trusted = transactionEvidence(tables, mixed).rasta_asset;
    assert.deepEqual(read(mixed), trusted);

    // Both endpoints share the wire format. Relabeling still breaks the pinned identity.
    for (const change of [
      { endpoint: endpoint === saleEndpoint ? renewalEndpoint : saleEndpoint },
      { claim_token: attempt.claim_token.replace(offer, other.claim_token.split('.')[2]) },
    ]) {
      const altered = read([...legacy, { ...attempt, ...change }]);
      assert.match(altered[0][1] ?? '', /^[0-9a-f]{64}$/);
      assert.notEqual(altered[0][1], trusted[0][1]);
      assert.deepEqual(altered[1], trusted[1]);
    }

    for (const change of [
      { claim_token: seal },
      { claim_token: `v4.${tag}.${offer}.${seal}` },
      { claim_token: `v3.${tag.slice(1)}.${offer}.${seal}` },
      { claim_token: `v3.G${tag.slice(1)}.${offer}.${seal}` },
      { claim_token: `v3.${tag}.${seal}` },
      { claim_token: `v3.${tag}.${offer.slice(1)}.${seal}` },
      { claim_token: `v3.${tag}.${offer}A.${seal}` },
      { claim_token: `v3.${tag}./${offer.slice(1)}.${seal}` },
      { claim_token: `v3.${tag}.${offer.slice(1)}=.${seal}` },
      { claim_token: `v3.${tag}.${offer.slice(0, -1)}B.${seal}` },
      { claim_token: `v3.${tag}.${offer}.00000000-0000-4000-8000-000000000000` },
      { claim_token: `v3.${tag}.${offer}.g${seal.slice(1)}` },
      { claim_token: `${attempt.claim_token}.extra` },
    ]) {
      const damaged = read([...legacy, { ...attempt, ...change }]);
      assert.equal(damaged[0][1], null);
      assert.deepEqual(damaged[1], trusted[1]);
    }
  }
});

test('unfinished sales and renewals never substitute for either completed endpoint per tenant', () => {
  const check = TRANSACTION_CHECKS.get('rasta_asset');
  assert.ok(check);
  const tables = insuranceTables();
  const completed = insuranceAttempts();
  const unfinished = insuranceAttemptsFor('unfinished');
  const attempts = [...completed, ...unfinished];
  const trusted = transactionEvidence(tables, attempts).rasta_asset;
  /** @param {unknown[]} rows */
  const read = (rows) => insuranceReadback(check.sql, tables.rasta_asset, rows);
  assert.deepEqual(
    read([
      ...attempts.toReversed(),
      { ...unfinished[0], organization_id: 'unrelated', claim_token: null },
      { ...unfinished[1], endpoint: 'POST /v1/assets', claim_token: null },
    ]),
    trusted,
  );
  for (const attempt of unfinished) {
    const tenant = tenants.indexOf(attempt.organization_id);
    const other = 1 - tenant;
    const remaining = completed.filter(
      (row) => row.organization_id !== attempt.organization_id || row.endpoint !== attempt.endpoint,
    );
    const missing = read([...remaining, ...unfinished]);
    assert.equal(missing[tenant][1], null);
    assert.deepEqual(missing[other], trusted[other]);
    const [, tag, offer, nonce] = attempt.claim_token.split('.');
    for (const change of [
      { key: null },
      { request_hash: 'invalid' },
      { claim_token: null },
      { claim_token: nonce },
      { claim_token: `v2.${tag}.${nonce}` },
      { claim_token: `v3.${tag.slice(1)}.${offer}.${nonce}` },
      { claim_token: `v3.${tag}.${offer.slice(1)}.${nonce}` },
      { claim_token: `v3.${tag}./${offer.slice(1)}.${nonce}` },
      { claim_token: `v3.${tag}.${offer.slice(0, -1)}B.${nonce}` },
      { claim_token: `v3.${tag}.${offer}.${attempt.request_hash}` },
      { claim_token: attempt.claim_token.replace('-4000-', '-1000-') },
      { claim_token: attempt.claim_token.replace('-8000-', '-c000-') },
      { claim_token: attempt.claim_token + '.extra' },
      { state: null },
      { response_status: 200 },
      { response_body: { status: 'SIMULATED' } },
      { state: 'COMPLETED', response_status: 200, response_body: { status: 'TIMED_OUT' } },
    ]) {
      const damaged = read(attempts.map((row) => (row === attempt ? { ...row, ...change } : row)));
      assert.equal(damaged[tenant][1], null);
      assert.deepEqual(damaged[other], trusted[other]);
    }
  }
});

test('policy-only pins cannot authorize a restore with unverified insurance attempts', async (t) => {
  const tables = insuranceTables();
  const source = fixture(t, 'clean', insured, true, tables);
  const trusted = JSON.parse(source.bundle.restoreManifest);
  for (const [i, row] of fingerprints(tables.rasta_asset).entries())
    trusted.transactions.rasta_asset[i][1] = row[1];
  source.bundle.restoreManifest = JSON.stringify(trusted);
  await assert.rejects(disposable(source).restore(recoveryPlan(insured)), insuranceFailure);
  assert.deepEqual(source.state.restores, ['rasta_asset']);
});

/** @param {unknown} error @returns {true} */
function privateClaimFailure(error) {
  assert.ok(error instanceof Error && 'provinceFailure' in error && !('cause' in error));
  assert.equal(error.message, insuranceFailure.message);
  assert.deepEqual(error.provinceFailure, insuranceFailure.provinceFailure);
  assert.doesNotMatch(
    JSON.stringify(error),
    /fixture-submission|claim-v1|claim-[01]|first-sale-|private-machine-|ownershipGeneration|ORG-DRILL-|2026-|[0-9a-f]{64}|response_body|IN_PROGRESS|SIM-|TIMED_OUT|UNVERIFIED|[A-Za-z0-9_-]{59}|[0-9a-f-]{36}/,
  );
  return true;
}

/** @param {ReturnType<typeof insuranceAttempts>} attempts */
function* alteredInsuranceAttempts(attempts) {
  for (const state of ['COMPLETED', 'IN_PROGRESS']) {
    const priced = attempts.filter(
      (row) => row.state === state && row.claim_token.startsWith('v3.'),
    );
    for (const endpoint of insuranceEndpoints) {
      const [a, b] = tenants.map((org) => {
        const row = priced.find((r) => r.organization_id === org && r.endpoint === endpoint);
        assert.ok(row);
        return row;
      });
      const [, tag, offer, sealOrNonce] = a.claim_token.split('.');
      const [, otherTag, otherOffer, otherSealOrNonce] = b.claim_token.split('.');
      /** @param {string} claim_token */
      const replaceToken = (claim_token) =>
        attempts.with(attempts.indexOf(a), { ...a, claim_token });
      yield attempts.filter((row) => row !== a);
      yield attempts.with(attempts.indexOf(b), { ...b, request_hash: a.request_hash });
      yield replaceToken(a.claim_token.replace(tag, otherTag));
      yield replaceToken(a.claim_token.replace(offer, otherOffer));
      yield replaceToken(a.claim_token.replace(sealOrNonce, otherSealOrNonce));
      yield attempts
        .with(attempts.indexOf(a), { ...a, organization_id: b.organization_id })
        .with(attempts.indexOf(b), { ...b, organization_id: a.organization_id });
    }
    // Switch endpoints in pairs so the tenant, endpoint and key still form a unique tuple.
    for (const org of tenants) {
      yield attempts.map((row) =>
        row.organization_id === org && priced.includes(row)
          ? { ...row, endpoint: row.endpoint === saleEndpoint ? renewalEndpoint : saleEndpoint }
          : row,
      );
    }
  }
}

test('disposable restore preserves priced and unfinished sales and renewals and rejects tampering without replay', async (t) => {
  const tables = insuranceTables();
  const attempts = [...insuranceAttempts(), ...insuranceAttemptsFor('unfinished')];
  /** @param {typeof attempts} rows */
  const snapshot = (rows) => fixture(t, 'clean', insured, true, tables, claimReceipts(), rows);
  const source = snapshot(attempts);
  const restored = await disposable(source).restore(recoveryPlan(insured));
  const file = join(source.root, 'rasta_asset');
  const raw = readFileSync(file, 'utf8');
  const original = JSON.parse(raw);
  assert.deepEqual(original.attempts, attempts);
  await restored.recheck('insurance');
  await restored.recheck();
  assert.equal(readFileSync(file, 'utf8'), raw);

  for (const rows of alteredInsuranceAttempts(attempts)) {
    // Repack the altered archive but keep the independently pinned transaction evidence.
    const changed = snapshot(rows);
    const manifest = JSON.parse(changed.bundle.restoreManifest);
    manifest.transactions.rasta_asset = JSON.parse(
      source.bundle.restoreManifest,
    ).transactions.rasta_asset;
    changed.bundle.restoreManifest = JSON.stringify(manifest);
    await assert.rejects(disposable(changed).restore(recoveryPlan(insured)), privateClaimFailure);
    assert.deepEqual(changed.state.restores, ['rasta_asset']);

    const altered = JSON.stringify({ ...original, attempts: rows });
    writeFileSync(file, altered);
    const before = source.state.calls;
    for (const scope of /** @type {const} */ (['insurance', undefined]))
      await assert.rejects(restored.recheck(scope), privateClaimFailure);
    assert.equal(source.state.calls - before, 6);
    assert.equal(readFileSync(file, 'utf8'), altered);
    assert.deepEqual(source.state.restores, databases);
  }
});

test('pending first sales pin assets without policies at restore and both rechecks', async (t) => {
  const check = TRANSACTION_CHECKS.get('rasta_asset');
  assert.ok(check);
  const tables = insuranceTables();
  const attempts = [...insuranceAttempts(), ...insuranceAttemptsFor('unfinished')];
  const receipts = claimReceipts();
  /** @param {TestRow[][]} rows */
  const snapshot = (rows) =>
    fixture(t, 'clean', insured, true, { ...tables, rasta_asset: rows }, receipts, attempts);
  const source = snapshot(tables.rasta_asset);
  const trusted = JSON.parse(source.bundle.restoreManifest).transactions.rasta_asset;
  const reordered = tables.rasta_asset.map(([policy, claim, document, ...assets]) => [
    policy,
    claim,
    document,
    ...assets.reverse(),
  ]);
  reordered[0].push({ ...firstSaleAssets[0], organizationId: 'unrelated', id: 'unrelated-asset' });
  assert.deepEqual(insuranceReadback(check.sql, reordered, attempts, receipts), trusted);
  const restored = await disposable(source).restore(recoveryPlan(insured));
  const file = join(source.root, 'rasta_asset');
  const raw = readFileSync(file, 'utf8');
  const original = JSON.parse(raw);
  assert.deepEqual(original.attempts, attempts);
  await restored.recheck('insurance');
  await restored.recheck();
  assert.equal(readFileSync(file, 'utf8'), raw);

  for (const [tenant, asset] of firstSaleAssets.entries()) {
    const rows = tables.rasta_asset[tenant];
    assert.ok(rows.every((row) => !('assetId' in row) || row.assetId !== asset.id));
    for (const damaged of [
      rows.filter((row) => row.id !== asset.id),
      rows.map((row) =>
        row.id === asset.id
          ? { ...asset, ownershipGeneration: asset.ownershipGeneration + 1 }
          : row,
      ),
    ]) {
      const records = tables.rasta_asset.with(tenant, damaged);
      const pins = insuranceReadback(check.sql, records, attempts, receipts);
      assert.deepEqual(pins[1 - tenant], trusted[1 - tenant]);
      assert.deepEqual(pins[tenant].slice(0, 4), trusted[tenant].slice(0, 4));
      assert.match(pins[tenant][4] ?? '', /^[0-9a-f]{64}$/);
      assert.notEqual(pins[tenant][4], trusted[tenant][4]);

      // The archive is internally consistent. Only the original asset pin can reject it.
      const changed = snapshot(records);
      const manifest = JSON.parse(changed.bundle.restoreManifest);
      manifest.transactions.rasta_asset = trusted;
      changed.bundle.restoreManifest = JSON.stringify(manifest);
      await assert.rejects(disposable(changed).restore(recoveryPlan(insured)), privateClaimFailure);
      assert.deepEqual(changed.state.restores, ['rasta_asset']);

      const altered = JSON.stringify({ ...original, records });
      writeFileSync(file, altered);
      for (const scope of /** @type {const} */ (['insurance', undefined]))
        await assert.rejects(restored.recheck(scope), privateClaimFailure);
      assert.equal(readFileSync(file, 'utf8'), altered);
      assert.deepEqual(source.state.restores, databases);
    }
  }
});

test('unchanged claims cannot mask missing or cross-tenant submission receipts at restore or recheck', async (t) => {
  const tables = insuranceTables();
  const [a, b] = claimReceipts();
  const source = fixture(t, 'clean', insured, true, tables);
  const restored = await disposable(source).restore(recoveryPlan(insured));
  const file = join(source.root, 'rasta_asset');
  const original = JSON.parse(readFileSync(file, 'utf8'));
  await restored.recheck('insurance');
  for (const receipts of [
    [b],
    [{ ...b, organization_id: a.organization_id }, b],
    [{ ...a, claim_token: b.claim_token }, b],
  ]) {
    const changed = fixture(t, 'clean', insured, true, tables, receipts);
    const manifest = JSON.parse(changed.bundle.restoreManifest);
    manifest.transactions.rasta_asset = JSON.parse(
      source.bundle.restoreManifest,
    ).transactions.rasta_asset;
    changed.bundle.restoreManifest = JSON.stringify(manifest);
    await assert.rejects(disposable(changed).restore(recoveryPlan(insured)), privateClaimFailure);
    assert.deepEqual(changed.state.restores, ['rasta_asset']);
    const raw = JSON.stringify({ ...original, receipts });
    writeFileSync(file, raw);
    for (const scope of /** @type {const} */ (['insurance', undefined]))
      await assert.rejects(restored.recheck(scope), privateClaimFailure);
    assert.ok(readFileSync(file, 'utf8') === raw);
    assert.deepEqual(source.state.restores, databases);
  }
  const pruned = fixture(t, 'clean', insured, true, tables, []);
  const afterRetention = await disposable(pruned).restore(recoveryPlan(insured));
  await afterRetention.recheck('insurance');
});

test('insurance rechecks reject missing or swapped recovery bindings privately without redispatch', async (t) => {
  const source = fixture(t, 'clean', insured, true, insuranceTables());
  const restored = await disposable(source).restore(recoveryPlan(insured));
  const file = join(source.root, 'rasta_asset');
  const original = JSON.parse(readFileSync(file, 'utf8'));
  const attempts = insuranceAttempts();
  const reviewed = attempts.findIndex((row) => row.claim_token.startsWith('v3.'));
  const sale = attempts[reviewed];
  const offer = sale.claim_token.split('.')[2];
  /** @param {number} left @param {number} right */
  function swapTags(left, right) {
    const rows = structuredClone(attempts);
    const a = rows[left].claim_token.split('.');
    const b = rows[right].claim_token.split('.');
    [a[1], b[1]] = [b[1], a[1]];
    rows[left].claim_token = a.join('.');
    rows[right].claim_token = b.join('.');
    return rows;
  }
  for (const changed of [
    attempts.toSpliced(1, 1),
    attempts.with(6, { ...attempts[6], claim_token: '' }),
    swapTags(0, 2), // simulated sale and renewal with the same key
    swapTags(1, 5), // timed-out sales across tenants
    swapTags(3, 7), // timed-out renewals across tenants
    attempts.with(reviewed, { ...sale, endpoint: renewalEndpoint }),
    attempts.with(reviewed, {
      ...sale,
      claim_token: sale.claim_token.replace(offer, offer.slice(1)),
    }),
    attempts.with(reviewed, {
      ...sale,
      claim_token: sale.claim_token.replace(offer, 'A'.repeat(59)),
    }),
    attempts.with(4, { ...attempts[4], request_hash: attempts[5].request_hash }),
    attempts.with(2, { ...attempts[2], response_body: attempts[6].response_body }),
    attempts.with(7, { ...attempts[7], response_body: attempts[6].response_body }),
  ]) {
    const raw = JSON.stringify({ ...original, attempts: changed });
    writeFileSync(file, raw);
    const before = source.state.calls;
    for (const scope of /** @type {const} */ (['insurance', undefined])) {
      await assert.rejects(restored.recheck(scope), (error) => {
        assert.ok(error instanceof Error && 'provinceFailure' in error);
        assert.equal(error.message, insuranceFailure.message);
        assert.deepEqual(error.provinceFailure, insuranceFailure.provinceFailure);
        assert.doesNotMatch(
          error.message + JSON.stringify(error),
          /ORG-DRILL-|SIM-|TIMED_OUT|[0-9a-f]{64}|[A-Za-z0-9_-]{58}/,
        );
        return true;
      });
    }
    // Both passes stop at the first database after inventory, markers and the private SELECT.
    assert.equal(source.state.calls - before, 6);
    assert.deepEqual(source.state.restores, databases);
    assert.ok(readFileSync(file, 'utf8') === raw);
  }
});

test('intact insurance passes both readbacks and swapped policy, claim, document or asset fingerprints stop the first with private guidance', async (t) => {
  const tables = insuranceTables();
  const intact = fixture(t, 'clean', insured, true, tables);
  const restored = await disposable(intact).restore(recoveryPlan(insured));
  await restored.recheck();
  assert.deepEqual(intact.state.readbacks, [...databases, ...databases]);
  const beforeInsuranceCheck = intact.state.readbacks.length;
  await restored.recheck('insurance');
  assert.deepEqual(intact.state.readbacks.slice(beforeInsuranceCheck), ['rasta_asset']);

  for (const column of [1, 2, 3, 4]) {
    const source = fixture(t, 'clean', insured, true, tables);
    const trusted = JSON.parse(source.bundle.restoreManifest);
    const [a, b] = trusted.transactions.rasta_asset;
    [a[column], b[column]] = [b[column], a[column]];
    source.bundle.restoreManifest = JSON.stringify(trusted);
    await assert.rejects(disposable(source).restore(recoveryPlan(insured)), insuranceFailure);
    assert.deepEqual(source.state.restores, ['rasta_asset']);
  }
  const { steps, database } = insuranceFailure.provinceFailure;
  assert.equal(database, 'rasta_asset');
  const guidance = steps.join(' ');
  assert.match(guidance, /missing or swapped insurance policy and claim/);
  assert.match(guidance, /sale and renewal idempotency records and recovery bindings/);
  assert.match(guidance, /Keep unfinished sales unresolved\. They do not prove issuance\./);
  assert.match(guidance, /Keep unfinished renewals unresolved/);
  assert.match(guidance, /completed evidence for both endpoints in each tenant/);
  assert.match(guidance, /claim submission receipts retained at snapshot time/);
  assert.match(guidance, /Never resubmit a request, even after a timeout/);
  assert.match(guidance, /claim document fingerprints, including removal timestamps/);
  assert.match(guidance, /referenced asset fingerprints, owners and ownership generations/);
  assert.match(guidance, /Include all tenant assets, even those without a policy/);
  assert.match(guidance, /same tenant and asset/);
  assert.match(guidance, /fresh empty isolated target/);
  assert.doesNotMatch(
    guidance,
    /ORG-DRILL-|policy-[01]|claim-[01]|asset-[01]|machine-|attachment-|document-|2026-|[0-9a-f]{64}/,
  );
});

/** @param {import('node:test').TestContext} t @param {string} source @param {typeof requiredRestores} [targets] */
async function offlineRestore(t, source, targets = requiredRestores) {
  const root = mkdtempSync(join(process.cwd(), '.province-drill-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapter = await offlineRecovery(root, source, revision);
  const restored = await adapter.restore({ ...recoveryPlan(source), requiredRestores: targets });
  assert.deepEqual(
    restored.databases,
    targets.map(({ database }) => database),
  );
  await restored.recheck();
  return {
    restored,
    file: join(root, 'restored', 'rasta_asset', 'rows.json'),
    supplierFile: join(root, 'restored', 'rasta_supplier', 'rows.json'),
    marketplaceFile: join(root, 'restored', 'rasta_marketplace', 'rows.json'),
    inventoryFile: join(root, 'restored', 'rasta_inventory', 'rows.json'),
    procurementFile: join(root, 'restored', 'rasta_procurement', 'rows.json'),
    economicFile: join(root, 'restored', 'rasta_economic', 'rows.json'),
  };
}

const privateSupplierEvidence =
  /declaration-[01]|registrar-[01]|declaredBy|declaredAt|WORKSHOP_SERVICE|CONTRACTING|GOODS_SUPPLY|reviewer-[01]|applicant-[01]|qualification-[01]|pending-|submittedBy|submittedAt|submittedCorrelationId|درخواست آزمایشی|یادداشت خصوصی|نقص مدرک|decisionNote|decidedBy|attachment-[01]|private-document-|برچسب خصوصی|documentId|attachedBy|attachedAt|suspension-[01]|suspender-[01]|reinstater-[01]|دلیل خصوصی|توضیح خصوصی|suspendedBy|reinstatedBy|reinstatementNote/;

const pendingDecision = {
  state: 'SUBMITTED',
  decidedBy: null,
  decidedAt: null,
  decidedCorrelationId: null,
  decisionNote: null,
  rejectionReason: null,
};

/** @param {unknown} error @returns {boolean} */
function privateSupplierFailure(error) {
  assert.ok(error instanceof Error && 'provinceFailure' in error);
  assert.equal(error.message, supplierFailure.message);
  assert.deepEqual(error.provinceFailure, supplierFailure.provinceFailure);
  assert.doesNotMatch(String(error.stack), privateSupplierEvidence);
  assert.doesNotMatch(JSON.stringify(error), privateSupplierEvidence);
  return true;
}

test('offline supplier restore preserves each SUBMITTED qualification awaiting independent review', async (t) => {
  const { restored, supplierFile } = await offlineRestore(t, profile);
  const original = readFileSync(supplierFile, 'utf8');
  const {
    rows,
    records: [a, b],
  } = JSON.parse(original);
  for (const [index, [supplier, decided, pending]] of [a, b].entries()) {
    const organizationId = tenants[index];
    const submittedBy = 'pending-applicant-' + index;
    const submittedAt = '2026-11-03T12:00:00.000Z';
    const qualificationId = 'pending-qualification-' + index;
    assert.equal(pending.state, 'SUBMITTED');
    assert.notEqual(pending.id, decided.id);
    assert.deepEqual(pending, {
      organizationId,
      supplierId: supplier.id,
      id: qualificationId,
      capability: index === 0 ? 'WORKSHOP_SERVICE' : 'CONTRACTING',
      statement: 'درخواست آزمایشی در انتظار بررسی ' + index,
      submittedBy,
      submittedAt,
      submittedCorrelationId: 'pending-submission-' + index,
      evidence: [0, 1].map((n) => ({
        id: 'pending-attachment-' + index + '-' + n,
        organizationId,
        qualificationId,
        documentId: 'pending-private-document-' + index + '-' + n,
        label: n === 0 ? 'برچسب خصوصی مدرک آزمایشی ' + index : null,
        attachedBy: submittedBy,
        attachedAt: submittedAt,
      })),
      ...pendingDecision,
    });
  }
  assert.doesNotMatch(JSON.stringify(restored), privateSupplierEvidence);
  const [, decided, pending] = a;
  const foreign = b[2];
  const [left, right] = pending.evidence;
  const changed = [
    foreign,
    { ...pending, organizationId: foreign.organizationId },
    { ...pending, supplierId: foreign.supplierId },
    { ...pending, statement: foreign.statement },
    { ...pending, submittedCorrelationId: foreign.submittedCorrelationId },
    {
      ...pending,
      submittedBy: foreign.submittedBy,
      evidence: [left, right].map((row) => ({ ...row, attachedBy: foreign.submittedBy })),
    },
    { ...pending, evidence: [] },
    { ...pending, evidence: [left] },
    { ...pending, evidence: foreign.evidence },
    { ...pending, evidence: [left, { ...right, documentId: foreign.evidence[1].documentId }] },
    { ...pending, evidence: [left, { ...right, label: foreign.evidence[0].label }] },
    { ...pending, decidedBy: decided.decidedBy },
    {
      ...pending,
      state: 'APPROVED',
      decidedBy: decided.decidedBy,
      decidedAt: '2026-11-04T00:00:00.000Z',
      decidedCorrelationId: decided.decidedCorrelationId,
    },
  ];
  for (const first of [decidedSupplierRows(a), ...changed.map((row) => a.with(2, row))]) {
    const damaged = JSON.stringify({ rows, records: [first, b] });
    writeFileSync(supplierFile, damaged);
    await assert.rejects(restored.recheck(), privateSupplierFailure);
    assert.equal(readFileSync(supplierFile, 'utf8'), damaged);
  }
  writeFileSync(supplierFile, original);
  await restored.recheck();
  assert.equal(readFileSync(supplierFile, 'utf8'), original);
});

// Corrupt the source before any trusted digest exists. A checksum mismatch
// during readback alone would not prove that the relationship checks ran.
for (const [fault, change] of [
  ['missing declarations', 'records[0][0].capabilities = []'],
  ['a blank declaration ID', "records[0][0].capabilities[1].id = ' '"],
  [
    'a foreign declaration tenant',
    'records[0][0].capabilities[1].organizationId = records[1][0].organizationId',
  ],
  [
    'an unrelated declaration supplier',
    'records[0][0].capabilities[1].supplierId = records[1][0].id',
  ],
  [
    'a repeated declaration ID',
    'records[0][0].capabilities[1].id = records[1][0].capabilities[1].id',
  ],
  ['a repeated declared capability', "records[0][0].capabilities[1].capability = 'GOODS_SUPPLY'"],
  ['an unknown declared capability', "records[0][0].capabilities[1].capability = 'UNKNOWN'"],
  [
    'an unrelated declarer',
    'records[0][0].capabilities[1].declaredBy = records[1][0].registeredBy',
  ],
  [
    'an unrelated declaration time',
    'records[0][0].capabilities[1].declaredAt = records[0][1].submittedAt',
  ],
  ['missing attachments', 'records[0][1].evidence = []'],
  [
    'swapped attachments',
    '[records[0][1].evidence, records[1][1].evidence] = [records[1][1].evidence, records[0][1].evidence]',
  ],
  [
    'another tenant’s attachment',
    'records[0][1].evidence[0].organizationId = records[1][1].organizationId',
  ],
  ['a different submission', 'records[0][1].evidence[1].qualificationId = records[1][1].id'],
  ['a repeated attachment', 'records[0][1].evidence[0].id = records[1][1].evidence[0].id'],
  [
    'a repeated document',
    'records[0][1].evidence[0].documentId = records[0][1].evidence[1].documentId',
  ],
  ['a blank document reference', "records[0][1].evidence[0].documentId = ' '"],
  ['a blank attachment label', "records[0][1].evidence[0].label = ' '"],
  ['an unrelated attacher', 'records[0][1].evidence[0].attachedBy = records[0][1].decidedBy'],
  [
    'an unrelated attachment time',
    'records[0][1].evidence[0].attachedAt = records[0][1].decidedAt',
  ],
  ['a missing pending submission', 'records[0].splice(2, 1)'],
  ['a pending submission from another tenant', 'pending.organizationId = foreign.organizationId'],
  ['a pending submission for another supplier', 'pending.supplierId = foreign.supplierId'],
  ['an unknown pending capability', "pending.capability = 'UNKNOWN'"],
  [
    'a blank pending applicant',
    "pending.submittedBy = ' '; for (const row of pending.evidence) row.attachedBy = pending.submittedBy",
  ],
  ['a blank pending correlation', "pending.submittedCorrelationId = ' '"],
  [
    'an invalid pending timestamp',
    "pending.submittedAt = 'invalid'; for (const row of pending.evidence) row.attachedAt = pending.submittedAt",
  ],
  [
    'a reused qualification ID',
    'pending.id = records[0][1].id; for (const row of pending.evidence) row.qualificationId = pending.id',
  ],
  ['absent pending evidence', 'delete pending.evidence'],
  ['empty pending evidence', 'pending.evidence = []'],
  [
    'swapped pending evidence',
    '[pending.evidence, foreign.evidence] = [foreign.evidence, pending.evidence]',
  ],
  [
    'a foreign pending attachment tenant',
    'pending.evidence[0].organizationId = foreign.organizationId',
  ],
  [
    'a pending attachment assigned to the decided row',
    'pending.evidence[0].qualificationId = records[0][1].id',
  ],
  [
    'a pending attachment reused from a decision',
    'pending.evidence[0].id = records[0][1].evidence[0].id',
  ],
  [
    'a repeated pending document',
    'pending.evidence[0].documentId = pending.evidence[1].documentId',
  ],
  ['a foreign pending attacher', 'pending.evidence[0].attachedBy = foreign.submittedBy'],
  [
    'a changed pending attachment time',
    'pending.evidence[0].attachedAt = records[0][1].submittedAt',
  ],
  ['an unknown review state', "pending.state = 'UNKNOWN'"],
  [
    'a second submission replacing the required decision',
    `Object.assign(records[0][1], ${JSON.stringify(pendingDecision)})`,
  ],
  [
    'a fabricated independent approval',
    "Object.assign(pending, { state: 'APPROVED', decidedBy: records[0][1].decidedBy, decidedAt: '2026-11-04T00:00:00.000Z', decidedCorrelationId: 'fabricated' })",
  ],
  ...[
    ['decidedBy', 'reviewer'],
    ['decidedAt', 'review time'],
    ['decidedCorrelationId', 'review correlation'],
    ['decisionNote', 'review note'],
    ['rejectionReason', 'rejection reason'],
  ].flatMap(([field, name]) => [
    ['an omitted pending ' + name, `delete pending.${field}`],
    ['a fabricated pending ' + name, `pending.${field} = records[1][1].${field}`],
  ]),
  ['a missing reinstatement cycle', 'records[0].splice(3, 1)'],
  ['swapped episodes', '[records[0][3], records[1][3]] = [records[1][3], records[0][3]]'],
  ['suspended status without an open episode', "records[1][0].status = 'SUSPENDED'"],
]) {
  test(`offline supplier evidence refuses to pin ${fault}`, async (t) => {
    const root = mkdtempSync(join(process.cwd(), '.province-drill-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const createRecovery = await offlineFixture(fault, (source) =>
      source.replace(
        'const records = check && transactions(database, check);',
        `$&\n    if (database === SUPPLIER) {
          const pending = records[0][2];
          const foreign = records[1][2];
          ${change};
        }`,
      ),
    );
    await assert.rejects(createRecovery(root, profile, revision), (error) => {
      assert.ok(error instanceof Error);
      assert.ok(!privateSupplierEvidence.test(String(error.stack)));
      assert.equal(error.message, '');
      assert.doesNotMatch(JSON.stringify(error), privateSupplierEvidence);
      return true;
    });
    assert.equal(existsSync(join(root, 'archives', 'rasta_supplier.dump')), false);
    assert.equal(existsSync(join(root, 'restored')), false);
  });
}

test('offline supplier restore keeps approved and rejected submissions private and never replays decisions', async (t) => {
  const { restored, supplierFile } = await offlineRestore(t, profile);
  const original = readFileSync(supplierFile, 'utf8');
  const {
    rows,
    records: [first, second],
  } = JSON.parse(original);
  const a = decidedSupplierRows(first);
  const b = decidedSupplierRows(second);
  for (const [index, [supplier, submission, ...episodes]] of [a, b].entries()) {
    assert.equal(supplier.organizationId, tenants[index]);
    assert.equal(submission.organizationId, tenants[index]);
    assert.equal(submission.supplierId, supplier.id);
    assert.equal(submission.state, index === 0 ? 'APPROVED' : 'REJECTED');
    assert.notEqual(submission.decidedBy, submission.submittedBy);
    assert.ok(
      typeof submission.decidedAt === 'string' && typeof submission.submittedAt === 'string',
    );
    assert.ok(submission.decidedAt >= submission.submittedAt && submission.decidedCorrelationId);
    assert.equal(supplier.status, index === 0 ? 'SUSPENDED' : 'ACTIVE');
    assert.equal(episodes.length, index === 0 ? 2 : 1);
    for (const episode of episodes) {
      assert.equal(episode.organizationId, tenants[index]);
      assert.equal(episode.supplierId, supplier.id);
      assert.ok(episode.suspendedAt && episode.suspendedBy && episode.reason);
    }
    assert.ok(
      episodes[0].reinstatedAt && episodes[0].reinstatedBy && episodes[0].reinstatementNote,
    );
    if (index === 0) assert.equal(episodes[1].reinstatedAt, null);
  }
  assert.doesNotMatch(JSON.stringify(restored), privateSupplierEvidence);
  const [supplier, submission, closed, open] = a;
  const { state, decidedBy, decidedAt, decidedCorrelationId, decisionNote, rejectionReason } = b[1];
  const foreignDecision = {
    state,
    decidedBy,
    decidedAt,
    decidedCorrelationId,
    decisionNote,
    rejectionReason,
  };
  const changedDecisions = [
    [supplier],
    [{ ...supplier, displayName: b[0].displayName }, submission],
    [supplier, b[1]],
    [supplier, { ...submission, supplierId: b[0].id }],
    [supplier, { ...submission, statement: b[1].statement }],
    [supplier, { ...submission, ...pendingDecision }],
    [supplier, { ...submission, ...foreignDecision }],
    [supplier, { ...submission, decidedBy: null }],
    [supplier, { ...submission, decidedBy: submission.submittedBy }],
    [supplier, { ...submission, decidedAt: null }],
    [supplier, { ...submission, decidedCorrelationId: null }],
    [supplier, { ...submission, decisionNote: null }],
  ];
  for (const [left, right] of [
    ...changedDecisions.map((changed) => [[...changed, closed, open], b]),
    ...brokenSuspensions(a, b).map((changed) => [changed, b]),
    [a, b.slice(0, 2)],
    [a, [{ ...b[0], status: 'SUSPENDED' }, b[1], b[2]]],
    [
      [supplier, submission, b[2], open],
      [b[0], b[1], closed],
    ],
    [[supplier, submission, { ...closed, reason: b[2].reason }, open], b],
    [[supplier, submission, { ...closed, reinstatementNote: b[2].reinstatementNote }, open], b],
    [[supplier, submission, closed, { ...open, reason: b[2].reason }], b],
  ]) {
    const records = [left.toSpliced(2, 0, first[2]), right.toSpliced(2, 0, second[2])];
    const damaged = JSON.stringify({ rows, records });
    writeFileSync(supplierFile, damaged);
    await assert.rejects(restored.recheck(), privateSupplierFailure);
    assert.equal(readFileSync(supplierFile, 'utf8'), damaged);
  }
  writeFileSync(supplierFile, original);
  await restored.recheck();
  assert.equal(readFileSync(supplierFile, 'utf8'), original);
});

test('both restored purchases retain consumed stock, outbound delivery and buyer receipt without replay', async (t) => {
  const { restored, marketplaceFile, inventoryFile, economicFile } = await offlineRestore(
    t,
    JSON.stringify({ provinceId: 'آزمایش', modules: [...modules, 'inventory', 'rewards'] }),
    stockedTargets,
  );
  const files = [marketplaceFile, inventoryFile, economicFile];
  const before = files.map((file) => readFileSync(file, 'utf8'));
  const [purchases, stock, payments] = before.map((raw) => JSON.parse(raw).records);
  for (const [i, buyer] of tenants.entries()) {
    const [order, line, request, , , fulfilment] = purchases[i];
    const [item, reservation, shipment] = stock[1 - i];
    assert.equal(order.organizationId, buyer);
    for (const row of [item, reservation, shipment])
      assert.equal(row.organizationId, order.supplierOrganizationId);
    assert.equal(item.productId, line.productId);
    assert.equal(reservation.stockItemId, item.id);
    assert.equal(reservation.orderReference, order.id);
    assert.equal(reservation.quantity, line.quantity);
    assert.equal(reservation.status, 'CONSUMED');
    assert.equal(shipment.orderReference, order.id);
    assert.equal(shipment.consigneeOrganizationId, buyer);
    assert.equal(shipment.originWarehouseId, reservation.warehouseId);
    assert.equal(shipment.status, 'DELIVERED');
    assert.notEqual(shipment.id, request.returnShipmentId);
    assert.equal(fulfilment.organizationId, buyer);
    assert.equal(fulfilment.orderId, order.id);
    assert.equal(fulfilment.fulfilledByOrganizationId, order.supplierOrganizationId);
    assert.ok(order.receiptConfirmedBy && shipment.deliveredAt <= order.receiptConfirmedAt);
    assert.equal(payments[i][4].sourceReference, order.id);
    assert.equal(payments[i][5].length, 2);
    assert.equal(payments[i].at(-1).status, 'OPEN');
    assert.equal(payments[i].at(-1).journalId, null);
  }
  await restored.recheck();
  assert.deepEqual(
    files.map((file) => readFileSync(file, 'utf8')),
    before,
  );
  assertNoReturnDetails(JSON.stringify(restored));
});

// Vary only the synthetic input before the adapter generates its independent
// archive and transaction pins. Editing rows.json alone also breaks a pin.
/**
 * @param {string} scenario @param {(source: string) => string} customize
 * @returns {Promise<typeof offlineRecovery>}
 */
async function offlineFixture(scenario, customize) {
  const fixture = new URL('./province-offline-recovery.mjs', import.meta.url);
  fixture.search = scenario;
  const hooks = registerHooks({
    load(url, context, next) {
      if (url !== fixture.href) return next(url, context);
      const source = customize(readFileSync(fixture, 'utf8'));
      return { format: 'module', shortCircuit: true, source };
    },
  });
  try {
    return (await import(fixture.href)).offlineRecovery;
  } finally {
    hooks.deregister();
  }
}

/** @param {string} secondReceipt @returns {Promise<typeof offlineRecovery>} */
function timedPurchases(secondReceipt) {
  const firstDelivery = "'2026-11-30T10:00:00.000Z'";
  return offlineFixture(secondReceipt === simultaneous ? 'simultaneous' : 'premature', (source) =>
    source
      .replace(
        "deliveredAt: '2026-11-30T11:00:00.000Z'",
        'deliveredAt: buyer === 0 ? ' + firstDelivery + " : '2026-11-30T11:00:00.000Z'",
      )
      .replace(
        "receiptConfirmedAt: '2026-11-30T12:00:00.000Z'",
        'receiptConfirmedAt: i === 0 ? ' + firstDelivery + ' : ' + JSON.stringify(secondReceipt),
      ),
  );
}

/** @param {unknown} error */
function privateReceiptFailure(error) {
  const phase = 'purchase receipt check';
  assert.ok(error instanceof Error && 'provinceFailure' in error);
  assert.equal(error.message, 'Province restore drill failed during ' + phase + '.');
  assert.deepEqual(
    error.provinceFailure,
    provinceRestoreFailure({ phase, database: 'rasta_marketplace' }),
  );
  const output = error.message + JSON.stringify(error);
  assertNoReturnDetails(output);
  assert.doesNotMatch(
    output,
    /synthetic-|stock-[01]|outbound-[01]|reservation-[01]|2026-|[0-9a-f]{64}/,
  );
  return true;
}

const simultaneous = '2026-11-30T14:30:00.000+03:30';
const premature = '2026-11-30T14:29:59.999+03:30';
for (const receipt of [simultaneous, premature]) {
  const timing = receipt === simultaneous ? 'at delivery' : 'before delivery';
  test('independently pinned purchases with buyer confirmation ' + timing, async (t) => {
    const root = mkdtempSync(join(process.cwd(), '.province-drill-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const createRecovery = await timedPurchases(receipt);
    const adapter = await createRecovery(root, stocked, revision);
    const initial = adapter.restore({ ...recoveryPlan(stocked), requiredRestores: stockedTargets });
    const marketplace = join(root, 'restored', 'rasta_marketplace', 'rows.json');
    const inventory = join(root, 'restored', 'rasta_inventory', 'rows.json');
    if (receipt === premature) {
      await assert.rejects(initial, privateReceiptFailure);
    } else {
      const restored = await initial;
      await Promise.all([restored.recheck(), restored.recheck()]);
      const original = readFileSync(marketplace, 'utf8');
      const purchases = JSON.parse(original);
      // Even a later, correctly ordered receipt must still match its original pin.
      for (const changed of [premature, '2026-11-30T11:00:00.001Z']) {
        purchases.records[1][0].receiptConfirmedAt = changed;
        const raw = JSON.stringify(purchases);
        writeFileSync(marketplace, raw);
        await assert.rejects(restored.recheck(), privateReceiptFailure);
        assert.equal(readFileSync(marketplace, 'utf8'), raw);
      }
      writeFileSync(marketplace, original);
      await restored.recheck();
    }
    const purchases = JSON.parse(readFileSync(marketplace, 'utf8')).records;
    const stock = JSON.parse(readFileSync(inventory, 'utf8')).records;
    for (const [i, [order]] of purchases.entries()) {
      const shipment = stock[1 - i][2];
      assert.equal(shipment.consigneeOrganizationId, order.organizationId);
      assert.equal(shipment.orderReference, order.id);
      assert.ok(Date.parse(shipment.dispatchedAt) <= Date.parse(shipment.deliveredAt));
      const confirmed = Date.parse(order.receiptConfirmedAt);
      assert.ok(
        Date.parse(order.fulfilledAt) <= confirmed && confirmed <= Date.parse(order.completedAt),
      );
      assert.equal(
        confirmed - Date.parse(shipment.deliveredAt),
        i === 1 && receipt === premature ? -1 : 0,
      );
    }
  });
}

test('damaged purchase links keep the target offline with private, read-only recovery steps', async (t) => {
  const { restored, marketplaceFile, inventoryFile } = await offlineRestore(
    t,
    stocked,
    stockedTargets,
  );
  for (const [database, file] of [
    ['rasta_inventory', inventoryFile],
    ['rasta_marketplace', marketplaceFile],
  ]) {
    const original = readFileSync(file, 'utf8');
    const {
      rows,
      records: [a, b],
    } = JSON.parse(original);
    const cases =
      database === 'rasta_inventory'
        ? {
            'stock reservation check': [
              a.with(0, b[0]),
              a.with(1, null),
              a.with(1, b[1]),
              a.with(1, { ...a[1], holderOrganizationId: tenants[1] }),
              a.with(1, { ...a[1], stockItemId: b[0].id }),
              a.with(1, { ...a[1], orderReference: b[1].orderReference }),
              a.with(1, { ...a[1], quantity: 2 }),
              a.with(1, { ...a[1], status: 'ACTIVE' }),
            ],
            'shipment check': [
              a.slice(0, 2),
              a.with(2, b[2]),
              [...a, a[2]],
              a.with(2, { ...a[2], originWarehouseId: b[2].originWarehouseId }),
              a.with(2, { ...a[2], orderReference: b[2].orderReference }),
              a.with(2, { ...a[2], consigneeOrganizationId: null }),
              a.with(2, { ...a[2], consigneeOrganizationId: tenants[0] }),
              a.with(2, { ...a[2], dispatchedAt: null }),
              a.with(2, { ...a[2], deliveredAt: '2026-11-30T11:00:00.001Z' }),
              a.with(2, { ...a[2], deliveredBy: 'private synthetic carrier' }),
            ],
          }
        : {
            'purchase receipt check': [
              a.slice(0, 5),
              a.with(5, b[5]),
              a.with(5, { ...a[5], orderId: b[0].id }),
              a.with(5, { ...a[5], fulfilledByOrganizationId: tenants[0] }),
              a.with(0, { ...a[0], receiptConfirmedAt: null }),
              a.with(0, { ...a[0], receiptConfirmedBy: b[0].receiptConfirmedBy }),
            ],
          };
    for (const [phase, variants] of Object.entries(cases)) {
      const failure = provinceRestoreFailure({ phase, database });
      assert.match(failure.steps.join(' '), /replay dispatch/);
      assert.match(failure.steps.join(' '), /fresh empty isolated target/);
      for (const damaged of variants) {
        const raw = JSON.stringify({ rows, records: [damaged, b] });
        writeFileSync(file, raw);
        await assert.rejects(restored.recheck(), (error) => {
          assert.ok(error instanceof Error && 'provinceFailure' in error);
          assert.equal(error.message, 'Province restore drill failed during ' + phase + '.');
          assert.deepEqual(error.provinceFailure, failure);
          const output = error.message + JSON.stringify(error);
          assertNoReturnDetails(output);
          assert.doesNotMatch(
            output,
            /synthetic-|stock-[01]|outbound-[01]|reservation-[01]|[0-9a-f]{64}/,
          );
          return true;
        });
        assert.equal(readFileSync(file, 'utf8'), raw);
      }
    }
    if (database === 'rasta_marketplace') {
      const damaged = a.with(2, { ...a[2], orderId: b[0].id });
      writeFileSync(file, JSON.stringify({ rows, records: [damaged, b] }));
      await rejectPrivateReturnDamage(restored, database);
    }
    writeFileSync(file, original);
  }
});

test('both buyers can trace a restored return to its original line and open refund case', async (t) => {
  const { marketplaceFile, economicFile, inventoryFile, restored } = await offlineRestore(
    t,
    profile,
  );
  assert.equal(existsSync(inventoryFile), false);
  const marketplace = JSON.parse(readFileSync(marketplaceFile, 'utf8')).records;
  const economic = JSON.parse(readFileSync(economicFile, 'utf8')).records;
  for (const [i, org] of tenants.entries()) {
    const [order, line, request, returned, history] = marketplace[i];
    assert.equal(Object.hasOwn(order, 'receiptConfirmedAt'), false);
    const refund = economic[i].at(-1);
    const { transaction, settlement } = refund;
    for (const row of [
      order,
      line,
      request,
      returned,
      ...history.events,
      refund,
      transaction,
      settlement,
    ])
      assert.equal(row.organizationId, org);
    assert.equal(request.orderId, order.id);
    assert.equal(line.orderId, order.id);
    assert.equal(line.currency, order.currency);
    assert.equal(
      BigInt(line.unitPriceMinor) * BigInt(line.quantity),
      BigInt(order.totalAmountMinor),
    );
    assert.equal(returned.orderLineId, line.id);
    assert.equal(returned.productId, line.productId);
    assert.equal(returned.returnRequestId, request.id);
    assert.ok(returned.quantity > 0 && returned.quantity <= line.quantity);
    assert.deepEqual(
      history.events.map(/** @param {{toStatus: string}} e */ (e) => e.toStatus),
      ['REQUESTED', 'AUTHORIZED', 'IN_TRANSIT', 'RECEIVED', 'INSPECTED', 'RESOLVED'],
    );
    assert.equal(request.status, history.events.at(-1).toStatus);
    assert.equal(refund.sourceType, 'RETURN_REQUEST');
    assert.equal(refund.sourceReference, request.id);
    assert.equal(refund.settlementId, order.economicSettlementId);
    assert.equal(settlement.id, refund.settlementId);
    assert.equal(refund.transactionId, order.economicTransactionId);
    assert.equal(transaction.id, refund.transactionId);
    assert.equal(transaction.sourceReference, order.id);
    assert.equal(settlement.payeeOrganizationId, request.supplierOrganizationId);
    assert.equal(settlement.grossAmountMinor, (firstQuoteRial + BigInt(i)).toString());
    assert.equal(settlement.grossAmountMinor, order.totalAmountMinor);
    assert.equal(refund.status, 'OPEN');
    assert.equal(refund.grossMinor, null);
    assert.equal(refund.journalId, null);
  }
  assertNoReturnDetails(JSON.stringify(restored));
});

/** @param {{recheck: () => Promise<unknown>}} restored @param {string} database */
async function rejectPrivateReturnDamage(restored, database) {
  await assert.rejects(restored.recheck(), (error) => {
    assert.ok(error instanceof Error && 'provinceFailure' in error);
    assert.equal(error.message, economicFailure.message);
    assert.deepEqual(
      error.provinceFailure,
      provinceRestoreFailure({ phase: 'transaction check', database }),
    );
    assertNoReturnDetails(error.message + JSON.stringify(error));
    return true;
  });
}

test('a restored order cannot hide a missing, reassigned or rewritten return', async (t) => {
  const { marketplaceFile, restored } = await offlineRestore(t, profile);
  const {
    rows,
    records: [a, b],
  } = JSON.parse(readFileSync(marketplaceFile, 'utf8'));
  const [order, line, request, returned, history] = a;
  for (const damaged of [
    a.slice(0, 2),
    a.with(2, null),
    a.with(3, null),
    a.with(4, null),
    a.with(1, { ...line, unitPriceMinor: (firstQuoteRial - 1n).toString() }),
    a.with(2, { ...request, organizationId: b[2].organizationId }),
    a.with(2, { ...request, orderId: b[0].id }),
    a.with(2, { ...request, supplierOrganizationId: b[0].supplierOrganizationId }),
    a.with(2, { ...request, returnShipmentId: null }),
    a.with(2, { ...request, reason: 'private synthetic rewritten reason' }),
    a.with(3, { ...returned, returnRequestId: b[2].id }),
    a.with(3, { ...returned, orderLineId: b[1].id }),
    a.with(3, { ...returned, productId: b[1].productId }),
    a.with(3, { ...returned, quantity: line.quantity + 1 }),
    a.with(4, { ...history, events: history.events.toSpliced(1, 1) }),
    a.with(4, { ...history, events: history.events.with(2, b[4].events[2]) }),
    a.with(0, { ...order, economicSettlementId: b[0].economicSettlementId }),
  ]) {
    writeFileSync(marketplaceFile, JSON.stringify({ rows, records: [damaged, b] }));
    await rejectPrivateReturnDamage(restored, 'rasta_marketplace');
  }
});

test('refund loss or reassignment fails even with intact payment, reward and ledger records', async (t) => {
  const { economicFile, restored } = await offlineRestore(t, rewarded);
  const {
    rows,
    records: [a, b],
  } = JSON.parse(readFileSync(economicFile, 'utf8'));
  const refund = a.at(-1);
  const other = b.at(-1);
  for (const damaged of [
    a.slice(0, -1),
    a.with(-1, null),
    a.with(-1, other),
    a.with(-1, { ...refund, sourceReference: other.sourceReference }),
    a.with(-1, { ...refund, sourceType: 'ORDER' }),
    a.with(-1, { ...refund, settlementId: other.settlementId }),
    a.with(-1, { ...refund, transactionId: other.transactionId }),
    a.with(-1, { ...refund, settlement: null }),
    a.with(-1, { ...refund, transaction: null }),
    a.with(-1, {
      ...refund,
      transaction: { ...refund.transaction, sourceReference: other.transaction.sourceReference },
    }),
    a.with(-1, {
      ...refund,
      settlement: { ...refund.settlement, grossAmountMinor: other.settlement.grossAmountMinor },
    }),
    a.with(-1, { ...refund, journalId: 'private synthetic journal' }),
    a.with(-1, {
      ...refund,
      transaction: { ...refund.transaction, commissionAmountMinor: '1' },
      settlement: { ...refund.settlement, commissionAmountMinor: '1' },
    }),
  ]) {
    writeFileSync(economicFile, JSON.stringify({ rows, records: [damaged, b] }));
    await rejectPrivateReturnDamage(restored, 'rasta_economic');
  }
});

/** @param {{entries: TestRow[]}[]} ledgers @param {TestRow[]} headers @returns {string[]} */
function rawLedgerDigests(ledgers, headers) {
  return ledgers.map(({ entries }) =>
    createHash('sha256')
      .update(JSON.stringify([entries, headers]))
      .digest('hex'),
  );
}

test('offline recovery rejects swapped payer journal IDs with byte-identical ledger entries', async (t) => {
  for (const source of [profile, rewarded]) {
    const { restored, economicFile } = await offlineRestore(t, source);
    const snapshot = JSON.parse(readFileSync(economicFile, 'utf8'));
    const [a, b] = snapshot.records;
    const [left, right] = [a[3], b[3]];
    const expected = ledgerFingerprints([left, right]);
    const legs = JSON.stringify([left.entries, right.entries]);
    assert.notEqual(left.journal.organizationId, right.journal.organizationId);
    assert.notEqual(left.journal.id, right.journal.id);
    [left.journal.id, right.journal.id] = [right.journal.id, left.journal.id];
    assert.equal(JSON.stringify([left.entries, right.entries]), legs);
    writeFileSync(economicFile, JSON.stringify(snapshot));
    await assert.rejects(restored.recheck('economic'), economicFailure);
    await assert.rejects(restored.recheck(), (error) => {
      assert.ok(error instanceof Error && 'provinceFailure' in error);
      assert.equal(error.message, economicFailure.message);
      assert.deepEqual(error.provinceFailure, economicFailure.provinceFailure);
      assertNoPaymentDetails(error.message + JSON.stringify(error));
      return true;
    });
    for (const [index, hash] of ledgerFingerprints([left, right]).entries()) {
      assert.notEqual(hash, expected[index]);
    }
  }
});

test('shared journals require an existing header and each leg’s own tenant account and currency', async (t) => {
  for (const source of [profile, rewarded]) {
    const { restored, economicFile } = await offlineRestore(t, source);
    const {
      rows,
      records: [a, b],
    } = JSON.parse(readFileSync(economicFile, 'utf8'));
    const [left, right] = [a[3], b[3]];
    for (const [debit, credit, journal] of [
      [left.entries[0], right.entries[0], left.journal],
      [right.entries[1], left.entries[1], right.journal],
    ]) {
      assert.equal(debit.direction, 'DEBIT');
      assert.equal(credit.direction, 'CREDIT');
      assert.equal(debit.organizationId, journal.organizationId);
      assert.equal(debit.journalId, journal.id);
      assert.equal(credit.journalId, journal.id);
      assert.notEqual(debit.organizationId, credit.organizationId);
      assert.notEqual(debit.accountId, credit.accountId);
      assert.equal(debit.currency, credit.currency);
      assert.equal(debit.amountMinor, credit.amountMinor);
    }
    const hashes = rawLedgerDigests([left, right], [left.journal, right.journal]);
    assert.deepEqual(ledgerFingerprints([left, right]), hashes);
    assert.deepEqual(ledgerFingerprints([left, { ...right, journal: null }]), [null, null]);
    // With only the first payment, both tenants reference the first payer's header alone.
    const [payer, payee] = [left, right].map((ledger) => ({
      ...ledger,
      entries: [ledger.entries[0]],
    }));
    assert.deepEqual(
      ledgerFingerprints([payer, payee]),
      rawLedgerDigests([payer, payee], [payer.journal]),
    );
    const duplicate = { ...payee, journal: { ...payee.journal, id: payer.journal.id } };
    assert.deepEqual(ledgerFingerprints([payer, duplicate]), [null, null]);
    await restored.recheck('economic');
    assertNoPaymentDetails(JSON.stringify(restored));
    const { account, entries } = left;
    for (const change of [
      { journal: null },
      { journal: { ...left.journal, organizationId: right.organizationId } },
      { account: null },
      { account: { ...account, id: 'detached' } },
      { account: { ...account, organizationId: right.account.organizationId } },
      { account: { ...account, currency: 'USD' } },
      { entries: [] },
      { entries: entries.with(1, { ...entries[1], journalId: 'missing' }) },
      { entries: entries.with(1, { ...entries[1], accountId: right.account.id }) },
      { entries: entries.with(1, { ...entries[1], organizationId: right.organizationId }) },
      { entries: entries.with(1, { ...entries[1], currency: 'USD' }) },
    ]) {
      const damaged = { ...left, ...change };
      assert.equal(ledgerFingerprints([damaged, right])[0], null);
      writeFileSync(economicFile, JSON.stringify({ rows, records: [a.with(3, damaged), b] }));
      await assert.rejects(restored.recheck('economic'), economicFailure);
      await assert.rejects(restored.recheck(), economicFailure);
    }
  }
});

// Mirror the pinned payment columns without validating any foreign keys.
/** @param {TestRow[]} tables @returns {string[]} */
function rawPaymentDigests([intent, task, resolution]) {
  const row = { ...intent };
  delete row.wallet;
  return fingerprints([[row, task, resolution]])[0].slice(1);
}

test('wallet mutations fail pre-boot and full rechecks with matching payment digests', async (t) => {
  for (const source of [profile, rewarded]) {
    const { restored, economicFile } = await offlineRestore(t, source);
    const {
      rows,
      records: [a, b],
    } = JSON.parse(readFileSync(economicFile, 'utf8'));
    for (const [i, tables] of [a, b].entries()) {
      assert.deepEqual(paymentFingerprints(tenants[i], tables), rawPaymentDigests(tables));
    }
    await restored.recheck('economic');
    const { wallet } = a[0];
    const pinned = rawPaymentDigests(a);
    for (const changed of [
      null,
      { ...wallet, id: 'detached' },
      { ...wallet, organizationId: b[0].organizationId },
      { ...wallet, currency: 'USD' },
    ]) {
      const damaged = a.with(0, { ...a[0], wallet: changed });
      assert.deepEqual(rawPaymentDigests(damaged), pinned);
      assert.equal(paymentFingerprints(tenants[0], damaged)[0], null);
      writeFileSync(economicFile, JSON.stringify({ rows, records: [damaged, b] }));
      await assert.rejects(restored.recheck('economic'), reconciliationFailure);
      await assert.rejects(restored.recheck(), reconciliationFailure);
    }
  }
});

test('offline recovery requires the tenant, task and intent to agree even with the ledger intact', async (t) => {
  for (const source of [profile, rewarded]) {
    const { restored, economicFile } = await offlineRestore(t, source);
    const {
      rows,
      records: [a, b],
    } = JSON.parse(readFileSync(economicFile, 'utf8'));
    const [intent, task, resolution, ...rest] = a;
    const { organizationId } = intent;
    const [intentHash, taskHash, resolutionHash] = rawPaymentDigests(a);
    assert.deepEqual(paymentFingerprints(organizationId, a), [
      intentHash,
      taskHash,
      resolutionHash,
    ]);
    assertNoPaymentDetails(JSON.stringify(restored));
    for (const changed of [
      [null, task, resolution],
      [{ ...intent, organizationId: b[0].organizationId }, task, resolution],
      [intent, null, resolution],
      [intent, { ...task, organizationId: b[0].organizationId }, resolution],
      [intent, { ...task, paymentIntentId: b[0].id }, resolution],
      [intent, task, null],
      [intent, task, { ...resolution, organizationId: b[0].organizationId }],
      [intent, task, { ...resolution, taskId: b[1].id }],
      [intent, task, { ...resolution, paymentIntentId: b[0].id }],
      [intent, task, { ...resolution, paymentIntentId: 'other-intent' }],
      [intent, task, { ...resolution, paymentIntentId: undefined }],
    ]) {
      // Check semantic invalidation independently of the pinned bytes changing.
      assert.deepEqual(paymentFingerprints(organizationId, changed), [
        changed[0] === intent ? intentHash : null,
        changed[0] === intent && changed[1] === task ? taskHash : null,
        null,
      ]);
      writeFileSync(economicFile, JSON.stringify({ rows, records: [[...changed, ...rest], b] }));
      await assert.rejects(restored.recheck(), reconciliationFailure);
    }
    // Removing a row entirely shifts later columns, including optional rewards.
    for (const records of [
      [[intent, resolution, ...rest], b],
      [a, [...b.slice(0, 2), ...b.slice(3)]],
      [null, b],
      undefined,
    ]) {
      writeFileSync(economicFile, JSON.stringify({ rows, records }));
      await assert.rejects(restored.recheck(), reconciliationFailure);
    }
    writeFileSync(
      economicFile,
      JSON.stringify({ rows, records: [a, [...b.slice(0, 3), null, ...b.slice(4)]] }),
    );
    await assert.rejects(restored.recheck(), economicFailure);
  }
});

test('purchase reward damage blocks recheck despite intact payments and ledger, and a fresh restore is private', async (t) => {
  const { restored, economicFile } = await offlineRestore(t, rewarded);
  const original = readFileSync(economicFile, 'utf8');
  const {
    rows,
    records: [a, b],
  } = JSON.parse(original);
  for (const [i, tables] of [a, b].entries()) {
    const [, , , , reservation, details] = tables;
    assert.equal(reservation.organizationId, tenants[i]);
    assert.equal(reservation.triggerEvent, 'ORDER_COMPLETED');
    assert.equal(reservation.sourceReference, 'order-' + i);
    assert.equal(details.length, 2);
    for (const [index, detail] of details.entries()) {
      assert.equal(detail.organizationId, tenants[i]);
      assert.equal(detail.sourceReference, reservation.sourceReference);
      assert.equal(detail.ruleId, reservation.ruleIds[index]);
    }
  }
  const payments = a.slice(0, 4);
  const [, , , , reservation, [one, two]] = a;
  const privateData =
    /ORG-DRILL-|synthetic-buyer-|order-[01]|event-[01]|rule-[12]|periodKey|subjectUserId|private customer/;
  for (const changed of [
    [],
    [null, a[5]],
    [reservation],
    [reservation, []],
    [reservation, [one]],
    [reservation, [one, one]],
    [reservation, b[5]],
    [reservation, [one, { ...two, organizationId: tenants[1] }]],
    [reservation, [one, { ...two, triggerEvent: 'OTHER_EVENT' }]],
    [reservation, [one, { ...two, sourceReference: b[4].sourceReference }]],
    [reservation, [one, { ...two, ruleId: 'private customer data' }]],
    [reservation, [one, { ...two, points: 0 }]],
    [reservation, [one, { ...two, points: two.points + 1 }]],
    [reservation, [one, { ...two, periodKey: ' ' }]],
    [reservation, [one, { ...two, periodKey: 'ALL' }]],
    [{ ...reservation, outcome: 'NO_RULE' }, a[5]],
    [{ ...reservation, eventId: null }, a[5]],
    [{ ...reservation, subjectUserId: b[4].subjectUserId }, a[5]],
    // Even a consistent rewrite of the reserved rules and split must fail.
    [{ ...reservation, ruleIds: [one.ruleId] }, [one]],
  ]) {
    writeFileSync(
      economicFile,
      JSON.stringify({ rows, records: [[...payments, ...changed, ...a.slice(6)], b] }),
    );
    await assert.rejects(restored.recheck(), (error) => {
      assert.ok(error instanceof Error && 'provinceFailure' in error);
      assert.equal(error.message, economicFailure.message);
      assert.deepEqual(error.provinceFailure, economicFailure.provinceFailure);
      assert.doesNotMatch(JSON.stringify(error), privateData);
      return true;
    });
  }
  const fresh = await offlineRestore(t, rewarded);
  assert.ok(readFileSync(fresh.economicFile, 'utf8') === original);
  assert.equal(fresh.restored.markerDigest, restored.markerDigest);
  assert.doesNotMatch(JSON.stringify(fresh.restored), privateData);
  assertNoPaymentDetails(JSON.stringify(fresh.restored));
});

test('intact offline rollback preserves each buyer’s receipt history, issued order and exact original line terms', async (t) => {
  const root = mkdtempSync(join(process.cwd(), '.province-drill-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapter = await offlineRecovery(root, profile, revision);
  const file = join(root, 'restored', 'rasta_procurement', 'rows.json');
  /** @type {string[]} */
  const slots = [];
  const report = await rollbackProvinceDrill(
    (dir) => {
      slots.push(JSON.parse(readFileSync(join(dir, 'active.json'), 'utf8')).slot);
      const { records: restored } = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(restored.length, tenants.length);
      for (const [i, organizationId] of tenants.entries()) {
        const [, , rfq, quotation, order, line, receipts] = restored[i];
        const unitPriceMinor = (firstQuoteRial + BigInt(i)).toString();
        const quantity = i + 2;
        assert.equal(rfq.organizationId, organizationId);
        assert.equal(rfq.status, 'AWARDED');
        assert.equal(rfq.totalQuantity, quantity);
        assert.equal(quotation.organizationId, organizationId);
        assert.equal(quotation.rfqId, rfq.id);
        assert.equal(quotation.status, 'SUBMITTED');
        assert.equal(quotation.withdrawnAt, null);
        assert.equal(quotation.supplierOrganizationId, 'supplier-' + i);
        assert.equal(quotation.amountMinor, unitPriceMinor);
        assert.equal(quotation.revision, 3);
        assert.equal(receipts.length, quotation.revision);
        assert.equal(receipts[0].receivedAt, quotation.submittedAt);
        assert.equal(receipts.at(-1).receivedAt, quotation.receivedAt);
        assert.equal(receipts.at(-1).ciphertextSha256, quotation.ciphertextSha256);
        assert.equal(receipts.at(-1).contentCommitment, quotation.contentCommitment);
        for (const [index, receipt] of receipts.entries()) {
          assert.equal(receipt.organizationId, organizationId);
          assert.equal(receipt.rfqId, rfq.id);
          assert.equal(receipt.quotationId, quotation.id);
          assert.equal(receipt.seq, index + 1);
          assert.equal(receipt.revision, index + 1);
          if (index) assert.equal(receipt.previousReceipt, receipts[index - 1].receipt);
        }
        // Independent heads from @rasta/sealing with the ADR-070 labels.
        assert.equal(
          receipts.at(-1).receipt,
          [
            '00e3f6d4bcd07a74e4fe0b3d5a91b4392ce8134b8694c1fe311dad6d22d9014e',
            '69d2bfeb0ef61f2264f25c1c6837e6785a7746da08493fcfad540102adc5b39f',
          ][i],
        );
        assert.equal(order.organizationId, organizationId);
        assert.equal(order.status, 'ISSUED');
        assert.equal(order.rfqId, rfq.id);
        assert.equal(order.quotationId, quotation.id);
        assert.equal(order.supplierOrganizationId, quotation.supplierOrganizationId);
        assert.equal(order.amountMinor, (BigInt(quantity) * BigInt(unitPriceMinor)).toString());
        assert.deepEqual(line, {
          organizationId,
          purchaseOrderId: order.id,
          quantity,
          unitPriceMinor,
        });
      }
    },
    'planned-rollback',
    adapter,
  );
  assert.deepEqual(slots, ['previous', 'candidate', 'previous']);
  assert.equal(report.restored, 'previous');
  assert.equal(report.restartRecommendation?.slot, 'previous');
  assertNoPurchaseOrderDetails(JSON.stringify(report));
});

/** @param {unknown} error @returns {boolean} */
function privateProcurementFailure(error) {
  assert.ok(error instanceof Error && 'provinceFailure' in error);
  assert.equal(error.message, 'Province restore drill failed during transaction check.');
  assert.deepEqual(
    error.provinceFailure,
    provinceRestoreFailure({ phase: 'transaction check', database: 'rasta_procurement' }),
  );
  const output = error.message + JSON.stringify(error);
  assertNoPurchaseOrderDetails(output);
  assert.doesNotMatch(output, /quote-[01]|ORG-DRILL-|rfq-[01]|[0-9a-f]{64}|\d{16,}/);
  return true;
}

// These prices differ by one rial but round to the same JavaScript Number.
const loweredPrice = firstQuoteRial - 1n;
for (const { fault, buyer = 0, ...changes } of [
  { fault: 'a substituted supplier', buyer: 1, order: { supplierOrganizationId: 'supplier-0' } },
  {
    fault: 'a missing supplier on both records',
    quotation: { supplierOrganizationId: '' },
    order: { supplierOrganizationId: '' },
  },
  {
    fault: 'a consistently repriced order and line',
    order: { amountMinor: (2n * loweredPrice).toString() },
    line: { unitPriceMinor: loweredPrice.toString() },
  },
  { fault: 'a foreign order', order: { organizationId: tenants[1] } },
  { fault: 'a foreign line', line: { organizationId: tenants[1] } },
  { fault: 'a different RFQ', order: { rfqId: 'rfq-1' } },
  { fault: 'a different quotation', order: { quotationId: 'quote-1' } },
  { fault: 'a detached line', line: { purchaseOrderId: 'po-1' } },
  { fault: 'an unawarded RFQ', rfq: { status: 'OPEN' } },
  { fault: 'an unsubmitted quotation', quotation: { status: 'DRAFT' } },
  { fault: 'a withdrawn quotation', quotation: { withdrawnAt: '2026-01-02T09:30:00.000Z' } },
  { fault: 'a void order', order: { status: 'VOID' } },
  {
    fault: 'a quantity exceeding the RFQ',
    order: { amountMinor: (3n * firstQuoteRial).toString() },
    line: { quantity: 3 },
  },
  { fault: 'an incorrect total', order: { amountMinor: (2n * firstQuoteRial + 1n).toString() } },
  {
    fault: 'a noncanonical unit price',
    quotation: { amountMinor: '0' + firstQuoteRial },
    line: { unitPriceMinor: '0' + firstQuoteRial },
  },
  {
    fault: 'a zero bid',
    quotation: { amountMinor: '0' },
    order: { amountMinor: '0' },
    line: { unitPriceMinor: '0' },
  },
]) {
  test(`offline restore rejects ${fault} even with recomputed manifests`, async (t) => {
    const root = mkdtempSync(join(process.cwd(), '.province-drill-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const createRecovery = await offlineFixture(fault, (source) =>
      source.replace(
        'const records = check && transactions(database, check);',
        `$&
        if (database === PROCUREMENT) {
          const [, , rfq, quotation, order, line] = records[${buyer}];
          const changes = ${JSON.stringify(changes)};
          Object.assign(rfq, changes.rfq);
          Object.assign(quotation, changes.quotation);
          Object.assign(order, changes.order);
          Object.assign(line, changes.line);
        }`,
      ),
    );
    const adapter = await createRecovery(root, profile, revision);
    await assert.rejects(adapter.restore(recoveryPlan(profile)), privateProcurementFailure);
  });
}

test('offline receipt checks reject broken or foreign revisions without repairing or disclosing them', async (t) => {
  const { restored, procurementFile } = await offlineRestore(t, profile);
  const original = readFileSync(procurementFile, 'utf8');
  const {
    rows,
    records: [a, b],
  } = JSON.parse(original);
  const [, , rfq, quotation, , , receipts] = a;
  const [first, middle, last] = receipts;
  const [tenant, foreign] = tenants;
  const expected = quotationReceiptDigest(tenant, rfq, quotation, receipts);
  assert.ok(expected);
  await restored.recheck();
  assert.equal(readFileSync(procurementFile, 'utf8'), original);

  // Exercise link validation independently of the pinned backup digest.
  for (const [request, bid] of [
    [{ ...rfq, organizationId: foreign }, quotation],
    [rfq, { ...quotation, organizationId: foreign }],
    [rfq, { ...quotation, rfqId: b[2].id }],
    [rfq, { ...quotation, revision: 2 }],
    [rfq, { ...quotation, submittedAt: middle.receivedAt }],
    [rfq, { ...quotation, receivedAt: middle.receivedAt }],
    [rfq, { ...quotation, contentCommitment: middle.contentCommitment }],
    [rfq, { ...quotation, ciphertextSha256: middle.ciphertextSha256 }],
    [{ ...rfq, issuedAt: middle.receivedAt }, quotation],
    [{ ...rfq, quotationClosingAt: last.receivedAt }, quotation],
    [{ ...rfq, issuedAt: null }, quotation],
    [{ ...rfq, quotationClosingAt: 'invalid' }, quotation],
  ])
    assert.equal(quotationReceiptDigest(tenant, request, bid, receipts), null);

  // Rehashed with @rasta/sealing for revisions 1, 1, 3. Only revision order is wrong.
  const duplicate = {
    ...middle,
    revision: 1,
    receipt: '4d260a1c85932f357f37e25288a7bf753952e14d10bdb0c7f0c3fbb2ae9fcb0b',
  };
  const broken = [
    [],
    [first, last],
    [first, middle],
    [middle, first, last],
    [first, null, last],
    [
      first,
      duplicate,
      {
        ...last,
        previousReceipt: duplicate.receipt,
        receipt: '1f31f57edddd36267745348056337e82467bc1d7db01502a18f6becfd9a1b898',
      },
    ],
    b[6],
    receipts.with(0, { ...first, previousReceipt: b[6][0].previousReceipt }),
    // @rasta/sealing hash with the middle revision bypassed.
    receipts.with(2, {
      ...last,
      previousReceipt: first.receipt,
      receipt: 'acca4804b88bfaee48c7694db0b2d3ebad60e5791e3473084407befc46b1d77d',
    }),
    ...[
      { organizationId: foreign },
      { rfqId: b[2].id },
      { quotationId: b[3].id },
      { seq: 3 },
      { revision: 1 },
      { previousReceipt: first.previousReceipt },
      { receipt: first.receipt },
      { contentCommitment: first.contentCommitment },
      { ciphertextSha256: first.ciphertextSha256 },
      { receivedAt: first.receivedAt },
      { eligibleAsOf: null },
    ].map((change) => receipts.with(1, { ...middle, ...change })),
  ];
  for (const history of broken)
    assert.equal(quotationReceiptDigest(tenant, rfq, quotation, history), null);

  // The backup fingerprint also binds eligibility evidence outside the link hash.
  const changed = receipts.with(1, { ...middle, eligibleAsOf: first.eligibleAsOf });
  const otherDigest = quotationReceiptDigest(tenant, rfq, quotation, changed);
  assert.ok(otherDigest);
  assert.notEqual(otherDigest, expected);
  for (const records of [
    [a.slice(0, 6), b],
    [a, b.with(6, receipts)],
    ...[...broken, changed].map((history) => [a.with(6, history), b]),
  ]) {
    const damaged = JSON.stringify({ rows, records });
    writeFileSync(procurementFile, damaged);
    await assert.rejects(restored.recheck(), privateProcurementFailure);
    assert.equal(readFileSync(procurementFile, 'utf8'), damaged);
  }
});

test('unchanged quotations cannot mask missing, swapped or rewritten purchase orders on recheck', async (t) => {
  const { restored, procurementFile } = await offlineRestore(t, profile);
  const {
    rows,
    records: [first, second],
  } = JSON.parse(readFileSync(procurementFile, 'utf8'));
  const [a, b] = [first.slice(0, 6), second.slice(0, 6)];
  const [beforeA, beforeB] = [a.slice(0, 4), b.slice(0, 4)];
  const unitPriceMinor = (firstQuoteRial - 1n).toString();
  for (const damaged of [
    [[...beforeA, a[5]], b],
    [a, [...beforeB, b[4]]],
    [a, [...b, b[5]]],
    [
      [...beforeA, b[4], a[5]],
      [...beforeB, a[4], b[5]],
    ],
    [
      [...beforeA, a[4], b[5]],
      [...beforeB, b[4], a[5]],
    ],
    [[...beforeA, { ...a[4], quotationId: b[3].id }, a[5]], b],
    [a, [...beforeB, { ...b[4], status: 'VOID' }, b[5]]],
    [a, [...beforeB, b[4], { ...b[5], purchaseOrderId: a[4].id }]],
    [a, [...beforeB, b[4], { ...b[5], quantity: b[5].quantity + 1 }]],
    [[...beforeA, a[4], { ...a[5], unitPriceMinor }], b],
    // Even an internally consistent replacement total cannot change the pinned price.
    [
      [
        ...beforeA,
        { ...a[4], amountMinor: (BigInt(unitPriceMinor) * BigInt(a[5].quantity)).toString() },
        { ...a[5], unitPriceMinor },
      ],
      b,
    ],
  ]) {
    // Keep both receipt histories intact so only the PO changes are under test.
    const records = [
      [...damaged[0], first[6]],
      [...damaged[1], second[6]],
    ];
    writeFileSync(procurementFile, JSON.stringify({ rows, records }));
    await assert.rejects(restored.recheck(), {
      message: 'Province restore drill failed during transaction check.',
      provinceFailure: provinceRestoreFailure({
        phase: 'transaction check',
        database: 'rasta_procurement',
      }),
    });
  }
});

test('offline insurance restores both linked tenants and rejects changed policies, claims or links on recheck', async (t) => {
  const { restored, file } = await offlineRestore(t, insured);
  await restored.recheck('insurance');
  const {
    rows,
    records: [a, b],
  } = JSON.parse(readFileSync(file, 'utf8'));
  for (const [i, [policy, claim]] of [a, b].entries()) {
    assert.equal(policy.organizationId, tenants[i]);
    assert.equal(claim.organizationId, tenants[i]);
    assert.equal(claim.policyId, policy.id);
    assert.equal(claim.assetId, policy.assetId);
    assert.equal(policy.validFrom, '2026-01-01T00:00:00.000Z');
    assert.equal(policy.validTo, '2027-01-01T00:00:00.000Z');
    assert.equal(typeof policy.premiumMinor, 'string');
    assert.equal(typeof claim.claimedAmountMinor, 'string');
  }
  const changedMinor = (BigInt(a[0].premiumMinor) + 1n).toString();
  // Even an ordered period must match both original endpoints to the millisecond.
  for (const changed of [
    [a.with(0, { ...a[0], validFrom: '2026-01-01T00:00:00.001Z' }), b],
    [a, b.with(0, { ...b[0], validTo: '2026-12-31T23:59:59.999Z' })],
  ]) {
    writeFileSync(file, JSON.stringify({ rows, records: changed }));
    await assert.rejects(restored.recheck('insurance'), insuranceFailure);
    await assert.rejects(restored.recheck(), insuranceFailure);
  }
  for (const damaged of [
    undefined,
    [a],
    [a.with(0, null), b],
    [a, b.toSpliced(1, 1)],
    [a.with(0, b[0]), b.with(0, a[0])],
    [a.with(1, b[1]), b.with(1, a[1])],
    [a, b.with(1, { ...b[1], policyId: a[0].id })],
    [a.with(1, { ...a[1], assetId: b[0].assetId }), b],
    [a.with(0, { ...a[0], premiumMinor: changedMinor }), b],
    [a, b.with(1, { ...b[1], claimedAmountMinor: a[1].claimedAmountMinor })],
  ]) {
    writeFileSync(file, JSON.stringify({ rows, records: damaged }));
    await assert.rejects(restored.recheck(), insuranceFailure);
  }
});

/** @param {unknown[][]} records @returns {string[][]} */
function rawInsuranceDigests(records) {
  return records.map(([policy, claim, documents, asset, receipts], index) => [
    tenants[index],
    ...[policy, [claim, receipts], documents, asset].map((row) =>
      createHash('sha256').update(JSON.stringify(row)).digest('hex'),
    ),
  ]);
}

test('offline insurance rejects receipt loss and substitution without changing either claim', async (t) => {
  const { restored, file } = await offlineRestore(t, insured);
  const {
    rows,
    records: [a, b],
  } = JSON.parse(readFileSync(file, 'utf8'));
  const [receipt] = a[4];
  const [other] = b[4];
  const second = { ...receipt, key: 'Second-submission' };
  assert.deepEqual(
    insuranceFingerprints([a.with(4, [receipt, second]), b]),
    rawInsuranceDigests([a.with(4, [second, receipt]), b]),
  );
  const pruned = [a.with(4, []), b];
  assert.deepEqual(insuranceFingerprints(pruned), rawInsuranceDigests(pruned));
  for (const damaged of [
    [a.slice(0, 4), b],
    [a.with(4, b[4]), b.with(4, a[4])],
    [a.with(4, [{ ...other, organization_id: tenants[0] }]), b],
    [a.with(4, [receipt, receipt]), b],
    [a.with(4, [{ ...receipt, claim_token: null }]), b],
    [a.with(4, [{ ...receipt, response_body: { ...receipt.response_body, extra: true } }]), b],
  ]) {
    assert.throws(() => insuranceFingerprints(damaged), { message: '' });
    writeFileSync(file, JSON.stringify({ rows, records: damaged }));
    await assert.rejects(restored.recheck('insurance'), privateClaimFailure);
  }
  for (const changed of [
    pruned,
    [a.with(4, [{ ...receipt, claim_token: other.claim_token }]), b],
  ]) {
    writeFileSync(file, JSON.stringify({ rows, records: changed }));
    for (const scope of /** @type {const} */ (['insurance', undefined]))
      await assert.rejects(restored.recheck(scope), privateClaimFailure);
  }
});

test('offline insurance binds active and removed claim documents to each tenant, claim and asset', async (t) => {
  const { restored, file } = await offlineRestore(t, insured);
  const intact = readFileSync(file, 'utf8');
  const {
    rows,
    records: [a, b],
  } = JSON.parse(intact);
  for (const [i, [, claim, documents]] of [a, b].entries()) {
    assert.equal(documents.length, 2);
    for (const [index, document] of documents.entries()) {
      assert.equal(document.id, 'attachment-' + i + '-' + index);
      assert.equal(document.organizationId, tenants[i]);
      assert.equal(document.claimId, claim.id);
      assert.equal(document.assetId, claim.assetId);
      assert.equal(document.documentId, 'document-' + i + '-' + index);
      assert.equal(document.documentRemovedAt, index === 0 ? null : '2026-12-02T12:00:00.123Z');
    }
  }
  const [active, removed] = a[2];
  assert.deepEqual(insuranceFingerprints([a, b]), rawInsuranceDigests([a, b]));
  await restored.recheck('insurance');

  await t.test(
    'rejects duplicates before pinning and on recheck without disclosing claims',
    async () => {
      // Document references are unique per claim. Attachment primary keys span tenants.
      const [otherActive, otherRemoved] = b[2];
      const shared = [
        a,
        b.with(2, [{ ...otherActive, documentId: removed.documentId }, otherRemoved]),
      ];
      assert.deepEqual(insuranceFingerprints(shared), rawInsuranceDigests(shared));
      for (const damaged of [
        [a.with(2, [{ ...removed }, removed]), b],
        [a.with(2, [{ ...active, id: removed.id }, removed]), b],
        [a.with(2, [{ ...active, documentId: removed.documentId }, removed]), b],
        [a, b.with(2, [{ ...otherActive, id: removed.id }, otherRemoved])],
      ]) {
        // Reject malformed source evidence even without a trusted digest to compare against.
        assert.throws(() => insuranceFingerprints(damaged), { message: '' });
        writeFileSync(file, JSON.stringify({ rows, records: damaged }));
        for (const scope of /** @type {const} */ (['insurance', undefined])) {
          await assert.rejects(restored.recheck(scope), (error) => {
            assert.ok(error instanceof Error && !('cause' in error));
            assert.equal(error.message, insuranceFailure.message);
            assert.deepEqual(JSON.parse(JSON.stringify(error)), {
              provinceFailure: insuranceFailure.provinceFailure,
            });
            return true;
          });
        }
      }
      writeFileSync(file, intact);
    },
  );

  for (const damaged of [
    [a.slice(0, 2), b],
    [a, b.with(2, [])],
    [a.with(2, [active]), b],
    [a.with(2, [removed]), b],
    [a.with(2, [active, removed, active]), b],
    [a.with(2, b[2]), b.with(2, a[2])],
    [a.with(2, [active, { ...removed, documentRemovedAt: '2026-12-02T12:00:00.124Z' }]), b],
    [a.with(2, [active, { ...removed, documentRemovedAt: null }]), b],
    [a.with(2, [{ ...active, documentRemovedAt: removed.documentRemovedAt }, removed]), b],
    [a.with(2, [{ ...active, documentRemovedAt: undefined }, removed]), b],
    [a.with(2, [{ ...active, documentId: b[2][0].documentId }, removed]), b],
    [a.with(2, [active, { ...removed, organizationId: tenants[1] }]), b],
    [a.with(2, [{ ...active, claimId: b[1].id }, removed]), b],
    [a, b.with(2, [b[2][0], { ...b[2][1], assetId: a[1].assetId }])],
  ]) {
    writeFileSync(file, JSON.stringify({ rows, records: damaged }));
    await assert.rejects(restored.recheck(), insuranceFailure);
  }
  writeFileSync(file, intact);
  await restored.recheck('insurance');
  await restored.recheck();
});

test('offline insurance binds each policy to its restored asset, owner and ownership generation', async (t) => {
  const { restored, file } = await offlineRestore(t, insured);
  const intact = readFileSync(file, 'utf8');
  const {
    rows,
    records: [a, b],
  } = JSON.parse(intact);
  for (const [i, [policy, , , asset]] of [a, b].entries()) {
    assert.ok(asset);
    assert.equal(asset.organizationId, tenants[i]);
    assert.equal(asset.id, policy.assetId);
    assert.equal(asset.ownershipGeneration, 0);
    assert.equal(asset.ownershipGeneration, policy.ownershipGeneration);
  }
  for (const damaged of [
    [a.slice(0, 3), b],
    [a, b.with(3, null)],
    [a.with(3, b[3]), b.with(3, a[3])],
    [
      a.with(3, { ...a[3], organizationId: tenants[1] }),
      b.with(3, { ...b[3], organizationId: tenants[0] }),
    ],
    [a.with(3, { ...a[3], id: b[3].id }), b],
    [a, b.with(3, { ...b[3], ownershipGeneration: 1 })],
    [a.with(3, { ...a[3], name: 'changed-machine' }), b],
  ]) {
    writeFileSync(file, JSON.stringify({ rows, records: damaged }));
    await assert.rejects(restored.recheck(), insuranceFailure);
    await assert.rejects(restored.recheck('insurance'), insuranceFailure);
  }
  writeFileSync(file, intact);
  await restored.recheck('insurance');
  await restored.recheck();
});

test('disabled insurance keeps two asset markers without policy or claim checks', async (t) => {
  const { bundle } = fixture(t, 'clean', profile, true);
  const archive = gunzipSync(readFileSync(join(bundle.directory, 'rasta_asset.dump')));
  assert.deepEqual(Object.keys(JSON.parse(archive.toString('utf8'))), ['rows']);
  const { file, restored } = await offlineRestore(t, profile);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(data, { rows: tenants.map((id) => [id, 'rasta_asset/' + id + '/' + revision]) });
  await assert.rejects(restored.recheck('insurance'), insuranceFailure);
});

test('insurance alone checks policies, claims and documents without unrelated transaction databases', async (t) => {
  const source = JSON.stringify({ provinceId: 'آزمایش', modules: ['insurance'] });
  const shared = ['asset', 'audit', 'document', 'identity', 'notification', 'organization'];
  const { file } = await offlineRestore(
    t,
    source,
    shared.map((service) => ({ service, database: 'rasta_' + service })),
  );
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).records.length, tenants.length);
});

test('source mismatch in grouped demands fails before the first selection', async (t) => {
  const source = fixture(t, 'clean', profile, true);
  source.bundle.restoreManifest = source.bundle.restoreManifest.replace(
    transactions.rasta_procurement[0][2],
    '0'.repeat(64),
  );
  let selected = false;
  await assert.rejects(
    rollbackProvinceDrill(
      () => {
        selected = true;
      },
      'misrouted',
      disposable(source),
    ),
    { message: 'Province rollback drill failed during restore.' },
  );
  assert.equal(selected, false);
  assert.equal(source.state.readbacks.at(-1), 'rasta_procurement');
});

test('valid manifests for a different province cannot start the disposable destination', async (t) => {
  const source = fixture(t, 'clean', JSON.stringify({ provinceId: 'نمونه', modules }), true);
  await assert.rejects(rollbackProvinceDrill(undefined, '503', disposable(source)), {
    message: 'Province rollback drill failed during restore.',
  });
  assert.equal(source.state.calls, 0);
  assert.deepEqual(source.state.inventory, [...databases].reverse());
});

test('matching planner outputs cannot omit a database required by the packaged services', async (t) => {
  const { bundle, drill, state } = fixture(t, 'clean', profile, true);
  let started = false;
  await assert.rejects(
    restoreProvinceDrill(bundle, {
      ...drill,
      runPlanner: async () => JSON.stringify({ restoreTargets: requiredRestores.slice(1) }),
      async startFresh() {
        started = true;
      },
    }),
    {
      message: 'Province rollback drill failed during restore.',
      provinceFailure: provinceRestoreFailure({ phase: 'preflight' }),
    },
  );
  assert.equal(started, false);
  assert.equal(state.calls, 0);
});

test('a valid archive missing one tenant blocks even baseline selection', async (t) => {
  const source = fixture(t, 'missing', profile, true);
  let selected = false;
  await assert.rejects(
    rollbackProvinceDrill(
      () => {
        selected = true;
      },
      '503',
      disposable(source),
    ),
    { message: 'Province rollback drill failed during restore.' },
  );
  assert.deepEqual(source.state.readbacks, [first]);
  assert.equal(selected, false);
});

for (const fault of [
  'changed build',
  'lost marker',
  'lost order',
  'changed line quantity',
  'reassigned return line',
  'detached demand',
  'changed group quantity',
  'detached RFQ',
  'swapped quotes',
  'changed quote amount',
  'unhealthy RFQ route',
]) {
  test(`recovery rejects ${fault} on the previous version`, async (t) => {
    const source = fixture(t, 'clean', profile, true);
    let selections = 0;
    let directory = '';
    const result = rollbackProvinceDrill(
      (dir) => {
        directory = dir;
        selections++;
        if (fault === 'changed build' && selections === 2)
          writeFileSync(join(dir, 'previous/runtime/api-gateway/dist/main.js'), 'changed');
        if (selections === 3 && fault !== 'unhealthy RFQ route') {
          const file = join(
            source.root,
            ['lost order', 'changed line quantity', 'reassigned return line'].includes(fault)
              ? 'rasta_marketplace'
              : 'rasta_procurement',
          );
          const data = JSON.parse(readFileSync(file, 'utf8'));
          if (fault === 'lost marker') data.rows.pop();
          if (fault === 'lost order') data.records[0].shift();
          if (fault === 'changed line quantity') data.records[0][1].quantity++;
          if (fault === 'reassigned return line')
            data.records[0][3].orderLineId = data.records[1][1].id;
          if (fault === 'detached demand') data.records[0][0].aggregationId = null;
          if (fault === 'changed group quantity') data.records[1][1].quantity++;
          if (fault === 'detached RFQ') data.records[1][2].aggregationId = null;
          if (fault === 'changed quote amount')
            data.records[0][3].amountRial = (firstQuoteRial - 1n).toString();
          if (fault === 'swapped quotes')
            [data.records[0][3], data.records[1][3]] = [data.records[1][3], data.records[0][3]];
          writeFileSync(file, JSON.stringify(data));
        }
      },
      '503',
      { ...disposable(source), unhealthyRestoredRoute: fault === 'unhealthy RFQ route' },
    );
    const phase = ['changed build', 'unhealthy RFQ route'].includes(fault)
      ? 'rollback'
      : 'recovery verification';
    await assert.rejects(result, {
      stopped: true,
      message: `Province rollback drill failed during ${phase}.`,
    });
    assert.equal(selections, fault === 'changed build' ? 2 : 3);
    assert.equal(existsSync(directory), false);
    assert.deepEqual(source.state.restores, databases);
  });
}

for (const fault of [
  'missing payment intent',
  'changed payment amount',
  'detached reconciliation task',
  'missing reconciliation resolution',
  'swapped resolution evidence',
  'changed ledger amount',
  'reassigned refund',
]) {
  test(`recovery rejects ${fault} with both economic markers intact`, async (t) => {
    const source = fixture(t, 'clean', profile, true);
    const file = join(source.root, 'rasta_economic');
    let selections = 0;
    await assert.rejects(
      rollbackProvinceDrill(
        () => {
          if (++selections !== 3) return;
          const data = JSON.parse(readFileSync(file, 'utf8'));
          const [a, b] = data.records;
          if (fault === 'missing payment intent') b[0] = null;
          if (fault === 'changed payment amount') a[0].amountMinor = (paymentMinor + 1n).toString();
          if (fault === 'detached reconciliation task') a[1].paymentIntentId = b[0].id;
          if (fault === 'missing reconciliation resolution') a[2] = null;
          if (fault === 'swapped resolution evidence')
            [a[2].evidenceReference, b[2].evidenceReference] = [
              b[2].evidenceReference,
              a[2].evidenceReference,
            ];
          if (fault === 'changed ledger amount') b[3].amountMinor = (paymentMinor - 1n).toString();
          if (fault === 'reassigned refund') b.at(-1).sourceReference = a.at(-1).sourceReference;
          writeFileSync(file, JSON.stringify(data));
        },
        'misrouted',
        disposable(source),
      ),
      { stopped: true, message: 'Province rollback drill failed during rollback.' },
    );
    assert.equal(selections, 3);
    assert.deepEqual(source.state.restores, databases);
    assert.equal(source.state.readbacks.at(-1), 'rasta_economic');
    assert.deepEqual(
      JSON.parse(readFileSync(file, 'utf8')).rows,
      tenants.map((id) => [id, 'rasta_economic/' + id + '/' + revision]),
    );
  });
}

// Observe the real store and interrupt only the disposable copy, after removal.
// The operator command accepts neither a path nor a fault injection option.
const journalProbe = `
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import files from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
const load = createRequire(process.argv[1]);
const api = load('../services/economic-service/dist/reward/fixture-store.js');
const { PurchasePostingFixtureStore, PurchasePostingSimulation } =
  load('../services/economic-service/dist/reward/purchase-posting-simulation.js');
const { IssuancePostingFixtureStore, IssuancePostingSimulation } =
  load('../services/economic-service/dist/reward/issuance-posting-simulation.js');
const { getContext } = load('../packages/nest-common/dist/index.js');
const { openPendingFixtureStore, pendingFixtureFile } = api;
const fault = process.env.JOURNAL_TEST_FAULT;
let directory;
let removed = false;
let reopened = false;
let injected = false;
const purchases = new Map();
const simulation = PurchasePostingSimulation.prototype;
const deliver = simulation.deliver;
simulation.deliver = async function (event) {
  const result = await deliver.call(this, event);
  if (!reopened) {
    assert.equal(event.eventName, 'SETTLEMENT_REVERSAL_APPLIED');
    assert.deepEqual(result, { compensatedGrants: 1 });
    purchases.set(event.tenantId, {
      original: this, event: structuredClone(event), statements: [], replays: 0,
    });
  } else if (getContext().organizationId !== event.tenantId) {
    if (fault === 'foreign refund') {
      injected = true;
      return { compensatedGrants: 0 };
    }
  } else {
    const purchase = purchases.get(event.tenantId);
    assert.notEqual(this, purchase.original);
    assert.deepEqual(event, purchase.event);
    if (fault === 'duplicate compensation') {
      injected = true;
      return { compensatedGrants: 1 };
    }
    if (!fault) assert.deepEqual(result, { compensatedGrants: 0 });
    purchase.replays++;
  }
  return result;
};
const checkpointTenant = simulation.checkpointTenant;
simulation.checkpointTenant = function (scope, previous) {
  const checkpoint = checkpointTenant.call(this, scope, previous);
  if (fault === 'changed transaction after replay' && purchases.get(scope.organizationId)?.replays) {
    injected = true;
    checkpoint.postings[0].claim.transactionId = 'TXN_' + '2'.repeat(26);
  }
  return checkpoint;
};
const myStatement = simulation.myStatement;
simulation.myStatement = function (orderId) {
  const statement = myStatement.call(this, orderId);
  const { organizationId, userId } = getContext();
  const purchase = purchases.get(organizationId);
  if (reopened && statement) {
    purchase.statements.push([purchase.replays, structuredClone(statement)]);
    if (!purchase.replays && fault === 'swapped owner amounts') {
      injected = true;
      const originalPoints = statement.originalPoints === '5' ? '7' : '5';
      return { ...statement, originalPoints, compensationPoints: '-' + originalPoints };
    }
    if (purchase.replays && fault === 'changed net points') {
      injected = true;
      return { ...statement, netPoints: '1' };
    }
  } else if (reopened && fault === (userId === 'USR-TEST-BUYER' ? 'foreign statement' : 'peer statement')) {
    injected = true;
    return { private: 'other buyer' };
  }
  return statement;
};
const restore = PurchasePostingFixtureStore.restoreTenant;
PurchasePostingFixtureStore.restoreTenant = function (db, scope, saved) {
  const posting = saved.postings[0];
  if (reopened && fault === 'damaged refund evidence') {
    const reader = db;
    db = {
      async $queryRaw(...args) {
        const rows = await reader.$queryRaw(...args);
        if (!rows[0]?.grants) return rows;
        injected = true;
        return [{ ...rows[0], grants: rows[0].grants.map(g => ({ ...g, points: g.points + 1 })) }];
      },
    };
  }
  const result = restore.call(this, db, scope, saved);
  if (reopened && scope.organizationId === saved.organizationId &&
      posting.offsets[0].points !== String(-posting.grants[0].points)) {
    assert.equal(result, null);
    purchases.get(scope.organizationId).rejectedDamage = true;
    if (fault === 'accepted damaged offset') {
      injected = true;
      return {};
    }
  }
  if (reopened && fault === 'spoofed restore scope' && scope.organizationId !== getContext().organizationId) {
    injected = true;
    return {};
  }
  if (reopened && scope.organizationId !== saved.organizationId && fault === 'foreign restore') {
    injected = true;
    return {};
  }
  return result;
};
const issuances = new Map();
const issuance = IssuancePostingSimulation.prototype;
const revoke = issuance.deliverRevocation;
issuance.deliverRevocation = async function (event, at) {
  const result = await revoke.call(this, event, at);
  const id = event.organizationId;
  if (!reopened) {
    assert.equal(result.status, 'SIMULATED');
    assert.equal(issuances.has(id), false);
    issuances.set(id, {
      original: this, event: structuredClone(event), points: -result.addedPoints,
      statements: [], replays: 0,
    });
  } else if (getContext().organizationId !== id) {
    if (fault === 'foreign revocation') {
      injected = true;
      return { status: 'REPLAY', addedPoints: 0 };
    }
  } else {
    const entry = issuances.get(id);
    assert.notEqual(this, entry.original);
    assert.deepEqual(event, entry.event);
    entry.replays++;
    if (fault === 'duplicate revocation') {
      injected = true;
      return { status: 'SIMULATED', addedPoints: -entry.points };
    }
    if (!fault) assert.deepEqual(result, { status: 'REPLAY', addedPoints: 0 });
  }
  return result;
};
const issuanceStatement = issuance.myStatement;
issuance.myStatement = function (id) {
  const statement = issuanceStatement.call(this, id);
  const { organizationId, userId } = getContext();
  const entry = issuances.get(organizationId);
  if (reopened && statement) {
    entry.statements.push([entry.replays, structuredClone(statement)]);
    if (entry.replays && fault === 'changed issuance balance') {
      injected = true;
      return { ...statement, remainingPoints: '1' };
    }
  } else if (reopened && fault === (userId === 'USR-TEST-OWNER' ?
      'foreign issuance statement' : 'peer issuance statement')) {
    injected = true;
    return { private: 'other beneficiary' };
  }
  return statement;
};
const issuanceCheckpoint = issuance.checkpointTenant;
issuance.checkpointTenant = function (scope, province) {
  const checkpoint = issuanceCheckpoint.call(this, scope, province);
  if (fault === 'changed issuance after replay' && issuances.get(scope.organizationId)?.replays) {
    injected = true;
    checkpoint.awards[0].evidence.offsets[0].revokedAt = '2026-04-01T00:00:01.000Z';
  }
  return checkpoint;
};
const restoreIssuance = IssuancePostingFixtureStore.restore;
IssuancePostingFixtureStore.restore = function (owner, scope, saved, at) {
  const tenant = saved.organizationId;
  const { original, offsets: [offset] } = saved.awards[0].evidence;
  const entry = issuances.get(tenant);
  let invalid;
  if (scope.organizationId !== getContext().organizationId) invalid = 'spoofed issuance scope';
  else if (scope.organizationId !== tenant) invalid = 'foreign issuance restore';
  else if (offset.organizationId !== tenant) invalid = 'mixed issuance tenant';
  else if (offset.points !== -original.frozenPoints) invalid = 'accepted damaged issuance offset';
  if (!invalid && fault === 'unconfirmed revocation') {
    owner = { ...owner, async readIssuance() { injected = true; return null; } };
  }
  const result = restoreIssuance.call(this, owner, scope, saved, at);
  if (invalid) {
    assert.equal(result, null);
    if (fault === invalid) {
      injected = true;
      return {};
    }
  } else {
    assert.deepEqual(saved, entry.persisted);
    assert.equal(original.frozenPoints, entry.points);
    assert.equal(saved.awards[0].evidence.offsets.length, 1);
    entry.restored = Boolean(result);
  }
  return result;
};
api.openPendingFixtureStore = (dir) => {
  const store = openPendingFixtureStore(dir);
  if (!directory) {
    directory = dir;
    return store;
  }
  if (!removed || directory !== dir || !existsSync(join(dir, pendingFixtureFile))) throw Error();
  reopened = true;
  const readIssuances = id => {
    const value = store.readIssuances(id);
    if (id !== getContext().organizationId) {
      if (fault === 'issuance tenant leak') {
        injected = true;
        return 'private award';
      }
      return value;
    }
    const saved = JSON.parse(value);
    issuances.get(id).persisted = saved;
    if (id === 'ORG-DRILL-B' && fault === 'damaged second issuance') {
      injected = true;
      saved.awards[0].evidence.original.frozenPoints++;
      return JSON.stringify(saved);
    }
    return value;
  };
  const faults = {
    'lost purchase': { readPurchases: () => undefined },
    'wrong issuance': { readIssuances: () => 'private award' },
    'lost pending': { read: () => null },
    'reappearing delivery': {
      read: id => store.read(id) ?? (store.readPurchases(id) ? 'old delivery' : null),
    },
    'tenant leak': { readPurchases: id => store.readPurchases(id) ?? 'private grant' },
    'foreign claim': { create: () => true },
    'foreign acknowledgement': { remove: () => true },
  };
  if (!Object.hasOwn(faults, fault)) return { ...store, readIssuances };
  injected = true;
  return { ...store, readIssuances, ...faults[fault] };
};
const unlink = files.unlink;
files.unlink = async (path) => {
  if (path !== join(directory, pendingFixtureFile)) throw Error();
  const archive = path + '.backup';
  const bytes = await files.readFile(archive);
  if (!bytes.equals(await files.readFile(path)) || ((await files.stat(archive)).mode & 0o077))
    throw Error();
  await unlink(path);
  removed = !existsSync(path);
  if (fault === 'bit flip') {
    bytes[bytes.length - 1] ^= 1;
    await files.writeFile(archive, bytes);
  } else if (fault === 'truncated') {
    await files.truncate(archive, bytes.length - 1);
  } else if (fault === 'missing') {
    await unlink(archive);
  } else if (fault === 'hard link') {
    await files.link(archive, archive + '.alias');
  } else if (fault === 'symlink') {
    await files.rename(archive, archive + '.original');
    await files.symlink(archive + '.original', archive);
  } else if (fault === 'storage error') {
    injected = true;
    throw Error('private storage detail ' + path + ' ' + bytes.subarray(0, 16).toString('hex'));
  } else return;
  injected = true;
};
syncBuiltinESMExports();
process.on('exit', () => {
  if (!removed || existsSync(directory)) process.exitCode = 2;
  if (injected !== Boolean(fault)) process.exitCode = 3;
  if (reopened !== (process.env.EXPECT_REOPEN === '1')) process.exitCode = 4;
  if (!fault) {
    assert.equal(purchases.size, 2);
    for (const [id, credit] of [['ORG-DRILL-A', '5'], ['ORG-DRILL-B', '7']]) {
      const { statements, replays, rejectedDamage } = purchases.get(id);
      const expected = { originalPoints: credit, compensationPoints: '-' + credit, netPoints: '0' };
      assert.deepEqual(statements, [[0, expected], [1, expected]]);
      assert.equal(replays, 1);
      assert.equal(rejectedDamage, true);
    }
    assert.equal(issuances.size, 2);
    for (const [id, credit] of [['ORG-DRILL-A', '13'], ['ORG-DRILL-B', '17']]) {
      const { statements, replays, restored } = issuances.get(id);
      const expected = { originalPoints: credit, compensationPoints: '-' + credit, remainingPoints: '0' };
      assert.equal(restored, true);
      assert.deepEqual(statements, [[0, expected], [1, expected]]);
      assert.equal(replays, 1);
    }
  }
});
`;

/** @param {NodeJS.ProcessEnv} env @param {boolean} [probe] */
function runJournal(env, probe = false) {
  const cli = fileURLToPath(new URL('./province-restore-drill.mjs', import.meta.url));
  const args = probe
    ? ['--import', 'data:text/javascript,' + encodeURIComponent(journalProbe)]
    : [];
  const result = spawnSync(process.execPath, [...args, cli], {
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  assert.ifError(result.error);
  // Node 22 may emit its own SQLite warning when the fixture store loads.
  const stderr = result.stderr.replace(
    /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n/m,
    '',
  );
  return { status: result.status, stdout: result.stdout, stderr };
}

const journalEnv = { NODE_ENV: 'test', RASTA_PROVINCE_REWARD_JOURNAL_DRILL: '1' };
const journalFailure = {
  status: 1,
  stdout: '',
  stderr: 'Province reward journal restore drill failed.\n',
};

test('reward journal requires exact opt-in and test mode', () => {
  for (const env of [
    { NODE_ENV: 'test' },
    { ...journalEnv, RASTA_PROVINCE_REWARD_JOURNAL_DRILL: 'true' },
  ]) {
    assert.deepEqual(runJournal(env), {
      status: 1,
      stdout: '',
      stderr: 'An isolated backup drill runner is required.\n',
    });
  }
  assert.deepEqual(runJournal({ ...journalEnv, NODE_ENV: 'development' }), journalFailure);
});

test('reward journal restores both tenants from a private backup and reports counts only', () => {
  const rewardJournal = {
    tenants: 2,
    pendingDeliveries: 1,
    purchasePostings: 2,
    issuancePostings: 2,
  };
  assert.deepEqual(runJournal({ ...journalEnv, EXPECT_REOPEN: '1' }, true), {
    status: 0,
    stdout: JSON.stringify({ rewardJournal }) + '\n',
    stderr: '',
  });
});

for (const fault of ['bit flip', 'truncated', 'missing', 'hard link', 'symlink', 'storage error']) {
  test(`reward journal rejects ${fault} before reopening and cleans up privately`, () => {
    assert.deepEqual(
      runJournal({ ...journalEnv, JOURNAL_TEST_FAULT: fault }, true),
      journalFailure,
    );
  });
}

for (const fault of [
  'lost pending',
  'reappearing delivery',
  'lost purchase',
  'wrong issuance',
  'damaged second issuance',
  'issuance tenant leak',
  'spoofed issuance scope',
  'foreign issuance restore',
  'mixed issuance tenant',
  'accepted damaged issuance offset',
  'peer issuance statement',
  'foreign issuance statement',
  'foreign revocation',
  'unconfirmed revocation',
  'duplicate revocation',
  'changed issuance after replay',
  'changed issuance balance',
  'tenant leak',
  'foreign claim',
  'foreign acknowledgement',
  'spoofed restore scope',
  'foreign restore',
  'peer statement',
  'foreign statement',
  'foreign refund',
  'accepted damaged offset',
  'damaged refund evidence',
  'duplicate compensation',
  'swapped owner amounts',
  'changed transaction after replay',
  'changed net points',
]) {
  test(`reward journal rejects ${fault} on reopened store without reporting success`, () => {
    assert.deepEqual(
      runJournal({ ...journalEnv, JOURNAL_TEST_FAULT: fault, EXPECT_REOPEN: '1' }, true),
      journalFailure,
    );
  });
}

test('restored reward statements through the customer API', async (t) => {
  const { compensatedRewards, statementApi } =
    await import('./__tests__/province-reward-restore.mjs');
  const fixture = await compensatedRewards(t);
  const statements = [
    {
      stream: 'purchase',
      owner: 'buyer',
      peer: 'owner',
      module: 'parts',
      body: { orderId: fixture.orderId },
      expected: { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
    },
    {
      stream: 'issuance',
      owner: 'owner',
      peer: 'buyer',
      module: 'insurance',
      body: { issuanceId: fixture.issuanceId },
      expected: { originalPoints: '30', compensationPoints: '-30', remainingPoints: '0' },
    },
  ];

  for (const replay of [false, true]) {
    const phase = replay ? 'after replay and restart' : 'after restore';
    await t.test('only the owner can read each compensation ' + phase, async (child) => {
      if (replay) await fixture.replay();
      const read = await statementApi(child, fixture.reopen());
      for (const { stream, owner, peer, body, expected } of statements) {
        await read(stream, owner, body)
          .expect('Cache-Control', 'private, no-store')
          .expect(200, { source: 'FIXTURE', statement: expected });
        await read(stream, peer, body)
          .expect('Cache-Control', 'private, no-store')
          .expect(200, { source: 'FIXTURE', statement: null });
        await read(stream, 'foreign-' + owner, body).expect(403);
        await read(stream, 'auditor', body).expect(403);
        await read(stream, null, body).expect(401);
        await read(stream, owner, { ...body, organizationId: 'ORG-BETA' }).expect(400);
      }
    });
  }

  for (const disabled of ['parts', 'insurance', 'rewards']) {
    await t.test('disabling ' + disabled + ' closes its statements', async (child) => {
      const read = await statementApi(child, fixture.reopen(), { disabled });
      for (const { stream, owner, module, body, expected } of statements) {
        const result = read(stream, owner, body);
        if (disabled === 'rewards' || disabled === module) await result.expect(403);
        else await result.expect(200, { source: 'FIXTURE', statement: expected });
      }
    });
  }

  for (const { stream: missing } of statements) {
    await t.test(
      'missing ' + missing + ' history blocks recovery and its statement',
      async (child) => {
        const reopen = await fixture.withoutHistory(missing);
        const read = await statementApi(child, reopen(), { missing });
        for (const { stream, owner, body, expected } of statements) {
          const result = read(stream, owner, body);
          if (stream === missing) await result.expect(403);
          else await result.expect(200, { source: 'FIXTURE', statement: expected });
        }
      },
    );
  }
});

test('round-trips both tenants for the selected owners using pinned binary stdin', async (t) => {
  const { bundle, drill, state } = fixture(t);
  state.replaceAfterCheck = true;
  assert.deepEqual(await restoreProvinceDrill(bundle, drill), { databases: markerDatabases });
  assert.deepEqual(state.restores, markerDatabases);
});

test('same-length corruption of the final archive prevents all destination commands', async (t) => {
  const { bundle, drill, state } = fixture(t);
  const path = join(bundle.directory, lastMarker + '.dump');
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(path, bytes);
  await assert.rejects(restoreProvinceDrill(bundle, drill), /failed during preflight/);
  assert.equal(state.calls, 0);
});

test('both manifests must bind the destination profile even for identical services', async (t) => {
  const { bundle, drill, state } = fixture(t);
  const other = JSON.stringify({ ...JSON.parse(markerProfile), provinceId: 'نمونه' });
  await assert.rejects(
    restoreProvinceDrill({ ...bundle, profile: other }, drill),
    /during preflight/,
  );
  const dumpManifest = bundle.dumpManifest.replace(
    /"profileDigest": "[^"]+"/,
    '"profileDigest": "wrong"',
  );
  await assert.rejects(
    restoreProvinceDrill({ ...bundle, dumpManifest }, drill),
    /during preflight/,
  );
  assert.equal(state.calls, 0);
});

test('unexpected source target, duplicate key or non-drill project never reaches runner', async (t) => {
  const { bundle, drill, state } = fixture(t);
  for (const restoreManifest of [
    bundle.restoreManifest.replace(lastMarker, 'rasta_insurance'),
    bundle.restoreManifest.replace('{', '{"targets": [],'),
  ]) {
    await assert.rejects(
      restoreProvinceDrill({ ...bundle, restoreManifest }, drill),
      /during preflight/,
    );
  }
  await assert.rejects(
    restoreProvinceDrill(bundle, { ...drill, project: 'other' }),
    /during preflight/,
  );
  assert.equal(state.calls, 0);
});

test('extra infrastructure database or occupied last target blocks every restore', async (t) => {
  const { bundle, drill, state, root } = fixture(t);
  state.inventory.push('keycloak');
  await assert.rejects(restoreProvinceDrill(bundle, drill), /destination check/);
  state.inventory.pop();
  writeFileSync(join(root, lastMarker), 'occupied');
  await assert.rejects(restoreProvinceDrill(bundle, drill), /destination check/);
  assert.deepEqual(state.restores, []);
});

test('valid archives with cross-tenant marker swaps fail closed on readback', async (t) => {
  const { bundle, drill, state } = fixture(t, 'swap');
  await assert.rejects(restoreProvinceDrill(bundle, drill), {
    message: 'Province restore drill failed during tenant marker check.',
    provinceFailure: provinceRestoreFailure({ phase: 'tenant marker check', database: first }),
  });
  assert.deepEqual(state.restores, [first]);
});

test('a failed transaction recheck identifies the database without exposing quotation details', async (t) => {
  const source = fixture(t, 'clean', profile, true);
  const restored = await disposable(source).restore({
    binding: {
      revision,
      pin: 'a'.repeat(64),
      profileDigest: JSON.parse(source.bundle.dumpManifest).profileDigest,
    },
    requiredRestores,
  });
  const database = 'rasta_procurement';
  const file = join(source.root, database);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.records[0][3].amountRial = (firstQuoteRial - 1n).toString();
  writeFileSync(file, JSON.stringify(data));
  await assert.rejects(restored.recheck(), {
    message: 'Province restore drill failed during transaction check.',
    provinceFailure: provinceRestoreFailure({ phase: 'transaction check', database }),
  });
});

test('rollback, recovery and cleanup checklists discard even a known stale database', () => {
  for (const phase of ['rollback verification', 'recovery verification', 'cleanup']) {
    const failure = provinceRestoreFailure({ phase, database: last });
    assert.equal(failure.phase, phase);
    assert.ok(!Object.hasOwn(failure, 'database'));
  }
});

test('failed command stops the drill and keeps diagnostics private', async (t) => {
  const { bundle, drill, state } = fixture(t);
  state.failRestore = true;
  await assert.rejects(restoreProvinceDrill(bundle, drill), {
    message: 'Province restore drill failed during archive restore.',
    provinceFailure: provinceRestoreFailure({ phase: 'archive restore', database: first }),
  });
  assert.deepEqual(state.restores, [first]);
});

// Inject only the transport into the guarded CLI. No executable on PATH, daemon,
// socket, credentials or inherited CLI configuration are needed for these tests.
const inject = `
import child from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
const spawn = child.spawn;
child.spawn = (command, args, options) => {
  if (command === 'docker' && args.includes('down') && fs.existsSync('interrupt-cleanup'))
    process.emit('SIGTERM');
  if (command === 'docker') return spawn(process.execPath, ['transport.cjs', ...args], options);
  if (command !== process.execPath || !args[0].endsWith('/province-bundle-plan.mjs')) throw Error();
  return spawn(command, args, options);
};
// Observe real guarded gateway starts. Faults affect only the disposable fixture.
const spawnSync = child.spawnSync;
child.spawnSync = (command, args, options) => {
  const result = spawnSync(command, args, options);
  if (args[0]?.endsWith('/province-bundle.mjs') && args[2].endsWith('/previous') &&
      fs.existsSync('wrong-owner')) {
    const file = join(args[2], 'runtime/marketplace-service/selection.json');
    const selection = JSON.parse(fs.readFileSync(file, 'utf8'));
    selection.databaseSetting = 'DATABASE_URL_PROCUREMENT';
    fs.writeFileSync(file, JSON.stringify(selection));
  }
  if (args[0] !== 'start.mjs' || !options.env?.DRILL_DATA) return result;
  const root = dirname(options.env.DRILL_DATA);
  const { slot, pin } = JSON.parse(fs.readFileSync(join(root, 'active.json'), 'utf8'));
  const restored = slot === 'previous' && fs.existsSync('boots');
  if ((slot === 'candidate' && fs.existsSync('change-build')) ||
      (restored && fs.existsSync('change-restored-build'))) {
    fs.appendFileSync(join(root, 'previous/runtime/api-gateway/dist/main.js'), '\\n// changed');
  }
  if (slot === 'candidate' && fs.existsSync('lose-marker')) {
    const path = join('db', '${first}');
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    data.rows.shift();
    fs.writeFileSync(path, JSON.stringify(data));
  }
  if (slot === 'candidate' && fs.existsSync('swap-last')) {
    const path = join('db', '${last}');
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    [data.rows[0][1], data.rows[1][1]] = [data.rows[1][1], data.rows[0][1]];
    fs.writeFileSync(path, JSON.stringify(data));
  }
  if (slot === 'candidate' && (fs.existsSync('cross-link-resolution') || fs.existsSync('missing-task'))) {
    const path = join('db', 'rasta_economic');
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    const [a, b] = data.records;
    if (fs.existsSync('missing-task')) a[1] = null;
    else a[2].paymentIntentId = b[0].id;
    fs.writeFileSync(path, JSON.stringify(data));
  }
  if (slot === 'candidate' && (fs.existsSync('missing-return') || fs.existsSync('cross-link-refund'))) {
    const missing = fs.existsSync('missing-return');
    const path = join('db', missing ? 'rasta_marketplace' : 'rasta_economic');
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    const [a, b] = data.records;
    if (missing) a[2] = null;
    else b.at(-1).sourceReference = a.at(-1).sourceReference;
    fs.writeFileSync(path, JSON.stringify(data));
  }
  const damage = ['change-quote', 'change-po-quantity', 'change-po-price'].find((name) => fs.existsSync(name));
  const swapRestoredQuotes = restored && fs.existsSync('swap-restored-quotes');
  if ((slot === 'candidate' && damage) || swapRestoredQuotes) {
    const path = join('db', 'rasta_procurement');
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    if (swapRestoredQuotes) {
      const [a, b] = data.records;
      [a[3].amountRial, b[3].amountRial] = [b[3].amountRial, a[3].amountRial];
    }
    if (damage === 'change-quote') data.records[0][3].amountRial = data.records[1][3].amountRial;
    if (damage === 'change-po-quantity') data.records[1][5].quantity++;
    if (damage === 'change-po-price') {
      const line = data.records[0][5];
      line.unitPriceMinor = (BigInt(line.unitPriceMinor) - 1n).toString();
    }
    fs.writeFileSync(path, JSON.stringify(data));
  }
  const responses = JSON.parse(result.stdout);
  if (slot === 'candidate' && fs.existsSync('unhealthy-candidate')) {
    responses[0][1] = 503;
    result.stdout = JSON.stringify(responses);
  }
  const [[, status]] = responses;
  if (options.env.DRILL_CANDIDATE === 'exposed') {
    const marker = responses.find(([path]) => path === '/v1/orders')[2];
    // Negative controls change one observed response, leaving health and the build intact.
    const deniedWithBody = restored && fs.existsSync('restored-body');
    let leak;
    if (slot === 'candidate' && fs.existsSync('extra-exposure')) leak = '/v1/insurance-policies';
    if (deniedWithBody || (restored && fs.existsSync('restored-exposure'))) leak = '/v1/warehouses';
    if (leak) {
      const response = responses.find(([path]) => path === leak);
      if (!deniedWithBody) response[1] = 200;
      response[2] = marker;
      result.stdout = JSON.stringify(responses);
    }
    // Never persist response bodies or tenant fingerprints.
    const routes = responses.slice(1).map(([path, code, body]) =>
      [path, code, body === '' ? 'empty' : body === marker ? 'marker' : 'unexpected']);
    fs.appendFileSync('routes', JSON.stringify(routes) + '\\n');
  }
  fs.appendFileSync('boots', [slot, pin, status].join(' ') + '\\n');
  return result;
};
syncBuiltinESMExports();
`;
const interruptedBytes = 8;
const transport = `
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
${fingerprints}
const fs = require('node:fs');
const { join } = require('node:path');
const read = path => JSON.parse(fs.readFileSync(path, 'utf8'));
const report = read('report.json');
const { project, temporary, recoveryId } = report;
assert.equal(report.passed, false);
assert.equal(report.province?.restartRecommendation, undefined);
assert.equal(process.env.RASTA_DRILL_RECOVERY_ID, recoveryId);
assert.ok(report.processGroups.includes(process.pid));
const args = process.argv.slice(2);
const trace = line => fs.appendFileSync('trace', line + '\\n');
if (args[0] === 'compose') {
  const file = join(temporary, 'compose.json');
  assert.deepEqual(args.slice(1,5), ['--project-name', project, '--file', file]);
  const restored = read(file).services.restored;
  const init = join(temporary, 'infrastructure/docker/postgres');
  assert.equal(restored.volumes[1], init + ':/docker-entrypoint-initdb.d:ro');
  assert.deepEqual(fs.readdirSync(init), []);
  assert.equal(fs.readFileSync(restored.env_file[0], 'utf8'), '');
  if (args[5] === 'up') {
    assert.deepEqual(args.slice(6), ['-d','--wait','--wait-timeout','300','restored']);
  } else assert.deepEqual(args.slice(5), ['down','--volumes','--timeout','15']);
  trace(args[5]);
} else if (args[0] === 'exec') {
  assert.deepEqual(args.slice(1,3), ['-i', project + '-restored']);
  const db = args.at(-1);
  const path = join('db', db);
  const input = fs.readFileSync(0);
  if (args[3] === 'createdb') {
    assert.deepEqual(args.slice(4,-1), ['--no-password','-U','rasta','--template=template0','--']);
    trace('create ' + db);
    fs.writeFileSync(path, '', { flag: 'wx' });
  } else if (args[3] === 'pg_restore') {
    trace('restore ' + db);
    if (db === '${second}' && fs.existsSync('interrupt')) {
      fs.writeFileSync(path, input.subarray(0, ${interruptedBytes}));
      fs.writeFileSync('in-flight.json', JSON.stringify(report), {mode: 0o600});
      process.kill(process.pid, 'SIGTERM');
    }
    if (db === 'rasta_audit' && fs.existsSync('fail')) {
      process.stderr.write('private synthetic failure');
      process.exit(1);
    }
    assert.equal(fs.statSync(path).size, 0);
    fs.writeFileSync(path, require('node:zlib').gunzipSync(input));
  } else {
    assert.equal(args[3], 'psql');
    let result;
    if (input.includes('pg_database')) {
      assert.equal(db, 'postgres');
      result = fs.readdirSync('db');
    } else if (input.includes('pg_class')) result = [db, fs.statSync(path).size === 0];
    else if (input.includes('jsonb_agg')) {
      trace('transactions ' + db);
      result = [db, fingerprints(read(path).records)];
    } else {
      assert.match(input.toString('utf8'), ${markerReadback});
      const data = read(path);
      const rows = data.rows ?? data;
      for (const [, value] of rows) trace('marker ' + value);
      result = [db, rows];
    }
    process.stdout.write(JSON.stringify(result));
  }
} else {
  assert.equal(args[1], 'ls');
  assert.equal(args.at(-1), 'label=com.docker.compose.project=' + project);
  trace(args[0]);
  if (args[0] === 'volume' && fs.existsSync('leftover')) process.stdout.write('private synthetic volume');
}
`;

/** @param {import('node:test').TestContext} t @param {'clean' | 'extra'} [markers] */
function guardedFixture(
  t,
  markers = 'clean',
  versioned = false,
  source = versioned ? profile : markerProfile,
) {
  const { root, bundle } = fixture(t, markers, source, versioned);
  const trusted = join(root, 'trusted');
  mkdirSync(trusted, { mode: 0o700 });
  writeFileSync(join(trusted, 'restore-manifest.json'), bundle.restoreManifest, { mode: 0o600 });
  writeFileSync(join(trusted, 'dump-manifest.json'), bundle.dumpManifest, { mode: 0o600 });
  return guardedAttempt(root, trusted, bundle, versioned, source);
}

/** @param {string} root @param {string} trusted @param {ReturnType<typeof fixture>['bundle']} bundle @param {boolean} versioned */
function guardedAttempt(root, trusted, bundle, versioned, source = profile, existingTarget = '') {
  // Only the synthetic transport shares database files. Each run owns a separate report.
  if (existingTarget) symlinkSync(existingTarget, join(root, 'db'), 'dir');
  else mkdirSync(join(root, 'db'));
  writeFileSync(join(root, 'inject.mjs'), inject);
  writeFileSync(join(root, 'transport.cjs'), transport);
  writeFileSync(
    join(root, 'docker-compose.yml'),
    JSON.stringify({
      services: { postgres: { image: 'fixture@sha256:' + 'a'.repeat(64), healthcheck: {} } },
    }),
  );
  const cli = fileURLToPath(new URL('./backup-restore-drill.mjs', import.meta.url));
  const reportPath = join(root, 'report.json');
  /** @param {string[]} extra */
  const invoke = (extra, trustedDir = trusted) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        './inject.mjs',
        cli,
        '--report',
        reportPath,
        '--province-fixtures',
        bundle.directory,
        '--trusted-manifests',
        trustedDir,
        ...extra,
      ],
      {
        cwd: root,
        env: {
          TMPDIR: root,
          HOME: root,
          PATH: root,
          RASTA_DRILL_ROOT: root,
          RASTA_PROVINCE_PROFILE: source,
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
  /** @param {string} [trustedDir] @param {string[]} [extra] */
  const execute = (trustedDir = trusted, extra = []) => {
    const result = invoke(extra, trustedDir);
    assert.ifError(result.error);
    const raw = readFileSync(reportPath, 'utf8');
    assertNoPaymentDetails(raw + result.stdout + result.stderr);
    assertNoReturnDetails(raw + result.stdout + result.stderr);
    assertNoPurchaseOrderDetails(raw + result.stdout + result.stderr);
    assert.doesNotMatch(
      raw + result.stdout + result.stderr,
      /ORG-DRILL-|private synthetic|آزمایش|900719925474099[34]|quote-[01]/,
    );
    for (const [, ...hashes] of Object.values(transactions).flat())
      for (const hash of hashes) assert.ok(!(raw + result.stdout + result.stderr).includes(hash));
    const report = JSON.parse(raw);
    if (!report.passed || !versioned) {
      assert.equal(report.province?.restartRecommendation, undefined);
      assert.doesNotMatch(
        raw + result.stdout + result.stderr,
        /restartRecommendation|isolated-rehearsal/,
      );
    }
    const leftover = existsSync(join(root, 'leftover'));
    assert.equal(report.cleanup.passed, !leftover, result.stderr);
    assert.equal(existsSync(report.temporary), leftover);
    assert.ok(!result.stdout.includes(root));
    assert.deepEqual(report.processGroups ?? [], []);
    const trace = join(root, 'trace');
    const operations = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [];
    // Resource probes run concurrently, after Compose down.
    if (operations.length) {
      assert.deepEqual(operations.splice(-3).sort(), ['container', 'network', 'volume']);
      assert.equal(operations.pop(), 'down');
    }
    return {
      report,
      operations,
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
    };
  };
  return { root, trusted, bundle, execute, invoke };
}

const created = databases.map((db) => 'create ' + db);
/** @param {string} db @returns {string[]} */
const restoredDatabase = (db) => [
  'restore ' + db,
  'marker ' + db + '/ORG-DRILL-A',
  'marker ' + db + '/ORG-DRILL-B',
];
const markerCreated = markerDatabases.map((db) => 'create ' + db);
const markerRestored = markerDatabases.flatMap(restoredDatabase);
const restored = databases.flatMap(restoredDatabase);

const EXPOSURE_DAMAGE = /** @type {const} */ ([
  'extra-exposure',
  'restored-exposure',
  'restored-body',
]);

/** @typedef {typeof EXPOSURE_DAMAGE[number]} ExposureDamage */
/** @param {string} root @param {ExposureDamage} [damage] */
function verifyExposureProbes(root, damage) {
  const enabled = [
    '/v1/orders',
    '/v1/demand-requests',
    '/v1/aggregations',
    '/v1/rfqs',
    '/v1/rfqs/R1/quotations/mine',
  ].map((path) => [path, 200, 'marker']);
  const rewards = ['/v1/rewards/me', 403, 'empty'];
  const warehouses = ['/v1/warehouses', 403, 'empty'];
  const insurance = ['/v1/insurance-policies', 403, 'empty'];
  const exposed = ['/v1/warehouses', 200, 'marker'];
  let restoredWarehouse = warehouses;
  if (damage === 'restored-exposure') restoredWarehouse = exposed;
  if (damage === 'restored-body') restoredWarehouse = ['/v1/warehouses', 403, 'marker'];
  const probes = readFileSync(join(root, 'routes'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(probes, [
    [...enabled, rewards, warehouses, insurance],
    [
      ...enabled,
      ['/v1/rewards/me', 200, 'marker'],
      exposed,
      damage === 'extra-exposure' ? ['/v1/insurance-policies', 200, 'marker'] : insurance,
    ],
    [...enabled, rewards, restoredWarehouse, insurance],
  ]);
}

/** @param {import('./province-restore-drill.mjs').RestoreAction} [action] @returns {string[]} */
function provinceOptions(action) {
  if (action === undefined) return [];
  return action === 'planned-rollback'
    ? ['--province-planned-rollback']
    : ['--province-fault', action];
}

/** @param {import('node:test').TestContext} t @param {import('./province-restore-drill.mjs').RestoreAction} [action] */
function verifySnapshotRollback(t, action, attempt = guardedFixture(t, 'clean', true)) {
  const { execute, bundle, root } = attempt;
  const { report, operations, status, stderr } = execute(undefined, provinceOptions(action));
  assert.equal(status, 0, stderr);
  assert.equal(report.version, 5);
  assert.equal(report.passed, true);
  assert.equal(report.provinceFailure, undefined);
  assert.equal(report.provinceCheck, undefined);
  assert.equal(report.provinceInputs, undefined);
  const { recovery, disabled } = report.province;
  const planned = action === 'planned-rollback';
  const candidate = planned ? recovery.replaced : recovery.rejected;
  assert.ok(!Object.hasOwn(recovery, planned ? 'rejected' : 'replaced'));
  assert.deepEqual(report.province.restartRecommendation, {
    scope: 'isolated-rehearsal',
    slot: 'previous',
    requiredRestores,
  });
  assert.equal(recovery.revision, revision);
  assert.equal(candidate.revision, revision);
  assert.equal(recovery.profileDigest, JSON.parse(bundle.dumpManifest).profileDigest);
  assert.notEqual(candidate.profileDigest, recovery.profileDigest);
  assert.equal(
    candidate.profileDigest,
    digestProfile({ provinceId: 'آزمایش', modules: [...modules, 'rewards'] }),
  );
  assert.match(recovery.pin, /^[a-f0-9]{64}$/);
  assert.match(candidate.pin, /^[a-f0-9]{64}$/);
  assert.notEqual(candidate.pin, recovery.pin);
  const candidateStatus = action === '503' ? 503 : 200;
  assert.deepEqual(readFileSync(join(root, 'boots'), 'utf8').trim().split('\n'), [
    `previous ${recovery.pin} 200`,
    `candidate ${candidate.pin} ${candidateStatus}`,
    `previous ${recovery.pin} 200`,
  ]);
  assert.equal(recovery.dumpManifestSha256, JSON.parse(bundle.restoreManifest).dumpManifestSha256);
  assert.deepEqual(disabled, ['/v1/rewards/me', '/v1/warehouses', '/v1/insurance-policies']);
  assert.deepEqual(report.province.databases, databases);
  assert.deepEqual(recovery.databases, databases);
  assert.equal(report.province.restored, 'previous');
  assert.equal(report.province.candidateStatus, candidateStatus);
  if (action === '503' || planned) assert.ok(!Object.hasOwn(report.province, 'failedRoute'));
  else if (action === 'exposed') {
    assert.equal(report.province.failedRoute, '/v1/warehouses');
    verifyExposureProbes(root);
  } else assert.equal(report.province.failedRoute, '/v1/rewards/me');
  assert.equal(report.province.enabled.length, 5);
  assert.deepEqual(report.province.enabled, [
    '/v1/orders',
    '/v1/demand-requests',
    '/v1/aggregations',
    '/v1/rfqs',
    '/v1/rfqs/R1/quotations/mine',
  ]);
  assert.deepEqual(operations.slice(0, created.length + 1), ['up', ...created]);
  verifyReadbacks(operations, planned ? 3 : 2);
  t.diagnostic(JSON.stringify(recovery));
  return report;
}

/** @param {string[]} operations @param {1 | 2 | 3} passes */
function verifyReadbacks(operations, passes) {
  assert.deepEqual(
    operations.filter((op) => op.startsWith('restore ')),
    databases.map((db) => 'restore ' + db),
  );
  const owners = [
    'transactions rasta_economic',
    'transactions rasta_marketplace',
    'transactions rasta_procurement',
    'transactions rasta_supplier',
  ];
  // Selection and the launcher check each pin economic evidence before startup.
  const withBootChecks = (/** @type {string[]} */ full) => {
    const economic = full.filter((op) => op.includes('rasta_economic'));
    return [
      ...full,
      ...economic,
      ...economic,
      ...(passes === 3 ? full : []),
      ...(passes === 1 ? [] : [...economic, ...economic, ...full]),
    ];
  };
  assert.deepEqual(
    operations.filter((op) => op.startsWith('transactions ')),
    withBootChecks(owners),
  );
  const checks = restored.filter((op) => op.startsWith('marker ')).map((op) => op + '/' + revision);
  assert.deepEqual(
    operations.filter((op) => op.startsWith('marker ')),
    withBootChecks(checks),
  );
}

/**
 * @param {ReturnType<ReturnType<typeof guardedAttempt>['execute']>} result
 * @param {string} phase
 * @param {string} [database]
 * @returns {string}
 */
function verifySnapshotFailure({ report, status, stdout }, phase, database) {
  assert.equal(status, 1);
  assert.equal(report.passed, false);
  assert.equal(report.province, undefined);
  assert.equal(JSON.parse(stdout).provinceInputs, undefined);
  assert.equal(JSON.parse(stdout).provinceRecoveryInputs, undefined);
  if (phase === 'recovery verification' && report.cleanup.passed && !report.interrupted) {
    assert.deepEqual(report.provinceRecoveryInputs.databases, databases);
    assert.ok(!stdout.includes(report.provinceRecoveryInputs.pin));
    assert.ok(!stdout.includes(report.provinceRecoveryInputs.candidate.pin));
  } else assert.equal(report.provinceRecoveryInputs, undefined);
  if (phase === 'rollback verification' && report.cleanup.passed && !report.interrupted) {
    assert.deepEqual(report.provinceInputs.databases, databases);
    assert.ok(!stdout.includes(report.provinceInputs.pin));
    assert.ok(!stdout.includes(report.provinceInputs.candidate.pin));
  } else if (!database || !report.cleanup.passed) assert.equal(report.provinceInputs, undefined);
  assert.deepEqual(JSON.parse(stdout).provinceFailure, report.provinceFailure);
  assert.equal(report.provinceFailure.phase, phase);
  assert.equal(report.provinceFailure.database, database);
  const steps = report.provinceFailure.steps.join('\n');
  assert.match(steps, /Preserve the source archives and trusted manifests unchanged/);
  assert.match(steps, /retry all databases on a fresh empty isolated target/);
  if (report.cleanup.passed) assert.doesNotMatch(steps, /--cleanup-from/);
  else
    assert.match(steps, /verify ownership and use --cleanup-from with its original private report/);
  return steps;
}

test('guarded snapshot CLI verifies all transaction owners and both tenants again after route rollback', (t) => {
  verifySnapshotRollback(t);
});

/** @returns {Promise<typeof import('../apps/web/src/app/platform/province-drill.js').inspectDrillDetails>} */
async function platformValidator() {
  // Resolve the web bundler's extensionless import only for this reader.
  const reader = new URL('../apps/web/src/app/platform/province-drill.ts', import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === reader.href && specifier === './province-backup')
        return next('./province-backup.ts', context);
      return next(specifier, context);
    },
  });
  try {
    return (await import(reader.href)).inspectDrillDetails;
  } finally {
    hooks.deregister();
  }
}

test('guarded planned rollback binds the saved report to the platform manifest and both selections', async (t) => {
  const attempt = guardedFixture(t, 'clean', true);
  const report = verifySnapshotRollback(t, 'planned-rollback', attempt);
  const inspectDrillDetails = await platformValidator();
  const manifestHash = createHash('sha256').update(attempt.bundle.dumpManifest).digest('hex');
  const source = digestProfile({ provinceId: 'آزمایش', modules });
  const services = requiredRestores.map(({ service }) => ({ service, label: service }));
  const inspect = (/** @type {string} */ raw) =>
    inspectDrillDetails(raw, manifestHash, source, services);
  const verdict = inspect(readFileSync(join(attempt.root, 'report.json'), 'utf8'));
  assert.equal(verdict.kind, 'planned');
  const { province } = report;
  const { recovery, restartRecommendation } = province;
  const { replaced } = recovery;
  assert.equal(verdict.comparePreviousPin(recovery.pin), 'match');
  assert.equal(verdict.comparePreviousPin(replaced.pin), 'mismatch');

  // Mutate one piece of the writer's actual evidence at a time.
  const checkProvince = (/** @type {object} */ changes) =>
    inspect(JSON.stringify({ ...report, province: { ...province, ...changes } })).kind;
  const checkRecovery = (/** @type {object} */ changes) =>
    checkProvince({ recovery: { ...recovery, ...changes } });
  assert.equal(checkRecovery({ replaced: undefined }), 'unverified');
  assert.equal(checkRecovery({ rejected: replaced }), 'unverified');
  assert.equal(checkProvince({ restored: 'candidate' }), 'unverified');
  assert.equal(checkProvince({ failedRoute: '/v1/rewards/me' }), 'unverified');
  assert.equal(checkProvince({ restartRecommendation: undefined }), 'unverified');
  assert.equal(inspect(JSON.stringify({ ...report, cleanup: undefined })).kind, 'unverified');
  assert.equal(checkRecovery({ databases: databases.slice(1) }), 'incomplete');
  assert.equal(checkRecovery({ dumpManifestSha256: '0'.repeat(64) }), 'mismatch');
  assert.equal(checkRecovery({ profileDigest: replaced.profileDigest }), 'mismatch');
  assert.equal(checkRecovery({ replaced: { ...replaced, pin: recovery.pin } }), 'mismatch');
  assert.equal(checkRecovery({ replaced: { ...replaced, revision: '0'.repeat(40) } }), 'mismatch');
  const swapped = structuredClone(restartRecommendation);
  swapped.requiredRestores[0].service = swapped.requiredRestores[1].service;
  assert.equal(checkProvince({ restartRecommendation: swapped }), 'mismatch');
});

for (const damage of ['missing tenant', 'wrong revision']) {
  test(`guarded planned rollback refuses ${damage} before destination setup`, (t) => {
    const { root, bundle, trusted, execute } = guardedFixture(t, 'clean', true);
    const snapshot = JSON.parse(bundle.restoreManifest);
    if (damage === 'missing tenant') snapshot.transactions.rasta_procurement.pop();
    else snapshot.revision = '0'.repeat(40);
    writeFileSync(join(trusted, 'restore-manifest.json'), JSON.stringify(snapshot));
    const result = execute(undefined, provinceOptions('planned-rollback'));
    verifySnapshotFailure(result, 'preflight');
    assert.deepEqual(result.operations, []);
    assert.equal(existsSync(join(root, 'boots')), false);
  });
}

for (const damage of [
  'unhealthy-candidate',
  'change-quote',
  'change-po-quantity',
  'change-restored-build',
  'swap-restored-quotes',
]) {
  test(`guarded planned rollback withholds evidence after ${damage}`, async (t) => {
    const { root, execute, trusted, bundle } = guardedFixture(t, 'clean', true);
    writeFileSync(join(root, damage), '');
    const result = execute(undefined, provinceOptions('planned-rollback'));
    const selections = readFileSync(join(root, 'boots'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split(' ')[0]);
    assert.equal(result.report.cleanup.passed, true);
    if (damage === 'swap-restored-quotes') {
      assert.deepEqual(selections, ['previous', 'candidate', 'previous']);
      const read = 'transactions rasta_procurement';
      assert.equal(result.operations.filter((op) => op === read).length, 3);
      assert.equal(result.operations.at(-1), read);
      verifySnapshotFailure(result, 'transaction check', 'rasta_procurement');
      return;
    }
    if (damage === 'change-restored-build') {
      assert.deepEqual(selections, ['previous', 'candidate', 'previous']);
      verifyReadbacks(result.operations, 3);
      verifySnapshotFailure(result, 'recovery verification');
    } else assert.deepEqual(selections, ['previous', 'candidate']);
    if (damage === 'unhealthy-candidate') {
      verifyReadbacks(result.operations, 1);
      verifySnapshotFailure(result, 'rollback verification');
    }
    if (damage === 'unhealthy-candidate' || damage === 'change-restored-build') {
      const retry = guardedAttempt(mkdtempSync(join(root, 'retry-')), trusted, bundle, true);
      const clean = verifySnapshotRollback(t, 'planned-rollback', retry);
      assert.notEqual(clean.project, result.report.project);
      assert.notEqual(clean.recoveryId, result.report.recoveryId);
      const { replaced, ...previous } = clean.province.recovery;
      const inputs =
        damage === 'change-restored-build'
          ? result.report.provinceRecoveryInputs
          : result.report.provinceInputs;
      assert.deepEqual(inputs, {
        ...previous,
        candidate: replaced,
        action: 'planned-rollback',
      });
      const inspect = await platformValidator();
      const digest = createHash('sha256').update(bundle.dumpManifest).digest('hex');
      const source = digestProfile({ provinceId: 'آزمایش', modules });
      const services = requiredRestores.map(({ service }) => ({ service, label: service }));
      const failure = inspect(JSON.stringify(result.report), digest, source, services);
      assert.equal(failure.kind, 'unfinished');
      assert.ok(failure.recheck);
      assert.equal(failure.recheck.target, null);
      assert.equal(
        inspect(JSON.stringify(clean), digest, source, services, failure.recheck).kind,
        'planned',
      );
    } else {
      verifySnapshotFailure(result, 'transaction check', 'rasta_procurement');
      assert.equal(result.operations.at(-1), 'transactions rasta_procurement');
    }
  });
}

test('interrupting the second restore blocks target reuse and requires a fully verified fresh retry', async (t) => {
  const interrupted = guardedFixture(t, 'clean', true);
  const { root, trusted, bundle } = interrupted;
  const retry = (target = '') =>
    guardedAttempt(mkdtempSync(join(root, 'retry-')), trusted, bundle, true, profile, target);
  const sources = [
    join(trusted, 'restore-manifest.json'),
    join(trusted, 'dump-manifest.json'),
    ...databases.map((database) => join(bundle.directory, database + '.dump')),
  ];
  const snapshot = () => sources.map((path) => readFileSync(path));
  const original = snapshot();
  /** @param {typeof interrupted} attempt @param {string} damage @param {string} phase @param {string} database */
  function failedAttempt(attempt, damage, phase, database) {
    writeFileSync(join(attempt.root, damage), '');
    const result = attempt.execute();
    const { report, operations } = result;
    assert.equal(report.cleanup.passed, true);
    const steps = verifySnapshotFailure(result, phase, database);
    assert.deepEqual(snapshot(), original);
    return { project: report.project, operations, steps, inputs: report.provinceInputs };
  }

  const partial = failedAttempt(interrupted, 'interrupt', 'archive restore', second);
  assert.match(partial.steps, /Never resume a partial import/);
  assert.match(partial.steps, /including databases that passed readback/);
  assert.match(partial.steps, /pinned revision and RASTA_PROVINCE_PROFILE/);
  assert.match(
    partial.steps,
    /scripts\/backup-restore-drill --report NEW_PRIVATE_REPORT --province-fixtures ORIGINAL_ARCHIVES --trusted-manifests ORIGINAL_TRUSTED_DIR/,
  );
  assert.deepEqual(partial.operations, [
    'up',
    ...created,
    'restore ' + first,
    ...restoredDatabase(first)
      .slice(1)
      .map((op) => op + '/' + revision),
    'restore ' + second,
  ]);
  const target = join(root, 'db');
  const readTargets = () => {
    assert.deepEqual(readdirSync(target).sort(), databases);
    return databases.map((db) => readFileSync(join(target, db)));
  };
  const interruptedTargets = readTargets();
  assert.ok(interruptedTargets[0].length > 0);
  assert.equal(interruptedTargets[1].length, interruptedBytes);
  assert.ok(interruptedTargets.slice(2).every((data) => data.length === 0));
  const checkpoint = JSON.parse(readFileSync(join(root, 'in-flight.json'), 'utf8'));
  assert.deepEqual(checkpoint.provinceCheck, { phase: 'archive restore', database: second });
  assert.equal(checkpoint.passed, false);
  assert.equal(checkpoint.province, undefined);
  assert.equal(checkpoint.provinceInputs, undefined);
  const pending = provinceRestoreFailure(checkpoint.provinceCheck).steps.join(' ');
  assert.match(
    pending,
    /verify ownership and use --cleanup-from.*After confirmed cleanup, retry all/,
  );
  const firstReport = readFileSync(join(root, 'report.json'));

  const refused = retry(target).execute();
  const refusal = verifySnapshotFailure(refused, 'destination setup');
  assert.match(refusal, /Never drop or reuse an existing database/);
  assert.deepEqual(refused.operations, ['up']);
  assert.deepEqual(readTargets(), interruptedTargets);
  assert.deepEqual(snapshot(), original);

  const mismatch = retry();
  const swapped = failedAttempt(mismatch, 'swap-last', 'tenant marker check', last);
  assert.match(swapped.steps, /both tenant markers.*swapped/);
  const markers = swapped.operations.filter((op) => op.startsWith('marker '));
  // Both full passes reach every database. Only economic has four extra pre-boot reads.
  const bootReads = 4;
  assert.equal(markers.length, (2 * databases.length + bootReads) * tenants.length);
  for (const db of databases) {
    const passes = db === 'rasta_economic' ? 2 + bootReads : 2;
    for (const tenant of tenants) {
      const marker = 'marker ' + db + '/' + tenant + '/' + revision;
      assert.equal(markers.filter((op) => op === marker).length, passes);
    }
  }
  const secondReport = readFileSync(join(mismatch.root, 'report.json'));
  const clean = verifySnapshotRollback(t, undefined, retry());
  const inspectDrillDetails = await platformValidator();
  const manifestHash = createHash('sha256').update(bundle.dumpManifest).digest('hex');
  const source = digestProfile({ provinceId: 'آزمایش', modules });
  const services = requiredRestores.map(({ service }) => ({ service, label: service }));
  const failure = inspectDrillDetails(firstReport.toString('utf8'), manifestHash, source, services);
  assert.equal(failure.kind, 'unfinished');
  assert.ok(failure.recheck);
  assert.ok(failure.recheck.target);
  assert.equal(failure.recheck.target.service, second.slice('rasta_'.length));
  assert.equal(
    inspectDrillDetails(JSON.stringify(clean), manifestHash, source, services, failure.recheck)
      .kind,
    'misrouted',
  );
  const { pin, profileDigest, dumpManifestSha256 } = clean.province.recovery;
  for (const { inputs } of [partial, swapped]) {
    assert.deepEqual(inputs, {
      action: 'misrouted',
      candidate: clean.province.recovery.rejected,
      pin,
      profileDigest,
      revision,
      dumpManifestSha256,
      databases,
    });
  }
  assert.equal(
    new Set([partial.project, refused.report.project, swapped.project, clean.project]).size,
    4,
  );
  assert.deepEqual(readTargets(), interruptedTargets);
  assert.deepEqual(snapshot(), original);
  assert.deepEqual(readFileSync(join(root, 'report.json')), firstReport);
  assert.deepEqual(readFileSync(join(mismatch.root, 'report.json')), secondReport);
});

for (const stop of ['leftover', 'interrupt-cleanup']) {
  test(`a stopped rollback with ${stop} withholds private retry inputs`, (t) => {
    const { root, execute } = guardedFixture(t, 'clean', true);
    writeFileSync(join(root, 'unhealthy-candidate'), '');
    writeFileSync(join(root, stop), '');
    const result = execute(undefined, provinceOptions('planned-rollback'));
    if (stop === 'leftover') assert.deepEqual(result.report.cleanup.leftovers, ['volume']);
    else {
      assert.equal(result.report.interrupted, true);
      assert.deepEqual(result.report.signals, [{ signal: 'SIGTERM', duringCleanup: true }]);
    }
    verifySnapshotFailure(result, 'rollback verification');
  });
}

test('a failed database check with leftover resources withholds private retry inputs', (t) => {
  const { root, execute } = guardedFixture(t, 'clean', true);
  writeFileSync(join(root, 'interrupt'), '');
  writeFileSync(join(root, 'leftover'), '');
  const result = execute(undefined, provinceOptions('planned-rollback'));
  assert.deepEqual(result.report.cleanup.leftovers, ['volume']);
  verifySnapshotFailure(result, 'archive restore', second);
});

test('guarded snapshot CLI reports recovery verification when the restored build changes after boot', (t) => {
  const { root, execute } = guardedFixture(t, 'clean', true);
  writeFileSync(join(root, 'change-restored-build'), '');
  writeFileSync(join(root, 'leftover'), '');
  const result = execute();
  verifyReadbacks(result.operations, 2);
  assert.deepEqual(result.report.cleanup.leftovers, ['volume']);
  const steps = verifySnapshotFailure(result, 'recovery verification');
  assert.match(steps, /final recovery evidence/);
});

for (const fault of /** @type {const} */ (['misrouted', 'exposed', '503'])) {
  test(`guarded snapshot CLI binds ${fault} recovery to the restored databases and both builds`, (t) => {
    verifySnapshotRollback(t, fault);
  });

  for (const damage of [
    'lose-marker',
    'change-build',
    'change-quote',
    'change-po-quantity',
    'change-po-price',
  ]) {
    test(`guarded snapshot CLI rejects ${fault} recovery after ${damage}`, (t) => {
      const { execute, root } = guardedFixture(t, 'clean', true);
      writeFileSync(join(root, damage), '');
      const result = execute(undefined, ['--province-fault', fault]);
      const { report, operations } = result;
      assert.equal(report.cleanup.passed, true);
      if (damage === 'change-build') {
        const steps = verifySnapshotFailure(result, 'rollback verification');
        assert.equal(report.provinceInputs.action, fault);
        verifyReadbacks(operations, 1);
        assert.match(
          steps,
          /previous build pin, service database bindings and allowed and denied routes/,
        );
      } else if (damage === 'lose-marker') {
        const steps = verifySnapshotFailure(result, 'tenant marker check', first);
        assert.match(steps, /both tenant markers/);
        assert.equal(operations.at(-1), 'marker ' + first + '/ORG-DRILL-B/' + revision);
      } else {
        const steps = verifySnapshotFailure(result, 'transaction check', 'rasta_procurement');
        assert.match(steps, /transaction fingerprints with the pinned snapshot/);
        assert.equal(operations.at(-1), 'transactions rasta_procurement');
      }
      const boots = readFileSync(join(root, 'boots'), 'utf8').trim().split('\n');
      assert.equal(boots[1]?.split(' ')[2], fault === '503' ? '503' : '200');
      assert.deepEqual(
        boots.map((line) => line.split(' ')[0]),
        damage === 'change-build'
          ? ['previous', 'candidate']
          : ['previous', 'candidate', 'previous'],
      );
    });
  }
}

for (const damage of EXPOSURE_DAMAGE) {
  test(`guarded snapshot CLI rejects healthy boots with ${damage} and withholds restart`, (t) => {
    const { root, execute } = guardedFixture(t, 'clean', true);
    writeFileSync(join(root, damage), '');
    const { status, report } = execute(undefined, ['--province-fault', 'exposed']);
    assert.equal(status, 1);
    assert.equal(report.passed, false);
    assert.equal(report.province, undefined);
    assert.equal(report.cleanup.passed, true);
    const boots = readFileSync(join(root, 'boots'), 'utf8').trim().split('\n');
    assert.deepEqual(
      boots.map((line) => line.split(' ')[2]),
      ['200', '200', '200'],
    );
    verifyExposureProbes(root, damage);
  });
}

for (const action of /** @type {const} */ (['503', 'exposed', 'planned-rollback'])) {
  test(`guarded CLI refuses explicit ${action} on unversioned fixtures before setup`, (t) => {
    const { execute } = guardedFixture(t);
    const { report, operations, status } = execute(undefined, provinceOptions(action));
    assert.equal(status, 1);
    assert.equal(report.passed, false);
    assert.equal(report.province, undefined);
    assert.deepEqual(operations, []);
  });
}

test('guarded CLI rejects malformed fault options without writing a report', (t) => {
  const { root, invoke } = guardedFixture(t, 'clean', true);
  for (const extra of [
    ['--province-fault'],
    ['--province-fault', 'good'],
    ['--province-fault', 'private synthetic'],
    ['--province-fault', '503', '--province-fault', 'misrouted'],
    ['--province-fault', 'planned-rollback'],
    ['--province-planned-rollback', 'private synthetic'],
    ['--province-planned-rollback', '--province-planned-rollback'],
    ['--province-planned-rollback', '--province-fault', 'misrouted'],
    ['--province-fault', '503', '--province-planned-rollback'],
  ]) {
    const result = invoke(extra);
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    assert.doesNotMatch(result.stdout + result.stderr, /private synthetic/);
    assert.equal(existsSync(join(root, 'report.json')), false);
    assert.equal(existsSync(join(root, 'trace')), false);
  }
});

for (const fault of ['missing dump', 'different profile', 'wrong-owner']) {
  test(`guarded snapshot CLI blocks ${fault} before setup or restart`, (t) => {
    const source =
      fault === 'different profile' ? JSON.stringify({ provinceId: 'نمونه', modules }) : profile;
    const { root, bundle, execute } = guardedFixture(t, 'clean', true, source);
    if (fault === 'missing dump')
      renameSync(join(bundle.directory, last + '.dump'), join(root, 'withheld.dump'));
    if (fault === 'wrong-owner') writeFileSync(join(root, fault), '');
    const { report, operations, status } = execute();
    assert.equal(status, 1);
    assert.equal(report.passed, false);
    assert.equal(report.province, undefined);
    assert.deepEqual(operations, []);
    assert.equal(existsSync(join(root, 'boots')), false);
  });
}

for (const { evidence, column } of [
  { evidence: 'decision', column: 3 },
  { evidence: 'submission and attachments', column: 2 },
  { evidence: 'declarations and suspension history', column: 1 },
]) {
  test(`guarded snapshot CLI rejects another tenant’s supplier ${evidence} before selection`, (t) => {
    const { execute, trusted, bundle, root } = guardedFixture(t, 'clean', true);
    const [a, b] = transactions.rasta_supplier;
    writeFileSync(
      join(trusted, 'restore-manifest.json'),
      bundle.restoreManifest.replace(a[column], b[column]),
    );
    const result = execute();
    const steps = verifySnapshotFailure(result, 'transaction check', 'rasta_supplier');
    assert.match(steps, /supplier and qualification against the pinned submission and decision/);
    assert.match(steps, /capability declarations with the pinned registration/);
    assert.match(steps, /Never replay registration, submission or review/);
    assert.match(steps, /Keep document identifiers and labels private/);
    assert.match(steps, /supplier status with the pinned suspension and reinstatement history/);
    assert.doesNotMatch(
      JSON.stringify(result.report) + result.stdout + result.stderr,
      privateSupplierEvidence,
    );
    assert.equal(result.report.cleanup.passed, true);
    assert.equal(existsSync(join(root, 'boots')), false);
    assert.deepEqual(
      result.operations.filter((op) => op.startsWith('restore ')),
      databases.map((db) => 'restore ' + db),
    );
    assert.equal(result.operations.at(-1), 'transactions rasta_supplier');
  });
}

test('guarded snapshot CLI rejects payment evidence from the other tenant before selection', (t) => {
  const { execute, trusted, bundle } = guardedFixture(t, 'clean', true);
  const [a, b] = transactions.rasta_economic;
  writeFileSync(join(trusted, 'restore-manifest.json'), bundle.restoreManifest.replace(a[2], b[2]));
  const result = execute();
  const { report, operations } = result;
  const steps = verifySnapshotFailure(result, 'payment reconciliation check', 'rasta_economic');
  assert.match(steps, /wallet in the same organization and currency/);
  assert.match(
    steps,
    /linked ledger account and the wallet’s ledger, pending and available balances/,
  );
  assert.match(steps, /same tenant, task and intent/);
  assert.match(steps, /DONE tasks for a resolution, actor and completion time/);
  assert.match(steps, /approved resolution must reference a DONE task/);
  assert.match(steps, /Never patch restored rows or regenerate fingerprints/);
  assert.equal(report.cleanup.passed, true);
  assert.deepEqual(operations.slice(-3), [
    'marker rasta_economic/ORG-DRILL-A/' + revision,
    'marker rasta_economic/ORG-DRILL-B/' + revision,
    'transactions rasta_economic',
  ]);
});

for (const [fault, phase, database] of [
  ['missing-task', 'payment reconciliation check', 'rasta_economic'],
  ['cross-link-resolution', 'payment reconciliation check', 'rasta_economic'],
  ['missing-return', 'transaction check', 'rasta_marketplace'],
  ['cross-link-refund', 'transaction check', 'rasta_economic'],
]) {
  test('guarded snapshot CLI refuses restart after late ' + fault, (t) => {
    const { root, execute } = guardedFixture(t, 'clean', true);
    writeFileSync(join(root, fault), '');
    const result = execute();
    verifySnapshotFailure(result, phase, database);
    const economic = database === 'rasta_economic';
    const boots = readFileSync(join(root, 'boots'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split(' ')[0]);
    assert.deepEqual(
      boots,
      economic ? ['previous', 'candidate'] : ['previous', 'candidate', 'previous'],
    );
    const reads = result.operations.filter((op) => op === 'transactions ' + database);
    // Economic is read at restore and every selection, marketplace at restore and recovery.
    assert.equal(reads.length, economic ? 4 : 2);
    assert.equal(result.operations.at(-1), 'transactions ' + database);
    assert.equal(result.report.cleanup.passed, true);
  });
}

test('guarded snapshot CLI refuses a different bundle revision before destination setup', (t) => {
  const { execute, trusted, bundle } = guardedFixture(t, 'clean', true);
  writeFileSync(
    join(trusted, 'restore-manifest.json'),
    bundle.restoreManifest.replace(revision, '0'.repeat(40)),
  );
  const { report, operations, status } = execute();
  assert.equal(status, 1);
  assert.equal(report.passed, false);
  assert.equal(report.province, undefined);
  assert.deepEqual(operations, []);
});

test('guarded provincial CLI journals only selected restores and verifies both tenants per database', (t) => {
  const { execute } = guardedFixture(t);
  const { report, operations, status, stderr } = execute();
  assert.equal(status, 0, stderr);
  assert.equal(report.passed, true);
  assert.deepEqual(report.province, { databases: markerDatabases });
  assert.deepEqual(report.databases, []);
  assert.deepEqual(operations, ['up', ...markerCreated, ...markerRestored]);
});

test('guarded provincial CLI rejects a third organization and cleans without recording recovery', (t) => {
  const { execute } = guardedFixture(t, 'extra');
  const { report, operations, status, stdout } = execute();
  assert.equal(status, 1);
  assert.equal(report.passed, false);
  assert.equal(report.province, undefined);
  assert.deepEqual(report.databases, []);
  assert.equal(report.cleanup.passed, true);
  const summary = JSON.parse(stdout);
  assert.equal(summary.passed, false);
  assert.equal(summary.databases, 0);
  assert.deepEqual(operations, [
    'up',
    ...markerCreated,
    ...restoredDatabase(first),
    'marker ' + first + '/ORG-DRILL-C',
  ]);
});

test('guarded provincial CLI stops on second restore and cleans without publishing a pass', (t) => {
  const { root, execute } = guardedFixture(t);
  writeFileSync(join(root, 'fail'), '');
  const { report, operations, status } = execute();
  assert.equal(status, 1);
  assert.equal(report.passed, false);
  assert.equal(report.province, undefined);
  assert.deepEqual(operations, ['up', ...markerCreated, ...markerRestored.slice(0, 4)]);
});

test('guarded provincial CLI refuses an existing database before creating or restoring any', (t) => {
  const { root, execute } = guardedFixture(t);
  writeFileSync(join(root, 'db', first), '');
  const { report, operations, status } = execute();
  assert.equal(status, 1);
  assert.equal(report.passed, false);
  assert.deepEqual(operations, ['up']);
});

test('guarded provincial CLI rejects redirected trust before startup', (t) => {
  const { root, trusted, execute } = guardedFixture(t);
  const alias = join(root, 'alias');
  symlinkSync(trusted, alias);
  const { report, operations, status } = execute(alias);
  assert.equal(status, 1);
  assert.equal(report.passed, false);
  assert.deepEqual(operations, []);
});

test('guarded provincial CLI never regenerates a trusted digest for changed archives', (t) => {
  const { bundle, execute } = guardedFixture(t);
  writeFileSync(join(bundle.directory, lastMarker + '.dump'), gzipSync('[]'));
  const { report, operations, status } = execute();
  assert.equal(status, 1);
  assert.equal(report.passed, false);
  assert.equal(report.provinceFailure.phase, 'preflight');
  // The planner rejects the whole manifest before handing back trusted targets.
  assert.equal(report.provinceFailure.database, undefined);
  assert.match(report.provinceFailure.steps.join('\n'), /archive digests/);
  assert.deepEqual(operations, []);
});

for (const action of /** @type {const} */ ([undefined, 'exposed', 'planned-rollback'])) {
  test(`guarded snapshot CLI withholds restart on failed cleanup after verified ${action ?? 'default'} rollback`, (t) => {
    const { root, execute } = guardedFixture(t, 'clean', true);
    writeFileSync(join(root, 'leftover'), '');
    const { report, status } = execute(undefined, provinceOptions(action));
    assert.equal(status, 1);
    assert.equal(report.passed, false);
    assert.deepEqual(report.cleanup.leftovers, ['volume']);
    assert.equal(report.provinceFailure.phase, 'cleanup');
    assert.match(
      report.provinceFailure.steps.join('\n'),
      /verify ownership and use --cleanup-from/,
    );
    assert.deepEqual(report.province.recovery.databases, databases);
    assert.equal(report.province.restartRecommendation, undefined);
    if (action === 'exposed') verifyExposureProbes(root);
  });
}

test('guarded provincial CLI rejects an unconfirmed cleanup even after all readbacks', (t) => {
  const { root, execute } = guardedFixture(t);
  writeFileSync(join(root, 'leftover'), '');
  const { report, operations, status } = execute();
  assert.equal(status, 1);
  assert.equal(report.passed, false);
  assert.deepEqual(report.cleanup.leftovers, ['volume']);
  assert.equal(report.provinceFailure.phase, 'cleanup');
  assert.match(report.provinceFailure.steps.join('\n'), /verify ownership and use --cleanup-from/);
  assert.deepEqual(
    report.province,
    { databases: markerDatabases },
    'restore must finish before cleanup fails',
  );
  assert.deepEqual(operations, ['up', ...markerCreated, ...markerRestored]);
});
