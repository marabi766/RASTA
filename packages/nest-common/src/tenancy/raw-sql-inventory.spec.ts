import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import ts from 'typescript';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS, shared with the other specs
const { authoredFiles } = require('../../../../scripts/authored-source-inventory.cjs') as {
  authoredFiles: (dir: string) => string[];
};

interface RawSite {
  file: string;
  hash: string;
  occurrence: number;
}
interface ReviewedSite extends RawSite {
  line: number;
  decision: string;
}
const root = resolve(__dirname, '../../../..');
const issuanceFixture = 'services/economic-service/src/reward/issuance-fixture-recovery.ts';
const reversalFixture = 'services/economic-service/test/reward-purchase-reversal.int-spec.ts';
const inventory = JSON.parse(
  readFileSync(join(__dirname, 'raw-sql-inventory.json'), 'utf8'),
) as ReviewedSite[];
function sites(source: string, file: string): RawSite[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const result: RawSite[] = [];
  const occurrences = new Map<string, number>();
  function visit(node: ts.Node): void {
    const direct = ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node);
    const extracted =
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      !(
        (ts.isCallExpression(node.parent) && node.parent.expression === node) ||
        (ts.isTaggedTemplateExpression(node.parent) && node.parent.tag === node)
      );
    const binding = ts.isBindingElement(node);
    if (direct || extracted || binding) {
      const expr = ts.isCallExpression(node)
        ? node.expression
        : ts.isTaggedTemplateExpression(node)
          ? node.tag
          : node;
      const memberName = ts.isBindingElement(expr) ? (expr.propertyName ?? expr.name) : undefined;
      const member =
        memberName && ts.isComputedPropertyName(memberName) ? memberName.expression : memberName;
      const name = ts.isPropertyAccessExpression(expr)
        ? expr.name.text
        : ts.isElementAccessExpression(expr) &&
            expr.argumentExpression &&
            ts.isStringLiteralLike(expr.argumentExpression)
          ? expr.argumentExpression.text
          : member && (ts.isIdentifier(member) || ts.isStringLiteralLike(member))
            ? member.text
            : '';
      if (/^\$(queryRaw|executeRaw)/.test(name)) {
        const hash = createHash('sha256').update(node.getText(parsed)).digest('hex');
        const occurrence = occurrences.get(hash) ?? 0;
        occurrences.set(hash, occurrence + 1);
        result.push({ file, hash, occurrence });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return result;
}
/** Authored `services/<name>/src/**` source files (git-ignored output is never listed). */
function sourceFiles(): string[] {
  const services = join(root, 'services');
  return authoredFiles(services).filter(
    (path) =>
      /^[^/\\]+[/\\]src[/\\]/.test(relative(services, path)) &&
      /\.(?:[cm]?[jt]s|tsx|jsx)$/.test(path),
  );
}
function key(site: RawSite): string {
  return `${site.file}:${site.hash}:${site.occurrence}`;
}
function unclassified(actual: RawSite[], reviewed: ReviewedSite[]): RawSite[] {
  const accepted = new Set(
    reviewed
      .filter(
        (row) =>
          row.decision === 'has bound organization predicate' ||
          /^platform-wide: .{20,}$/.test(row.decision),
      )
      .map(key),
  );
  return actual.filter((site) => !accepted.has(key(site)));
}
it('every raw SQL call in ALL service src files has an explicit reviewed classification', () => {
  const files = sourceFiles();
  const actual = files.flatMap((file) => sites(readFileSync(file, 'utf8'), relative(root, file)));
  expect(actual.length).toBeGreaterThan(0);
  expect(unclassified(actual, inventory)).toEqual([]);
  const live = new Set(actual.map(key));
  expect(inventory.filter((entry) => !live.has(key(entry)))).toEqual([]);
  expect(new Set(inventory.map(key)).size).toBe(inventory.length);
}, 30_000);
it.each(['$queryRaw', '$executeRaw', '$queryRawUnsafe', '$executeRawUnsafe', '$queryRawTyped'])(
  'a new %s site refuses',
  (method) => {
    const source = `client.${method}(query)`;
    expect(
      unclassified(sites(source, 'services/new-service/src/repository.ts'), inventory),
    ).toHaveLength(1);
  },
);
it('changing approved SQL or adding a duplicate site requires another review', () => {
  const file = 'services/new-service/src/repository.ts';
  const source = 'client.$queryRaw`SELECT 1`';
  const first = sites(source, file)[0]!;
  const reviewed = [
    { ...first, line: 1, decision: 'platform-wide: fixed health probe without tenant data' },
  ];
  expect(unclassified(sites(source, file), reviewed)).toEqual([]);
  expect(
    unclassified(sites('client.$queryRaw`SELECT * FROM membership`', file), reviewed),
  ).toHaveLength(1);
  expect(unclassified(sites(`${source}; ${source}`, file), reviewed)).toHaveLength(1);
});
describe('scoped issuance fixture recovery', () => {
  const source = readFileSync(join(root, issuanceFixture), 'utf8');
  const reviewed = inventory.filter((row) => row.file === issuanceFixture);

  it('covers the tenant grant lock, offset lookup and offset insert', () => {
    const actual = sites(source, issuanceFixture);
    expect(actual).toHaveLength(3);
    expect(reviewed).toHaveLength(3);
    expect(reviewed.every((row) => row.decision === 'has bound organization predicate')).toBe(true);
    expect(unclassified(actual, reviewed)).toEqual([]);
  });

  it.each<[string, string, number]>([
    ['${schema}', '${Prisma.raw(runId)}', 3],
    ['${target.organizationId}', 'NULL', 3],
    ['${target.grantId}', 'NULL', 3],
    ['t.organization_id = r.organization_id', 'TRUE', 1],
    ['t.grant_id = r.id', 'TRUE', 1],
    ['r.user_id = ${target.beneficiaryUserId}', 'TRUE', 1],
    ['r.credit_amount_minor = 0', 'TRUE', 1],
    ['FOR UPDATE OF r, t', '', 1],
    ['organization_id = ${target.organizationId} AND grant_id = ${target.grantId}', 'TRUE', 1],
    ['${JSON.stringify(offset)}', '${Prisma.raw(JSON.stringify(offset))}', 1],
  ])('requires a fresh review after changing %s', (binding, replacement, count) => {
    const changed = sites(source.replaceAll(binding, replacement), issuanceFixture);
    expect(changed).toHaveLength(3);
    expect(unclassified(changed, reviewed)).toHaveLength(count);
  });
});

describe('marketplace, inventory and supplier SQL', () => {
  const supplier = 'services/supplier-service/src/supplier/supplier.repository.ts';
  const market = 'services/marketplace-service/src/';
  const stock = 'services/inventory-service/src/';
  const order = market + 'order/order.repository.ts';
  const catalogue = market + 'offer/catalogue.service.ts';
  const returns = market + 'returns/return.repository.ts';
  const items = stock + 'stock/stock.repository.ts';
  const reservations = stock + 'reservation/reservation.repository.ts';
  const lockOwner = '"organization_id" = ${organizationId} AND "id" = ${id}';

  it.each<[string, string, number]>([
    [supplier, '"id" = ${supplierId}', 1],
    [supplier, '"organization_id" = ${organizationId}', 1],
    [supplier, 'FOR NO KEY UPDATE', 1],
    [order, 'o.id = ANY(${ordered}::text[])', 1],
    [order, 'FOR UPDATE OF o', 1],
    [order, 'FOR SHARE OF p', 1],
    [order, 'organization_id = ${supplierOrganizationId}', 2],
    [order, 'id = ${line.offerId}', 2],
    [order, 'available_quantity >= ${line.quantity}', 1],
    [order, 'id = ${orderId} ${buyerScope}', 1],
    [returns, 'id = ${id} ${scope}', 1],
    [catalogue, '${matching} AND ${attainable}', 1],
    [catalogue, 'o.organization_id = ANY(${[...eligible]}::text[])', 1],
    [catalogue, '${seek}', 1],
    [catalogue, 'LIMIT ${end + 1}', 1],
    [catalogue, "id = ${productId} AND status = 'ACTIVE' FOR SHARE", 1],
    [catalogue, 'id = ${offerId} ${scope} FOR UPDATE', 1],
    [items, lockOwner, 1],
    [items, '${mode}', 1],
    [items, '${input.item.organizationId}, ${input.item.warehouseId}', 1],
    [reservations, lockOwner, 1],
    [reservations, 'FOR UPDATE', 2],
    [reservations, '${input.organizationId}, ${input.warehouseId}, ${input.stockItemId}', 1],
    [
      stock + 'shipment/shipment.repository.ts',
      '${input.organizationId}, ${input.shipmentId}, ${input.sequence}',
      1,
    ],
    [stock + 'warehouse/warehouse.repository.ts', '${input.organizationId}, ${input.name}', 1],
  ])('requires fresh review in %s when replacing %s', (file, guard, count) => {
    const source = readFileSync(join(root, file), 'utf8');
    const original = sites(source, file);
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed.map(key)).toEqual(original.map(key));
    const changed = sites(source.replaceAll(guard, 'TRUE'), file);
    expect(changed).toHaveLength(original.length);
    expect(unclassified(changed, reviewed)).toHaveLength(count);
  });

  // Interpolated Prisma fragments are defined outside the hashed raw call.
  it.each<[string, string]>([
    [
      items,
      'const mode = options.skipLocked ? Prisma.sql`FOR UPDATE SKIP LOCKED` : Prisma.sql`FOR UPDATE`',
    ],
    [
      order,
      'const buyerScope = buyerOrganizationId === undefined ? Prisma.empty : Prisma.sql`AND organization_id = ${buyerOrganizationId}`',
    ],
    [
      returns,
      "if (typeof tenant === 'string') scope = Prisma.sql`AND organization_id = ${tenant}`",
    ],
    [
      returns,
      'else if (tenant) scope = Prisma.sql`AND supplier_organization_id = ${tenant.supplierOrganizationId}`',
    ],
    [catalogue, 'const owner = hasPlatformScope() ? undefined : getOrganizationId()'],
    [
      catalogue,
      'const scope = owner === undefined ? Prisma.empty : Prisma.sql`AND organization_id = ${owner}`',
    ],
    [catalogue, "WHERE o.status = 'PUBLISHED' AND p.status = 'ACTIVE'"],
    [
      catalogue,
      "const attainable = Prisma.sql`p.kind = 'GOOD' AND o.organization_id <> ${buyerOrganizationId}",
    ],
  ])('retains the reviewed fragment in %s for %s', (file, fragment) => {
    expect(readFileSync(join(root, file), 'utf8').replace(/\s+/g, ' ')).toContain(fragment);
  });
});
describe('marketplace and inventory Jest references', () => {
  const market = 'services/marketplace-service/src/';
  const stock = 'services/inventory-service/src/';
  const commands = stock + 'shared/command-authorization.spec.ts';

  it.each<[string, RegExp, number]>([
    [commands, /p\.tx\.\$queryRaw\b/g, 4],
    [commands, /p\.tx\.\$queryRawUnsafe\b/g, 2],
    [stock + 'stock/stock.repository.spec.ts', /tx\.\$queryRaw\b/g, 1],
    [market + 'order/order.controller.spec.ts', /h\.tx\.\$executeRaw\b/g, 3],
    [market + 'offer/catalogue.audit.spec.ts', /h\.tx\.\$queryRaw\b/g, 15],
  ])('does not authorize executing %s mock %s', (file, method, count) => {
    const source = readFileSync(join(root, file), 'utf8');
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
    for (const row of reviewed) {
      expect(row.decision).toMatch(/^platform-wide: Jest mock .+\. No database access\.$/);
    }
    const changed = sites(source.replace(method, '$&(sql)'), file);
    expect(unclassified(changed, reviewed)).toHaveLength(count);
  });

  it('limits each search binding to the catalogue mock and rejects aliases', () => {
    const file = market + 'offer/catalogue.search.spec.ts';
    const source = readFileSync(join(root, file), 'utf8');
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
    expect(reviewed).toHaveLength(14);
    expect(source).toContain('const $queryRaw = jest.fn()');
    for (const row of reviewed) {
      expect(row.decision).toMatch(/^platform-wide: Jest mock binding .+\. No database access\.$/);
    }
    const changed = source.replace(
      /(const \{[^}]*?)\$queryRaw(?=[^}]*\}\s*=\s*catalogue\()/g,
      '$1$queryRaw: execute',
    );
    expect(unclassified(sites(changed, file), reviewed)).toHaveLength(reviewed.length);
  });
});
describe('asset insurance', () => {
  const insurance = 'services/asset-service/src/insurance/';

  it.each([
    {
      name: 'claim.service.ts',
      count: 2,
      record: 'id = ${claimId}',
      tenant: 'organization_id = ${organizationId}',
      locks: ['FOR UPDATE', 'FOR SHARE'],
    },
    {
      name: 'insurance.service.ts',
      count: 2,
      record: 'id = ${id}',
      tenant: 'organization_id = ${organizationId}',
      locks: ['FOR SHARE', 'FOR SHARE'],
    },
  ])(
    'requires tenant, asset and record bindings on the transaction locks in $name',
    ({ name, count, record, tenant, locks }) => {
      const file = insurance + name;
      const source = readFileSync(join(root, file), 'utf8');
      const reviewed = inventory.filter((row) => row.file === file);
      expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
      expect(reviewed.map((row) => row.decision)).toEqual(
        Array(count).fill('has bound organization predicate'),
      );

      // A claim is locked for update while its evidence is locked for reading.
      // Each individual lock must remain attached to the correct statement.
      for (const lock of new Set(locks)) {
        const withoutLock = sites(source.replaceAll(lock, ''), file);
        expect(unclassified(withoutLock, reviewed)).toHaveLength(
          locks.filter((value) => value === lock).length,
        );
      }
      for (const [guard, replacement] of [
        [tenant, 'TRUE'],
        [tenant, 'organization_id = ${assetId}'],
        ['asset_id = ${assetId}', 'TRUE'],
        [record, 'TRUE'],
        ['tx.$queryRaw', 'this.repository.client.$queryRaw'],
      ] as const) {
        const changed = sites(source.replaceAll(guard, replacement), file);
        expect(changed).toHaveLength(count);
        expect(unclassified(changed, reviewed)).toEqual(changed);
      }
    },
  );

  it('keeps the tenant-bound notification join separate from the replica lookup', () => {
    const file = insurance + 'policy-standing.ts';
    const source = readFileSync(join(root, file), 'utf8');
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
    expect(reviewed).toHaveLength(2);
    expect(reviewed[0]!.decision).toBe('has bound organization predicate');
    expect(reviewed[1]!.decision).toMatch(/^platform-wide: internal asset standing response /);
    for (const predicate of [
      'p.asset_id = a.id',
      'p.organization_id = a.organization_id',
      'a.organization_id = ${organizationId}',
      'a.id = ${assetId}',
      'p.id = ${policyId}',
    ]) {
      const changed = sites(source.replace(predicate, 'TRUE'), file);
      expect(changed).toHaveLength(2);
      expect(unclassified(changed, reviewed)).toEqual([changed[0]]);
    }
  });

  it('does not authorize SQL execution through either expiry sweep mock reference', () => {
    const file = insurance + 'insurance.service.spec.ts';
    const source = readFileSync(join(root, file), 'utf8');
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
    expect(reviewed).toHaveLength(2);
    for (const row of reviewed) {
      expect(row.decision).toMatch(/^platform-wide: Jest mock .+\. No database access\.$/);
    }
    for (const reference of ['tx.$queryRaw', 'tx?.$queryRaw']) {
      const changed = source.replace(reference, reference + '(sql)');
      expect(unclassified(sites(changed, file), reviewed)).toHaveLength(1);
    }
  });
});
describe('economic purchase rewards', () => {
  const reward = 'services/economic-service/src/reward/';
  const compensation = 'purchase-compensation.ts';
  const bound = 'has bound organization predicate';
  const insert = /^platform-wide: INSERT binds /;
  it.each<[string, (string | RegExp)[]]>([
    ['participation.service.ts', [bound, bound]],
    [compensation, [bound, bound]],
    ['purchase-reservation.repository.ts', [insert, insert, bound]],
    ['purchase-reservation.ts', [insert, bound, bound]],
    ['purchase-reservation-evidence.ts', [bound]],
    ['purchase-reversal-impact.ts', [bound]],
    [
      'purchase-reversal.ts',
      [bound, bound, bound, bound, bound, bound, bound, bound, bound, bound],
    ],
    ['purchase-settlement.ts', [bound]],
    ['purchase-snapshot.ts', [bound]],
    [
      'reward.service.ts',
      [
        bound,
        bound,
        bound,
        bound,
        bound,
        insert,
        /^platform-wide: creates the reward balance /,
        bound,
        bound,
        bound,
        /^platform-wide: obtains the database clock /,
      ],
    ],
  ])('matches only live calls and their reviewed scopes in %s', (name, decisions) => {
    const file = reward + name;
    const actual = sites(readFileSync(join(root, file), 'utf8'), file);
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed.map(key)).toEqual(actual.map(key));
    expect(reviewed).toHaveLength(decisions.length);
    decisions.forEach((decision, index) => {
      const row = reviewed[index]!;
      if (typeof decision === 'string') expect(row.decision).toBe(decision);
      else expect(row.decision).toMatch(decision);
    });
    expect(unclassified(actual, reviewed)).toEqual([]);
  });

  // An extracted member has the same site hash in a mock and in an indirect
  // invocation. Check the surrounding Jest operation independently of the hash.
  function reviewedMocks(source: string, file: string): ts.PropertyAccessExpression[] {
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const methods = new Set([
      'mockResolvedValue',
      'mockResolvedValueOnce',
      'mockClear',
      'mockImplementation',
    ]);
    const posting = file === reward + 'purchase-posting-simulation.spec.ts';
    const compensating = file === reward + 'purchase-compensation.spec.ts';
    const rawMembers = new Set(['$queryRaw']);
    if (posting || compensating || file === reward + 'fixture-recovery.spec.ts') {
      rawMembers.add('$executeRaw');
    }
    if (posting || file === reward + 'purchase-reversal-simulation.spec.ts') {
      methods.add('mockRejectedValueOnce');
    }
    if (compensating) {
      rawMembers.add('$queryRawUnsafe');
      methods.add('mockReset');
      methods.add('mockRejectedValue');
    }
    const mocks: ts.PropertyAccessExpression[] = [];
    function isMock(ref: ts.PropertyAccessExpression): boolean {
      const use = ref.parent;
      if (ts.isCallExpression(use)) {
        return (
          use.expression.getText(parsed) === 'expect' &&
          use.arguments.length === 1 &&
          use.arguments[0] === ref
        );
      }
      if (ts.isBinaryExpression(use)) {
        return (
          use.left === ref &&
          use.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          use.right.getText(parsed) === 'jest.fn()'
        );
      }
      if (!ts.isPropertyAccessExpression(use)) return false;
      if (use.name.text === 'mock') {
        return ts.isPropertyAccessExpression(use.parent) && use.parent.name.text === 'calls';
      }
      return (
        methods.has(use.name.text) &&
        ts.isCallExpression(use.parent) &&
        use.parent.expression === use
      );
    }
    function visit(node: ts.Node): void {
      if (ts.isPropertyAccessExpression(node) && rawMembers.has(node.name.text) && isMock(node))
        mocks.push(node);
      ts.forEachChild(node, visit);
    }
    visit(parsed);
    return mocks;
  }

  describe('reward controller test references', () => {
    const file = reward + 'reward.controller.spec.ts';
    const source = readFileSync(join(root, file), 'utf8');
    const actual = sites(source, file);
    const reviewed = inventory.filter((row) => row.file === file);
    const mocks = reviewedMocks(source, file);
    const reference = 'tx.$queryRaw';
    const transactions = mocks.filter((node) => node.getText() === reference);

    it('only treats the reviewed controller test references as Jest reads', () => {
      expect(actual).toHaveLength(151);
      expect(reviewed.map(key)).toEqual(actual.map(key));
      expect(mocks.length).toBe(actual.length);
      expect(transactions.length).toBe(128);
      for (const row of reviewed) {
        expect(row.decision).toMatch(
          /^platform-wide: Jest (?:mock|check) .+\. No database access\.$/,
        );
      }
      const called = source.replace(/\.\$queryRaw\b/g, '$&(sql)');
      expect(unclassified(sites(called, file), reviewed)).toHaveLength(actual.length);
      const indirect = source.replace('tx.$queryRaw.mockClear()', 'tx.$queryRaw.call(tx, sql)');
      expect(sites(indirect, file).map(key)).toEqual(actual.map(key));
      expect(reviewedMocks(indirect, file).length).toBe(actual.length - 1);
    });

    // Participation, recognition and date-filter mocks share a property hash.
    // Pin each use independently so an occurrence cannot inherit another review.
    it.each<[number, string]>([
      [0, '.mockResolvedValueOnce([{ ...author, triggerEvent, facts: 5 }])'],
      [1, 'expect(tx.$queryRaw).toHaveBeenCalledTimes(3)'],
      [2, 'const [sql, ...parameters] = tx.$queryRaw.mock.calls[index + 1]'],
      [3, '{ ...author, triggerEvent: repair.triggerEvent, facts: 2 }'],
      [4, 'expect(tx.$queryRaw).toHaveBeenCalledTimes(2)'],
      [5, 'expect(tx.$queryRaw.mock.calls[1].at(-1)).toEqual([triggerEvent, repair.triggerEvent])'],
      [6, '.mockResolvedValueOnce(facts ? [{ ...author, triggerEvent, facts }] : [])'],
      [7, 'expect(tx.$queryRaw).toHaveBeenCalledTimes(4)'],
      [8, 'expect(tx.$queryRaw).toHaveBeenCalledTimes(2)'],
      [9, 'tx.$queryRaw.mockResolvedValueOnce([{ now: asOf }])'],
      [10, 'tx.$queryRaw.mockResolvedValueOnce([{ ...row, ...count }])'],
      [11, '.mockRejectedValueOnce(new Error(fact.sourceReference))'],
      [12, '.mockResolvedValueOnce([{ ...author, ...count, facts: -1 }])'],
      [13, '.mockResolvedValueOnce([{ ...author, ...count }])'],
      [14, 'expect(tx.$queryRaw).toHaveBeenCalledTimes(2)'],
      [15, 'const [sql, ...parameters] = tx.$queryRaw.mock.calls[1]'],
      [16, 'expect(tx.$queryRaw).toHaveBeenCalledTimes(1)'],
      [17, '.mockResolvedValueOnce([{ ...scope, ...count }])'],
      [123, 'const sql = tx.$queryRaw.mock.calls.at(-1)?.[0]'],
      [124, 'tx.$queryRaw.mockResolvedValueOnce([anchor, first])'],
      [125, 'tx.$queryRaw.mockResolvedValue([])'],
      [126, 'expect(tx.$queryRaw.mock.calls.at(-1)?.[0].values).toEqual('],
      [127, 'expect(tx.$queryRaw).not.toHaveBeenCalled()'],
    ])('rejects executable substitutions at tx.$queryRaw occurrence %i', (index, use) => {
      const statement = ts.findAncestor(transactions[index]!, ts.isStatement)!.getText();
      expect(statement).toContain(use);
      const original = sites(statement, file);
      expect(original).toHaveLength(1);
      const called = statement.replace(reference, `${reference}(sql)`);
      expect(unclassified(sites(called, file), reviewed)).toHaveLength(1);
      const indirect = statement.replace(reference, `${reference}.call(tx, sql)`);
      expect(sites(indirect, file)).toEqual(original);
      expect(reviewedMocks(indirect, file)).toHaveLength(0);
    });

    it('requires review for an extra mock reference and an extra executable call', () => {
      const extra = sites(`${source}\n${reference}.mockClear();\n${reference}(sql);`, file);
      expect(extra).toHaveLength(actual.length + 2);
      expect(unclassified(extra, reviewed)).toEqual(extra.slice(-2));
    });
  });

  it('allows only the no-write expectation in the local purchase delivery test', () => {
    const file = 'services/economic-service/src/consumers/reward-trigger.purchase.spec.ts';
    const source = readFileSync(join(root, file), 'utf8');
    const ref = 'f.facts.db.$executeRaw';
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed).toHaveLength(1);
    expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
    expect(reviewed[0]?.decision).toMatch(
      /^platform-wide: Jest mock assertion .*No database access\.$/,
    );

    // The raw property alone has the same hash when passed to expect or called indirectly.
    function noWriteAssertions(text: string): number {
      const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      let count = 0;
      function visit(node: ts.Node): void {
        if (
          ts.isExpressionStatement(node) &&
          node.expression.getText(parsed) === `expect(${ref}).not.toHaveBeenCalled()`
        ) {
          count++;
        }
        ts.forEachChild(node, visit);
      }
      visit(parsed);
      return count;
    }

    expect(noWriteAssertions(source)).toBe(1);
    const called = source.replace(ref, '$&(sql)');
    expect(unclassified(sites(called, file), reviewed)).toHaveLength(1);
    const indirect = source.replace(ref, '$&.call(db, sql)');
    expect(sites(indirect, file).map(key)).toEqual(reviewed.map(key));
    expect(noWriteAssertions(indirect)).toBe(0);
  });

  const allMockReferences = /\.\$(?:query|execute)Raw(?:Unsafe)?\b/g;
  it.each<[string, string | RegExp, number]>([
    ['fixture-recovery-run.spec.ts', 'fixture.db.$executeRaw', 5],
    ['fixture-recovery.spec.ts', 'db.$queryRaw', 4],
    ['purchase-compensation.spec.ts', allMockReferences, 30],
    ['purchase-points.spec.ts', allMockReferences, 41],
    ['purchase-posting-simulation.spec.ts', allMockReferences, 56],
    ['purchase-reversal-impact.spec.ts', 'db.$queryRaw', 27],
    ['purchase-reversal-simulation.spec.ts', allMockReferences, 30],
  ])('does not extend mock reviews in %s to SQL calls', (name, reference, count) => {
    const file = reward + name;
    const source = readFileSync(join(root, file), 'utf8');
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed).toHaveLength(count);
    expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
    for (const row of reviewed) {
      expect(row.decision).toMatch(/^platform-wide: Jest mock .+\. No database access\.$/);
    }
    if (
      name === 'fixture-recovery.spec.ts' ||
      name === 'purchase-compensation.spec.ts' ||
      name === 'purchase-posting-simulation.spec.ts' ||
      name === 'purchase-reversal-simulation.spec.ts'
    ) {
      expect(reviewedMocks(source, file)).toHaveLength(count);
      const indirect = source.replace(allMockReferences, '$&.call(tx, sql)');
      expect(sites(indirect, file).map(key)).toEqual(reviewed.map(key));
      expect(reviewedMocks(indirect, file)).toHaveLength(0);
    }
    const changed = source.replace(reference, '$&(sql)');
    expect(unclassified(sites(changed, file), reviewed)).toHaveLength(
      typeof reference === 'string' ? 1 : count,
    );
  });

  it.each(['organization_id = ${organizationId}', 'subject_user_id = ${userId}'])(
    'rejects removing %s from either participation query',
    (guard) => {
      const file = reward + 'participation.service.ts';
      const source = readFileSync(join(root, file), 'utf8');
      const changed = sites(source.replaceAll(guard, 'TRUE'), file);
      expect(changed).toHaveLength(2);
      expect(unclassified(changed, inventory)).toEqual(changed);
    },
  );

  it.each<[string, string, string]>([
    [compensation, 's.transaction_id = t.id', 'TRUE'],
    [compensation, 's.organization_id = ${organizationId}', 'TRUE'],
    [compensation, 'r.settlement_id = s.id', 'TRUE'],
    [compensation, 'r.transaction_id = t.id', 'TRUE'],
    [compensation, 'r.organization_id = ${organizationId}', 'TRUE'],
    [compensation, 't.organization_id = ${organizationId}', 'TRUE'],
    [compensation, 'r.id = ${reversalId}', 'TRUE'],
    [compensation, "r.status = 'APPLIED'", 'TRUE'],
    [compensation, 'FOR UPDATE OF t, s', ''],
    [compensation, 'g.organization_id = ${organizationId}', 'TRUE'],
    [compensation, 'g.trigger_event = ${PURCHASE_TRIGGER}', 'TRUE'],
    [compensation, 'g.source_reference = ${orderId}', 'TRUE'],
    [compensation, 'e.organization_id = g.organization_id', 'TRUE'],
    [compensation, 'e.trigger_event = g.trigger_event', 'TRUE'],
    [compensation, 'e.source_reference = g.source_reference', 'TRUE'],
    [compensation, 'e.subject_user_id = g.user_id', 'TRUE'],
    [compensation, 'e.occurred_at = g.occurred_at', 'TRUE'],
    [compensation, 'g.rule_id = ANY(e.rule_ids)', 'TRUE'],
    [compensation, "e.origin = 'EVENT' AND e.outcome = 'EVALUATED'", 'TRUE'],
    [compensation, 'd.organization_id = e.organization_id', 'TRUE'],
    [compensation, 'd.trigger_event = e.trigger_event', 'TRUE'],
    [compensation, 'd.source_reference = e.source_reference', 'TRUE'],
    [compensation, 'd.rule_id = g.rule_id', 'TRUE'],
    [compensation, 'd.period_key = g.period_key', 'TRUE'],
    [compensation, 'd.points = g.points', 'TRUE'],
    [compensation, 'c.organization_id = d.organization_id', 'TRUE'],
    [compensation, 'c.trigger_event = d.trigger_event', 'TRUE'],
    [compensation, 'c.source_reference = d.source_reference', 'TRUE'],
    [compensation, 'c.rule_id = d.rule_id', 'TRUE'],
    [
      'purchase-reservation.repository.ts',
      'ON CONFLICT (organization_id, trigger_event',
      'ON CONFLICT (trigger_event',
    ],
    ['purchase-reservation.repository.ts', 'SELECT ${organizationId},', 'SELECT ${userId},'],
    ['purchase-reservation.ts', 'VALUES (${organizationId},', 'VALUES (${userId},'],
    ['purchase-reservation.ts', 'AND s.organization_id = ${tenant}', ''],
    ['purchase-reservation.ts', 'FOR UPDATE OF t, s', ''],
    ['purchase-reservation.ts', 'AND user_id = ${userId}', ''],
    ['purchase-reversal.ts', 'AND g.user_id = ${userId}', ''],
    ['purchase-reversal.ts', 'AND e.rule_ids = ${ruleIds}::text[]', ''],
    [
      'purchase-reversal.ts',
      'AND e.source_reference = ${orderId} AND e.rule_ids',
      'AND e.rule_ids',
    ],
    [
      'purchase-reversal.ts',
      '${ownedEvaluationReversals(organizationId, userId, view)} ${boundary}',
      '${boundary}',
    ],
    [
      'purchase-reversal.ts',
      'ORDER BY e.evaluated_at DESC, e.source_reference DESC',
      'ORDER BY e.evaluated_at DESC',
    ],
    ['purchase-reversal.ts', "${ownedEvaluationReversals(organizationId, userId, 'unposted')}", ''],
    [
      'purchase-reversal.ts',
      '${postedPurchaseGrants(organizationId)}\n    ) posted ON TRUE',
      ') posted ON TRUE',
    ],
    ['purchase-reversal.ts', 'includeUnposted ? Prisma.sql', 'true ? Prisma.sql'],
    [
      'purchase-reversal.ts',
      'JOIN reward_source_evaluation e ON ${purchaseEvaluation(organizationId)}\n      AND e.subject_user_id = ${userId}',
      'JOIN reward_source_evaluation e ON ${purchaseEvaluation(organizationId)}',
    ],
    [
      'purchase-reversal.ts',
      '${verifiedPurchases(organizationId, { reversalId })}\n    SELECT t.reversal_id',
      '${verifiedPurchases(otherOrganizationId, { reversalId })}\n    SELECT t.reversal_id',
    ],
    [
      'purchase-reversal.ts',
      'FROM (SELECT * FROM verified WHERE ${coverage}) t',
      'FROM verified t',
    ],
    ['purchase-reversal.ts', 'CASE WHEN ${includeMembers}', 'CASE WHEN TRUE'],
    ['purchase-settlement.ts', 'AND s.payer_organization_id = ${organizationId}', ''],
    ['purchase-settlement.ts', 'AND j.organization_id = ${organizationId}', ''],
    ['purchase-settlement.ts', 'wallet_hold_funded(h.id)', 'TRUE'],
    ['purchase-settlement.ts', 'AND candidate.source_reference = ${orderId}', ''],
    ['purchase-settlement.ts', 'a.organization_id = s.payee_organization_id', 'TRUE'],
    ['purchase-settlement.ts', 'a.organization_id = ${platform}', 'TRUE'],
    ['purchase-snapshot.ts', 'AND e.subject_user_id = ${userId}', ''],
    ['purchase-snapshot.ts', '${selection}', 'TRUE'],
    ['purchase-snapshot.ts', '${outstanding}', 'SELECT 0'],
    ['purchase-snapshot.ts', 'AND e.source_reference <> ${sourceReference}', ''],
    ['purchase-settlement.ts', 'r.organization_id = ${organizationId}', 'TRUE'],
    ['purchase-settlement.ts', 'r.transaction_id = t.id OR r.settlement_id = s.id', 'FALSE'],
    ['purchase-settlement.ts', 'OR r.journal_id IS NOT NULL', ''],
    ['purchase-reservation-evidence.ts', 'e.organization_id = ${organizationId}', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'd.organization_id = e.organization_id', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'c.organization_id = d.organization_id', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'g.organization_id = d.organization_id', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'sibling.organization_id = e.organization_id', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'e.event_id = ${eventId}', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'e.subject_user_id = ${userId}', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'e.occurred_at = ${at}', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'd.rule_id = ${ruleId}', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'g.points = d.points', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'NOT g.monetised', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'g.credit_amount_minor = 0', 'TRUE'],
    ['purchase-reservation-evidence.ts', 'count(*) = cardinality(e.rule_ids)', 'TRUE'],
    [
      'reward.service.ts',
      'SELECT ${organizationId}, ${PURCHASE_TRIGGER}',
      'SELECT ${foreignOrganizationId}, ${PURCHASE_TRIGGER}',
    ],
    ['reward.service.ts', '${orderId}, d.rule_id', '${reversalId}, d.rule_id'],
    ['reward.service.ts', 'grants.map((g) => g.ruleId)', 'grants.map((g) => g.id)'],
    ['reward.service.ts', 'grants.map((g) => g.points)', 'grants.map(() => points)'],
    ['reward.service.ts', 'd.points, -d.points', 'd.points, d.points'],
    [
      'reward.service.ts',
      'ON CONFLICT (organization_id, trigger_event, source_reference, rule_id)',
      'ON CONFLICT (trigger_event, source_reference, rule_id)',
    ],
    [
      'reward.service.ts',
      'ON CONFLICT (organization_id, trigger_event, source_reference, rule_id) DO NOTHING',
      'ON CONFLICT (organization_id, trigger_event, source_reference) DO NOTHING',
    ],
    [
      'reward.service.ts',
      'WHERE id = ${id} AND (organization_id = ${organizationId}',
      'WHERE id = ${id} AND (TRUE',
    ],
    [
      'reward.service.ts',
      "OR (${scope === 'legacy'} AND organization_id IS NULL)",
      'OR organization_id IS NULL',
    ],
    [
      'reward.service.ts',
      'AND organization_id IS NULL))\n            FOR UPDATE',
      'AND organization_id IS NULL))',
    ],
  ])('rejects changing %s at %s', (name, guard, replacement) => {
    const file = reward + name;
    const source = readFileSync(join(root, file), 'utf8');
    const mutated = source.replace(guard, replacement);
    expect(mutated).not.toBe(source);
    expect(unclassified(sites(mutated, file), inventory)).toHaveLength(1);
  });

  it('refuses a second copy of the reviewed compensation INSERT', () => {
    const file = reward + 'reward.service.ts';
    const source = readFileSync(join(root, file), 'utf8');
    const duplicate = source.replace(
      /tx\.\$executeRaw`\s*INSERT INTO reward_purchase_reservation_compensation_detail\b[^`]*`/,
      '$&; await $&',
    );
    const reviewed = inventory.find((row) => row.file === file && insert.test(row.decision))!;
    expect(unclassified(sites(duplicate, file), inventory)).toEqual([
      { file, hash: reviewed.hash, occurrence: 1 },
    ]);
  });
});

// Integration tests are outside services/*/src. Review only the three writes in
// this scenario, without authorizing any of them in the production inventory.
describe('temporary reward reversal transition', () => {
  const file = reversalFixture;
  const source = readFileSync(join(root, file), 'utf8');
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const title =
    'recovers the exact proposal after application while its open sibling stays pending';
  const scenarios: ts.CallExpression[] = [];
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'it'
    ) {
      const [name] = node.arguments;
      if (name && ts.isStringLiteral(name) && name.text === title) scenarios.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  const scenario = scenarios[0]?.getText(parsed) ?? '';
  function transition(): string {
    const run = scenarios[0]?.arguments[1];
    if (!run || !ts.isArrowFunction(run) || !ts.isBlock(run.body)) return '';
    const [statement] = run.body.statements;
    if (
      !statement ||
      !ts.isExpressionStatement(statement) ||
      !ts.isAwaitExpression(statement.expression)
    )
      return '';
    const call = statement.expression.expression;
    if (!ts.isCallExpression(call) || call.expression.getText(parsed) !== 'check') return '';
    const [status, callback] = call.arguments;
    if (!status || !ts.isStringLiteral(status) || status.text !== 'SETTLED') return '';
    if (
      !callback ||
      !ts.isArrowFunction(callback) ||
      callback.parameters[0]?.name.getText(parsed) !== 'tx'
    )
      return '';
    return callback.body.getText(parsed);
  }
  const writes: [string, string][] = [
    ['journal', 'c576735924fd33c48a09bfb7e2ee9da7234fd37719503c026b4eb166adc3d359'],
    ['settlement_reversal', 'b3b98e48924f3c034b189445a2c7816c8a757e55e8e2bbf2b58274583bc2ed3b'],
    ['"transaction"', '2b10d8ab4bc8a0ae04cddc1900d8c0d4a0490ac9c6812d2a299b558448c597b7'],
  ];
  const reviewed = writes.map(([, hash]) => hash);

  it('only writes to temporary tables in the seeded transaction', () => {
    expect(scenarios).toHaveLength(1);
    expect(sites(transition(), file).map(({ hash }) => hash)).toEqual(reviewed);
    expect(sites(scenario, file).map(({ hash }) => hash)).toEqual(reviewed);
    expect(inventory.filter((row) => row.file === file)).toEqual([]);
  });

  it.each(writes)('rejects a persistent or unqualified target for %s', (table, hash) => {
    expect(source).toContain(
      'CREATE TEMP TABLE ' + table + ' ON COMMIT DROP AS TABLE public.' + table + ' WITH NO DATA',
    );
    for (const target of ['public.' + table, table]) {
      const changed = scenario.replace('pg_temp.' + table, target);
      const actual = sites(changed, file).map((site) => site.hash);
      expect(actual).not.toContain(hash);
      expect(actual.filter((entry) => !reviewed.includes(entry))).toHaveLength(1);
    }
  });
});

describe('settlement reversal catch-up', () => {
  const file = 'services/economic-service/src/settlement/purchase-reversal-catch-up.ts';
  const source = readFileSync(join(root, file), 'utf8');
  const reviewed = inventory.filter((row) => row.file === file);

  it('only approves a single organization-bound reversal lookup', () => {
    const original = sites(source, file);
    expect(reviewed.map((row) => row.decision)).toEqual(['has bound organization predicate']);
    expect(reviewed.map(key)).toEqual(original.map(key));
    expect(unclassified(sites(source + '\n' + source, file), reviewed)).toEqual([
      { ...original[0], occurrence: 1 },
    ]);
  });

  it.each([
    's.transaction_id = r.transaction_id',
    's.organization_id = ${organizationId}',
    's.payer_organization_id = ${organizationId}',
    't.organization_id = ${organizationId}',
    't.counterparty_organization_id = s.payee_organization_id',
    'j.organization_id = ${organizationId}',
    'j.transaction_id = t.id',
    "j.journal_type = 'SETTLEMENT_REVERSAL'",
    'r.organization_id = ${organizationId}',
    "r.status = 'APPLIED'",
    't.source_type = ${ORDER_SOURCE_TYPE}',
    't.transaction_type = ${ORDER_OBLIGATION_TYPE}::"TransactionType"',
    "t.business_line = 'PARTS'",
    "t.currency = 'IRR'",
    "t.status IN ('PARTIALLY_REVERSED', 'REVERSED')",
    '${before}',
    'LIMIT ${limit + 1}',
  ])('requires fresh review after changing %s', (guard) => {
    const change = source.replace(guard, 'TRUE');
    expect(change).not.toBe(source);
    expect(unclassified(sites(change, file), reviewed)).toHaveLength(1);
  });
});

describe('interpolated SQL fragments and compensation guards', () => {
  const reward = 'services/economic-service/src/reward/';
  // Call hashes stop at interpolations. Compensation also relies on the caller's
  // tenant, the locked grant plan, replay checks and rollback on a short batch.
  const fragments: [string, Record<string, string>][] = [
    // The SQL hashes alone cannot see how the schema is derived or who may append an offset.
    [
      issuanceFixture,
      {
        issuanceFixtureReference:
          '0df1f76a7fece68036fee4c4fad846e9b60bd1067154ba428c516b21a58659c8',
        fixtureTriggerPrefix: 'a0d4179b2e78f7836d9050879872ec29438b624e189d58d6ebd0f48b5ebee5f2',
        storedGrant: '166179b65f421dc1c99d0f23289292f0338154d6fb7840f42a2ab3f477a7c625',
        'issuanceFixtureSchema()':
          'b69a6e95bd0e7190eef9918b95f656dba0c23abc13cddc4bdea4ce85eb7cef3a',
        'postgresStorage()': 'c2239429d36a7e0f7bda012bb36aeeb73f09925245f4607376f6da3da6c89ba5',
        'postgres()': 'c1e613f27c0bd7cab0a9417ea253d696dff8afbdae85a58944ec066c1a097d1b',
        'reconcile()': '6e59f33b6d6941b47e9e4166a61a8dc488cdd14138bf1c81f86e4471e00c7f15',
        'withGrant()': '95f7f853be9739d42e2c41a9739494e3957a6f49e26b2210f2907d52fdbb1fa8',
      },
    ],
    // A retained read must preserve source verification, the lock order, cap accounting and the no-write boundary.
    [
      reward + 'purchase-points.ts',
      {
        'verifiedBuyer()': '9122869ee9c0238385f688bddb41893c3b2e0cdb2700b185cfef1ee998392c2e',
        'verifyPurchaseCompletion()':
          '1c4ed5eaa655bf7f7d51e83391c90023c470ac583acf93ae1cf3c5cd68354bfc',
        'matchesReservedPoints()':
          'cad8107346fcc33b42fdfaa301f65d220ab5304919b3f445514f468963750bcf',
      },
    ],
    [
      reward + 'purchase-reservation-evidence.ts',
      {
        retainedDetail: '63bfcd19a1d2e7fcd7e87efc724bb45860854a06306fc63d8807d9f3301e6be5',
        'inspectPurchaseReservationInTransaction()':
          'c729b867d86cb4a1af51d24f5ddc337fb7c168ab5047b1e5b69666fc0906ac84',
      },
    ],
    [
      reward + 'purchase-reservation.ts',
      {
        'lockedSnapshot()': 'd89e77ae1664e189f62b2f7c0777d4612784913947662da861a69d2bdc12b16d',
        'lockPurchaseSubject()': 'de418891ad1cff320b2792b0681c0d604dd036fc69a4bf2b06fdadd72abcaecb',
        'lockedPurchaseReader()':
          '71ba9bda20f0ded08ae42b62f30a8bd4539aefd6c649f08595d9ed1db29cee8e',
      },
    ],
    [
      reward + 'purchase-snapshot.ts',
      {
        'purchaseSnapshotReader()':
          'fc9b33dd0abaa63a599935171e20c2a04343eb6cd5ce5718ebe1d4f1ebd94df9',
      },
    ],
    [
      reward + 'purchase-settlement.ts',
      {
        'purchaseSettlementReader()':
          'b93cc7cecba59973f63605cc7634b700e272d57fa1d40d036b37d364530c8534',
      },
    ],
    // Candidate rows and cursors must stay inside the SYSTEM payer's applied cases.
    [
      'services/economic-service/src/settlement/purchase-reversal-catch-up.ts',
      {
        MAX_CASES: 'f086ae4c5d06c773d28c17756edb4ed3a5dad9d96f146db938c9a932448ddfef',
        suffix: 'cbde5291b413a07872e82da607028b06f3df3c1177a2ff662362c2d025e1444f',
        reversalPattern: 'ae6440a2207009e5b6274387be0e9397bca64961925c8b125f34ea570840f0ce',
        orderPattern: '05f25d965f68e2ee8839a1075507bd2f462591cfb88f57122ce78578745ccf36',
        checkpoint: '3cf0b07cfc0d5a58eefe5c1004416311889975f29bd09f92c5e101e8b1106571',
        requestSchema: '55a20b7caf8367bbc4265a0c1fedabf83986ed5eb7084b0804572b3bb69d4dbf',
        'runPage()': '66307b8946c1a75da2ea7dd4ec1201ad9be03b97d0c9b78e6d30bdb10f6b26b1',
        'candidates()': 'a6040e773ac885dd219e88faeeafb4abf2b5c188b4da240d7869c51e0def7fcf',
        'reconcile()': 'fba3dd5c4ebe42190598d92b850d1bf2e0bf5a51a39ad2e49e6128a82a65a7f7',
      },
    ],
    // The bound seek fragment and the buyer-scoped cursor constrain the ranking query.
    [
      'services/marketplace-service/src/offer/catalogue.service.ts',
      {
        'searchCursor()': '2f2d237a9078a82e816e4d5e243ffbc58517bbb4b8a7a0170e57fde8835dd328',
        'searchProducts()': '36bda0c2080cce5fbaa7fd596ace8ac209af15c40107e1fec107995ccc4be62c',
        'eligibleSuppliers()': '89d5d316fc83e746beae0298641e2dda552a114d29103c60fbb3e60c1c92fb7e',
      },
    ],
    [
      reward + 'purchase-compensation.ts',
      {
        compensationRequest: '362c4fe992b47244b128c10ad553e2a934b7bd38cb1aaab696e4a9af20d8f0c9',
        grantSchema: 'f33222e3b4be3e834323d89db41e8a99546beb23310f9c93f530edb8add351f1',
        'lockPurchaseCompensation()':
          'd5dae3c169add505927cd5a7d72ad03ea296e076bf2a706869b7be072a057e75',
      },
    ],
    [
      reward + 'purchase-reservation.repository.ts',
      {
        'canAccessPurchaseReservation()':
          '042b540f2a5bad4e3b62809923d57eae77fb3532b384d25bf58a523e177367bf',
      },
    ],
    [
      reward + 'purchase-reversal.ts',
      {
        'noOtherSettlement()': '844c975fd14e58cc7cadf5726957497e7077a36706ca94d7167c38f0fc9b71ee',
        'completeUnpostedReservation()':
          '5007250e3ce66e5000ee2e7f71374177476f2c08869dcb3272e554c63bcb1d9a',
        frozenRulePattern: 'f181d4b09a6d1af8b066aee76b1150c690e1b6fe08405207e2261f7503b8abca',
        grantPattern: 'a97617506f96eadb5476df8be0b2c9dbf0a5a7c9ab5f188eca6f343316f8915b',
        'postedPurchaseGrants()':
          '209303a4dbc38019a1a07cb313f6bd578d2da4bc150357d3a9f1606024e00c5b',
        'postedPurchaseEvidence()':
          '2fab0b8b34e2bd31995c27702598752e6ac6a69cce63a4ed6694db5b41b5ff0d',
        'ownedEvaluationReversals()':
          '76a9a853119d201a745ab8cc73b612ff6a68617422e94914c2347b5f069c033e',
        'readOwnedReversalRows()':
          '1f69d640adb66ae10f53bbf537356556ca913f010fc48efd1405eccd440d6a90',
        'readOwnedPurchaseByReversal()':
          'c582b8eebb03c505d01400d1f2d1e43dbb933361a7d0d96398f8e03aa4603cda',
        ownedAppliedReversal: 'db25f12e0d1054b28bd7238054b73687502fa5737593f2fb4e89615bff2198fe',
        ownedReversalCase: '54f6d810abc09fbe227e104c8c0e738f26b0c5dd5822c9d5eed4b23cadae8087',
        ownedReversalGrant: 'f64e4e9b4aaf6204a474ac74cc0021f0af9f831bab4585fdef366d57d1df7602',
        ownedReversalReservation:
          '9886282551709fd8dc4bfdbe325d3e1a262f60ea421058178d8214ceff2fe986',
        'pendingPurchase()': '8658873fb465b28002e9b0e9812cb8135982effc0647af9ab9049dae44f0a0ec',
        'appliedReversal()': '9bc1030a428e72e5619c013f5a686bfd84812e5193543f5dfd8e1dc87d3c501a',
        ownedReservationRow: '27b8e9e27987647f7febdb347eb374b4fbf597f25da445d96e2ebf9f29a8318a',
        ownedPendingRow: '63327a9db0cc1cacae11c181147c7c1a825493a78b81048daae23c332ff41b01',
        'readOwnedPendingReversals()':
          '48b72acfa0da9658051c3cd6f54aee0ecea853acdc37c3e86e52b32c4c3221ec',
        'readOwnedPostedReversals()':
          'd06cd67a075612d51fdf341d45aad39a0759d67848397abc2c97fa7485815c3d',
        'readOwnedReservationReversals()':
          '96b8376cd5188309c7b8fe27dc2d1d6b6dfb3e32ae04c41ea8d2028ba81de9b9',
        'canReviewPurchases()': 'e244f4f647bbe6c994d51964621aa8d2944fb10782d7410866bb83a0cc3c664f',
        appliedCoverage: '7095590270c6c4e80633f4b4e0e2493151279f70b9344662b309a83088c7dfcd',
        hasPendingSibling: '4ba16b8f55f938a7f4164904c1cf3e3107b918b2937ceb9c39169a0cf6fad6ea',
        settledWithoutApplication:
          '251b8f4d8fba13f4fbf66ae70945aac3f8c3dffc19ce9c9f1525c5d9455dd520',
        settledOrApplied: '56655a8cfd4538b4c81214623b8df8b263090c38cdd398d0d8c7d6654253779a',
        pendingOnly: '402f9067ebb7d2b5eea3b0d18f465e5fffb9136be8f32cda17078526092d4844',
        caseReference: '3aba41adcdec601d7af80da221af71273f201cb4bbbe578480f445d3277fdc95',
        validCaseAmounts: '2a081fc6cdffe35eeaee90cfd1100ffdf7524fb6815123482ae2b8b56c91fadc',
        coverage: 'dd2d82caea8261b2ac27314bdcf4af79b3c35941bb3bdcc0de9f032ae1eeca84',
        'purchaseEvaluation()': '2ab79b674c00d88dd398e941c63fc739dc1fcecc1b30630abf13ab30d097e76e',
        'frozenRule()': 'e3e962d93fd00fe3fcb3752a24a4f4982f38348fa56b9aff736391db6c0bf9ca',
        'purchaseGrant()': '1d29a40ea72d6c34e22ca6e78c9a829447ac0627f92fd94343dfc41e98a8ceae',
        'purchaseGrantRule()': '64b8332df95bcea4839e6b6d15333b5e29da21b27e5b81380bbbb508f4b0c8eb',
        'hasPostedPurchaseGrant()':
          'cced23ca962f80e56e5aa583d713cb942dea8550165829b2d0418b8105585922',
        'grantOutsideFrozenSet()':
          '5dc02797d09338519868ef9b675eb3843e0378f6b09ac046f6b9711f3e6eb092',
        reservationDetailKey: 'ae5bbfa34cb770ae9bb49325a7983bd695b8dca574508c39cad0be7b5115de00',
        'verifiedFrozenRulePurchases()':
          'a52849ad58af7bbb19b2f7c05d9398d5495d9bc548b6d13c7bda576940a66fb5',
        'frozenRuleIssue()': '6064464cd29272b3cd96e0d07958073148f1d0f0b852eda29158dc58c9757357',
        'originalPurchaseFunding()':
          'a55aca25a24ba2c910f0a3eff7660ccd4454de45beb323c8177b0fb1f291dd3a',
        // A compensation may only use the current tenant's locked purchase.
        // Resolve platform ownership from configuration and require all posted
        // legs of each refund in the same snapshot as the original awards.
        'readPurchaseCompensationGrants()':
          'ed3f37548b00c299d34fe03525275fc948b967ff0b9c124a57709d5c1c094e2a',
        'readPurchaseReversalSnapshot()':
          'bba164f443b000d031b66ba3a2793d28d1955404d251890b620a2f1ad74abd95',
        'postedRefund()': '04cd652c5cbe37f70c198a8cce53b5ad6201472fffba71eba964833a28e3718e',
        'verifiedPurchases()': 'd5b280adfdffe6c425dbd08016f5979df6c4dff5d801742b6a7eda0c83416d23',
      },
    ],
    [
      reversalFixture,
      {
        // check() runs seed() and the transition together. The fixture uses
        // transaction-local ON COMMIT DROP tables, even on a successful commit.
        'check()': '758f4353b288011bc23f7bceb9f1f95e56cc11589578d574c8ef5d1ff0e2d8c3',
        'seedEvidenceTables()': 'fd786d985cfaa8df368855e7fe48b364d99aff10c6dbac2c4de7a33f0e0c8d6c',
        'seed()': '86e7271f1cc19dc2d2d19dc4457a238be31266d11cb51fef2c10e98d89d5ae8a',
      },
    ],
    [
      reward + 'purchase-reversal-impact.ts',
      {
        purchases: 'c7d32bebdab3bd4e399a6eb861a66d1d6fd433a04dc4a672498d9834f33fde6b',
      },
    ],
    [
      reward + 'reward.service.ts',
      {
        'purchaseReversalClaim()':
          'f48f7bd9ec662b6f0e084e3609201e4c5f69091954f4b7ad5e0b654d539560a3',
        'reconcilePurchaseReversalInTransaction()':
          'fea8d44a2c1b80fd853f8f6f9f0f8859981735f53df22df9ae7b4a478593ddc6',
        'reconcilePurchaseReversal()':
          'f56883a7fbaece90cee819ffc8490aa6fbece59bc3a7d30dab9debcc634937f0',
        'offsetPurchaseGrants()':
          '503863c545933557c5a2b7035cda78d03a4cb7c933194745647b5f3e772bca5c',
        'auditPurchaseReversal()':
          '2caf1284a038a6ac4503ecb20e003b248aca7e27b454a0d8543de451467c2579',
        frozenDetails: '2e20068d1149fc3fa18846ee004b99b751901b004237066f746a8ddd3b12cea5',
        UNPOSTED_REVERSALS: '0affae247819de041f735c19a631f33449a21762286a10a27661a9f9c64ecaa2',
        PENDING_REVERSALS: '31a1d36ad026c2af366e45f4ff5c01efe18d853deac85581ea4a717f67e3444a',
        reversalViews: '87af7ef63acb69172a6e3b09c6c6b8be9af479cc1b6bf913d079408240928dd7',
        POSTED_REVERSALS: '5b575808bef20df5db58e87b1caf6d08570d75d7e19db4ebc7d894a2f69e070f',
        'evaluationReference()': '1a3f21100701fe4f3d87a8f3edf5abf03328f5e031308aa29ecbf7818a8f4ba7',
        'evaluationBoundary()': '2ddc7dca72e9d1ba991cad892b4e63da2928dd70395b10d692a0498b52874d93',
        'evaluationCursor()': 'ef11e0ead246fa91e3008eac41db0efef3be47bda2ea8c823f901a7162922fc8',
        'findOwnedEvaluation()': '937b7dd3be582eb37600924d1c967328adaf28c2243bb44ce7264d7469e88fad',
        'verifiedPurchaseReader()':
          '30048bdfbc771e4ada77ec3c5a5be410b011d33440b505c4f16a0b43fd530a20',
        'purchaseReversalPage()':
          'cdc6364c13362ef80ec77d66d7dd352ac24658e31e4e6971a9885619d22aa621',
        'listPendingPurchaseReversals()':
          'eb1d876a450e209c4c2590396ed1303e9ff43469ea7324610be63e4101bdab8b',
        'lookupPurchaseReversal()':
          'da6f83ec67fa219b9f6f11af53dbf294faaab90c9f9369a76425f43f457311dd',
        // Both lookup paths validate a bounded, distinct list before reading
        // the owner's grants and corresponding offsets on a single snapshot.
        reversalLookupIdsSchema: 'df2ac9bea78cf482335d15d2382348e0fea06efe405f908e337187bdb08c5e59',
        'checkedReversalIds()': '580adeaaba6e4e365f8345e133b0ac22539a765aaa92d8c6047d764334b88412',
        'lookupPurchaseReversals()':
          'e807f3decfb04ec61bdc02409fefbc383a769d8a9bb787941ce4932a47c9730d',
        'myPurchaseReversalDetails()':
          '1aad83a7d3d2015efed38f591e975734364d4456961129f5bfc8a496e7112723',
        'purchaseDetailsInSnapshot()':
          '4e35e99dbe0ceabe7274d4f5646c23a3239f337a4f4f9742adb201a0860a5fed',
        'reversedPurchaseDetail()':
          '4291c630835a93e3f565b83abf1cfd237f5134051591125647a0d7493023c431',
        'listUnpostedPurchaseReversals()':
          '53cb9fc8704a1d34e1b68840ffb11f1aa2ffc34b5f41b855ab1377e58b1ce847',
        'listPostedPurchaseReversals()':
          '883a858138ba99330e398f51b84b1aabcf8fb78fc0217274bb01e98661ef48cb',
        'outstandingEvaluations()':
          'ab7834f972d41b1ee01424f019fa6befc07dc619aad9d3fe330c8a333cdcd5ae',
        posted: '5d07cb104b32f2f5b9b45ecf8243a4763305d2b3e329a9d93aa86689602b9359',
        'purchaseDiscrepancy()': '1ceee4c52b8f33deeeeb5476f7e25414be65a42fa914595221482fc64d904511',
        'purchaseScope()': '1bef223237b5d1277c2b3a6ac0114cb8274194356486ae6076e3559470b8d0f8',
      },
    ],
    [
      'services/notification-service/src/notification/notification.repository.ts',
      { leases: '47a92ca532be8909e8580ad387070271444deab113e3819f990c34402f80c70c' },
    ],
    [
      'services/economic-service/src/shared/history.ts',
      {
        'transactionHistorySql()':
          '78f226c48a150369076f5836960ba82997dbe8dfbffe5b7a4260e2e2a4141a3c',
      },
    ],
    [
      'services/economic-service/src/ledger/ledger.repository.ts',
      { allowedReward: '16c367427c0d7099b5aa11b06c1b41b722472c58fd5e8f356f1020a604f383d2' },
    ],
    [
      'services/economic-service/src/wallet/wallet.repository.ts',
      {
        scope: '3c27404d949a5729d8f0690d903821ceb9152ff52cd1b2299b981ae9508e38f5',
        visibility: '83a6d995fc4c791458b1cc913217056586398dc31710b1a486c1310640da4290',
      },
    ],
  ];
  function digests(file: string, source: string, reviewed: Record<string, string>) {
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const actual: Record<string, string> = {};
    function visit(node: ts.Node): void {
      // Only the implementation of an overloaded reader contains executable guards.
      const callable =
        (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined;
      if ((callable || ts.isVariableDeclaration(node)) && node.name) {
        const label = node.name.getText(parsed) + (callable ? '()' : '');
        if (Object.hasOwn(reviewed, label)) {
          expect(actual).not.toHaveProperty(label);
          actual[label] = createHash('sha256').update(node.getText(parsed)).digest('hex');
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(parsed);
    return actual;
  }

  it.each(fragments)('keeps the reviewed SQL fragments and guards in %s', (file, reviewed) => {
    expect(digests(file, readFileSync(join(root, file), 'utf8'), reviewed)).toEqual(reviewed);
  });

  function expectGuardMutation(
    file: string,
    label: string,
    guard: string,
    replacement: string,
  ): void {
    const source = readFileSync(join(root, file), 'utf8');
    const reviewed = fragments.find(([path]) => path === file)![1];
    const changed = source.replaceAll(guard, replacement);
    expect(changed).not.toBe(source);
    expect(reviewed).toHaveProperty(label);
    expect(digests(file, changed, reviewed)[label]).not.toBe(reviewed[label]);
  }

  it.each([
    ['issuanceFixtureSchema()', 'z.uuidv4()', 'z.string()'],
    ['issuanceFixtureSchema()', "process.env.NODE_ENV !== 'test' || !id", '!id'],
    ['postgresStorage()', 'issuanceFixtureSchema(runId)', 'Prisma.raw(runId)'],
    ['postgresStorage()', 'if (!row) return null;', ''],
    ['postgresStorage()', 'rows.map(({ snapshot }) => snapshot)', '[]'],
    ['postgresStorage()', 'written !== 1', 'false'],
    [
      'issuanceFixtureReference',
      'grantId: issuanceReversalScope.shape.issuanceId',
      'grantId: z.string()',
    ],
    [
      'issuanceFixtureReference',
      'ruleId: frozenIssuanceGrantSchema.shape.ruleId',
      'ruleId: z.string()',
    ],
    ['storedGrant', 'issuanceFixtureReference.extend(', 'issuanceReversalScope.extend('],
    ['withGrant()', 'issuanceFixtureReference.safeParse(input).data', 'input'],
    ['withGrant()', 'issuanceDeliveryRefusal(key.organizationId)', 'false'],
    ['withGrant()', 'saved.organizationId !== scope.organizationId', 'false'],
    ['storedGrant', 'creditAmountMinor: z.literal(0n)', 'creditAmountMinor: z.bigint()'],
    ['reconcile()', 'await reversal.reconcile(scope, cutoff)', 'input'],
    ['reconcile()', "outcome.status === 'SIMULATED'", 'true'],
  ])('rejects issuance recovery changes to %s at %s', (label, guard, replacement) => {
    expectGuardMutation(issuanceFixture, label, guard, replacement);
  });

  // Verified partial refunds get a tenant-scoped receipt without offsetting points.
  it.each([
    ['purchase-compensation.ts', 'lockPurchaseCompensation()', 'snapshot.hasPendingCase', 'false'],
    [
      'purchase-compensation.ts',
      'lockPurchaseCompensation()',
      '!partial && link.compensationPoints',
      'link.compensationPoints',
    ],
    [
      'purchase-compensation.ts',
      'lockPurchaseCompensation()',
      "if (partial) return { organizationId, reversalId, status: 'PARTIALLY_APPLIED' };",
      '',
    ],
    [
      'reward.service.ts',
      'reconcilePurchaseReversalInTransaction()',
      'await this.auditPurchaseReversal(tx, effect);',
      '',
    ],
    [
      'reward.service.ts',
      'offsetPurchaseGrants()',
      'await this.auditPurchaseReversal(tx, plan);',
      '',
    ],
    ['reward.service.ts', 'offsetPurchaseGrants()', 'return plan.status;', ''],
    [
      'reward.service.ts',
      'auditPurchaseReversal()',
      '${organizationId}:${resourceType}:${reversalId}',
      '${reversalId}',
    ],
    [
      'reward.service.ts',
      'auditPurchaseReversal()',
      'stream?.nextSeq === BigInt(receiptSequence + 1)',
      'true',
    ],
    [
      'reward.service.ts',
      'auditPurchaseReversal()',
      'partial && streamSeq !== receiptSequence',
      'false',
    ],
  ])('detects a change in %s %s at %s', (name, label, guard, replacement) => {
    expectGuardMutation(reward + name, label, guard, replacement);
  });

  // These predicates now live in interpolated helpers, outside the direct call hash.
  it.each([
    ['postedPurchaseGrants()', 'g.user_id = e.subject_user_id AND g.rule_id', 'TRUE AND g.rule_id'],
    ['postedPurchaseGrants()', 'sibling.organization_id = e.organization_id', 'TRUE'],
    ['postedPurchaseGrants()', 'c.organization_id = d.organization_id', 'TRUE'],
    ['postedPurchaseEvidence()', 'count(*) = max(g.grant_count)', 'TRUE'],
    [
      'postedPurchaseEvidence()',
      'count(*) = 0 AND ${completeUnpostedReservation(organizationId)}',
      'count(*) = 0',
    ],
    ['purchaseEvaluation()', 'e.organization_id = ${organizationId}', 'TRUE'],
    ['purchaseEvaluation()', 'e.source_reference = t.source_reference', 'TRUE'],
    ['purchaseEvaluation()', "e.outcome = 'EVALUATED'", 'TRUE'],
    ['ownedEvaluationReversals()', 'e.subject_user_id = ${userId}', 'TRUE'],
    [
      'ownedEvaluationReversals()',
      "view === 'pending' ? pendingOnly : appliedCoverage",
      'appliedCoverage',
    ],
    [
      'verifiedPurchases()',
      'organization_id = ${organizationId} AND id = ${lookup.reversalId}',
      'id = ${lookup.reversalId}',
    ],
    [
      'verifiedPurchases()',
      'r.transaction_id = t.id AND r.settlement_id = s.id',
      'r.transaction_id = t.id',
    ],
    ['verifiedPurchases()', 's.payer_organization_id = ${organizationId}', 'TRUE'],
    ['verifiedPurchases()', 'original.organization_id = ${organizationId}', 'TRUE'],
    ['verifiedPurchases()', 'AND t.original_posted', ''],
    ['verifiedPurchases()', 'reversal.reverses_id = j.id', 'FALSE'],
    ['verifiedPurchases()', '${originalPurchaseFunding(organizationId)}', 'TRUE'],
    ['originalPurchaseFunding()', 'wallet_hold_funded(h.id)', 'TRUE'],
    ['originalPurchaseFunding()', 'e.organization_id = ${organizationId}', 'TRUE'],
    ['originalPurchaseFunding()', 'placement.transaction_id = t.id', 'TRUE'],
    ['noOtherSettlement()', 'other.organization_id = ${organizationId}', 'TRUE'],
    ['noOtherSettlement()', 'other.source_reference = t.source_reference', 'TRUE'],
    ['readPurchaseCompensationGrants()', '!canReviewPurchases(organizationId)', 'false'],
    [
      'readPurchaseCompensationGrants()',
      'platformOrganizationId?.trim() ? platformOrganizationId : null',
      'organizationId',
    ],
    ['readPurchaseReversalSnapshot()', 'getOrganizationId() !== organizationId', 'false'],
    ['readPurchaseReversalSnapshot()', 'rows.length !== 1', 'false'],
    [
      'verifiedPurchases()',
      '${postedRefund(organizationId, lookup.platformOrganizationId)}',
      'TRUE',
    ],
    ['postedRefund()', 'j.organization_id = ${organizationId}', 'TRUE'],
    ['postedRefund()', 'e.journal_id = j.id', 'TRUE'],
    ['postedRefund()', 'j.reverses_id IS NULL', 'TRUE'],
    ['postedRefund()', 'COUNT(*) = 1 + CASE', 'COUNT(*) >= 1 + CASE'],
    ['postedRefund()', 'e.amount_minor = r.gross_minor', 'TRUE'],
    ['postedRefund()', 'e.amount_minor = r.net_minor', 'TRUE'],
    ['postedRefund()', 'e.amount_minor = r.commission_minor', 'TRUE'],
    ['postedRefund()', 'a.organization_id = ${platform}', 'TRUE'],
    ['postedRefund()', 'a.organization_id = t.payee_organization_id', 'TRUE'],
    ['postedRefund()', 'a.organization_id = ${organizationId}', 'TRUE'],
    ['postedRefund()', 'a.organization_id = e.organization_id', 'TRUE'],
    ['postedRefund()', 'e.currency = t.currency', 'TRUE'],
    ['postedRefund()', 'e.posted_at = j.posted_at', 'TRUE'],
    ['verifiedPurchases()', 't.organization_id = ${organizationId}', 'TRUE'],
    ['verifiedPurchases()', 'r.organization_id = ${organizationId}', 'TRUE'],
    ['verifiedPurchases()', 'r.matches = 1 AND ${validCaseAmounts}', '${validCaseAmounts}'],
    ['verifiedPurchases()', 'r.matches = 1 AND ${validCaseAmounts}', 'r.matches = 1'],
    ['verifiedPurchases()', "r.status = 'REJECTED' OR ${validCaseAmounts}", 'TRUE'],
    ['verifiedPurchases()', 'OR ${validCaseAmounts}) IS TRUE', 'OR ${validCaseAmounts})'],
    ['verifiedPurchases()', 'j.organization_id = ${organizationId}', 'TRUE'],
    ['verifiedPurchases()', 'j.id IS NOT NULL AND r.gross_minor > 0', 'r.gross_minor > 0'],
    ['verifiedPurchases()', 'evidence.gross <= t.gross_amount_minor', 'TRUE'],
    ['verifiedPurchases()', 'evidence.net <= t.net_amount_minor', 'TRUE'],
    ['verifiedPurchases()', 'evidence.commission <= t.commission_amount_minor', 'TRUE'],
    ['validCaseAmounts', 'r.gross_minor IS NULL', 'TRUE'],
    ['validCaseAmounts', 'r.commission_minor IS NULL AND r.net_minor IS NULL', 'TRUE'],
    ['validCaseAmounts', 'r.gross_minor > 0', 'r.gross_minor >= 0'],
    ['validCaseAmounts', 'r.commission_minor >= 0 AND r.net_minor >= 0', 'TRUE'],
    ['validCaseAmounts', 'r.gross_minor = r.commission_minor::numeric + r.net_minor', 'TRUE'],
    ['validCaseAmounts', 'r.commission_minor <= t.commission_amount_minor', 'TRUE'],
    ['validCaseAmounts', 'r.net_minor <= t.net_amount_minor', 'TRUE'],
    ['settledWithoutApplication', "status = 'SETTLED'", 'TRUE'],
    ['settledWithoutApplication', "NOT ('APPLIED' = ANY(cases))", 'TRUE'],
    ['hasPendingSibling', "'OPEN' = ANY(cases)", "'REJECTED' = ANY(cases)"],
    ['hasPendingSibling', "'PROPOSED' = ANY(cases)", "'REJECTED' = ANY(cases)"],
    [
      'pendingOnly',
      '${settledWithoutApplication} AND ${hasPendingSibling}',
      '${hasPendingSibling}',
    ],
    ['appliedCoverage', "'APPLIED' = ANY(cases)", 'TRUE'],
    ['appliedCoverage', 'status = \'REVERSED\' AND "fullyReversed"', "status = 'REVERSED'"],
    ['appliedCoverage', 'NOT "fullyReversed"', 'TRUE'],
    ['coverage', "case_status = 'APPLIED' AND ${appliedCoverage}", '${appliedCoverage}'],
    ['readOwnedPurchaseByReversal()', 'row.userId !== userId', 'false'],
    ['readOwnedPurchaseByReversal()', 'g.organizationId !== organizationId', 'false'],
    ['readOwnedPurchaseByReversal()', 'g.userId !== userId', 'false'],
    ['readOwnedPurchaseByReversal()', 'g.reversalId !== reversalId', 'false'],
    ['readOwnedPurchaseByReversal()', "first.caseStatus !== 'APPLIED'", 'false'],
    ['pendingPurchase()', '!includePending || !row.hasPendingCase', 'false'],
    [
      'readOwnedReversalRows()',
      'row.organizationId !== organizationId || row.userId !== userId',
      'false',
    ],
  ])('detects a change in %s from %s to %s', (label, guard, replacement) => {
    expectGuardMutation(reward + 'purchase-reversal.ts', label, guard, replacement);
  });
});
describe('audit, notification and economic SQL boundaries', () => {
  const audit = 'services/audit-service/src/audit/audit.repository.ts';
  const notification = 'services/notification-service/src/notification/notification.repository.ts';
  const shipmentCursor = 'services/notification-service/src/notification/shipment-cursor.ts';
  const economic = 'services/economic-service/src/';
  const ledger = economic + 'ledger/ledger.repository.ts';
  const wallet = economic + 'wallet/wallet.repository.ts';
  const payment = economic + 'payment/payment.service.ts';
  const reconciliation = economic + 'payment/payment-reconciliation.repository.ts';

  it.each([ledger, wallet])('rejects a new unreviewed read in %s', (file) => {
    const source = readFileSync(join(root, file), 'utf8');
    const probe = 'client.$queryRaw`SELECT id FROM wallet`;';
    const added = sites(probe, file);
    expect(added).toHaveLength(1);
    expect(unclassified(sites(`${source}\n${probe}`, file), inventory)).toEqual(added);
  });

  it.each<[string, number[]]>([
    [audit, [1, 2, 5]],
    [notification, [1, 2, 5, 6]],
    [shipmentCursor, []],
    [ledger, [0]],
    [wallet, [1, 3, 4]],
    [payment, [0]],
    [reconciliation, [1, 4, 5, 6, 7, 8, 9, 10, 11]],
  ])('keeps tenant-bound calls distinct from platform operations in %s', (file, boundIndices) => {
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed.map(key)).toEqual(sites(readFileSync(join(root, file), 'utf8'), file).map(key));
    expect(
      reviewed.flatMap((row, index) =>
        row.decision === 'has bound organization predicate' ? [index] : [],
      ),
    ).toEqual(boundIndices);
  });

  it('binds reconciliation predicates to the matching tenant and resource arguments', () => {
    const source = readFileSync(join(root, reconciliation), 'utf8');
    const parsed = ts.createSourceFile(reconciliation, source, ts.ScriptTarget.Latest, true);
    const calls: ts.CallExpression[] = [];
    function visit(node: ts.Node): void {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        /^\$(query|execute)RawUnsafe$/.test(node.expression.name.text)
      ) {
        calls.push(node);
      }
      ts.forEachChild(node, visit);
    }
    visit(parsed);
    expect(calls).toHaveLength(16);
    const bindings = calls.flatMap((call) => {
      const [sql, ...args] = call.arguments;
      if (!sql || !ts.isStringLiteralLike(sql)) {
        throw new Error('Reconciliation SQL must be static with positional parameters');
      }
      const positions = new Set(
        Array.from(sql.text.matchAll(/\$(\d+)/g), (match) => Number(match[1])),
      );
      expect(positions).toEqual(new Set(args.map((_, index) => index + 1)));
      const predicate = sql.text.match(/WHERE organization_id = \$1 AND (\w+) = \$2/);
      return predicate
        ? [[predicate[1], ...args.slice(0, 2).map((arg) => arg.getText(parsed))]]
        : [];
    });
    expect(bindings).toHaveLength(9);
    expect(bindings.filter(([key]) => key === 'payment_intent_id')).toEqual([
      ['payment_intent_id', 'done.organizationId', 'done.paymentIntentId'],
      ['payment_intent_id', 'organizationId', 'paymentIntentId'],
    ]);
    expect(bindings.filter(([key]) => key === 'id')).toEqual(
      Array(7).fill(['id', 'task.organizationId', 'task.id']),
    );
  });

  it.each<[string, string, number]>([
    [audit, 'organization_id = ${key.organizationKey}', 2],
    [audit, 'organization_id = ${targetOrganizationId}', 1],
    [audit, 'organization_id = ${rootOrganizationId}', 1],
    [audit, 'organization_ref.relation_observed_at <= EXCLUDED.relation_observed_at', 3],
    [notification, 'VALUES (${eventId}, ${DISPATCHER_CONSUMER})', 1],
    [shipmentCursor, 'hashtextextended(${key}, 0)', 1],
    [notification, '${intent.dedupeKey}, ${intent.organizationId}, ${intent.id}', 1],
    [notification, '"notification_dedupe"."organization_id" = EXCLUDED."organization_id"', 1],
    [notification, '"i"."organization_id" = "candidates"."organization_id"', 1],
    [notification, '"i"."organization_id" = "notification_delivery"."organization_id"', 1],
    [notification, '"d"."organization_id" = "candidates"."organization_id"', 1],
    [notification, '"i"."organization_id" = "d"."organization_id"', 1],
    [notification, '"r"."organization_id" = "d"."organization_id"', 1],
    [notification, '"r"."user_id" = "d"."user_id"', 1],
    [
      notification,
      '("d"."id", "d"."organization_id", "d"."claim_token") IN (${Prisma.join(leases)})',
      1,
    ],
    [notification, '"organization_id" = ${delivery.organizationId}', 1],
    [notification, '"claim_token" = ${delivery.claimToken}', 1],
    [notification, '"d"."organization_id" = "candidate"."tenant_id"', 1],
    [notification, '"candidate"."expires_at" > clock_timestamp()', 1],
    [ledger, 'j.organization_id = ${organizationId}', 1],
    [ledger, 'e.organization_id = ${organizationId}', 1],
    [ledger, 't.organization_id = j.organization_id', 1],
    [ledger, 'original.organization_id = j.organization_id', 1],
    [ledger, '${transactionHistorySql(selection.dimensions)}', 1],
    [ledger, 'original.transaction_id = t.id', 1],
    [ledger, 'e.journal_id = j.id', 1],
    [wallet, 'id = ANY(${ordered}) ${scope}', 1],
    [wallet, 'a.organization_id = ${wallet.organizationId}', 1],
    [wallet, 'w.id = ${wallet.id}', 2],
    [wallet, 'w.id = ${wallet.id} AND w.organization_id = ${wallet.organizationId}', 1],
    [wallet, 't.organization_id = w.organization_id', 1],
    [wallet, 'h.organization_id = w.organization_id', 1],
    [wallet, 'wallet_hold_funded(h.id)', 1],
    [economic + 'transaction/transaction.service.ts', 'organization_id = ${organizationId}', 1],
    [economic + 'transaction/transaction.service.ts', 'NOT transaction_settlement_barred(id)', 1],
    [economic + 'transaction/transaction.service.ts', 'FOR SHARE', 1],
    [economic + 'settlement/return-reversal.ts', 'j.organization_id = ${organizationId}', 1],
    [economic + 'settlement/return-reversal.ts', 'j.transaction_id = ${transactionId}', 1],
    [economic + 'settlement/return-reversal.ts', 'undo.organization_id = j.organization_id', 1],
    [economic + 'settlement/return-reversal.ts', 'q.transaction_id = j.transaction_id', 1],
    [wallet, 'wallet_hold_funded(${holdId})', 1],
    [wallet, 'h.organization_id = ${organizationId}', 1],
    [wallet, 'h.wallet_id = ${walletId}', 1],
    [wallet, '${visibility}', 1],
    [payment, 'id = ${intentId} AND organization_id = ${organizationId}', 1],
    [reconciliation, 'payment_reconciliation_task.organization_id = EXCLUDED.organization_id', 1],
    [reconciliation, 'organization_id = $1 AND payment_intent_id = $2', 2],
    [reconciliation, 'organization_id = $1 AND id = $2', 7],
    [reconciliation, 'lease_token = $3 AND status', 4],
    [reconciliation, 'missing.map((row) => row.organizationId)', 1],
    [reconciliation, 'pi.organization_id = t.organization_id', 1],
    [reconciliation, 'h.organization_id = pi.organization_id', 1],
  ])('rejects %s without %s', (file, binding, count) => {
    const source = readFileSync(join(root, file), 'utf8');
    const changed = sites(source.replaceAll(binding, 'TRUE'), file);
    expect(unclassified(changed, inventory)).toHaveLength(count);
  });

  it.each<[string, string, number]>([
    ['services/asset-service/src/insurance/claim.service.spec.ts', 'client.$queryRaw', 1],
    [economic + 'settlement/return-reversal.spec.ts', 'tx.$queryRaw', 7],
    [economic + 'wallet/balance-audit.spec.ts', 'snapshot.$executeRawUnsafe', 1],
  ])('confines %s to the reviewed mock references', (file, ref, count) => {
    const source = readFileSync(join(root, file), 'utf8');
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed).toHaveLength(count);
    expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
    for (const row of reviewed)
      expect(row.decision).toMatch(/^platform-wide: Jest mock .+\. No database access\.$/);
    const uses = source.split('\n').filter((line) => line.includes(ref));
    expect(uses).toHaveLength(count);
    for (const line of uses) {
      expect(line.trim().replace(ref, 'method')).toMatch(
        /^(?:queryRaw: method,$|expect\(method(?:\.mock\.calls)?\)\.(?:not\.)?to(?:HaveBeenCalled(?:Times)?|Equal)\(|method\.mockResolvedValue\(|for \(const \[sql, \.\.\.parameters\] of method\.mock\.calls\) \{$)/,
      );
    }
    expect(unclassified(sites(source.replaceAll(ref, ref + '(sql)'), file), reviewed)).toHaveLength(
      count,
    );
  });

  it('marks the original dispatcher event even when a shipment has two receipts', () => {
    const source = readFileSync(join(root, notification), 'utf8');
    expect(source.match(/this\.markProcessed\([^)]*\)/g)).toEqual([
      'this.markProcessed(tx, dispatch?.sourceEventId ?? audit.sourceEventId)',
      'this.markProcessed(tx, intent.sourceEventId)',
    ]);
  });

  it('locks the checked organization and shipment before reading the ordered cursor', () => {
    const source = readFileSync(join(root, shipmentCursor), 'utf8');
    const parsed = ts.createSourceFile(shipmentCursor, source, ts.ScriptTarget.Latest, true);
    const lock = parsed.statements.find(
      (node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) && node.name?.text === 'lockCursor',
    );
    // The advisory statement itself only sees the key. Check how it is built too.
    const statements = lock?.body?.statements.map((node) => node.getText(parsed));
    expect(statements?.slice(0, 5)).toEqual([
      'const { organizationId, shipmentId } = scope;',
      expect.stringMatching(
        /^if \(getOrganizationId\(\) !== organizationId\) \{\s*throw RastaError\.internal\('[^']+'\);\s*\}$/,
      ),
      'const key = JSON.stringify([CURSOR_RULE, organizationId, shipmentId]);',
      'await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;',
      expect.stringMatching(
        /^const rows = await tx\.notificationIntent\.findMany\(\{\s*where: \{\s*organizationId,\s*ruleKey: CURSOR_RULE,\s*sourceTopic: SOURCE_TOPICS\.inventory,\s*sourcePartitionKey: shipmentId,\s*subjectType: SHIPMENT_AGGREGATE,\s*subjectId: shipmentId,\s*\},/,
      ),
    ]);
  });

  it('requires the current tenant guard before renewing a mail lease', () => {
    const source = readFileSync(join(root, notification), 'utf8');
    expect(source).toContain(
      'if (getOrganizationId() !== delivery.organizationId) return false;\n    const rows = await this.prisma.client.$queryRaw',
    );
  });

  it.each<[string, number]>([
    ['services/audit-service/src/audit/audit.repository.spec.ts', 6],
    [economic + 'commission/visibility.api.spec.ts', 5],
    [economic + 'shared/idempotent-routes.spec.ts', 1],
    [economic + 'transaction/order-provider.spec.ts', 17],
  ])('limits %s reviews to Jest setup and assertions', (file, count) => {
    const source = readFileSync(join(root, file), 'utf8');
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed).toHaveLength(count);
    expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
    for (const row of reviewed) {
      expect(row.decision).toMatch(/^platform-wide: Jest mock .+\. No database access\.$/);
    }
    // A bare alias would hash exactly like the property in a mock assertion.
    const provider = file === economic + 'transaction/order-provider.spec.ts';
    const reference = provider
      ? /(?:setup\.)?(?:tx|client)\.\$(?:execute|query)Raw\b/g
      : /tx\.\$(?:execute|query)Raw\b/g;
    const uses = source.split('\n').filter((line) => line.search(reference) !== -1);
    expect(uses).toHaveLength(count);
    for (const use of uses) {
      const statement = use.trim().replace(reference, 'method');
      if (provider) {
        expect(statement).toMatch(
          /^(?:(?:if \(!refund\) )?method\.mock(?:ResolvedValue(?:Once)?|RejectedValueOnce|Implementation)\(|expect\(method\)\.toHaveBeenCalled(?:With|Times)\(|method\.mock\.invocationCallOrder\[0\]!,?$)/,
        );
        continue;
      }
      expect(statement).toMatch(
        /^(?:method\.mock(?:Reset|ResolvedValue(?:Once)?)\(|expect\(method(?:\.mock\.calls\[\d+\]\[0\]\[0\])?\)\.(?:not\.)?to(?:HaveBeenCalled(?:Times)?|Contain)\()/,
      );
    }
    const executed = sites(source.replace(reference, '$&(sql)'), file);
    expect(unclassified(executed, reviewed)).toHaveLength(count);
  });
});

describe('ADR-070 demand, RFQ and sealed quotation SQL', () => {
  const procurement = 'services/procurement-service/src/';
  const demand = 'demand/demand.repository.ts';
  const sweep = 'demand/window-sweep.repository.ts';
  const rfq = 'rfq/rfq.repository.ts';
  const quote = 'quotation/quotation.repository.ts';
  const opening = 'quotation/opening.ts';

  it.each<[string, number]>([
    ['demand/aggregation-read.spec.ts', 10],
    ['quotation/quotation-window.spec.ts', 11],
    ['rfq/opening.service.spec.ts', 2],
    ['rfq/rfq-enabled.guard.spec.ts', 2],
  ])('does not authorize executing mock references in %s', (name, count) => {
    const file = procurement + name;
    const source = readFileSync(join(root, file), 'utf8');
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed).toHaveLength(count);
    expect(reviewed.map(key)).toEqual(sites(source, file).map(key));
    for (const row of reviewed) {
      expect(row.decision).toMatch(/^platform-wide: Jest mock .+\. No database access\.$/);
    }
    const calls = sites(source.replace(/\.\$(?:queryRaw|executeRaw)\b/g, '$&(sql)'), file);
    expect(calls).toHaveLength(count);
    expect(unclassified(calls, inventory)).toEqual(calls);
  });

  it.each([demand, sweep, rfq, quote, opening])('reviews only live calls in %s', (name) => {
    const file = procurement + name;
    const actual = sites(readFileSync(join(root, file), 'utf8'), file);
    const reviewed = inventory.filter((row) => row.file === file);
    expect(reviewed.map(key)).toEqual(actual.map(key));
    expect(unclassified(actual, reviewed)).toEqual([]);
  });

  // Change every matching occurrence, including identical guards on different tables.
  it.each<[string, string, number, string?]>([
    [demand, 'organization_id = ${organizationId}', 3],
    [demand, 'product_id = ${productId}', 1],
    [demand, 'WHERE organization_id = ${window.organizationId}', 7, 'WHERE TRUE'],
    [demand, "aggregation_id = ${window.id} AND status = 'SUBMITTED'", 2],
    [demand, 'FOR UPDATE', 3, 'FOR SHARE'],
    [sweep, 'organization_id = ${organizationId} AND id = ${id}', 1],
    [sweep, 'FOR UPDATE`', 1, 'FOR SHARE`'],
    [rfq, 'organization_id = ${organizationId} AND id = ${id}', 1],
    [rfq, 'FOR UPDATE`', 1, 'FOR SHARE`'],
    [rfq, 'i.supplier_organization_id = ${supplierOrganizationId}', 1],
    [rfq, 'r.organization_id = i.organization_id AND r.id = i.rfq_id', 1],
    [quote, 'i.organization_id = r.organization_id AND i.rfq_id = r.id', 3],
    [quote, 'i.supplier_organization_id = ${organizationId}', 1],
    [quote, 'i.supplier_organization_id <> r.organization_id', 1],
    [quote, 'r.organization_id = ${organizationId} OR i.rfq_id IS NOT NULL', 1],
    [quote, '${allowed}', 1],
    [quote, 'q.organization_id = r.organization_id', 2],
    [quote, 'q.rfq_id = r.id', 2],
    [quote, 'q.supplier_organization_id = i.supplier_organization_id', 2],
    [quote, 'link.organization_id = q.organization_id', 1],
    [quote, 'link.quotation_id = q.id AND link.revision = q.revision', 1],
    [quote, 'predecessor.organization_id = link.organization_id', 1],
    [quote, 'proof.organization_id = q.organization_id', 1],
    [quote, 'proof.endpoint = ${withdrawalEndpoint(rfqId)} AND proof.key = q.id', 1],
    [quote, 'i.supplier_organization_id = ${supplierOrganizationId}', 2],
    [quote, 'AND supplier_organization_id = ${supplierOrganizationId}', 1, 'AND TRUE'],
    [quote, 'organization_id = ${rfq.organizationId} AND rfq_id = ${rfq.id}', 2],
    [quote, 'r.organization_id = ${organizationId} AND r.id = ${rfqId}', 1],
    [quote, 'q.id = ${quotationId}', 1],
    [quote, '${at} < r.quotation_closing_at', 1],
    [quote, 'FOR SHARE', 3, 'FOR KEY SHARE'],
    [quote, 'FOR UPDATE', 1, 'FOR SHARE'],
    [opening, 'organization_id=${rfq.organizationId}', 4],
    [opening, 'rfq_id=${rfq.id}', 3],
    [opening, 'endpoint=${endpoint}', 1],
    [opening, 'FOR UPDATE', 1, 'FOR SHARE'],
    [opening, 'FOR SHARE', 3, 'FOR KEY SHARE'],
  ])('rejects changes in %s to %s', (name, guard, count, replacement = 'TRUE') => {
    const file = procurement + name;
    const source = readFileSync(join(root, file), 'utf8');
    const original = sites(source, file);
    const mutated = sites(source.replaceAll(guard, replacement), file);
    expect(mutated).toHaveLength(original.length);
    const changed = mutated.filter((site, index) => site.hash !== original[index]!.hash);
    expect(changed).toHaveLength(count);
    expect(unclassified(mutated, inventory)).toEqual(changed);
  });
});
describe('ADR-070 approval and policy SQL', () => {
  const procurement = 'services/procurement-service/src/';
  const policy = 'policy/policy.repository.ts';
  const prepare = 'purchase-order/approval-decision-prepare.ts';
  const store = 'purchase-order/approval-decision-store.ts';
  const observation = 'purchase-order/approval-observation.repository.ts';
  const request = 'purchase-order/approval-request.ts';
  const status = 'purchase-order/approval-status.ts';
  const issue = 'purchase-order/issue-purchase-order.ts';
  const buyer = /^has bound organization predicate$/;
  const insert = /^platform-wide: INSERT binds /;

  it.each<[string, RegExp[]]>([
    [policy, [/^platform-wide: ADR-070 transaction advisory lock /]],
    [prepare, [buyer, buyer, buyer]],
    [store, [insert, buyer, buyer]],
    [
      observation,
      [/^platform-wide: ADR-070 cross-buyer observation recovery /, buyer, buyer, insert],
    ],
    [request, [buyer, buyer, insert]],
    [status, [buyer, buyer]],
    [issue, [buyer]],
  ])('matches reviewed decisions to live calls in %s', (name, decisions) => {
    const file = procurement + name;
    const actual = sites(readFileSync(join(root, file), 'utf8'), file);
    const reviewed = inventory.filter((row) => row.file === file);
    expect(actual).toHaveLength(decisions.length);
    expect(reviewed.map(key)).toEqual(actual.map(key));
    decisions.forEach((decision, index) => expect(reviewed[index]!.decision).toMatch(decision));
  });

  it.each<[string, string, string?, number?]>([
    [policy, 'pg_advisory_xact_lock', 'pg_advisory_lock'],
    [policy, '${slot}', '${WORKFLOW}'],
    [prepare, 'po.organization_id = ${scope.organizationId}'],
    [prepare, '${scope.organizationId}', '${scope.authorityOrganizationId}'],
    [prepare, 'po.rfq_id = ${scope.rfqId}'],
    [prepare, 'po.approval_request_id = ${scope.id}'],
    [prepare, 'po.quotation_id = ${terms.quotationId}'],
    [prepare, 'po.supplier_organization_id = ${terms.supplierOrganizationId}'],
    [prepare, 'po.amount_minor::text = ${terms.amountMinor}'],
    [prepare, 'r.organization_id = ${organizationId} AND r.rfq_id = ${rfqId} AND r.id = ${id}'],
    [prepare, 'f.organization_id = r.organization_id AND f.id = r.rfq_id'],
    [prepare, "r.status <> 'CONSUMED' AND f.status = 'EVALUATED'"],
    [prepare, "to_jsonb(f.version) = r.terms->'rfqVersion'"],
    [prepare, "r.status = 'CONSUMED' AND f.status = 'AWARDED'"],
    [prepare, "to_jsonb(f.version - 1) = r.terms->'rfqVersion'"],
    [prepare, 'approval_id = ${id} AND step_order < ${currentStepOrder}'],
    [prepare, 'q.organization_id = r.organization_id AND q.rfq_id = r.rfq_id'],
    [prepare, "q.id = r.quotation_id AND q.status = 'SUBMITTED' AND q.withdrawn_at IS NULL"],
    [prepare, "q.supplier_organization_id = r.terms->>'supplierOrganizationId'"],
    [prepare, "to_jsonb(q.revision) = r.terms->'revision'"],
    [prepare, 'c.organization_id = q.organization_id AND c.rfq_id = q.rfq_id'],
    [prepare, 'c.quotation_id = q.id'],
    [prepare, 'c.revision = q.revision AND c.content_commitment = q.content_commitment'],
    [prepare, "s.item->'stepOrder' = to_jsonb(${currentStepOrder}::int)"],
    [prepare, "s.item->>'authorityOrganizationId' = ${authorityOrganizationId}"],
    [prepare, "s.item->>'role' = ANY(${roles}::text[])"],
    [prepare, 'FOR UPDATE OF r', 'FOR SHARE OF r'],
    [store, '${evidence.organizationId}', '${evidence.authorityOrganizationId}'],
    [store, '${evidence.rfqId}', '${evidence.approvalId}'],
    [store, '${evidence.role}', 'NULL'],
    [store, '${JSON.stringify(evidence.actor)}', 'NULL'],
    [store, 'r.organization_id = ${organizationId} AND r.rfq_id = ${rfqId} AND r.id = ${id}'],
    [store, "r.status = 'PENDING' AND r.current_step_order = ${currentStepOrder}"],
    [store, "candidate.item -> 'stepOrder' = s.item -> 'stepOrder'"],
    [store, "s.item ->> 'authorityOrganizationId' = ${authorityOrganizationId}"],
    [store, "s.item ->> 'role' = ANY(${allowed}::text[])"],
    [store, 'FOR UPDATE OF r', 'FOR SHARE OF r'],
    [store, 'organization_id = ${organizationId} AND rfq_id = ${rfqId} AND id = ${id}'],
    [store, "status = 'PENDING' AND current_step_order = ${currentStepOrder}"],
    [
      store,
      'steps @> ${JSON.stringify([{ stepOrder, authorityOrganizationId, role: locked.role }])}::jsonb',
    ],
    [store, 'd.organization_id = r.organization_id AND d.rfq_id = r.rfq_id'],
    [store, 'd.approval_id = r.id AND d.step_order = r.current_step_order'],
    [
      store,
      'd.authority_organization_id = ${authorityOrganizationId} AND d.step_role = ${locked.role}',
    ],
    [store, 'd.actor = ${JSON.stringify(actor)}::jsonb AND d.decision = ${decision}'],
    [store, 'd.request_id = ${requestId} AND d.correlation_id = ${correlationId}'],
    [observation, 'f.organization_id = o.organization_id AND f.id = o.rfq_id'],
    [observation, 'r.organization_id = o.organization_id'],
    [observation, 'r.id = o.approval_id AND r.rfq_id = o.rfq_id'],
    [observation, '${termsHash} = o.terms_hash'],
    [observation, 'o.authority_organization_id = ${scope.authorityOrganizationId}'],
    [observation, 'o.approval_id = ${scope.id} AND o.key_hash = ${keyHash(scope)}'],
    [observation, 'o.actor = ${JSON.stringify(scope.actor)}::jsonb'],
    [observation, 'o.roles = ${JSON.stringify(scope.roles)}::jsonb'],
    [observation, "s.item->'stepOrder' = to_jsonb(o.step_order)"],
    [observation, "s.item->>'authorityOrganizationId' = o.authority_organization_id"],
    [observation, "s.item->>'role' = o.step_role"],
    [observation, 'FOR SHARE OF f, r', 'FOR KEY SHARE OF f, r'],
    [observation, 'LIMIT 2', 'LIMIT 1'],
    [observation, '${uniqueOrdinal}', 'TRUE', 2],
    [observation, 'organization_id = ${organizationId} AND id = ${rfqId}'],
    [
      observation,
      "status = 'EVALUATED' AND version = ${rfqVersion} AND total_quantity = ${quantity}",
    ],
    [observation, 'cancelled_at IS NULL FOR UPDATE', 'cancelled_at IS NULL'],
    [
      observation,
      'r.organization_id = ${organizationId} AND r.rfq_id = ${rfqId} AND r.id = ${scope.id}',
    ],
    [observation, "r.status = 'PENDING' AND r.current_step_order = ${currentStepOrder}"],
    [observation, 'r.quotation_id = ${quotationId} AND r.terms = ${JSON.stringify(terms)}::jsonb'],
    [observation, "s.item->>'authorityOrganizationId' = ${scope.authorityOrganizationId}"],
    [observation, "s.item->>'role' = ANY(${scope.roles}::text[])"],
    [observation, 'FOR UPDATE OF r', 'FOR SHARE OF r'],
    [
      observation,
      'VALUES (${organizationId}, ${rfqId}',
      'VALUES (${scope.authorityOrganizationId}, ${rfqId}',
    ],
    [observation, '${scope.id}, ${keyHash(scope)}', '${scope.id}, NULL'],
    [observation, '${actor}::jsonb, ${roles}::jsonb', 'NULL, NULL'],
    [observation, '${lockedRow.termsHash}', 'NULL'],
    [observation, 'ON CONFLICT (approval_id, key_hash) DO NOTHING', ''],
    [request, 'a.organization_id = k.organization_id'],
    [request, 'k.organization_id = ${organizationId} AND k.endpoint = ${APPROVAL_ENDPOINT}'],
    [request, 'k.key = ${key} AND k.request_hash = ${hash}'],
    [request, "k.state = 'COMPLETED' AND k.response_status = ${HttpStatus.ACCEPTED}"],
    [request, 'a.organization_id = ${organizationId} AND a.rfq_id = ${rfqId}'],
    [
      request,
      'a.quotation_id = ${parsed.data.quotationId} AND a.requester = ${JSON.stringify(actor)}::jsonb',
    ],
    [request, 'q.organization_id = a.organization_id AND q.rfq_id = a.rfq_id'],
    [request, 'q.supplier_organization_id = ANY(${organizations}::text[])'],
    [request, 'organization_id = ${organizationId} AND rfq_id = ${rfqId}'],
    [request, 'requester = ${requester}::jsonb AND terms = ${frozen}::jsonb'],
    [request, 'policy_snapshot = ${snapshot}::jsonb AND steps = ${ordered}::jsonb'],
    [request, 'FOR UPDATE', 'FOR SHARE'],
    [request, 'VALUES (${organizationId}, ${approvalId}', 'VALUES (${rfqId}, ${approvalId}'],
    [request, '${first.stepOrder}', 'NULL'],
    [request, '${frozen}::jsonb, ${snapshot}::jsonb', 'NULL, NULL'],
    [status, 'a.organization_id = r.organization_id AND a.rfq_id = r.id'],
    [status, 'r.organization_id = ${organizationId} AND r.id = ${rfqId}'],
    [status, 'q.organization_id = r.organization_id AND q.rfq_id = r.id', 'TRUE', 2],
    [status, 'q.supplier_organization_id = ANY(${organizations}::text[])', 'TRUE', 2],
    [status, 'CASE WHEN ${canReadTerms}::boolean', 'CASE WHEN TRUE'],
    [status, 'a.id IS NOT NULL AND'],
    [status, "r.status = 'EVALUATED' AND a.status <> 'CONSUMED'"],
    [status, "r.status = 'AWARDED' AND a.status = 'CONSUMED'"],
    [status, "a.terms->'rfqVersion' = to_jsonb(r.version - 1)"],
    [status, "a.terms->'organizationId' = to_jsonb(r.organization_id)"],
    [status, 'p.organization_id = ${organizationId} AND p.rfq_id = ${rfqId}'],
    [status, 'l.organization_id = p.organization_id AND l.purchase_order_id = p.id'],
    [status, 'outcome.organization_id = p.organization_id'],
    [status, "outcome.quotation_id = p.quotation_id AND outcome.status = 'SELECTED'"],
    [status, 'r.organization_id = p.organization_id AND r.id = p.rfq_id'],
    [status, 'a.organization_id = p.organization_id'],
    [
      status,
      'a.rfq_id = p.rfq_id AND a.id = p.approval_request_id AND a.quotation_id = p.quotation_id',
    ],
    [
      status,
      "p.status = 'ISSUED' AND p.approval_request_id = ${approvalId} AND a.status = 'CONSUMED'",
    ],
    [status, 'a.current_step_order IS NULL AND a.terms @> ${JSON.stringify(snapshot)}::jsonb'],
    [status, "r.status = 'AWARDED' AND r.updated_at = p.issued_at"],
    [status, 'r.version = ${snapshot.rfqVersion + 1} AND r.total_quantity = l.quantity'],
    [status, "WHEN a.status = 'CONSUMED' THEN 'APPROVED'", "WHEN TRUE THEN 'APPROVED'"],
    [status, "a.terms->'quantity' = to_jsonb(r.total_quantity)"],
    // The final authority acts for the buyer. Only the consumed buyer grant can
    // supply the tenant to the award and each dependent insert.
    [issue, 'r.organization_id = ${organizationId}', 'r.organization_id = ${authority}'],
    [issue, 'r.rfq_id = ${rfqId} AND r.id = ${id}'],
    [issue, "r.status = 'APPROVED' AND r.current_step_order IS NULL"],
    [issue, 'r.quotation_id = ${quotationId} AND r.terms = ${JSON.stringify(terms)}::jsonb'],
    [issue, 'd.organization_id = r.organization_id AND d.rfq_id = r.rfq_id'],
    [issue, 'd.approval_id = r.id AND d.step_order = ${currentStepOrder}'],
    [issue, "d.decision = 'APPROVED' AND d.authority_organization_id = ${authority}"],
    [issue, 'd.actor = ${JSON.stringify(actor)}::jsonb AND d.request_id = ${requestId}'],
    [issue, 'd.correlation_id = ${correlationId} AND d.decided_at = ${issuedAt}::timestamptz'],
    [issue, 'f.organization_id = c.organization_id AND f.id = c.rfq_id'],
    [issue, "f.status = 'EVALUATED' AND f.version = ${terms.rfqVersion}"],
    [issue, 'f.total_quantity = ${quantity} AND f.updated_at = ${evaluatedAt}'],
    [
      issue,
      'SELECT organization_id, ${purchaseOrderId}',
      'SELECT ${authority}, ${purchaseOrderId}',
    ],
    [issue, '${BigInt(terms.amountMinor)}', '0'],
    [issue, 'SELECT organization_id, id, ${quantity}', 'SELECT ${authority}, id, ${quantity}'],
    [issue, '${BigInt(terms.unitPriceMinor)}', '0'],
    [issue, 'SELECT i.organization_id, i.id, q.id', 'SELECT ${authority}, i.id, q.id'],
    [issue, 'q.organization_id = i.organization_id AND q.rfq_id = i.rfq_id'],
    [issue, 'q.id = ANY(${qualifiedIds}::text[])'],
    [issue, "q.status = 'SUBMITTED' AND q.withdrawn_at IS NULL"],
    [
      issue,
      'SELECT organization_id, id, ${supplierOrganizationId}',
      'SELECT ${authority}, id, ${supplierOrganizationId}',
    ],
    [issue, '(SELECT count(*) FROM line) = 1'],
    [issue, '(SELECT count(*) FROM outcomes) = ${qualifiedIds.length}'],
  ])('rejects changes in %s to %s', (name, guard, replacement = 'TRUE', count = 1) => {
    const file = procurement + name;
    const source = readFileSync(join(root, file), 'utf8');
    const original = sites(source, file);
    const mutated = sites(source.replaceAll(guard, replacement), file);
    expect(mutated).toHaveLength(original.length);
    const changed = mutated.filter((site, index) => site.hash !== original[index]!.hash);
    expect(changed).toHaveLength(count);
    expect(unclassified(mutated, inventory)).toEqual(changed);
  });

  // A raw call hash covers interpolated names, but not the expressions that supply them.
  // Match executable declarations and assignments so comments cannot preserve a review.
  const conflicts =
    'organizations = [ ...new Set([...getContext().organizationIds, ...live.memberships.map((m) => m.organizationId)]), ]';
  it.each<[string, string, number?]>([
    [policy, 'slot = JSON.stringify([WORKFLOW, organizationId])'],
    [prepare, 'signed = context.roles.filter((role) => input.roles.includes(role))'],
    [prepare, 'grant = live.memberships.find((m) => m.organizationId === authorityOrganizationId)'],
    [prepare, 'roles = signed.filter((role) => grant?.roles.includes(role))'],
    [
      prepare,
      "evaluatedAt: row.status === 'CONSUMED' ? await readConsumedEvaluation(db, scope, row.terms) : null",
    ],
    [prepare, 'request = await readRequest(tx, scope, true)'],
    [store, 'allowed = roles.filter((role) => scope.roles.includes(role))'],
    [observation, 'scope = signedScope(input)', 2],
    [observation, 'signedRoles = [...new Set(roles)].sort()'],
    [
      observation,
      "termsHash = Prisma.sql`encode(sha256(convert_to(r.terms::text, 'UTF8')), 'hex')`",
    ],
    [
      observation,
      "uniqueOrdinal = Prisma.sql`(SELECT count(*) FROM jsonb_array_elements(r.steps) AS candidate(item) WHERE candidate.item->'stepOrder' = s.item->'stepOrder') = 1`",
    ],
    [request, conflicts],
    [status, '{ organizationId } = access.assertRfqBuyerReader()'],
    [status, conflicts],
    [issue, '{ organizationId, rfqId, id, authorityOrganizationId, currentStepOrder } = scope'],
    [issue, '{ requestId, correlationId, organizationId: authority } = getContext()'],
    [issue, 'actor = currentActor({ requirePlatformUserId: true })'],
    [issue, '{ round, qualifiedIds, standingAsOf, evaluatedAt } = evidence'],
    [issue, '{ terms } = round'],
    [issue, '{ quotationId, supplierOrganizationId, quantity } = terms'],
    [issue, 'issuedAt = final.step.decidedAt'],
    [
      status,
      'canReadTerms = [getContext().roles, roles].every((grants) => env.PROCUREMENT_RFQ_OPEN_ROLES.some((role) => grants.includes(role)), )',
    ],
  ])('pins the binding in %s for %s', (name, binding, count = 1) => {
    const file = procurement + name;
    const source = readFileSync(join(root, file), 'utf8');
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const bindings: string[] = [];
    function visit(node: ts.Node): void {
      if (
        ts.isVariableDeclaration(node) ||
        ts.isPropertyAssignment(node) ||
        (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      ) {
        bindings.push(node.getText(parsed).replace(/\s+/g, ' '));
      }
      ts.forEachChild(node, visit);
    }
    visit(parsed);
    expect(bindings.filter((text) => text === binding)).toHaveLength(count);
  });
});
describe('ADR-070 approver inbox', () => {
  const file = 'services/procurement-service/src/purchase-order/approver-inbox.ts';
  const source = readFileSync(join(root, file), 'utf8');
  const actual = sites(source, file);
  const history = 0;
  const pending = 1;

  it('reviews only buyer-bound history and the cross-buyer pending query', () => {
    const reviewed = inventory.filter((row) => row.file === file);
    expect(actual).toHaveLength(2);
    expect(reviewed.map(key)).toEqual(actual.map(key));
    expect(reviewed[history]!.decision).toBe('has bound organization predicate');
    expect(reviewed[pending]!.decision).toMatch(/^platform-wide: ADR-070 /);
    expect(unclassified(actual, reviewed)).toEqual([]);
  });

  it.each<[string, number, string]>([
    ['prior approval buyer', history, 'organization_id = ${organizationId}'],
    ['current authority', pending, "s.item->>'authorityOrganizationId' = ${organizationId}"],
    ['current role', pending, "s.item->>'role' = ANY(${eligibleRoles}::text[])"],
    ['current ordinal', pending, "s.item->'stepOrder' = to_jsonb(a.current_step_order)"],
    ['unique ordinal', pending, 'count(*) = 1'],
    ['quotation buyer', pending, 'chosen.organization_id = a.organization_id'],
  ])('rejects removal of the %s predicate', (_name, index, predicate) => {
    const mutated = source.replace(predicate, 'TRUE');
    expect(mutated).not.toBe(source);
    const changed = sites(mutated, file);
    expect(changed).toHaveLength(2);
    expect(changed[index]).not.toEqual(actual[index]);
    expect(unclassified(changed, inventory)).toEqual([changed[index]]);
  });
});
it('ADR-070 approval history loses its review if the buyer predicate changes', () => {
  const file = 'services/procurement-service/src/purchase-order/approval-decision-prepare.ts';
  const source = readFileSync(join(root, file), 'utf8');
  const predicate = 'WHERE organization_id = ${organizationId}';
  const bound = inventory.filter((row) => row.decision === 'has bound organization predicate');
  const before = unclassified(sites(source, file), bound);
  for (const replacement of ['WHERE TRUE', 'WHERE organization_id = ${authorityOrganizationId}']) {
    const changed = sites(source.replace(predicate, replacement), file);
    expect(unclassified(changed, bound)).toHaveLength(before.length + 1);
  }
});
it('unclassified and reasonless entries cannot grant approval', () => {
  const actual = sites('tx["$executeRawUnsafe"](sql)', 'fixture.ts');
  expect(actual).toHaveLength(1);
  expect(
    unclassified(actual, [{ ...actual[0]!, line: 1, decision: 'platform-wide:' }]),
  ).toHaveLength(1);
});
it('extracted and destructured raw methods still require a classified site', () => {
  expect(
    unclassified(sites('const query = tx.$queryRaw; query(sql)', 'alias.ts'), inventory),
  ).toHaveLength(1);
  expect(
    unclassified(
      sites('const { $executeRawUnsafe: execute } = tx; execute(sql)', 'binding.ts'),
      inventory,
    ),
  ).toHaveLength(1);
});
it.each(['tx[`$queryRaw`](sql)', 'const {[`$executeRawUnsafe`]: execute} = tx; execute(sql)'])(
  'template-quoted raw methods require classification: %s',
  (source) => {
    expect(unclassified(sites(source, 'template-quoted.ts'), inventory)).toHaveLength(1);
  },
);
