// Loaded after the network sandbox, inside a single deployed notification-service.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(join(process.cwd(), 'start.mjs'));
const scenario = process.env.SMOKE_POLICY_CASE;
const selected = process.env.ASSET_SERVICE_URL;

// Let the real launcher validate the selection and filter inherited settings first.
// The parent requires the completion marker even if the launcher exits with code zero.
process.once('beforeExit', async () => {
  require('reflect-metadata');
  const { AppModule } = require('./dist/app.module');
  const { ENV, ACTIVE_RULES } = require('./dist/tokens');
  const { InternalTokenService } = require('@rasta/nest-common');
  const { ResolutionWorker } = require('./dist/resolution/resolution.worker');
  const { LeaseLostError } = require('./dist/notification/notification.repository');
  const { decideIntake } = require('./dist/intake/intake');
  const { ulid } = require('ulid');
  const providers = Reflect.getMetadata('providers', AppModule);
  const factory = (token) => providers.find((p) => p.provide === token).useFactory;
  const env = factory(ENV)();
  const rules = factory(ACTIVE_RULES)();
  const tokens = factory(InternalTokenService)(env);
  const disabled = scenario === 'disabled';
  assert.equal(Boolean(selected), scenario !== 'missing');
  assert.equal(env.ASSET_SERVICE_URL, disabled ? undefined : selected);

  const organizationId = 'ORG-SEED-1';
  const assetId = 'AST-SEED-1';
  const policyId = 'INS_' + ulid();
  const ownershipGeneration = 2;
  const correlationId = 'COR_' + ulid();
  const event = {
    eventId: ulid(),
    eventName: 'INSURANCE_RECORDED',
    eventVersion: 1,
    occurredAt: '2026-10-18T06:00:00.000Z',
    producer: 'asset-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId,
    aggregateType: 'InsurancePolicy',
    aggregateId: policyId,
    streamKey: policyId,
    streamSeq: 1,
    payload: {
      organizationId,
      policyId,
      assetId,
      ownershipGeneration,
      insurerName: 'بیمه‌گر آزمایشی',
      coverage: 'THIRD_PARTY',
      validFrom: '2026-10-18T00:00:00.000Z',
      validTo: '2027-10-18T00:00:00.000Z',
    },
  };
  assert.equal(rules.has(event.eventName), !disabled);
  const decision = decideIntake(event, { topic: 'rasta.insurance.v1', partition: 0 }, rules);
  assert.equal(decision.kind, disabled ? 'IGNORED' : 'INTENT');
  const pending = disabled ? [] : [{ ...decision.intent, resolutionAttempts: 0 }];
  const actions = [];
  const repository = {
    async claimPending() {
      return pending.splice(0, 1);
    },
    async dispatch(input) {
      actions.push({ kind: 'dispatch', ...input });
      // Stop at the transaction boundary. Never acknowledge a write or a delivery.
      throw new LeaseLostError(input.intent.id);
    },
    async deferResolution(intent, reason, retryAt) {
      actions.push({ kind: 'defer', intent, reason, retryAt });
      return false;
    },
    async suppress(intent, reason) {
      actions.push({ kind: 'suppress', intent, reason });
      return false;
    },
  };
  const queries = [];
  const recipient = {
    userId: 'USR-' + ulid(),
    role: 'FLEET_MANAGER',
    email: 'test@example.invalid',
  };
  const directory = {
    async resolve(query) {
      queries.push(query);
      if (scenario === 'directory-unavailable') throw new Error('Directory unavailable');
      return { recipients: [recipient], truncated: false };
    },
  };
  const requests = [];
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    if (scenario === 'unavailable') return Response.json({}, { status: 503 });
    return Response.json({
      assetId,
      policyId,
      organizationId: scenario === 'foreign' ? 'ORG-SEED-2' : organizationId,
      ownershipGeneration: scenario === 'stale' ? ownershipGeneration + 1 : ownershipGeneration,
      counts: true,
      transferred: false,
    });
  };
  const logger = { info() {}, warn() {}, error() {} };
  const worker = factory(ResolutionWorker)(env, logger, repository, directory, tokens, rules);
  const started = Date.now();
  assert.equal(await worker.tick(), disabled ? 0 : 1);
  const skipLookup = disabled || scenario === 'missing' || scenario === 'directory-unavailable';
  assert.equal(requests.length, skipLookup ? 0 : 1);
  if (requests.length) {
    const [{ url, init }] = requests;
    assert.equal(
      url,
      new URL(`/v1/internal/assets/${assetId}/insurance-policies/${policyId}`, selected).href,
    );
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-correlation-id'), correlationId);
    assert.ok(!headers.has('x-organization-id') && !headers.has('authorization'));
    const claims = await tokens.verify(headers.get('x-internal-token') ?? '', 'asset-service');
    assert.equal(claims.callerService, 'notification-service');
    assert.equal(claims.purpose, 'SERVICE');
    assert.equal(claims.organizationId, organizationId);
  }
  assert.equal(queries.length, disabled ? 0 : 1);
  assert.equal(actions.length, disabled ? 0 : 1);
  if (!disabled) {
    assert.equal(queries[0].organizationId, organizationId);
    assert.equal(queries[0].fresh, true);
    const [action] = actions;
    assert.equal(action.intent.id, decision.intent.id);
    assert.equal(action.intent.organizationId, organizationId);
    if (scenario === 'current') {
      assert.equal(action.kind, 'dispatch');
      assert.equal(action.rule.requiresScopedOptIn, true);
      assert.deepEqual(action.recipients, [{ ...recipient, email: null }]);
      assert.equal(action.emailTemplate, null);
      assert.equal(action.rendered.title, 'ثبت بیمه‌نامه در رستا');
      assert.match(action.rendered.body, /به معنای تأیید صدور بیمه‌نامه از سوی بیمه‌گر نیست/);
      assert.equal(action.rendered.actionPath, '/assets/' + assetId);
    } else if (
      scenario === 'missing' ||
      scenario === 'unavailable' ||
      scenario === 'directory-unavailable'
    ) {
      assert.equal(action.kind, 'defer');
      assert.equal(action.reason, scenario === 'unavailable' ? 'REFUSED' : 'UNREACHABLE');
      assert.ok(action.retryAt.getTime() > started);
    } else {
      assert.equal(action.kind, 'suppress');
      assert.equal(action.reason, 'NO_ELIGIBLE_RECIPIENT');
    }
  }
  process.stdout.write('policy checked\n');
});
