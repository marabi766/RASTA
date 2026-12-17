import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectInputs } from './province-integration-inputs.mjs';

/** @param {string} prefix */
const oid = (prefix) => prefix.padEnd(40, '0');
const parts = oid('6ec8d2b');
const rfq = oid('f7c600b');
const head = oid('abc');
const pins = [parts, rfq];
const sellers = [oid('41260ce'), oid('f62a6bb')];
const shared = 'services/procurement-service/src/app.module.ts';

/** @param {string[]} args */
function history(args) {
  const [command, first, second] = args;
  switch (command) {
    case 'rev-parse':
      if (first === '--verify') return head;
      return [...pins, ...sellers]
        .filter((id) => first === '--disambiguate=' + id.slice(0, 7))
        .join('\n');
    case 'cat-file':
      assert.equal(first, '-t');
      return 'commit\n';
    case 'merge-base':
      if (sellers.includes(first)) assert.equal(second, parts);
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
    [...pins, ...sellers].map((id) => 'Missing local object ' + id.slice(0, 7)),
  );
});

test('only full matching coordinator IDs qualify, never refs or the UI revision', () => {
  for (const ids of [
    [],
    [parts, 'HEAD'],
    [oid('a93d2fc'), rfq],
    [rfq, parts],
    [parts, rfq, head],
    [parts.slice(0, 7), rfq],
    [parts.slice(0, -1) + '1', rfq],
  ]) {
    assert.ok(inspectInputs(ids, history).issues.length > 0);
  }
});

test('rejects ambiguous prefixes and non-commit objects', () => {
  const report = inspectInputs(pins, (args) => {
    if (args[1] === '--disambiguate=6ec8d2b') return parts + '\n' + parts.slice(0, -1) + '1';
    if (args[2] === rfq) return 'tag';
    return history(args);
  });
  assert.deepEqual(report.issues, ['Ambiguous local prefix 6ec8d2b', 'Invalid commit f7c600b']);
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
