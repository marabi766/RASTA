/**
 * @jest-environment node
 */

/**
 * Every write action in the portal tells an ended session from one that is only
 * unavailable for now, with the real `currentSession` and `missingSessionReason`
 * reading what middleware forwarded (`server/session-state.ts`): only a request
 * middleware marked "refresh unavailable" is `SESSION_UNAVAILABLE`; every other
 * request with no usable session is `NO_SESSION`. Before, all of them said
 * "your session has ended" — a login that may come back, told to sign in again.
 *
 * Some private reads validate their request before looking up the session.
 * Require the cookie lookup so a parse failure cannot pass as a refusal.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SESSION_COOKIE } from '@/server/session';

import {
  DIRECT_REFUSALS,
  INSURANCE_ACTIONS,
  directFormArgs,
  expectedSessionRefusal,
  ORDER_REWARD_READ,
  PROVINCE_DESTINATION,
  PROVINCE_PLAN,
  REQUEUE_STATUS,
} from './test/direct-form-actions';
import {
  actionKey,
  actionLabel,
  assertPlainModulePath,
  coveredActions,
  discoverServerActions,
  exportedNames,
  runtimeExports,
  scanServerActions,
} from './test/server-action-discovery';

let forwarded = new Headers();
const readCookie = jest.fn(() => undefined);

// The quotation action seals the form before its session lookup.
jest.mock('@/server/env', () => ({
  ...jest.requireActual('@/server/env'),
  webServerEnv: () => ({ WEB_SESSION_SECRET: globalThis.crypto.randomUUID() }),
}));
jest.mock('next/headers', () => ({
  headers: async () => forwarded,
  cookies: async () => ({ get: readCookie }),
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

/* eslint-disable @typescript-eslint/no-require-imports */
const { REFRESH_UNAVAILABLE, SESSION_STATE_HEADER } =
  require('@/server/session-state') as typeof import('@/server/session-state');

type Action = (...args: never[]) => Promise<unknown>;

/**
 * Every `'use server'` module Next can compile for the web app (all of `apps/web` and the
 * workspace packages it depends on), found by parsing the sources
 * (`test/server-action-discovery.ts`): a new action module is covered without
 * being listed anywhere, and an inline directive cannot hide from the cases.
 *
 * This discovery is the fast local early warning. The authority is the compiler's
 * manifest; holding it to these cases (by the same `actionKey` identity) follows in a
 * separate, stacked change.
 */
const REPO_ROOT = join(__dirname, '../../..');
const DISCOVERED = discoverServerActions(REPO_ROOT, join(__dirname, '..'));
const MODULES = DISCOVERED.modules;

// Keyed and loaded by the exact file name, extension included: `actions.ts` and
// `actions.tsx` are two modules here as they are to Next (which prefers `.tsx`).
const ACTIONS: Record<string, Record<string, unknown>> = Object.fromEntries(
  MODULES.map((path) => [path, require(join(REPO_ROOT, path)) as Record<string, unknown>]),
);
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * Every runtime export of every discovered module, identified by `actionKey` (the JSON of
 * `[module, export]`); a name that is not a plain identifier or `default` throws here, so
 * this spec fails to load. The `label` is for titles only and is never compared.
 */
const EXPORTS = Object.entries(ACTIONS).flatMap(([route, module]) => runtimeExports(route, module));

const RULE_PREVIEW = actionKey(
  'apps/web/src/app/rewards/rules/actions.ts',
  'previewRecognitionRule',
);

/** Keep automatic coverage for every submit action, the guarded preview and direct lookups. */
const CASES = EXPORTS.filter(
  ({ key, exported, value }) =>
    (exported.startsWith('submit') || key === RULE_PREVIEW || DIRECT_REFUSALS.has(key)) &&
    typeof value === 'function',
).map(({ key, label, value }) => ({ key, label, action: value as Action }));

/** Reads with their own missing-session response must not disclose a private result. */
const SUPPLIER_CREDENTIAL_READ = actionKey(
  'apps/web/src/app/suppliers/supplier-actions.ts',
  'readMoreSupplierCredentials',
);
const SUPPLIER_REGISTRATION_READ = actionKey(
  'apps/web/src/app/suppliers/supplier-actions.ts',
  'readSupplierRegistration',
);
const SUPPLIER_SUSPENSION_READ = actionKey(
  'apps/web/src/app/suppliers/supplier-actions.ts',
  'readSupplierSuspension',
);
const SUPPLIER_QUALIFICATION_READ = actionKey(
  'apps/web/src/app/suppliers/supplier-actions.ts',
  'readQualificationSubmission',
);
const SUPPLIER_DECISION_READ = actionKey(
  'apps/web/src/app/suppliers/supplier-actions.ts',
  'readQualificationDecision',
);
const NO_SESSION_READS = new Map<string, unknown>([
  [SUPPLIER_CREDENTIAL_READ, { kind: 'FORBIDDEN' }],
  [SUPPLIER_REGISTRATION_READ, { kind: 'UNAVAILABLE' }],
  [SUPPLIER_SUSPENSION_READ, { kind: 'UNAVAILABLE' }],
  [SUPPLIER_QUALIFICATION_READ, { kind: 'UNAVAILABLE' }],
  [SUPPLIER_DECISION_READ, { kind: 'UNAVAILABLE' }],
  [PROVINCE_PLAN, false],
  [PROVINCE_DESTINATION, null],
  [REQUEUE_STATUS, { kind: 'UNAVAILABLE' }],
  [
    actionKey('apps/web/src/app/assets/[id]/record-actions.ts', 'preflightPolicy'),
    { history: 'UNAVAILABLE' },
  ],
  [
    actionKey('apps/web/src/app/procurement/discovery/[id]/cancel-actions.ts', 'checkRfqCancel'),
    { kind: 'UNAVAILABLE' },
  ],
  [
    actionKey('apps/web/src/app/procurement/discovery/[id]/close-actions.ts', 'checkRfqClose'),
    { kind: 'UNAVAILABLE' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/[id]/evaluation-actions.ts',
      'checkEvaluation',
    ),
    { status: 'UNAVAILABLE' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/[id]/evaluation-actions.ts',
      'checkFinalization',
    ),
    { kind: 'UNCONFIRMED', correlationId: 'test-finalization', status: 'UNAVAILABLE' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/[id]/quotation-actions.ts',
      'checkQuotationReceipt',
    ),
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ],
  [
    actionKey('apps/web/src/app/procurement/discovery/[id]/opening-actions.ts', 'checkRfqOpening'),
    { kind: 'UNAVAILABLE' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/aggregations/[id]/issue-actions.ts',
      'checkRfqIssue',
    ),
    null,
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/aggregations/[id]/issue-actions.ts',
      'loadRfqSuppliers',
    ),
    { kind: 'REFUSED' },
  ],
  [
    actionKey(
      'apps/web/src/app/procurement/discovery/quotation-status-actions.ts',
      'checkQuotationStatus',
    ),
    { kind: 'UNAVAILABLE' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'purchaseHistoryAction'),
    { kind: 'forbidden' },
  ],
]);
const NO_SESSION_REDIRECTS = new Map<string, { args: () => unknown[]; to: string }>([
  [
    actionKey('apps/web/src/app/activity-center/actions.ts', 'markNotificationRead'),
    { args: () => [new FormData()], to: '/login' },
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'findPurchasePoints'),
    { args: () => [new FormData()], to: '/login?returnTo=/rewards' },
  ],
  [
    actionKey('apps/web/src/app/assets/actions.ts', 'releaseUnresolvedAssetRegistration'),
    { args: () => [new FormData()], to: '/login?returnTo=/assets' },
  ],
  [
    actionKey('apps/web/src/app/drivers/actions.ts', 'releaseUnresolvedDriverCreation'),
    { args: () => [new FormData()], to: '/login?returnTo=/drivers' },
  ],
  [
    actionKey('apps/web/src/app/wallet/actions.ts', 'recheckTopUp'),
    { args: () => [new FormData()], to: '/login?returnTo=/wallet' },
  ],
  [
    actionKey('apps/web/src/app/wallet/actions.ts', 'releaseUnresolvedTopUp'),
    { args: () => ['WLT_1', new FormData()], to: '/login?returnTo=/wallet' },
  ],
  [
    actionKey('apps/web/src/app/projects/actions.ts', 'releaseUnresolvedCreate'),
    { args: () => [new FormData()], to: '/login?returnTo=/projects' },
  ],
  [
    actionKey('apps/web/src/app/projects/[id]/need-add-actions.ts', 'releaseUnresolvedNeed'),
    { args: () => ['PRJ_1', new FormData()], to: '/login?returnTo=%2Fprojects%2FPRJ_1' },
  ],
  [
    actionKey('apps/web/src/app/suppliers/supplier-actions.ts', 'reconcileSupplierWrite'),
    { args: () => [null, new FormData()], to: '/login?returnTo=%2Fsuppliers' },
  ],
  [
    actionKey('apps/web/src/app/procurement/demands/demand-actions.ts', 'releaseUnresolvedDemand'),
    { args: () => [new FormData()], to: '/login?returnTo=%2Fprocurement%2Fdemands' },
  ],
]);

const READ_CASES = EXPORTS.filter(({ key }) => NO_SESSION_READS.has(key));
it.each(READ_CASES)(
  '$label returns no private result without a session',
  async ({ key, value }) => {
    expect(await call(key, value as Action)).toEqual(NO_SESSION_READS.get(key));
  },
);
const REDIRECT_CASES = EXPORTS.filter(
  ({ key, value }) => NO_SESSION_REDIRECTS.has(key) && typeof value === 'function',
).map(({ key, label, value }) => ({ key, label, action: value as Action }));

/** Only stateful actions receive a previous state between their ids and the form. */
function actionArgs(key: string, action: Action): unknown[] {
  const form = new FormData();
  if (key === ORDER_REWARD_READ) return [{ kind: 'READY' }, form];
  if (key === SUPPLIER_CREDENTIAL_READ || key === SUPPLIER_QUALIFICATION_READ)
    return ['SUP_TEST', 'held-reference', form];
  if (key === SUPPLIER_REGISTRATION_READ) return ['held-reference', form];
  if (key === SUPPLIER_SUSPENSION_READ) return ['SUP_TEST', 'SUSPEND', 'held-reference', form];
  if (key === SUPPLIER_DECISION_READ) return ['SUP_TEST', 'A'.repeat(43), form];
  if (key === actionKey(INSURANCE_ACTIONS, 'submitInsuranceReview'))
    return ['ID_1', null, { kind: 'IDLE' }, form];
  const direct = directFormArgs(key, form);
  if (direct) return direct;
  if (action.length === 1) return [form];
  const ids = Array.from({ length: Math.max(0, action.length - 2) }, (_, i) => `ID_${i + 1}`);
  const previous =
    action ===
    ACTIONS['apps/web/src/app/procurement/discovery/[id]/quotation-actions.ts']?.submitQuotation
      ? null
      : { kind: 'IDLE' };
  return [...ids, previous, form];
}

async function withoutDispatch(action: Action, args: unknown[]): Promise<unknown> {
  const network = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected dispatch'));
  try {
    return await (action as (...args: unknown[]) => Promise<unknown>)(...args);
  } finally {
    const calls = network.mock.calls;
    network.mockRestore();
    expect(calls).toHaveLength(0);
  }
}

async function call(key: string, action: Action, args = actionArgs(key, action)): Promise<unknown> {
  try {
    return await withoutDispatch(action, args);
  } finally {
    expect(readCookie).toHaveBeenCalledWith(SESSION_COOKIE);
  }
}

beforeEach(() => {
  readCookie.mockClear();
  forwarded = new Headers();
});

// These malformed requests return the same private result as the valid calls
// above. Keep this early return separate from the missing-session assertions.
const DISCOVERY = 'apps/web/src/app/procurement/discovery';
it.each([
  [`${DISCOVERY}/[id]/cancel-actions.ts`, 'checkRfqCancel'],
  [`${DISCOVERY}/aggregations/[id]/issue-actions.ts`, 'checkRfqIssue'],
  [`${DISCOVERY}/quotation-status-actions.ts`, 'checkQuotationStatus'],
] as const)('%s %s rejects a previous state in place of its request', async (route, name) => {
  const action = ACTIONS[route]?.[name] as Action;
  expect(await withoutDispatch(action, [{ kind: 'IDLE' }, new FormData()])).toEqual(
    NO_SESSION_READS.get(actionKey(route, name)),
  );
  expect(readCookie).not.toHaveBeenCalled();
});

it.each(['NO_SESSION', 'SESSION_UNAVAILABLE'] as const)(
  'a held quotation stays unconfirmed when the receipt check returns %s',
  async (reason) => {
    if (reason === 'SESSION_UNAVAILABLE') forwarded.set(SESSION_STATE_HEADER, REFRESH_UNAVAILABLE);
    const route = `${DISCOVERY}/[id]/quotation-actions.ts`;
    const key = actionKey(route, 'checkQuotationReceipt');
    const action = ACTIONS[route]?.checkQuotationReceipt as Action;
    const held = { kind: 'UNCONFIRMED', correlationId: 'COR-TEST-1' };
    expect(await call(key, action, [held, ...actionArgs(key, action)])).toEqual({
      ...held,
      check: { kind: 'REFUSED', reason },
    });
  },
);

it('keeps an invalid finalization reference private when the session is missing', async () => {
  const route = `${DISCOVERY}/[id]/evaluation-actions.ts`;
  const action = ACTIONS[route]?.checkFinalization as Action;
  const held = { kind: 'UNCONFIRMED', correlationId: 'invalid reference' };
  expect(await call(actionKey(route, 'checkFinalization'), action, [held, new FormData()])).toEqual(
    {
      kind: 'UNCONFIRMED',
      correlationId: '-',
      status: 'UNAVAILABLE',
    },
  );
});

it('finds the server-action modules', () => {
  expect(MODULES.length).toBeGreaterThan(0);
});

it('has no server action in a test file: a production import could still reach it', () => {
  expect(
    DISCOVERED.inTestFiles.map((at) => `${at}: server actions are not allowed in test files`),
  ).toEqual([]);
});

it('has no basename with several compilable extensions in one directory', () => {
  // Jest and Next resolve `./actions` differently when both `actions.ts` and `actions.tsx` exist.
  expect(
    DISCOVERED.ambiguous.map((files) => `${files}: same basename, ambiguous resolution`),
  ).toEqual([]);
});

it('has no inline server action: a function-scoped directive is outside the cases', () => {
  // Message: move it to a 'use server' module.
  expect(DISCOVERED.inline).toEqual([]);
});

it('has a refusal case for exactly the (module, export) pairs discovery finds', () => {
  // Both sides are `actionKey` identities (tuples), never display text.
  expect([...coveredActions(DISCOVERED)].sort()).toEqual(
    [...CASES, ...READ_CASES, ...REDIRECT_CASES].map(({ key }) => key).sort(),
  );
});

it('reads the same export names from syntax as the module has at runtime', () => {
  for (const module of MODULES) {
    expect([module, DISCOVERED.exports[module]]).toEqual([
      module,
      Object.keys(ACTIONS[module]).sort(),
    ]);
  }
});

describe('export names (negative control)', () => {
  it('reads functions, consts, lists, defaults and re-exports, not types', () => {
    const source = [
      "'use server';",
      'export async function submitA() {}',
      'export const submitB = async () => {}, submitC = 1;',
      'const d = 1; const e = 2;',
      'export { d, e as submitE };',
      'export default async function () {}',
      'export type T = string; export interface I {}',
      "export type { U } from './u';",
      "export { f } from './f';",
      "export * as ns from './g';",
    ].join('\n');
    expect(exportedNames(source, 'x.ts')).toEqual(
      ['d', 'default', 'f', 'ns', 'submitA', 'submitB', 'submitC', 'submitE'].sort(),
    );
  });
  it('flags a star re-export, which no case can name', () => {
    expect(exportedNames("'use server';\nexport * from './g';\n", 'x.ts')).toEqual(['*']);
  });
});

describe('action identity (r5 F1)', () => {
  // The reviewer's collision: with a space-delimited key these two pairs were the same string.
  const COVERED = [
    'packages/contracts/src/collision.js',
    'submitX/build/probe.ts submitY',
  ] as const;
  const UNGATED = [
    'packages/contracts/src/collision.js submitX/build/probe.ts',
    'submitY',
  ] as const;

  it('gives two different pairs two different keys, whatever the characters', () => {
    expect(actionKey(...COVERED)).not.toBe(actionKey(...UNGATED));
    expect(actionKey('a/b.ts', 'submitX')).toBe('["a/b.ts","submitX"]');
    const pairs: Array<[string, string]> = [
      ['a b', 'c'],
      ['a', 'b c'],
      ['a"', ',"b'],
      ['a",', '"b'],
      ['a\\', 'b'],
      ['a', '\\b'],
    ];
    expect(new Set(pairs.map(([m, e]) => actionKey(m, e))).size).toBe(pairs.length);
  });

  it('does not let a covered alias vouch for another module’s ungated action', () => {
    const covered = new Set([actionKey(...COVERED)]);
    expect(covered.has(actionKey(...UNGATED))).toBe(false);
  });

  it('refuses the alias export name in discovery (static)', () => {
    const source =
      "'use server';\nconst gated = async () => {};\nexport { gated as 'submitX/build/probe.ts submitY' };\n";
    expect(() => exportedNames(source, 'collision.js')).toThrow(
      /not a plain identifier or default/,
    );
  });

  it('refuses the alias export name in the loaded module (runtime, the spec)', () => {
    expect(() => runtimeExports(COVERED[0], { [COVERED[1]]: () => undefined })).toThrow(
      /not a plain identifier or default/,
    );
  });

  it.each([
    ['a space', 'a b'],
    ['a slash', 'a/b'],
    ['a dot', 'a.b'],
    ['a hyphen', 'a-b'],
    ['a newline', 'a\nb'],
    ['a NUL', 'a\u0000b'],
    ['U+2028', 'a\u2028b'],
    ['an empty name', ''],
    ['a digit first', '1a'],
    ['a non-ASCII letter', 'caf\u00e9'],
    ['star', '*'],
  ])('refuses an export name with %s, statically and at runtime', (_name, name) => {
    expect(() => runtimeExports('a.ts', { [name]: 1 })).toThrow(/not a plain identifier/);
    expect(() =>
      exportedNames(`'use server';\nexport { x as ${JSON.stringify(name)} };`, 'a.ts'),
    ).toThrow(/not a plain identifier/);
  });

  it('accepts identifiers, $ and _, and default', () => {
    expect(
      runtimeExports('a.ts', { submitX: 1, _a$1: 2, default: 3 }).map((e) => e.exported),
    ).toEqual(['submitX', '_a$1', 'default']);
  });

  it('keeps ordinary module paths (separators, extensions, spaces) and refuses control characters', () => {
    expect(() => assertPlainModulePath('apps/web/src/a b/actions.ts')).not.toThrow();
    for (const bad of ['a\nb.ts', 'a\u0000b.ts', 'a\u2028b.ts', 'a\u007fb.ts', '']) {
      expect(() => assertPlainModulePath(bad)).toThrow(/control character/);
    }
  });

  it('shows a label with escapes, never raw control characters', () => {
    expect(actionLabel('a\nb', 'c')).toBe('"a\\nb" "c"');
    const raw = [...actionLabel('a\u2028b\u0085\u0000', 'c')].filter((ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    });
    expect(raw).toEqual([]);
  });
});

describe('discovery (negative control)', () => {
  const body = 'export async function submitDummy() { return { kind: "OK" }; }\n';
  it.each([
    ['a leading comment', `// wallet actions\n'use server';\n${body}`],
    ['a blank line first', `\n\n'use server';\n${body}`],
    ['double quotes', `"use server";\n${body}`],
    ['no semicolon', `'use server'\n${body}`],
    ['a block comment and tsx', `/* x */\n"use server"\n${body}`],
  ])('finds a module with %s', (_, source) => {
    expect(scanServerActions(source, 'x.tsx')).toEqual({
      fileLevel: expect.any(Number),
      inline: [],
    });
  });
  // r4 F1: the cooked value is `use server`; Next registers every spelling. One parser decodes them.
  const SPELLINGS: Array<[string, string]> = [
    ['an LF continuation', "'use ser\\\nver'"],
    ['a CR continuation', "'use ser\\\rver'"],
    ['a CRLF continuation', "'use ser\\\r\nver'"],
    ['a U+2028 continuation', "'use ser\\\u2028ver'"],
    ['a U+2029 continuation', "'use ser\\\u2029ver'"],
    ['an identity escape in server', "'use s\\erver'"],
    ['an identity escape in serve', "'use serv\\er'"],
    ['a hex escape', "'use s\\x65rver'"],
    ['a unicode escape', "'use \\u0073erver'"],
    ['a code point escape', "'use \\u{73}erver'"],
  ];
  it.each(SPELLINGS)('finds a file-level directive spelled with %s', (_, literal) => {
    expect(scanServerActions(`${literal};\n${body}`, 'x.ts').fileLevel).toBe(1);
  });
  it.each(SPELLINGS)('finds an inline directive spelled with %s', (_, literal) => {
    expect(
      scanServerActions(`export async function a() {\n${literal};\n}\n`, 'x.ts').inline,
    ).toEqual([2]);
  });
  it.each(SPELLINGS)(
    'reports a file spelled with %s: module, inline and test file',
    (_, literal) => {
      const repo = mkdtempSync(join(tmpdir(), 'discovery-'));
      try {
        const app = join(repo, 'apps/web');
        mkdirSync(join(repo, 'packages'), { recursive: true });
        mkdirSync(join(app, 'src/lib'), { recursive: true });
        writeFileSync(join(app, 'package.json'), '{"name":"w"}');
        writeFileSync(join(app, 'src/lib/mod.ts'), `${literal};\n${body}`);
        writeFileSync(
          join(app, 'src/lib/inline.ts'),
          `export async function a() {\n${literal};\n}\n`,
        );
        writeFileSync(join(app, 'src/lib/probe.test.ts'), `${literal};\n${body}`);
        const found = discoverServerActions(repo, app);
        expect(found.modules).toEqual(['apps/web/src/lib/mod.ts']);
        expect(found.exports['apps/web/src/lib/mod.ts']).toEqual(['submitDummy']);
        expect(found.inline).toEqual(['apps/web/src/lib/inline.ts:2']);
        expect(found.inTestFiles).toEqual(['apps/web/src/lib/probe.test.ts:1']);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    },
  );
  it('does not take a template literal or a parenthesised string for a directive', () => {
    expect(scanServerActions('`use server`;\n', 'x.ts').fileLevel).toBeNull();
    expect(scanServerActions("('use server');\n", 'x.ts').fileLevel).toBeNull();
  });
  it('finds an inline directive, with its line', () => {
    const source = `export async function a() {\n  "use server";\n  return 1;\n}\n`;
    expect(scanServerActions(source, 'x.ts')).toEqual({ fileLevel: null, inline: [2] });
  });
  it('does not take a string in the middle of a file for a directive', () => {
    expect(scanServerActions(`const a = 1;\n'use server';\n`, 'x.ts').fileLevel).toBeNull();
  });
});

it('covers every exported action through a refusal, a private read or a redirect', () => {
  // A `'use server'` export that is not exercised below would be an
  // unguarded write, so the exports and the cases must be the same set.
  expect(READ_CASES.map(({ key }) => key).sort()).toEqual([...NO_SESSION_READS.keys()].sort());
  const covered = new Set([...CASES, ...READ_CASES, ...REDIRECT_CASES].map(({ key }) => key));
  const uncovered = EXPORTS.filter(({ key }) => !covered.has(key)).map(({ label }) => label);
  expect(uncovered).toEqual([]);
  // A listed redirect that no longer exists is a stale entry, not a silent pass.
  expect(REDIRECT_CASES.map(({ key }) => key).sort()).toEqual(
    [...NO_SESSION_REDIRECTS.keys()].sort(),
  );
});

describe.each(REDIRECT_CASES)('$label', ({ key, action }) => {
  it('a request with no session is sent to sign in', async () => {
    const entry = NO_SESSION_REDIRECTS.get(key);
    // Exact message: `toThrow(string)` would also accept a longer URL.
    await expect(call(key, action, entry?.args())).rejects.toEqual(
      new Error(`NEXT_REDIRECT:${entry?.to}`),
    );
  });
});

it.each(['statement', 'breakdown'] as const)(
  'the %s lookup redirects to sign in without returning purchase details',
  async (intent) => {
    const route = 'apps/web/src/app/rewards/actions.ts';
    const action = ACTIONS[route]?.findPurchasePoints as Action;
    await expect(
      call(actionKey(route, 'findPurchasePoints'), action, [new FormData(), intent]),
    ).rejects.toEqual(new Error('NEXT_REDIRECT:/login?returnTo=/rewards'));
  },
);

describe.each(CASES)('$label', ({ key, action }) => {
  it('a request middleware marked "refresh unavailable": SESSION_UNAVAILABLE, not ended', async () => {
    forwarded.set(SESSION_STATE_HEADER, REFRESH_UNAVAILABLE);
    expect(await call(key, action)).toEqual(expectedSessionRefusal(key, 'SESSION_UNAVAILABLE'));
  });

  it('any other request with no session: NO_SESSION', async () => {
    // A receipt lookup redirects only on an ended session; an outage remains retryable.
    if (key === ORDER_REWARD_READ) {
      await expect(call(key, action)).rejects.toEqual(
        new Error('NEXT_REDIRECT:/login?returnTo=/rewards'),
      );
      return;
    }
    expect(await call(key, action)).toEqual(expectedSessionRefusal(key, 'NO_SESSION'));
  });
});
