import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectInputs } from './province-integration-inputs.mjs';

/** @param {string} prefix */
const oid = (prefix) => prefix.padEnd(40, '0');
const parts = oid('6ec8d2b');
const rfq = oid('f7c600b');
const head = oid('abc');
const pins = [parts, rfq];
const partsTip = oid('deca');
const rfqTip = oid('decb');
const tips = [partsTip, rfqTip];
const sellers = [oid('41260ce'), oid('f62a6bb')];
const shared = 'services/procurement-service/src/app.module.ts';

/** @param {string[]} args */
function history(args) {
  const [command, first, second] = args;
  switch (command) {
    case 'rev-parse':
      if (first === '--verify') return head;
      return [...pins, ...sellers, ...tips, head]
        .filter(
          (id) => first === '--disambiguate=' + id.slice(0, 7) || first === '--disambiguate=' + id,
        )
        .join('\n');
    case 'cat-file':
      assert.equal(first, '-t');
      return 'commit\n';
    case 'merge-base':
      if (pins.includes(first) && second !== first && second !== tips[pins.indexOf(first)]) {
        return oid('bad');
      }
      return first + '\n';
    case 'diff':
      assert.ok(args.includes('--no-renames'));
      assert.ok(args.includes('-z'));
      return args.includes(parts)
        ? 'services/marketplace-service/src/order/order.service.ts\0'
        : shared + '\0';
    default:
      throw new Error('Unexpected Git operation');
  }
}

test('reports both missing inputs and both enforcement commits at once', () => {
  const report = inspectInputs(pins, () => '');
  assert.deepEqual(
    report.issues,
    [...pins, ...sellers]
      .map((id) => 'Missing local object ' + id.slice(0, 7))
      .concat(pins.map((id) => 'Missing local object ' + id)),
  );
});

test('only full matching coordinator IDs qualify, never refs or the UI revision', () => {
  for (const ids of [
    [],
    [parts, 'HEAD'],
    [oid('a93d2fc'), rfq],
    [rfq, parts],
    [partsTip, partsTip],
    [head, rfqTip],
    [partsTip, head],
    [rfqTip, partsTip],
    [parts, rfq, head],
    [parts.slice(0, 7), rfq],
    [parts.slice(0, -1) + '1', rfq],
  ]) {
    assert.ok(inspectInputs(ids, history).issues.length > 0);
  }
});

test('rejects ambiguous prefixes and non-commit objects', () => {
  const report = inspectInputs(tips, (args) => {
    if (args[1] === '--disambiguate=6ec8d2b') return parts + '\n' + parts.slice(0, -1) + '1';
    if (args[2] === rfqTip) return 'tag';
    return history(args);
  });
  assert.deepEqual(report.issues, ['Ambiguous local prefix 6ec8d2b', 'Invalid commit ' + rfqTip]);
});

test('checks seller ancestry and shared paths at the supplied descendants', () => {
  const laterPath = 'services/supplier-service/src/supplier.controller.ts';
  const checked = [];
  const report = inspectInputs(tips, (args) => {
    if (args[0] === 'merge-base' && sellers.includes(args[1])) {
      checked.push(args[1]);
      assert.equal(args[2], partsTip);
    }
    if (args[0] === 'diff' && tips.some((tip) => args.includes(tip))) return laterPath + '\0';
    return history(args);
  });
  assert.deepEqual(checked, sellers);
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.heads, { parts: partsTip, rfq: rfqTip });
  assert.deepEqual(report.sharedServicePaths, [laterPath]);
});

test('reports absent coordinator commits even with all checkpoints present', () => {
  const missing = [oid('fee'), oid('bee')];
  const report = inspectInputs(missing, history);
  assert.deepEqual(
    report.issues,
    missing.map((id) => 'Missing local object ' + id),
  );
  assert.deepEqual(report.sharedServicePaths, []);
});

test('rejects a diverging base and seller commits reachable only outside parts', () => {
  for (const id of [head, ...pins, ...sellers]) {
    const report = inspectInputs(pins, (args) =>
      args[0] === 'merge-base' && args.includes(id) ? oid('bad') : history(args),
    );
    assert.ok(report.issues.some((issue) => issue.endsWith(id) || issue.endsWith(id.slice(0, 7))));
  }
});

test('incomplete history never yields a successful check', () => {
  assert.throws(
    () =>
      inspectInputs(pins, (args) => {
        if (args[0] === 'merge-base') throw new Error('shallow');
        return history(args);
      }),
    /shallow/,
  );
});

test('matching pins report paths touched by more than one lane for manual review', () => {
  const report = inspectInputs(pins, history);
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.sharedServicePaths, [shared]);
  assert.deepEqual(Object.values(report.commits), [...pins, ...sellers]);
});
