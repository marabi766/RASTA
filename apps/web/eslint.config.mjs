import js from '@eslint/js';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
// The services' rule itself, not a copy: zod 4's `.default()` skips parsing;
// `.prefault()` is zod 3's (GHSA-mrhx-c7xc-m3w5, PR #444 r1 F2).
import noZodDefault from '../../scripts/no-zod-default-rule.mjs';
import zodCoercion from '../../scripts/zod-coercion-rule.mjs';
// The internal-token source boundary, restated with this config's own parser
// (PR #423 follow-up 1): the root config cannot be imported here.
import internalTokenSource from '../../scripts/internal-token-source-rule.mjs';
import { typedOrUntypedParser } from '../../scripts/internal-token-parser.mjs';
// Also the services' rule, not a copy: a module that sends a bearer token,
// cookie, API key or secret/grant form field must send it through
// credentialFetch, which refuses redirects (Q-155).
import credentialTransport from '../../scripts/internal-token-transport-rule.mjs';
// And the transport boundary: no raw HTTP primitive outside the audited
// transports, however it is reached (Q-155 Follow-up 1).
import rawHttpBoundary from '../../scripts/raw-http-boundary-rule.mjs';
// And the deadline boundary: no abort controller or abort-timer pairing outside
// the files that own one (#507 r2 F2). The portal's server and browser code
// made its own deadline once (session-refusal.ts), so it is not exempt.
import exchangeDeadline from '../../scripts/exchange-deadline-rule.mjs';
// One list of executable extensions for every raw-HTTP block (FU-074).
import { code } from '../../scripts/lint-extensions.mjs';

const internal = {
  rules: {
    transport: credentialTransport,
    'raw-http': rawHttpBoundary,
    'exchange-deadline': exchangeDeadline,
    'token-source': internalTokenSource,
  },
};

/**
 * The portal's lint rules.
 *
 * `jsx-a11y` is not advisory here. docs/16 § 16.9 commits this product to
 * WCAG 2.1 AA, and an accessibility rule that only warns is a rule that ships
 * broken markup — so the recommended set is raised to `error`.
 */
export default tseslint.config(
  { ignores: ['.next/**', 'coverage/**', 'next-env.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Jest's own plumbing is CommonJS and lives under `src` so that it is
    // linted rather than parked outside the tree to dodge the rules. Flat
    // config assumes ES modules, so these files declare what they actually are.
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { module: 'writable', require: 'readonly', __dirname: 'readonly' },
    },
  },
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { zod: { rules: { 'no-default': noZodDefault, 'coercion-boundary': zodCoercion } } },
    rules: { 'zod/no-default': 'error', 'zod/coercion-boundary': 'error' },
  },
  {
    // Every file this config lints; typed through tsconfig.json where it covers
    // the file, fail closed where it does not (.js/.mjs/.cjs).
    files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    languageOptions: { parser: typedOrUntypedParser(tseslint.parser) },
    plugins: { internal },
    rules: { 'internal/token-source': 'error' },
  },
  {
    // Test token factories only: specs and src/test plumbing.
    files: ['**/*.spec.{ts,tsx}', '**/*.test.{ts,tsx,mjs}', '**/test/**'],
    rules: { 'internal/token-source': 'off' },
  },
  {
    // Keep deployment parsing in one place across portal and discovery routes.
    files: [code('src/**/*')],
    ignores: ['src/server/province.ts', '**/*.spec.{ts,tsx}', '**/*.test.{ts,tsx}', 'src/test/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "Identifier[name=/^(RASTA_PROVINCE_PROFILE|parseProvinceProfile|loadProvinceProfile)$/], Literal[value='RASTA_PROVINCE_PROFILE']",
          message: 'Use provinceDiscoveryEnabled or provinceProfile from @/server/province.',
        },
      ],
    },
  },
  {
    // Production source only, as in the services: specs and test helpers
    // build credential sentinels against local fakes.
    files: [code('src/**/*'), 'next.config.mjs', 'upload-limit.cjs', 'discovery-pages.cjs'],
    ignores: ['**/*.spec.{ts,tsx}', 'src/test/**'],
    plugins: { internal },
    rules: {
      'internal/transport': 'error',
      'internal/raw-http': 'error',
      'internal/exchange-deadline': 'error',
    },
  },
  {
    files: ['next.config.mjs', 'upload-limit.cjs', 'discovery-pages.cjs'],
    languageOptions: { globals: { process: 'readonly' } },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    // Live suites aim at an endpoint the environment names, with real
    // credentials, as in the root config (PR #492 r2 F2).
    files: [code('**/*.live-spec')],
    plugins: { internal },
    rules: { 'internal/raw-http': 'error' },
  },
  {
    // The browser suite's helpers and specs send real credentials (the
    // Keycloak admin password, password grants, bearers) and signed storage
    // URLs: all of them, specs included, go through guardedFetch or the
    // request fixture that e2e/expect.ts guards (PR #492 r1 F2).
    files: [code('e2e/**/*')],
    plugins: { internal },
    rules: {
      'internal/transport': 'error',
      'internal/raw-http': ['error', { playwright: true }],
      'internal/exchange-deadline': 'error',
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    plugins: { 'jsx-a11y': jsxA11y, 'react-hooks': reactHooks },
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      ...Object.fromEntries(
        Object.keys(jsxA11y.configs.recommended.rules).map((rule) => [rule, 'error']),
      ),
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      // AGENTS.md § 3: no `console.log`. The portal has no structured logger of
      // its own yet, so the browser console is allowed only for real failures.
      'no-console': ['error', { allow: ['error'] }],
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
);
