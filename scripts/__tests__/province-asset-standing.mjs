// Run in the packaged asset-service sandbox. Only the storage read is synthetic.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(join(process.cwd(), 'start.mjs'));
require('reflect-metadata');
const { RequestMethod } = require('@nestjs/common');
const { METHOD_METADATA, PATH_METADATA, VERSION_METADATA } = require('@nestjs/common/constants');
const { ALLOW_SERVICE_KEY, runWithContext } = require('@rasta/nest-common');
const { AssetInternalController } = require('./dist/asset/transfer-record');
const { InsuranceService } = require('./dist/insurance/insurance.service');
const { InsurancePolicyStandingService } = require('./dist/insurance/policy-standing');

const { notificationStanding, insurancePolicy } = AssetInternalController.prototype;
assert.equal(Reflect.getMetadata(VERSION_METADATA, AssetInternalController), '1');
assert.equal(Reflect.getMetadata(PATH_METADATA, AssetInternalController), 'internal/assets');
assert.equal(Reflect.getMetadata(METHOD_METADATA, notificationStanding), RequestMethod.GET);
assert.equal(
  Reflect.getMetadata(PATH_METADATA, notificationStanding),
  ':assetId/insurance-policies/:policyId/notification-standing',
);
assert.deepEqual(Reflect.getMetadata(ALLOW_SERVICE_KEY, notificationStanding), [
  'notification-service',
]);
assert.deepEqual(Reflect.getMetadata(ALLOW_SERVICE_KEY, insurancePolicy), ['fleet-service']);

const event = JSON.parse(process.env.SMOKE_POLICY_EVENT);
const { organizationId, assetId, policyId, ownershipGeneration } = event;
const scenario = process.env.SMOKE_POLICY_CASE;
const transferred = scenario === 'transferred' || scenario === 'detailed-negative';
// After A → B → A the original tenant can see the asset again, in a later generation.
const generation = scenario === 'stale' ? ownershipGeneration + 2 : ownershipGeneration;
let reads = 0;
const repository = {
  client: {
    async $queryRaw(_sql, ...parameters) {
      reads++;
      assert.deepEqual(parameters.slice(0, 3), [organizationId, assetId, policyId]);
      if (transferred) return [];
      return [
        {
          coverage: 'THIRD_PARTY',
          asset_generation: generation,
          policy_generation: ownershipGeneration,
        },
      ];
    },
  },
};
const profile = JSON.parse(process.env.RASTA_PROVINCE_PROFILE);
const expiryWarningDays = 30;
const insurance = new InsuranceService(repository, {}, expiryWarningDays, profile);
const policies = new InsurancePolicyStandingService(repository, insurance);
const controller = new AssetInternalController(undefined, undefined, policies);
const result = await runWithContext(
  {
    authType: 'SERVICE',
    callerService: 'notification-service',
    organizationId,
    organizationIds: [],
    roles: [],
    correlationId: 'smoke-standing',
    requestId: 'smoke-standing',
    startedAt: Date.now(),
  },
  () => controller.notificationStanding(assetId, policyId),
);
assert.equal(reads, 1);
assert.deepEqual(
  result,
  transferred
    ? { counts: false, transferred: false }
    : { ...event, ownershipGeneration: generation, counts: true, transferred: false },
);
process.stdout.write(JSON.stringify(result));
