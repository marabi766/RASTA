import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import exchangeDeadline from './scripts/exchange-deadline-rule.mjs';
import internalTokenTransport from './scripts/internal-token-transport-rule.mjs';
import internalTokenSource from './scripts/internal-token-source-rule.mjs';
import { typedOrUntypedParser } from './scripts/internal-token-parser.mjs';
import rawHttpBoundary from './scripts/raw-http-boundary-rule.mjs';
import noZodDefault from './scripts/no-zod-default-rule.mjs';
import zodCoercion from './scripts/zod-coercion-rule.mjs';
import { code } from './scripts/lint-extensions.mjs';

/**
 * The internal rules, one plugin object for every block that turns them on
 * (flat config refuses a plugin name defined twice with different objects).
 */
export const internalPlugin = {
  rules: {
    transport: internalTokenTransport,
    'raw-http': rawHttpBoundary,
    'token-source': internalTokenSource,
    'exchange-deadline': exchangeDeadline,
  },
};

/**
 * The internal-token source boundary (PR #423 follow-up 1): on every file ESLint
 * lints, typed through the file's own workspace project where one covers it.
 * Its only exceptions are named here and tested in
 * scripts/internal-token-source-workspace.test.mjs.
 */
export const INTERNAL_TOKEN_SOURCE = [
  {
    files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    languageOptions: { parser: typedOrUntypedParser(tseslint.parser) },
    plugins: { internal: internalPlugin },
    rules: {
      'internal/token-source': [
        'error',
        {
          allow: [
            // The E2E harness has no nest-common dependency: its transport sets
            // the header in send(), behind the same redirect hand guard, and its
            // token factory signs the wire format itself (src/internal.ts).
            { file: 'tests/e2e/src/http.ts', function: 'send', kinds: ['header'] },
            { file: 'tests/e2e/src/internal.ts', function: 'mintInternalToken', kinds: ['signer'] },
            // …and reads the secret by name from its environment (src/env.ts).
            { file: 'tests/e2e/src/env.ts', function: 'e2eConfig', kinds: ['signer'] },
            // The test-only signer the services' test factories use (PR #514); its
            // package is a devDependency only, which scripts/testing-dev-only.mjs
            // enforces in source, in the production dependency graph and in images.
            {
              file: 'packages/testing/src/internal-token.ts',
              function: 'mintTestInternalToken',
              kinds: ['signer'],
            },
            // The rule names the secret it refuses.
            {
              file: 'scripts/internal-token-source-rule.mjs',
              function: 'secretName',
              kinds: ['signer'],
            },
            // The transport rule lists the header among the credentials it
            // holds to a redirect-refusing transport (Q-155).
            {
              file: 'scripts/internal-token-transport-rule.mjs',
              function: 'credentialNames',
              kinds: ['header'],
            },
          ],
        },
      ],
    },
  },
  {
    // Test token factories: specs and test/ trees mint and send tokens to test
    // the services' guards. Nothing else is exempt.
    files: [
      '**/*.spec.{ts,tsx}',
      '**/*.int-spec.ts',
      '**/*.e2e-spec.ts',
      '**/*.test.{ts,tsx,mjs}',
      '**/test/**',
    ],
    rules: { 'internal/token-source': 'off' },
  },
];

/**
 * Root ESLint flat config for the Rasta monorepo.
 *
 * Workspaces re-export from here rather than redefining rules, so a rule
 * change lands everywhere at once. Two variants are exported: the default for
 * plain TypeScript, and `nestjs` for workspaces using dependency injection.
 */
const base = tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/src/generated/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    rules: {
      // `any` is a documented escape hatch, not a default. Justify each use.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-non-null-assertion': 'warn',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // A service must never reach into another service's source tree.
              group: ['**/services/*/src/**'],
              message:
                'Cross-service imports are forbidden. Communicate over REST or Kafka events, and share only via @rasta/* packages.',
            },
          ],
        },
      ],
    },
  },
  {
    // zod 4's `.default(value)` skips parsing `value`; `.prefault()` is zod 3's
    // `.default()` (GHSA-mrhx-c7xc-m3w5). Every route to the method is refused
    // — bracket, template, extraction, destructuring, call/apply/bind, Reflect
    // (PR #444 r1 F2); `apps/web/eslint.config.mjs` loads the same rule.
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { zod: { rules: { 'no-default': noZodDefault, 'coercion-boundary': zodCoercion } } },
    rules: { 'zod/no-default': 'error', 'zod/coercion-boundary': 'error' },
  },
  {
    // Root `scripts/` — CI checkers, verifiers and campaign tooling, plain Node
    // ESM run by `node scripts/x.mjs` or `node --test`. They are not services:
    // there is no bundler, no DOM, and no structured logger to reach for.
    //
    // Node globals are declared so `no-undef` still catches a real typo
    // instead of drowning in `process`/`Buffer`/`URL`.
    //
    // `no-console` exists to keep service output on the structured logger
    // (AGENTS.md § 3). A CLI's stdout/stderr *is* its interface — a checker
    // prints its verdict, CI captures it, a human reads it — so `log`, `info`,
    // `warn` and `error` are allowed here. `debug`, `trace`, `dir` and the rest
    // stay errors: they are leftovers, not output.
    files: [code('scripts/**/*')],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      'no-console': ['error', { allow: ['log', 'info', 'warn', 'error'] }],
    },
  },
  {
    // Workspaces re-export this config, so paths must match from their cwd too.
    // Every executable extension (scripts/lint-extensions.mjs, FU-074).
    files: [code('**/src/**/*'), code('**/dev/**/*'), code('**/prisma/**/*'), code('scripts/**/*')],
    ignores: [
      '**/*.spec.ts',
      '**/*.test.ts',
      '**/*.test.mjs',
      '**/*.int-spec.ts',
      '**/*.e2e-spec.ts',
      '**/test/**',
      // Test-only helpers too: child-process fixtures and fakes, never deployed.
      '**/__tests__/**',
    ],
    plugins: { internal: internalPlugin },
    // Two layers (Q-155). `raw-http` is the boundary: outside the audited
    // transports (AUDITED_TRANSPORTS in the rule) no raw HTTP primitive at all,
    // however it is reached. `transport` is the second layer: a module that
    // spells a credential must name the redirect-refusing transport.
    // `exchange-deadline` keeps the abort timer in the shared boundary (#507). The
    // rule exempts that one file by its exact canonical repository path
    // (SHARED_BOUNDARY): no config override by suffix, so a same-named file in
    // another workspace is checked like any other (#536 r1 F2).
    rules: {
      'internal/transport': 'error',
      'internal/raw-http': 'error',
      'internal/exchange-deadline': 'error',
    },
  },
  ...INTERNAL_TOKEN_SOURCE,
  {
    // Login assets execute in the browser, including files with test-like names.
    files: [code('infrastructure/docker/keycloak/themes/**/*')],
    languageOptions: { globals: globals.browser },
    plugins: { internal: internalPlugin },
    rules: { 'internal/raw-http': 'error', 'internal/transport': 'error' },
  },
  {
    files: ['infrastructure/public-site/*.js'],
    // Both app entry points already declare their own browser globals inline.
    ignores: ['infrastructure/public-site/app.js', 'infrastructure/public-site/app.test.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    // admin.html loads the classic admin.js script before studio.js.
    files: ['infrastructure/public-site/studio.js'],
    languageOptions: { globals: { tab: 'readonly', loaded: 'readonly' } },
  },
  {
    // Live suites aim at an endpoint the environment names (KEYCLOAK_URL), with
    // real credentials — an admin password grant, an admin bearer — so they get
    // the boundary too (PR #492 r2 F2): they send through guardedFetch, or
    // globalFetchStub when they replace the global (@rasta/testing).
    files: [code('**/*.live-spec')],
    plugins: { internal: internalPlugin },
    rules: { 'internal/raw-http': 'error' },
  },
  {
    // @rasta/config's URL reader is plain CommonJS so the scripts can import
    // it before any build (url-reader.js); Node's CommonJS globals apply.
    files: [
      '**/src/url-reader.js',
      '**/src/command-failure.js',
      '**/src/credential-environment.js',
      'infrastructure/public-site/*.cjs',
    ],
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
  },
  {
    files: ['**/*.spec.ts', '**/*.e2e-spec.ts', '**/*.int-spec.ts', '**/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
);

export default base;

/**
 * Config for workspaces that use NestJS dependency injection.
 *
 * `consistent-type-imports` and Nest DI are in direct conflict. Nest resolves
 * constructor dependencies from the `design:paramtypes` metadata TypeScript
 * emits, so a parameter's type annotation is simultaneously its injection
 * token. Rewriting those imports to `import type` elides the binding and DI
 * silently resolves to `undefined` at runtime — the exact failure that took a
 * debugging session to find when tsx (esbuild) dropped the same metadata.
 *
 * A linter should not be able to introduce a runtime failure, so the rule is
 * off wherever DI is in play. It stays on in `packages/`, which have none.
 */
export const nestjs = [
  ...base,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'off',
    },
  },
];
