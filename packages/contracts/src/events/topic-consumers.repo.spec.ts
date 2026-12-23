import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { TOPIC_CONSUMERS, consumerDeclarationProblem } from './topic-consumers';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS, shared with the other specs
const { authoredFiles } = require('../../../../scripts/authored-source-inventory.cjs') as {
  authoredFiles: (dir: string) => string[];
};

/**
 * Every Kafka consumer in the repository's services is an `EventConsumer`
 * declared in `TOPIC_CONSUMERS`, and every declaration has a consumer
 * (RUN-006).
 *
 * `EventConsumer` checks its own configuration when it is built, but only a
 * booted service builds one, and CI boots few of them. This reads the source
 * instead, with the TypeScript compiler and its type checker, so what counts is
 * what a construction *is*, not how it is spelled (PM + Codex review of #128,
 * finding 2):
 *
 *   - every `new X(...)` whose instance type is nest-common's `EventConsumer`,
 *     however `X` is reached — an aliased import, a namespace import, a local
 *     re-binding — and every class that extends it;
 *   - every use of kafkajs's own `consumer` method — decided by the member's
 *     declaration, so `Pick<Kafka, 'consumer'>`, a parameter or a subclass
 *     changes nothing — and every call whose result is kafkajs's `Consumer`:
 *     a consumer outside `EventConsumer` is outside every check, so it is
 *     refused outright (Codex review of #128, round 2);
 *   - an `EventConsumer` of a declared service without its dead-letter topic
 *     (`consumerDeclarationProblem` requires it; round 2 as well);
 *   - each `EventConsumer`'s `groupId`, `topics` and `deadLetterTopic`,
 *     evaluated from literals, constants (followed across files and
 *     packages), templates, spreads and literal types. A topic list computed
 *     at run time is taken at its **type**: audit-service's derived domain
 *     topics are `readonly AuditDomainTopic[]`, every topic that list can ever
 *     hold, and that set is held against the declaration like any other.
 *
 * Anything it cannot evaluate — a factory whose options arrive as a
 * parameter, an environment value with no declared default — fails the test,
 * so a new form is noticed rather than skipped.
 *
 * packages/contracts/turbo.json adds `services/*\/src` to this package's test
 * inputs, so a cached green is not replayed after a service changes.
 */

const REPO = resolve(__dirname, '../../../..');
const SERVICES = join(REPO, 'services');

/** How the services compile, with `@rasta/*` read from source so no build is needed first. */
const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  strict: true,
  esModuleInterop: true,
  experimentalDecorators: true,
  skipLibCheck: true,
  noEmit: true,
  baseUrl: REPO,
  paths: { '@rasta/*': ['packages/*/src'] },
};

/** `services/<name>/src/**` production files, per service (git-ignored output is never listed). */
function serviceSources(): Map<string, string[]> {
  const byService = new Map<string, string[]>();
  for (const path of authoredFiles(SERVICES)) {
    const [service, src] = relative(SERVICES, path).split(/[\\/]/);
    if (src !== 'src') continue;
    const files = byService.get(service!) ?? [];
    byService.set(service!, files);
    if (path.endsWith('.ts') && !path.endsWith('.spec.ts') && !path.endsWith('.d.ts'))
      files.push(path);
  }
  return byService;
}

interface FoundConsumer {
  service: string;
  file: string;
  groupId: string | undefined;
  topics: string[] | undefined;
  /** `undefined` = not set; `null` = set to something that could not be evaluated. */
  deadLetterTopic: string | undefined | null;
}

interface ScanResult {
  consumers: FoundConsumer[];
  /** Kafka consumers built any way other than a declared `EventConsumer`. */
  violations: string[];
}

/** Values a string-typed expression can take, or `undefined` when unknown. */
class Evaluator {
  constructor(private readonly checker: ts.TypeChecker) {}

  private literals(type: ts.Type): string[] | undefined {
    if (type.isStringLiteral()) return [type.value];
    if (type.isUnion()) {
      const values: string[] = [];
      for (const member of type.types) {
        if (!member.isStringLiteral()) return undefined;
        values.push(member.value);
      }
      return values;
    }
    return undefined;
  }

  private unwrap(node: ts.Expression): ts.Expression {
    let current = node;
    for (;;) {
      if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)) {
        current = current.expression;
      } else if (ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) {
        current = current.expression;
      } else if (
        ts.isCallExpression(current) &&
        current.expression.getText() === 'Object.freeze' &&
        current.arguments.length === 1
      ) {
        current = current.arguments[0]!;
      } else {
        return current;
      }
    }
  }

  /** The initializer of the `const` an identifier or property names, if in source. */
  private initializer(node: ts.Expression): ts.Expression | undefined {
    let symbol = this.checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias)
      symbol = this.checker.getAliasedSymbol(symbol);
    const declaration = symbol?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
      const list = declaration.parent;
      if (ts.isVariableDeclarationList(list) && list.flags & ts.NodeFlags.Const) {
        return declaration.initializer;
      }
    }
    if (declaration && ts.isPropertyAssignment(declaration)) return declaration.initializer;
    return undefined;
  }

  /** The one string an expression evaluates to (a group, a dead-letter topic). */
  string(node: ts.Expression): string | undefined {
    const values = this.strings(node, 'scalar');
    return values && values.length === 1 ? values[0] : undefined;
  }

  /**
   * Every string an expression can be: a scalar's possible values, or an
   * array's possible elements. `undefined` when it cannot be evaluated.
   */
  strings(node: ts.Expression, shape: 'scalar' | 'array', depth = 0): string[] | undefined {
    if (depth > 20) return undefined;
    const expr = this.unwrap(node);

    if (shape === 'scalar') {
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
      if (ts.isTemplateExpression(expr)) {
        let results = [expr.head.text];
        for (const span of expr.templateSpans) {
          const values = this.strings(span.expression, 'scalar', depth + 1);
          if (!values) return undefined;
          results = results.flatMap((prefix) =>
            values.map((value) => prefix + value + span.literal.text),
          );
        }
        return results;
      }
      if (
        ts.isBinaryExpression(expr) &&
        expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ) {
        // `env.X ?? DEFAULT`: an operator's value is validated by the service's
        // env schema; what the repository fixes is the default.
        if (ts.isPropertyAccessExpression(expr.left) && expr.left.expression.getText() === 'env') {
          return this.strings(expr.right, 'scalar', depth + 1);
        }
        return undefined;
      }
      const typed = this.literals(this.checker.getTypeAtLocation(expr));
      if (typed) return typed;
    } else {
      if (ts.isArrayLiteralExpression(expr)) {
        const values: string[] = [];
        for (const element of expr.elements) {
          const part = ts.isSpreadElement(element)
            ? this.strings(element.expression, 'array', depth + 1)
            : this.strings(element, 'scalar', depth + 1);
          if (!part) return undefined;
          values.push(...part);
        }
        return values;
      }
      const type = this.checker.getTypeAtLocation(expr);
      if (this.checker.isArrayType(type) || this.checker.isTupleType(type)) {
        const elements = this.checker.getTypeArguments(type as ts.TypeReference);
        const values: string[] = [];
        for (const element of elements) {
          const literals = this.literals(element);
          if (!literals) {
            values.length = 0;
            break;
          }
          values.push(...literals);
        }
        if (values.length > 0) return [...new Set(values)];
      }
    }

    if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
      const initializer = this.initializer(expr);
      if (initializer) return this.strings(initializer, shape, depth + 1);
    }
    return undefined;
  }
}

function isFromPackage(declaration: ts.Declaration | undefined, fragment: string): boolean {
  return declaration?.getSourceFile().fileName.replace(/\\/g, '/').includes(fragment) ?? false;
}

function isEventConsumerType(type: ts.Type | undefined): boolean {
  const symbol = type?.getSymbol();
  return (
    symbol?.getName() === 'EventConsumer' &&
    (symbol.getDeclarations() ?? []).some((d) => isFromPackage(d, 'packages/nest-common/'))
  );
}

/** A symbol declared by kafkajs itself (its `types/index.d.ts`). */
function isKafkajs(symbol: ts.Symbol | undefined): boolean {
  return (symbol?.getDeclarations() ?? []).some((d) => isFromPackage(d, '/kafkajs/'));
}

/**
 * kafkajs's `Kafka#consumer` method, reached however the receiver is typed —
 * `Kafka`, `Pick<Kafka, 'consumer'>`, a subclass, a parameter (Codex review of
 * #128, round 2): the member's own declaration decides, not the receiver's
 * type name.
 */
function isKafkajsConsumerMethod(symbol: ts.Symbol | undefined): boolean {
  return symbol?.getName() === 'consumer' && isKafkajs(symbol);
}

/** kafkajs's `Consumer` type, whatever produced the value. */
function isKafkajsConsumerType(type: ts.Type): boolean {
  const symbol = type.aliasSymbol ?? type.getSymbol();
  return symbol?.getName() === 'Consumer' && isKafkajs(symbol);
}

/**
 * Scans services' production sources. `overrides` replaces or adds files in
 * memory (the mutation checks below); `only` limits the services scanned.
 */
function scanConsumers(
  options: { overrides?: Record<string, string>; only?: string[]; oldProgram?: ts.Program } = {},
): ScanResult & { program: ts.Program } {
  const overrides = new Map(
    Object.entries(options.overrides ?? {}).map(([path, text]) => [resolve(REPO, path), text]),
  );
  const byService = serviceSources();
  for (const path of overrides.keys()) {
    const service = relative(SERVICES, path).split(/[\\/]/)[0]!;
    const files = byService.get(service);
    if (files && !files.includes(path)) files.push(path);
  }
  const services = [...byService.keys()].filter((s) => !options.only || options.only.includes(s));
  const roots = services.flatMap((service) => byService.get(service)!);

  const host = ts.createCompilerHost(COMPILER_OPTIONS, true);
  const read = host.readFile.bind(host);
  const exists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = (file) => overrides.get(resolve(file)) ?? read(file);
  host.fileExists = (file) => overrides.has(resolve(file)) || exists(file);
  host.getSourceFile = (file, language, onError, create) => {
    const text = overrides.get(resolve(file));
    return text === undefined
      ? getSourceFile(file, language, onError, create)
      : ts.createSourceFile(file, text, language, true);
  };

  const program = ts.createProgram(roots, COMPILER_OPTIONS, host, options.oldProgram);
  const checker = program.getTypeChecker();
  const evaluator = new Evaluator(checker);
  const consumers: FoundConsumer[] = [];
  const violations = new Set<string>();

  for (const service of services) {
    for (const path of byService.get(service)!) {
      const source = program.getSourceFile(path);
      if (!source) continue;
      const file = relative(REPO, path);
      const where = (node: ts.Node) =>
        `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;

      const visit = (node: ts.Node): void => {
        if (ts.isNewExpression(node) && isEventConsumerType(checker.getTypeAtLocation(node))) {
          consumers.push(readOptions(service, file, node.arguments?.[0], evaluator, checker));
        }
        if (ts.isClassLike(node)) {
          for (const clause of node.heritageClauses ?? []) {
            for (const base of clause.types) {
              if (isEventConsumerType(checker.getTypeAtLocation(base))) {
                violations.add(`${where(base)}: extends EventConsumer — construct one instead`);
              }
            }
          }
        }
        // A kafkajs consumer outside EventConsumer is outside every check:
        // the `consumer` member of kafkajs's client, however it is reached
        // (property, element access, destructuring), and any call whose
        // result is kafkajs's `Consumer`.
        const member =
          ts.isPropertyAccessExpression(node) && node.name.text === 'consumer'
            ? checker.getSymbolAtLocation(node.name)
            : ts.isElementAccessExpression(node) &&
                ts.isStringLiteralLike(node.argumentExpression) &&
                node.argumentExpression.text === 'consumer'
              ? checker.getSymbolAtLocation(node.argumentExpression)
              : ts.isBindingElement(node) &&
                  (node.propertyName ?? node.name).getText() === 'consumer'
                ? checker.getTypeAtLocation(node.parent).getProperty('consumer')
                : undefined;
        if (
          isKafkajsConsumerMethod(member) ||
          (ts.isCallExpression(node) && isKafkajsConsumerType(checker.getTypeAtLocation(node)))
        ) {
          violations.add(
            `${where(node)}: a kafkajs consumer outside EventConsumer — nothing checks it against TOPIC_CONSUMERS`,
          );
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  return { consumers, violations: [...violations], program };
}

function readOptions(
  service: string,
  file: string,
  argument: ts.Expression | undefined,
  evaluator: Evaluator,
  checker: ts.TypeChecker,
): FoundConsumer {
  const found: FoundConsumer = {
    service,
    file,
    groupId: undefined,
    topics: undefined,
    deadLetterTopic: undefined,
  };
  if (!argument) return found;
  let literal: ts.Expression = argument;
  if (ts.isIdentifier(literal)) {
    const symbol = checker.getSymbolAtLocation(literal);
    const declaration = symbol?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
      literal = declaration.initializer;
    }
  }
  if (!ts.isObjectLiteralExpression(literal)) {
    // A parameter or a computed value: nothing to hold against the contract.
    found.deadLetterTopic = null;
    return found;
  }
  const property = (name: string): ts.Expression | undefined => {
    for (const element of literal.properties) {
      if (ts.isPropertyAssignment(element) && element.name.getText() === name) {
        return element.initializer;
      }
      if (ts.isShorthandPropertyAssignment(element) && element.name.text === name) {
        return element.name;
      }
    }
    return undefined;
  };
  const group = property('groupId');
  const topics = property('topics');
  const dlq = property('deadLetterTopic');
  found.groupId = group && evaluator.string(group);
  found.topics = topics && evaluator.strings(topics, 'array');
  if (dlq && !(ts.isIdentifier(dlq) && dlq.text === 'undefined')) {
    found.deadLetterTopic = evaluator.string(dlq) ?? null;
  }
  return found;
}

function problemsOf(
  consumers: FoundConsumer[],
  declarationProblem: typeof consumerDeclarationProblem = consumerDeclarationProblem,
): string[] {
  const problems: string[] = [];
  for (const consumer of consumers) {
    if (
      consumer.groupId === undefined ||
      consumer.topics === undefined ||
      consumer.deadLetterTopic === null
    ) {
      problems.push(`${consumer.file}: cannot evaluate ${JSON.stringify(consumer)}`);
      continue;
    }
    const problem = declarationProblem(consumer.service, {
      groupId: consumer.groupId,
      topics: consumer.topics,
      ...(consumer.deadLetterTopic ? { deadLetterTopic: consumer.deadLetterTopic } : {}),
    });
    if (problem) problems.push(`${consumer.file}: ${problem}`);
  }
  return problems;
}

describe('every Kafka consumer in the repository is a declared EventConsumer', () => {
  let scan: ReturnType<typeof scanConsumers>;

  beforeAll(() => {
    scan = scanConsumers();
  }, 180_000);

  it('finds the consumers it is meant to check', () => {
    // A scanner that found nothing would pass everything.
    expect(scan.consumers.length).toBeGreaterThanOrEqual(Object.keys(TOPIC_CONSUMERS).length);
  });

  it('declares exactly the services that run a consumer', () => {
    const running = [...new Set(scan.consumers.map((consumer) => consumer.service))].sort();
    expect(running).toEqual(Object.keys(TOPIC_CONSUMERS).sort());
  });

  it('declares exactly the running groups for operational alerts', () => {
    for (const [service, declaration] of Object.entries(TOPIC_CONSUMERS)) {
      expect(
        scan.consumers
          .filter((consumer) => consumer.service === service)
          .map((consumer) => consumer.groupId)
          .sort(),
      ).toEqual([...declaration.groups].sort());
    }
  });

  it('scrapes every declared consumer service directly for crash and restart telemetry', () => {
    const config = readFileSync(
      join(REPO, 'infrastructure/docker/prometheus/prometheus.yml'),
      'utf8',
    );
    for (const service of Object.keys(TOPIC_CONSUMERS))
      expect(config).toContain(`job_name: ${service}`);
    expect(config).toContain('rules/rasta-consumer-alerts.yml');
  });

  it('evaluates and holds each one to its service’s declaration', () => {
    expect(problemsOf(scan.consumers)).toEqual([]);
  });

  it('finds no Kafka consumer built outside EventConsumer', () => {
    expect(scan.violations).toEqual([]);
  });

  it('takes audit-service’s derived domain topics at their type: every topic they can hold', () => {
    const projector = scan.consumers.find(
      (consumer) =>
        consumer.service === 'audit-service' && consumer.groupId?.endsWith('.domain-projector'),
    );
    expect(projector?.topics?.length).toBeGreaterThanOrEqual(10);
    expect(projector?.topics).not.toContain('rasta.audit.trail.v1');
  });

  it.each([
    ['economic-service.reward-trigger', ['rasta.fleet.v1', 'rasta.maintenance.v1']],
    ['economic-service.purchase-reward', ['rasta.marketplace.v1']],
    [
      'asset-service.timeline',
      ['rasta.fleet.v1', 'rasta.maintenance.v1', 'rasta.marketplace.v1', 'rasta.construction.v1'],
    ],
  ] as const)('resolves every possible profile input for %s', (groupId, topics) => {
    const matches = scan.consumers.filter((consumer) => consumer.groupId === groupId);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.topics?.slice().sort()).toEqual([...topics].sort());
    expect(problemsOf(matches)).toEqual([]);
  });

  /**
   * Mutation checks (#128 review, finding 2): each escape the old text scan
   * missed, made in memory against a real service, must be caught.
   */
  describe('catches each way around it', () => {
    const FLEET_MODULE = 'services/fleet-service/src/app.module.ts';
    const AUDIT_MODULE = 'services/audit-service/src/app.module.ts';
    const read = (path: string) => ts.sys.readFile(join(REPO, path)) ?? '';
    const mutate = (only: string, overrides: Record<string, string>) =>
      scanConsumers({ only: [only], overrides, oldProgram: scan.program });

    it('an aliased import', () => {
      const text = read(FLEET_MODULE)
        .replace(/\bEventConsumer,/, 'EventConsumer as Consumer,')
        .replace('new EventConsumer(', 'new Consumer(')
        .replace('groupId: ASSET_SYNC_GROUP', "groupId: 'economic-service.stolen'");
      expect(text).toContain('new Consumer(');
      expect(text).toContain("groupId: 'economic-service.stolen'");
      const result = mutate('fleet-service', { [FLEET_MODULE]: text });
      expect(result.consumers).toHaveLength(1);
      expect(problemsOf(result.consumers).join('\n')).toMatch(/outside fleet-service's namespace/);
    }, 60_000);

    it('a namespace import', () => {
      const text = `import * as common from '@rasta/nest-common';
export const sneaky = new common.EventConsumer(
  { brokers: ['b'], clientId: 'c', groupId: 'fleet-service.x', topics: ['rasta.economic.v1'] },
  async () => undefined,
  { log: () => undefined, warn: () => undefined, error: () => undefined },
);
`;
      const result = mutate('fleet-service', { 'services/fleet-service/src/sneaky.ts': text });
      expect(problemsOf(result.consumers).join('\n')).toMatch(
        /does not declare a subscription to rasta\.economic\.v1/,
      );
    }, 60_000);

    it('a helper whose options arrive as a parameter', () => {
      const text = `import { EventConsumer, type EventConsumerOptions } from '@rasta/nest-common';
export function make(options: EventConsumerOptions) {
  return new EventConsumer(options, async () => undefined, {
    log: () => undefined, warn: () => undefined, error: () => undefined,
  });
}
`;
      const result = mutate('fleet-service', { 'services/fleet-service/src/factory.ts': text });
      expect(problemsOf(result.consumers).join('\n')).toMatch(/factory\.ts: cannot evaluate/);
    }, 60_000);

    it('a direct kafkajs consumer, however the client is typed or reached', () => {
      const text = `import { Kafka, type Consumer } from 'kafkajs';
const kafka = new Kafka({ clientId: 'fleet', brokers: ['b:9092'] });
export const direct = kafka.consumer({ groupId: 'fleet-service.direct' });
export const { consumer: destructured } = kafka;
const narrowed: Pick<Kafka, 'consumer'> = kafka;
export const picked = narrowed.consumer({ groupId: 'fleet-service.picked' });
export function fromParameter(client: Kafka) {
  return client.consumer({ groupId: 'fleet-service.parameter' });
}
class RawKafka extends Kafka {}
export const subclassed = new RawKafka({ clientId: 'x', brokers: ['b'] }).consumer({ groupId: 'y' });
export const indexed = kafka['consumer']({ groupId: 'fleet-service.indexed' });
declare function make(): Consumer;
export const made = make();
`;
      const result = mutate('fleet-service', { 'services/fleet-service/src/direct.ts': text });
      const lines = result.violations.map((v) => /direct\.ts:(\d+):/.exec(v)?.[1]);
      expect(lines).toEqual(['3', '4', '6', '8', '11', '12', '14']);
      for (const violation of result.violations) {
        expect(violation).toMatch(/a kafkajs consumer outside EventConsumer/);
      }
    }, 60_000);

    it('a consumer without its dead-letter topic', () => {
      const ECONOMIC_MODULE = 'services/economic-service/src/app.module.ts';
      const original = read(ECONOMIC_MODULE);
      const text = original.replace(/\n\s*deadLetterTopic: ECONOMIC_DLQ_TOPIC,/, '');
      expect(text).not.toBe(original);
      const result = mutate('economic-service', { [ECONOMIC_MODULE]: text });
      expect(problemsOf(result.consumers).join('\n')).toMatch(
        /economic-service must dead-letter to rasta\.economic\.v1\.dlq/,
      );
    }, 60_000);

    it('a subclass', () => {
      const text = `import { EventConsumer } from '@rasta/nest-common';
export class Quiet extends EventConsumer {}
`;
      const result = mutate('fleet-service', { 'services/fleet-service/src/quiet.ts': text });
      expect(result.violations.join('\n')).toMatch(/quiet\.ts:2: extends EventConsumer/);
    }, 60_000);

    it.each([
      ['economic-service', 'app.module.ts', 'economic-service.reward-trigger'],
      ['asset-service', 'asset/timeline-sources.ts', 'asset-service.timeline'],
    ])(
      'rejects an undeclared topic on a conditional %s input',
      (service, file, groupId) => {
        const path = `services/${service}/src/${file}`;
        const text = read(path).replace("'rasta.fleet.v1'", "'rasta.analytics.v1'");
        const result = mutate(service, { [path]: text });
        const matches = result.consumers.filter((consumer) => consumer.groupId === groupId);
        expect(problemsOf(matches).join('\n')).toMatch(
          /does not declare a subscription to rasta\.analytics\.v1/,
        );
      },
      60_000,
    );

    it('audit’s derived topics drifting from its declaration', () => {
      // An extra topic added to the derived list …
      const text = read(AUDIT_MODULE).replace(
        'topics: projectorTopics(env)',
        "topics: [...projectorTopics(env), 'rasta.analytics.v1']",
      );
      expect(text).toContain("'rasta.analytics.v1'");
      const result = mutate('audit-service', { [AUDIT_MODULE]: text });
      expect(problemsOf(result.consumers).join('\n')).toMatch(
        /does not declare a subscription to rasta\.analytics\.v1/,
      );
      // … and a declaration narrower than what the derived list can hold.
      const narrowed: typeof consumerDeclarationProblem = (service, consumer) =>
        service === 'audit-service' && consumer.topics.includes('rasta.document.v1')
          ? 'audit-service does not declare a subscription to rasta.document.v1'
          : consumerDeclarationProblem(service, consumer);
      expect(problemsOf(scan.consumers, narrowed).join('\n')).toMatch(/rasta\.document\.v1/);
    }, 60_000);
  });

  it('would catch an undeclared subscription, group or dead-letter topic', () => {
    // The declaration check is only as good as its refusals; these are its three.
    expect(
      consumerDeclarationProblem('fleet-service', {
        groupId: 'fleet-service.asset-sync',
        topics: ['rasta.economic.v1'],
      }),
    ).toBeDefined();
    expect(
      consumerDeclarationProblem('fleet-service', { groupId: 'economic-service.x', topics: [] }),
    ).toBeDefined();
    expect(
      consumerDeclarationProblem('fleet-service', {
        groupId: 'fleet-service.x',
        topics: [],
        deadLetterTopic: 'rasta.asset.v1.dlq',
      }),
    ).toBeDefined();
  });
});
