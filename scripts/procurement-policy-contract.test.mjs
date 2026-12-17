import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

const planned = JSON.parse(
  readFileSync(
    new URL('../docs/api/procurement-service.planned.openapi.json', import.meta.url),
    'utf8',
  ),
);
const root = '/v1/purchase-order-policies';
const detail = root + '/{id}';
const queue = root + '/pending-platform-approval';
// Keep OpenAPI's local reference targets in scope while checking each response in strict mode.
const ajv = addFormats(new Ajv({ strict: true })).addKeyword('components');

function response(path, method, status, component) {
  const operation = planned.paths[path][method];
  assert.deepEqual(operation.security ?? planned.security, [{ bearer: [] }]);
  const media = operation.responses[status].content['application/json'];
  assert.deepEqual(media.schema, { $ref: '#/components/schemas/' + component });
  const validate = ajv.compile({ components: planned.components, ...media.schema });
  return { validate, examples: media.examples };
}

const policy = {
  id: 'POP_00000000000000000000000001',
  organizationId: 'ORG-BUYER',
  authorOrganizationId: 'ORG-UNION',
  workflowKey: 'procurement.purchase_order',
  status: 'PENDING_PLATFORM_APPROVAL',
  steps: [
    {
      stepOrder: 1,
      authorityOrganizationId: 'ORG-BUYER',
      role: 'ORGANIZATION_ADMIN',
      label: 'بررسی سفارش',
      minAmountMinor: '9007199254740993',
    },
  ],
  createdAt: '2026-01-01T00:00:00Z',
  submittedAt: '2026-01-02T00:00:00Z',
  decidedAt: null,
  rejectionReason: null,
  version: 2,
};

// The service's policy-write.controller.spec.ts exercises these same receipts over HTTP.
for (const [path, status, version] of [
  [root, 201, 1],
  [detail + '/submit', 200, 2],
]) {
  test(`POST ${path} returns the same closed ${status} receipt on execution and replay`, () => {
    const { validate, examples } = response(path, 'post', status, 'PolicyCommandReceipt');
    const first = examples.firstExecution.value;
    const replay = examples.identicalReplay.value;
    assert.ok(validate(first), ajv.errorsText(validate.errors));
    assert.ok(validate(replay), ajv.errorsText(validate.errors));
    assert.deepEqual(first, { id: policy.id, version });
    assert.deepEqual(replay, first);
    const key = planned.components.parameters.IdempotencyKeyRequired;
    assert.ok(
      planned.paths[path].post.parameters.some(
        (param) => param.$ref === '#/components/parameters/IdempotencyKeyRequired',
      ),
    );
    assert.equal(key.name, 'Idempotency-Key');
    assert.equal(key.in, 'header');
    assert.equal(key.required, true);
  });

  test(`POST ${path} rejects incomplete, malformed or over-disclosing receipts`, () => {
    const { validate } = response(path, 'post', status, 'PolicyCommandReceipt');
    const { id } = policy;
    assert.equal(validate({ id }), false);
    assert.equal(validate({ version }), false);
    assert.equal(validate({ id: 'invalid', version }), false);
    for (const invalid of [null, 0, -1, 1.5, String(version)]) {
      assert.equal(validate({ id, version: invalid }), false);
    }
    for (const field of ['organizationId', 'steps', 'status', 'rejectionReason']) {
      assert.equal(validate({ id, version, [field]: policy[field] }), false);
    }
    assert.equal(validate(policy), false);
  });
}

for (const path of [detail, root, queue]) {
  test(`GET ${path} retains full scoped views with string amounts`, () => {
    const single = path === detail;
    const { validate } = response(path, 'get', 200, single ? 'Policy' : 'PolicyPage');
    const body = (item) => (single ? item : { items: [item], nextCursor: null });
    assert.ok(validate(body(policy)), ajv.errorsText(validate.errors));
    assert.equal(validate(body({ id: policy.id, version: policy.version })), false);
    assert.equal(validate(body({ ...policy, author: { userId: 'USR-PRIVATE' } })), false);
    const step = { ...policy.steps[0], minAmountMinor: 100 };
    assert.equal(validate(body({ ...policy, steps: [step] })), false);
  });
}

test('policy routes remain outside the published API while storage is gated', () => {
  const published = JSON.parse(
    readFileSync(new URL('../docs/api/procurement-service.openapi.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(
    Object.keys(published.paths).filter((path) => path.startsWith(root)),
    [],
  );
});
