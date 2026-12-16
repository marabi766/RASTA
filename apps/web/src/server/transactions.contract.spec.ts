/**
 * @jest-environment node
 */
import ts from 'typescript';
import { z } from 'zod';
import { TRANSACTION_TEXT_BOUNDS } from '@rasta/contracts';

import {
  DISPUTE_COMMAND_FIELDS,
  DISPUTE_COMMAND_ROLES,
  DISPUTE_FIELD_LIMITS,
  DISPUTE_FROM_STATES,
  DISPUTE_TARGET_STATES,
  EMPTY_DISPUTE_FORM,
  NEVER_ROLE,
  PLATFORM_ROLES,
  TRANSACTION_READ_ROLES,
  type DisputeCommand,
} from '@/lib/transaction-dispute-fields';
import {
  collect,
  decoratorOf,
  handlerOf,
  literalsOf,
  parseSource,
  readSource,
  rolesOf,
  schemaProperties,
  squash,
  topLevelConst,
} from '@/test/service-source';

import {
  boundDisputeRequest,
  DISPUTE_COMMAND_TABLE,
  DISPUTE_FIELD_MAPPING,
  parseDisputeCommand,
  TRANSACTION_SCHEMA,
} from './transactions';

/**
 * What the transaction page depends on, pinned to economic-service's source —
 * the technique of `place-order.contract.spec.ts`: A-02 forbids importing
 * `services/*\/src`, so the portal keeps copies and this test fails the moment
 * a copy and its original disagree. The reader refuses anything it cannot read
 * literally rather than skipping it.
 */

const SERVICE = ['services', 'economic-service', 'src'] as const;
const controller = parseSource(readSource(...SERVICE, 'transaction', 'transaction.controller.ts'));
const dto = parseSource(readSource(...SERVICE, 'transaction', 'dto.ts'));
const stateMachine = parseSource(readSource(...SERVICE, 'transaction', 'state-machine.ts'));
const service = readSource(...SERVICE, 'transaction', 'transaction.service.ts');
const access = parseSource(readSource(...SERVICE, 'access', 'access.ts'));
const views = readSource(...SERVICE, 'shared', 'views.ts');
const gatewayRoutes = readSource('services', 'api-gateway', 'src', 'config', 'routes.ts');
const platformErrors = readSource('packages', 'contracts', 'src', 'common', 'errors.ts');

/** The controller method behind each command. */
const HANDLERS: Readonly<Record<DisputeCommand, string>> = {
  DISPUTE: 'dispute',
  RESOLVE_DISPUTE: 'resolveDispute',
};

/** The DTO each command's body is checked against. */
const SCHEMAS: Readonly<Record<DisputeCommand, string>> = {
  DISPUTE: 'disputeTransactionSchema',
  RESOLVE_DISPUTE: 'resolveDisputeSchema',
};

describe('the routes', () => {
  it('are under /v1/transactions, version 1', () => {
    const classDecorator = collect(controller, ts.isClassDeclaration)
      .flatMap((node) => ts.getDecorators(node) ?? [])
      .map((decorator) => decorator.expression)
      .filter(ts.isCallExpression)
      .find((call) => call.expression.getText() === 'Controller');
    expect(squash(classDecorator?.arguments[0]?.getText())).toBe(
      "{path:'transactions',version:'1'}",
    );
    expect(decoratorOf(controller, 'get', 'Get')?.arguments[0]?.getText()).toBe("':id'");
  });

  it.each(DISPUTE_COMMAND_TABLE)('posts $command to :id/$path', ({ command, path }) => {
    expect(decoratorOf(controller, HANDLERS[command], 'Post')?.arguments[0]?.getText()).toBe(
      `':id/${path}'`,
    );
  });

  it.each(DISPUTE_COMMAND_TABLE)(
    '$command requires an Idempotency-Key and refuses the oversight role',
    ({ command }) => {
      const text = handlerOf(controller, HANDLERS[command]).getText();
      expect(text).toContain('requireIdempotencyKey(idempotencyKey)');
      expect(text).toContain('assertNotAuditor()');
    },
  );

  it('go through a gateway prefix that requires the key', () => {
    expect(squash(gatewayRoutes)).toContain(
      "{prefix:'transactions',service:'economic',requiresIdempotencyKey:true}",
    );
  });
});

describe('the roles the portal mirrors', () => {
  it.each(['get', 'list'])('%s: exactly the route’s @Roles', (handler) => {
    expect(rolesOf(controller, handler).sort()).toEqual([...TRANSACTION_READ_ROLES].sort());
  });

  it.each(DISPUTE_COMMAND_TABLE)('$command: exactly the route’s @Roles', ({ command }) => {
    expect(rolesOf(controller, HANDLERS[command]).sort()).toEqual(
      [...DISPUTE_COMMAND_ROLES[command]].sort(),
    );
  });

  it('platform scope: exactly PLATFORM_ROLES', () => {
    expect(literalsOf(topLevelConst(access, 'PLATFORM_ROLES').getText()).sort()).toEqual(
      [...PLATFORM_ROLES].sort(),
    );
  });

  it('the payer rule: both commands commit the payer, which only a platform role may cross', () => {
    // `move` is how dispute and resolveDispute change state; it authorizes the
    // command itself, through the one financial rule of docs/24 Q-136, which
    // starts from `canCommitOrganization` on the payer's books. A union
    // administrator crosses only within its union's subtree — a question to
    // organization-service the portal does not ask; it offers the command to
    // the platform roles and the service answers 403 outside the subtree.
    expect(squash(service)).toContain("this.move(transactionId,'DISPUTE',");
    expect(squash(service)).toContain("this.move(transactionId,'RESOLVE_DISPUTE',");
    expect(squash(service)).toContain('this.authorizeAct(transaction,event)');
    expect(squash(service)).toMatch(
      /canActFinanciallyFor\(command,transaction\.organizationId,this\.hierarchy,?\)/,
    );
    // And an order's obligation only by the order saga (Q-138): the portal offers it no form.
    expect(squash(service)).toContain('assertMayDisputeDirectly(transaction)');
    const functionText = (name: string) =>
      squash(
        collect(access, ts.isFunctionDeclaration)
          .find((node) => node.name?.text === name)
          ?.getText(),
      );
    expect(functionText('canActFinanciallyFor')).toContain(
      'canCommitOrganization(booksOrganizationId)',
    );
    expect(functionText('canCommitOrganization')).toContain(
      'getOrganizationId()!==organizationId&&!hasPlatformScope()',
    );
  });

  it('the oversight role is refused whatever else it holds', () => {
    expect(NEVER_ROLE).toBe('AUDITOR');
    expect(squash(access.getText())).toContain("context.roles.includes('AUDITOR')");
  });
});

/**
 * What a body carries besides its text: a resolution names the dispute it
 * decides (`disputeId`, #318, docs/23 D-053), which the portal sends from the
 * submission's signed stamp (PR 325 review 1, finding 1). Pinned to the
 * service's own declaration.
 */
const SENT_IDENTITY: Readonly<Record<DisputeCommand, Readonly<Record<string, string>>>> = {
  DISPUTE: {},
  // An identifier: economic-service never rewrites its line endings (task 129).
  RESOLVE_DISPUTE: {
    disputeId: 'disputeId:identifier(z.string().trim().min(1).max(64)).optional()',
  },
};

/**
 * Optional fields economic-service accepts that the portal does not send. None
 * today; listed exactly, so a new field still fails here.
 */
const OPTIONAL_UNSENT: Readonly<Record<DisputeCommand, Readonly<Record<string, string>>>> = {
  DISPUTE: {},
  RESOLVE_DISPUTE: {},
};

/** Which `TRANSACTION_TEXT_BOUNDS` entry bounds each field the portal sends. */
const BOUNDS_ENTRY = {
  reason: 'disputeReason',
  resolution: 'disputeResolution',
} as const satisfies Record<
  (typeof DISPUTE_COMMAND_FIELDS)[DisputeCommand],
  keyof typeof TRANSACTION_TEXT_BOUNDS
>;

describe('the bodies', () => {
  it.each(DISPUTE_COMMAND_TABLE)(
    '$command: strict, with the field the portal sends, its limits, its identity, and only listed optional extras',
    ({ command }) => {
      const field = DISPUTE_COMMAND_FIELDS[command];
      const schema = squash(topLevelConst(dto, SCHEMAS[command]).getText()) ?? '';
      expect(schema).toContain('.strict()');
      const sent = SENT_IDENTITY[command];
      const extras = OPTIONAL_UNSENT[command];
      expect([...schemaProperties(dto, SCHEMAS[command]).keys()]).toEqual([
        field,
        ...Object.keys(sent),
        ...Object.keys(extras),
      ]);
      for (const declaration of [...Object.values(sent), ...Object.values(extras)]) {
        expect(schema).toContain(declaration);
      }
      // Both sides read one table (FU-134): the service's field is bounded by
      // its entry, and the portal's limits are that entry.
      const entry = BOUNDS_ENTRY[field];
      expect(schema).toContain(
        `${field}:keptTextWithin(z.string().trim(),TRANSACTION_TEXT_BOUNDS.${entry})`,
      );
      expect(DISPUTE_FIELD_LIMITS[field]).toEqual(TRANSACTION_TEXT_BOUNDS[entry]);
    },
  );

  it.each(DISPUTE_COMMAND_TABLE)(
    '$command: the body the portal builds is exactly its field and its identity',
    ({ command }) => {
      const field = DISPUTE_COMMAND_FIELDS[command];
      const parsed = parseDisputeCommand({
        command,
        values: { ...EMPTY_DISPUTE_FORM, [field]: 'متنی به اندازهٔ کافی بلند' },
      });
      if (!parsed.ok) throw new Error('expected a valid form');
      const request = boundDisputeRequest(parsed.request, 'TXD_A');
      expect(Object.keys(request?.body ?? {})).toEqual([
        field,
        ...Object.keys(SENT_IDENTITY[command]),
      ]);
    },
  );

  it('a resolution with no dispute to name is never built', () => {
    const parsed = parseDisputeCommand({
      command: 'RESOLVE_DISPUTE',
      values: { ...EMPTY_DISPUTE_FORM, resolution: 'متنی به اندازهٔ کافی بلند' },
    });
    if (!parsed.ok) throw new Error('expected a valid form');
    expect(boundDisputeRequest(parsed.request, null)).toBeNull();
  });
});

describe('the state machine', () => {
  /** `TRANSITIONS` as `{ from: { event: to } }`, read literally. */
  const transitions = (() => {
    const literal = collect(
      topLevelConst(stateMachine, 'TRANSITIONS'),
      ts.isObjectLiteralExpression,
    )[0];
    if (!literal) throw new Error('`TRANSITIONS` has no object literal');
    const out = new Map<string, Map<string, string>>();
    for (const state of literal.properties) {
      if (!ts.isPropertyAssignment(state) || !ts.isObjectLiteralExpression(state.initializer)) {
        throw new Error('a TRANSITIONS entry that is not a literal');
      }
      const edges = new Map<string, string>();
      for (const edge of state.initializer.properties) {
        if (!ts.isPropertyAssignment(edge) || !ts.isStringLiteral(edge.initializer)) {
          throw new Error('a TRANSITIONS edge that is not a literal');
        }
        edges.set(edge.name.getText(), edge.initializer.text);
      }
      out.set(state.name.getText(), edges);
    }
    return out;
  })();

  it.each(DISPUTE_COMMAND_TABLE)(
    '$command is legal from exactly the states the portal offers it in, and leads to its target',
    ({ command }) => {
      const from = [...transitions.entries()]
        .filter(([, edges]) => edges.has(command))
        .map(([state]) => state);
      expect(from.sort()).toEqual([...DISPUTE_FROM_STATES[command]].sort());
      for (const state of from) {
        const target = transitions.get(state)?.get(command);
        // `BY_AUTHORITY`: one of `RESOLUTION_TARGETS`, chosen by the
        // transaction's settlement authority (D-083).
        const targets =
          target === 'BY_AUTHORITY'
            ? literalsOf(topLevelConst(stateMachine, 'RESOLUTION_TARGETS').getText())
            : [target];
        expect([...targets].sort()).toEqual([...DISPUTE_TARGET_STATES[command]].sort());
      }
    },
  );

  it('has no edge from DISPUTED to SETTLED — the screen says no automatic release', () => {
    expect(transitions.get('DISPUTED')?.has('SETTLE')).toBe(false);
    expect([...(transitions.get('DISPUTED')?.values() ?? [])]).not.toContain('SETTLED');
  });
});

describe('the answer the portal reads', () => {
  /** `TransactionView` and `TransactionDetailView`'s own fields, with whether each is `| null`. */
  const viewFields = (() => {
    const out = new Map<string, boolean>();
    for (const name of ['TransactionView', 'TransactionDetailView']) {
      const declaration = collect(dto, ts.isInterfaceDeclaration).find(
        (node) => node.name.text === name,
      );
      if (!declaration) throw new Error(`no interface ${name}`);
      for (const member of declaration.members) {
        if (!ts.isPropertySignature(member) || !member.type) continue;
        expect(member.questionToken).toBeUndefined();
        out.set(member.name.getText(), /\|\s*null\b/.test(member.type.getText()));
      }
    }
    return out;
  })();

  const shape = TRANSACTION_SCHEMA.shape as Record<string, z.ZodTypeAny>;

  it.each(Object.keys(shape))(
    '`%s` is always sent, so the portal requires it — nullable exactly when the service says `| null`',
    (field) => {
      expect(viewFields.has(field)).toBe(true);
      // The one exception: absent from an older service, it reads as not proven, in words.
      expect(shape[field]!.isOptional()).toBe(field === 'heldProven');
      expect(shape[field]!.isNullable()).toBe(viewFields.get(field));
      // Built for every row, not on some paths only.
      expect(views).toMatch(new RegExp(`\\b${field}:`));
    },
  );

  it('resolving keeps the reason and records the decision beside it — what the screen shows (D-060)', () => {
    expect(squash(service)).not.toContain('disputeReason:dto.resolution');
    expect(squash(service)).toContain('disputeReason:dto.reason');
    expect(squash(service)).toContain('disputeResolution:dto.resolution');
    expect(viewFields.get('disputeResolvedAt')).toBe(true);
    expect(viewFields.get('disputeResolution')).toBe(true);
  });

  it('says which dispute the resolution decided — the database’s record, set on leaving DISPUTED (task 061)', () => {
    // The screen compares `resolvedDisputeId` with `disputeId`; both are the
    // database's, and the instants are no longer what attributes a resolution.
    const migration = squash(
      readSource(
        'services',
        'economic-service',
        'prisma',
        'migrations',
        '20261022120000_transaction_resolved_dispute',
        'migration.sql',
      ),
    );
    expect(migration).toContain(
      `ELSIFOLD."status"='DISPUTED'ANDNEW."status"='PENDING_SETTLEMENT'THENNEW."resolved_dispute_id":=OLD."dispute_id";`,
    );
    expect(migration).toContain(`ELSENEW."resolved_dispute_id":=OLD."resolved_dispute_id";`);
    expect(viewFields.get('resolvedDisputeId')).toBe(true);
    expect(viewFields.get('disputeId')).toBe(true);
    expect(squash(service)).toContain('constat=awaitdatabaseNow(tx);');
  });
});

describe('the refusals the portal says in fixed Persian', () => {
  it('are keyed by codes the platform defines, with a fallback for every other', () => {
    for (const code of Object.keys(DISPUTE_FIELD_MAPPING.byCode ?? {})) {
      expect(platformErrors).toContain(`${code}: '${code}'`);
    }
    expect(DISPUTE_FIELD_MAPPING.fallback).toEqual(expect.any(String));
    expect(DISPUTE_FIELD_MAPPING.messages).toBeUndefined();
  });
});
