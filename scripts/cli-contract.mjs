// -----------------------------------------------------------------------------
// The command-line contract (#385 r6, Codex PR-385 r5 F2).
//
// Configuration that carries a secret or says where to connect arrives through
// the environment, never on the command line: that is what lets a script
// repeat its arguments, and keeps them out of `ps`. This file says it
// explicitly, per file, rather than guessing from option names:
//
//   accepts      the options the file reads from its own command line, each
//                with the kind of value it takes (VALUE_KINDS — a closed set
//                with no URL and no credential in it);
//   positionals  what its positional arguments are, by kind;
//   other        every other string it spells like an option: options it
//                passes to another program (psql, docker, git, jest), and
//                strings that only look like one (a `-service` suffix, a CSS
//                variable). Reading one of them from its own command line
//                would be a new accepted option, and belongs in `accepts`.
//
// url-parsing-guard.test.mjs holds every scanned file to it: a file that reads
// its command line or spells an option must be listed here, with exactly the
// options it spells; an accepted option may not be named like a credential
// (`namesCredential`); a listed file that no longer matches is stale.
//
// Echoing: a refusal repeats a value only after it matched its closed list
// (a service of EXPECTED, a topic of topics.txt, an option of the switch);
// anything else is refused by the option's name or the argument's position.
// config-disclosure.test.mjs runs the CLIs that echoed one with sentinels.
// -----------------------------------------------------------------------------

/** What an accepted option or positional takes. None is a URL or a credential. */
export const VALUE_KINDS = Object.freeze({
  switch: 'takes no value',
  integer: 'digits, range-checked; refused by name otherwise',
  enum: 'one of a closed list the script holds; refused by name otherwise',
  identifier: 'checked against a pattern or a closed list; refused by name otherwise',
  sha: 'a full commit id (40 hex digits), checked',
  topic: 'a Kafka topic, matched against topics.txt; refused by name otherwise',
  path: 'a file or directory the operator chose; read, never repeated',
  forwarded: 'passed, unread and unprinted, to another program (prisma, jest)',
  script: "process.argv[1], the script's own path: only compared, never printed",
});

/** Options passed to another program whose name looks like a credential's, and why each is not one. */
export const OTHER_NAMED_LIKE_CREDENTIALS = Object.freeze({
  '--no-password': 'PostgreSQL client switch disabling password prompts, takes no value',
  '--restrict-key':
    "pg_dump/psql's \\restrict key: a random value the drill generates per dump, not configuration",
  '--passWithNoTests': "jest's option: `pass` as in a passing run",
  '--add-host': 'docker run options the Dockerfile-pins check recognises in files, never passed',
  '--host': 'docker CLI options the Dockerfile-pins check recognises in files, never passed',
});

const PRETTIER = ['--parser', '--stdin-filepath'];

/** @type {Readonly<Record<string, { accepts?: Record<string, string>, positionals?: string[], other?: string[] }>>} */
export const CLI_CONTRACT = Object.freeze({
  'scripts/economic-coverage.mjs': {
    positionals: ['enum'],
    other: [
      '--listTests',
      '--json',
      '--runInBand',
      '--coverage',
      '--shard',
      '--coverageThreshold',
      '--coverageReporters',
      '--coverageDirectory',
      '--outputFile',
      '--reporters',
    ],
  },
  // --- apps -----------------------------------------------------------------
  'apps/web/e2e/contract-fixture.ts': { other: ['-X', '-f', '-q', '-v'] },
  'apps/web/e2e/economic-fixture.ts': { other: ['-r'] },
  // Node preloads the test harness. The fixture selects an owner and an action.
  'apps/web/e2e/fixtures/credited-return.ts': {
    positionals: ['enum', 'enum'],
    other: ['-e', '-r', '-service'],
  },
  'apps/web/e2e/sealed-quotation.fixture.mjs': { positionals: ['enum'] },
  // The launcher that starts each Playwright server and proves it is the port's only holder
  // (TASK 325): one port argument, checked as an integer in range. `ss` and `ps` options name
  // the listening sockets and the process tree.
  'apps/web/e2e/own-server.mjs': {
    positionals: ['integer'],
    other: ['-A', '-H', '-ltnp', '-o', '-p'],
  },
  // The build's preload puts itself into every child's NODE_OPTIONS / execArgv (`--require`);
  // it reads no command line.
  'apps/web/scripts/capture-next-config.cjs': { other: ['--require'] },
  'apps/web/scripts/build-supervisor.mjs': { other: ['-axo'] },
  'apps/web/src/app/rewards/rules/ParticipationRuleForm.tsx': { other: ['-label'] },
  'apps/web/src/app/wallet/reconciliation/RequeueForm.tsx': { other: ['-label'] },
  // Test helper of the build-binding specs: runs the build scripts in a child Node.
  'apps/web/src/test/build-scripts.ts': { other: ['--input-type', '-axo', '-e'] },
  'apps/web/src/test/procurement/rfq-loopback.integration.ts': { other: ['-r'] },
  'apps/web/src/ui/form/JalaliDateInput.tsx': { other: ['-day', '-month', '-time', '-year'] },

  // --- packages: test fixtures run by their specs ----------------------------
  // The stock-zod oracle's build child (PR #444 r4): its input arrives on stdin.
  'packages/contracts/src/common/__tests__/zod-stock-oracle.ts': { other: ['--no-warnings', '-e'] },
  'packages/nest-common/src/__tests__/correlated-logs.fixture.ts': {
    positionals: ['path', 'enum'],
  },
  'packages/nest-common/src/__tests__/otel-log-stream.fixture.ts': { positionals: ['path'] },
  'packages/nest-common/src/consumer/event-consumer.ts': { other: ['-service'] },
  'packages/observability/src/__tests__/diagnostics.fixture.ts': { positionals: ['enum'] },
  'packages/observability/src/__tests__/exporter-selection.fixture.ts': { positionals: ['enum'] },
  'packages/observability/src/__tests__/telemetry-boundary.fixture.ts': {
    positionals: ['enum', 'identifier'],
  },

  // --- scripts ----------------------------------------------------------------
  // A Git revision is resolved to a verified commit id; raw input is never echoed.
  'scripts/prepush-parity.mjs': { accepts: { '--base': 'identifier' }, positionals: [] },
  'scripts/prepush-scope.mjs': { accepts: { '--base': 'identifier' }, positionals: [] },
  // FU-093: classifies `pnpm install --frozen-lockfile`, `pnpm --filter|--dir <workspace> run
  // <script>` and `node --test` in CI steps and root scripts to derive the projected package.json;
  // does not read process.argv.
  'scripts/prepush-parity-lib.mjs': { other: ['--dir', '--filter', '--frozen-lockfile', '--test'] },
  'scripts/prepush-scope-lib.mjs': {
    other: [
      '--cached',
      '--dry',
      '--end-of-options',
      '--exclude-standard',
      '--name-only',
      '--no-renames',
      '--others',
      '--verify',
      '-z',
    ],
  },
  'scripts/aggregation-campaign-accounting.mjs': {
    accepts: { '--reports-manifest': 'path' },
    positionals: ['path'],
  },
  'scripts/aggregation-campaign-image-cohort.mjs': {
    accepts: { '--reports-manifest': 'path' },
    positionals: ['path', 'path'],
  },
  'scripts/aggregation-campaign-log-recovery.mjs': {
    accepts: { '--logs-manifest': 'path', '--output-dir': 'path' },
    positionals: ['path'],
  },
  'scripts/aggregation-campaign-preflight.mjs': { positionals: ['path', 'path', 'path'] },
  'scripts/aggregation-campaign-retrieval-comparison.mjs': {
    positionals: ['path'],
    accepts: {
      '--artifacts': 'path',
      '--artifacts-manifest': 'path',
      '--fallback': 'path',
      '--fallback-manifest': 'path',
    },
  },
  // Static workflow inspection only; this library does not read process.argv.
  'scripts/check-unit-step-concurrency-lib.mjs': {
    other: [
      '--adjustment',
      '--aggregate-output',
      '--allow-build',
      '--arg-file',
      '--cache',
      '--cache-dir',
      '--chdir',
      '--concurrency',
      '--conditions',
      '--cwd',
      '--delimiter',
      '--dir',
      '--enable-source-maps',
      '--env-file',
      '--eof',
      '--eval',
      '--exit',
      '--filter',
      '--force',
      '--foreground',
      '--if-present',
      '--ignore-environment',
      '--import',
      '--interactive',
      '--kill-after',
      '--loader',
      '--max-args',
      '--max-chars',
      '--max-lines',
      '--max-procs',
      '--no',
      '--no-cache',
      '--no-install',
      '--no-run-if-empty',
      '--no-warnings',
      '--null',
      '--package',
      '--parallel',
      '--preserve-status',
      '--print',
      '--recursive',
      '--replace',
      '--reporter',
      '--require',
      '--shell-mode',
      '--signal',
      '--silent',
      '--stream',
      '--trace-warnings',
      '--unset',
      '--verbose',
      '--workspace-concurrency',
      '--workspace-root',
      '--workspace-root-dir',
      '--yes',
      '-C',
      '-E',
      '-F',
      '-I',
      '-L',
      '-P',
      '-V',
      '-a',
      '-c',
      '-d',
      '-e',
      '-i',
      '-k',
      '-l',
      '-n',
      '-p',
      '-r',
      '-s',
      '-t',
      '-u',
      '-v',
      '-w',
      '-x',
      '-y',
    ],
  },
  // psql's own options, for the connection sampler; it reads none from its command line.
  'scripts/ci-pg-connections-watch.mjs': { other: ['-A', '-F', '-X', '-c', '-t'] },
  // The campaign workflow's own command line, checked as text in a workflow file.
  'scripts/aggregation-campaign-workflow-lib.mjs': { other: ['--pairs', '--slot'] },
  'scripts/aggregation-campaign-workflow.mjs': { positionals: ['path'] },
  'scripts/aggregation-evidence-lib.mjs': {
    accepts: { '--calibrate': 'switch', '--pairs': 'integer', '--slot': 'integer' },
    positionals: ['path'],
    other: [
      '--json',
      '--passWithNoTests',
      '--runInBand',
      '--selectProjects',
      '--testNamePattern',
      '-P',
      '-T',
      '-c',
      '-f',
      '-j',
      '-n',
      '-t',
    ],
  },
  'scripts/aggregation-evidence.mjs': {
    positionals: ['path'],
    other: [
      '--format',
      '--name',
      '--network',
      '--rm',
      '--signal',
      '-A',
      '-X',
      '-c',
      '-e',
      '-f',
      '-i',
      '-q',
      '-t',
      '-v',
    ],
  },
  // `git ls-files -co --exclude-standard -z`, `check-ignore --no-index -z --stdin`, `init -q --bare`, `--literal-pathspecs`: the one listing.
  'scripts/authored-source-inventory.cjs': {
    other: [
      '--bare',
      '--cached',
      '--deleted',
      '--exclude-standard',
      '--literal-pathspecs',
      '--no-index',
      '--others',
      '--stdin',
      '-C',
      '-c',
      '-q',
      '-z',
    ],
  },
  'scripts/backup-restore-drill-lib.mjs': {
    other: ['--encoding', '--format', '--quote-all-identifiers', '--schema-only', '-service'],
  },
  'scripts/backup-restore-drill-summary.mjs': {
    positionals: [],
    accepts: { '--report': 'path', '--exit-code': 'integer', '--progress': 'path' },
  },
  'scripts/backup-restore-drill-scope.mjs': {
    positionals: [],
    accepts: { '--gate': 'switch' },
    other: ['--name-only', '--no-renames', '-z'],
  },
  'scripts/backup-restore-drill-main.mjs': {
    positionals: [],
    accepts: {
      '--report': 'path',
      '--cleanup-from': 'path',
      '--province-fixtures': 'path',
      '--trusted-manifests': 'path',
      '--province-fault': 'enum',
      '--province-planned-rollback': 'switch',
    },
    other: [
      '--concurrency',
      '--create',
      '--exit-on-error',
      '--file',
      '--filter',
      '--help',
      '--project-name',
      '--quiet',
      '--restrict-key',
      '--timeout',
      '--version',
      '--volumes',
      '--wait',
      '--wait-timeout',
      '-Fc',
      '-qAt',
      '-source',
      '-U',
      '-X',
      '-a',
      '-d',
      '-i',
      '-q',
      '-v',
    ],
  },
  // psqlRows (#540 r2 R2-2): the check's one way to run psql.
  'scripts/check-db-runtime-privileges-lib.mjs': { other: ['-X', '-d', '-q', '-tA', '-v'] },
  // Docker command lines read from Dockerfiles and compose files, never run.
  'scripts/check-dockerfile-pins-lib.mjs': {
    other: [
      '--compress-program',
      '--config',
      '--context',
      '--debug',
      '--file',
      '--host',
      '--log-level',
      '--output',
      '--tls',
      '--tlsverify',
      '-D',
      '-H',
      '-c',
      '-eq',
      '-f',
      '-ge',
      '-gt',
      '-l',
      '-le',
      '-lt',
      '-ne',
      '-r',
      '-v',
    ],
  },
  'scripts/check-grafana-dashboard.mjs': { positionals: [], accepts: { '--root': 'path' } },
  'scripts/check-kafka-credential-scope.mjs': { other: ['-service'] },
  'scripts/check-kafka-topic-limits.mjs': { positionals: ['path'] },
  'scripts/check-keycloak-dev-realm-lib.mjs': { other: ['--import-realm'] },
  'scripts/check-local-postgres-config.mjs': { positionals: [], accepts: { '--file': 'path' } },
  'scripts/check-service-boundaries.mjs': { positionals: [], accepts: { '--root': 'path' } },
  'scripts/check-test-phases.mjs': { positionals: ['script'] },
  'scripts/ci-image-matrix.mjs': { other: ['--run'] },
  // FU-334: the `docker run` option table, moved here from check-dockerfile-pins-lib.mjs: read, never run.
  'scripts/ci-shell-policy-lib.mjs': {
    other: [
      '--add-host',
      '--all-tags',
      '--cap-add',
      '--cap-drop',
      '--cpus',
      '--detach',
      '--device',
      '--entrypoint',
      '--env',
      '--env-file',
      '--health-cmd',
      '--hostname',
      '--init',
      '--interactive',
      '--label',
      '--memory',
      '--mount',
      '--name',
      '--net',
      '--network',
      '--platform',
      '--publish',
      '--pull',
      '--quiet',
      '--read-only',
      '--restart',
      '--rm',
      '--security-opt',
      '--shm-size',
      '--tmpfs',
      '--tty',
      '--ulimit',
      '--user',
      '--volume',
      '--workdir',
      '-a',
      '-d',
      '-e',
      '-h',
      '-i',
      '-it',
      '-l',
      '-m',
      '-p',
      '-q',
      '-t',
      '-u',
      '-v',
      '-w',
    ],
  },
  // FU-092: the shell options the shared shell reader accepts as inert (a shell option, never a command line).
  'scripts/ci-shell-text-lib.mjs': {
    other: ['--login', '--noediting', '--noprofile', '--norc', '--posix'],
  },
  'scripts/ci-integration-split-lib.mjs': { other: ['--filter', '--noprofile', '--norc', '-eo'] },
  'scripts/ci-migration-reversibility-lib.mjs': { other: ['--noprofile', '--norc', '-eo'] },
  // Task 312: the quality-job guard READS the options of the node/pnpm commands it checks; it has no command line.
  // FU-077: and the argument shapes of the tools it reads as inert (prettier, tsc, jest).
  'scripts/ci-node-test-timeouts-lib.mjs': {
    other: [
      '--check',
      '--enable-source-maps',
      '--filter',
      '--frozen-lockfile',
      '--import',
      '--noEmit',
      '--no-warnings',
      '--passWithNoTests',
      '--require',
      '--selectProjects',
      '--test',
      '--test-timeout',
      '-p',
    ],
  },
  // FU-335: takes no arguments and refuses any.
  'scripts/ci-playwright-version.mjs': { positionals: [] },
  // Fixed curl/tar flags; the installer accepts only a mode and reviewed tool name.
  'scripts/ci-tool-download.mjs': {
    positionals: ['enum', 'enum'],
    other: [
      '--connect-timeout',
      '--fail',
      '--location',
      '--max-time',
      '--output',
      '--proto',
      '--proto-redir',
      '--show-error',
      '--silent',
      '--write-out',
      '-C',
      '-xzf',
    ],
  },
  // Trivy's own options, passed to the pinned trivy binary (download and canary
  // scan), and zstd's (-q -T0 -c to pack; -q -d -c --memory to unpack).
  'scripts/ci-trivy-db-lib.mjs': {
    other: [
      '--cache-backend',
      '--cache-dir',
      '--db-repository',
      '--download-db-only',
      '--format',
      '--memory',
      '--no-progress',
      '--offline-scan',
      '--quiet',
      '--scanners',
      '--skip-db-update',
      '--skip-java-db-update',
      '--timeout',
      '-T0',
      '-c',
      '-d',
      '-q',
    ],
  },
  // fetch|check|pack|unpack; directories and the archive file (path); the
  // producer key of `check` (trivy-db-<run>-<attempt>).
  'scripts/ci-trivy-db.mjs': { positionals: ['enum', 'path', 'identifier'] },
  // Shared inventory passes Git -z and compares an ESLint directive kind; it reads no argv.
  'scripts/source-inventory.mjs': { other: ['-disable-next-line', '-z'] },
  'scripts/container-scope-proof.mjs': {
    other: ['--test', '--test-name-pattern', '--test-reporter'],
  },
  'scripts/container-scope.mjs': {
    positionals: [],
    accepts: { '--all': 'switch', '--base': 'sha', '--run': 'switch' },
    other: ['--name-only', '--no-renames', '-C', '-e', '-z'],
  },
  'scripts/database-services.mjs': { other: ['-service'] },
  // Jest/pnpm command lines inspected as source text; this module reads no process argv.
  'scripts/disclosure-jest-launches.mjs': {
    other: [
      '--coverage',
      '--shard',
      '--filter',
      '--json',
      '--project',
      '--runInBand',
      '--selectProjects',
      '--workspace',
      '-F',
      '-w',
    ],
  },
  'scripts/disposable-broker.mjs': { positionals: ['script'] },
  'scripts/infra-preflight-lib.mjs': { other: ['-service'] },
  'scripts/kafka-init-gate.mjs': {
    positionals: ['enum'],
    other: ['--all', '--quiet', '--format', '-d'],
  },
  'scripts/kafka-acl.mjs': { accepts: { '--profile': 'enum' }, positionals: ['enum'] },
  'scripts/kafka-outbox-tables.mjs': { positionals: ['script'] },
  // `temporal workflow` options; the address is TEMPORAL_ADDRESS's, never an argument here.
  // It reads argv only to refuse any argument at all (#673 r1 F2). psql's switches read the
  // open call records (FU-221); its connection is DATABASE_URL_MARKETPLACE's, never an argument.
  'scripts/marketplace-saga-drain-check.mjs': {
    positionals: [],
    other: [
      '-A',
      '-X',
      '-f',
      '-q',
      '-t',
      '-v',
      '--no-json-shorthand-payloads',
      '--address',
      '--namespace',
      '--output',
      '--query',
      '--run-id',
      '--task-queue',
      '--workflow-id',
    ],
  },
  'scripts/outbox-b2-backfill.mjs': { positionals: [] },
  'scripts/outbox-b2-lib.mjs': {
    accepts: {
      '--all': 'switch',
      '--apply': 'switch',
      '--batch-size': 'integer',
      '--dry-run': 'switch',
      '--max-batches': 'integer',
      '--service': 'identifier',
      '--vacuum-every': 'integer',
    },
  },
  'scripts/outbox-b2-vacuum.mjs': {
    positionals: [],
    accepts: { '--all': 'switch', '--service': 'identifier' },
  },
  'scripts/prisma-generate.mjs': { positionals: [], accepts: { '--schema': 'path' } },
  // FU-334: options of the pnpm, npm and docker command lines the guard READS; it runs none.
  'scripts/prisma-lifecycle-suppression-lib.mjs': {
    other: ['--audit-level', '--entrypoint', '--prod', '-g', '-v'],
  },
  'scripts/prisma.mjs': { positionals: ['forwarded'], other: ['--schema', '--stdin'] },
  'scripts/progress.mjs': { positionals: ['enum'] },
  'scripts/province-build-digest.mjs': { positionals: ['path'], other: ['-service'] },
  'scripts/province-bundle.mjs': {
    positionals: ['path', 'path'],
    accepts: { '--reviewed': 'switch' },
    other: ['-service'],
  },
  // Restore modes consume stdin alone. Dump modes also require a directory.
  'scripts/province-bundle-plan.mjs': {
    positionals: [],
    accepts: {
      '--check-restore-targets': 'switch',
      '--create-restore-manifest': 'switch',
      '--check-restore-manifest': 'switch',
      '--create-dump-manifest': 'path',
      '--check-dump-manifest': 'path',
    },
  },
  'scripts/province-change-plan.mjs': { positionals: [] },
  'scripts/province-integration-inputs.mjs': {
    positionals: ['sha', 'sha'],
    other: [
      '--disambiguate',
      '--name-only',
      '--no-ext-diff',
      '--no-renames',
      '--no-replace-objects',
      '--no-textconv',
      '--verify',
      '-t',
      '-z',
    ],
  },
  'scripts/province-offline-recovery.mjs': { other: ['-restored'] },
  // Options for the planner, PostgreSQL clients and git, plus directory suffixes.
  'scripts/province-restore-drill.mjs': {
    other: [
      '--check-dump-manifest',
      '--check-restore-manifest',
      '--exit-on-error',
      '--format',
      '--no-acl',
      '--no-owner',
      '--no-password',
      '--no-tablespaces',
      '--single-transaction',
      '--template',
      '-U',
      '-X',
      '-d',
      '-i',
      '-qAt',
      '-restored',
      '-v',
      '-w',
    ],
  },
  'scripts/province-rollback-drill.mjs': {
    positionals: [],
    accepts: { '--offline-recovery': 'switch' },
    other: ['--check', '--no-replace-objects', '--verify', '-stage'],
  },
  // Replaces argv with the fixed Next.js start command when launching the web bundle.
  'scripts/province-start.mjs': {
    positionals: [],
    accepts: { '--check': 'switch' },
    other: ['--port', '-service'],
  },
  // The name of a DATABASE_URL_* variable, never its value, then the few flags it passes on to psql.
  'scripts/psql-prisma-url.mjs': {
    positionals: ['identifier', 'forwarded'],
    other: ['--file', '--set', '-c', '-f', '-v'],
  },
  'scripts/replay-dlq-lib.mjs': {
    accepts: {
      '--allow-stale': 'identifier',
      '--check-marker': 'identifier',
      '--dlq': 'topic',
      '--event-id': 'identifier',
      '--execute': 'switch',
      '--expect-count': 'integer',
      '--from-offset': 'integer',
      '--max': 'integer',
      '--offset': 'integer',
      '--partition': 'integer',
      '--replayed-at': 'identifier',
      '--report': 'path',
      '--to-offset': 'integer',
      '--topic': 'topic',
    },
  },
  'scripts/replay-dlq.mjs': { positionals: [], accepts: { '--check-marker': 'identifier' } },
  'scripts/run-test-phases.mjs': { positionals: ['enum', 'forwarded'] },
  'scripts/runtime-preflight.e2e.mjs': { positionals: ['enum', 'enum'] },
  'scripts/service-env-withheld-base.mjs': {
    positionals: ['script'],
    other: ['--depth', '--no-tags', '--quiet', '--verify'],
  },
  // `git -C <root> ls-files | check-ignore -q --no-index`: is a vanished generated path ignored?
  'scripts/testing-dev-only-source.mjs': { other: ['--no-index', '-C', '-q'] },
  'scripts/testing-dev-only.mjs': {
    // `image <ref>` | `tree <dir> <entry>`: each checked against IMAGE_REF or
    // REPO_PATH before any use.
    positionals: ['enum', 'identifier', 'identifier'],
    other: [
      '--depth',
      '--exclude',
      '--json',
      '--no-same-owner',
      '--no-same-permissions',
      '--output',
      '--prod',
      '--recursive',
      '-C',
      '-xf',
    ],
  },
  // FU-118: the stall watchdog READS process.execArgv for --test to know it runs in the
  // node --test runner (parent); it has no command line.
  'scripts/test-stall-watchdog.mjs': { other: ['--test'] },
  'scripts/test-phases-lib.mjs': {
    accepts: { '--calibrate': 'switch', '--pairs': 'integer' },
    other: [
      '--passWithNoTests',
      '--runInBand',
      '--selectProjects',
      '--shard',
      '--testNamePattern',
      '--verbose',
    ],
  },
  'scripts/verify-audit-correction-command-migration.mjs': {
    positionals: [],
    accepts: { '--schema': 'identifier' },
    other: ['--stdin'],
  },
  'scripts/verify-grafana-dashboard-isolation-lib.mjs': { other: ['--internal'] },
  'scripts/verify-grafana-dashboard-live.mjs': {
    positionals: ['script'],
    other: [
      '--attach',
      '--cap-drop',
      '--config.file',
      '--filter',
      '--format',
      '--name',
      '--network',
      '--network-alias',
      '--pull',
      '--read-only',
      '--security-opt',
      '--tail',
      '--user',
      '-a',
      '-d',
      '-e',
      '-f',
      '-v',
      '-w',
    ],
  },
  'scripts/verify-migration-reversible-lib.mjs': {
    other: ['--file', '--single-transaction', '-At', '-X', '-c', '-q', '-v'],
  },
  'scripts/verify-migration-reversible.mjs': {
    accepts: { '--schema': 'identifier' },
    positionals: ['identifier'],
    other: ['--rolled-back', '--stdin'],
  },
  'scripts/verify-outbox-claim-migration.mjs': {
    accepts: { '--in-place': 'switch', '--schema': 'identifier' },
    positionals: ['identifier'],
    other: ['--stdin', '-service'],
  },
  'scripts/verify-security-event-outbox-migration.mjs': {
    positionals: [],
    accepts: { '--schema': 'identifier' },
    other: ['--stdin'],
  },
  'scripts/verify-seed-guard.mjs': {
    positionals: [],
    accepts: { '--with-database': 'switch' },
    other: ['--filter', '-X', '-c', '-tA', '-v'],
  },
  'scripts/verify-test-independence.mjs': {
    accepts: { '--project': 'identifier' },
    positionals: ['path', 'forwarded'],
    other: ['--json', '--runInBand', '--selectProjects', '-t'],
  },

  // --- services ---------------------------------------------------------------
  'services/analytics-service/src/openapi/document.ts': { other: PRETTIER },
  'services/analytics-service/test/migration-helpers.ts': { other: ['--input-type', '-e'] },
  'services/asset-service/src/insurance/drain-check.cli.ts': { positionals: [] },
  'services/asset-service/src/insurance/reproject.args.ts': {
    accepts: {
      '--dry-run': 'switch',
      '--organization': 'identifier',
      '--page-size': 'integer',
      '--reissue': 'switch',
    },
  },
  'services/asset-service/src/insurance/reproject.cli.ts': { positionals: [] },
  'services/asset-service/src/outbox/flush.cli.ts': {
    positionals: [],
    accepts: { '--max-seconds': 'integer' },
  },
  'services/construction-service/src/openapi/document.ts': { other: PRETTIER },
  'services/contract-service/src/openapi/document.ts': { other: PRETTIER },
  // Kafka client ID suffix for the purchase reward consumer.
  'services/economic-service/src/app.module.ts': { other: ['-purchase-reward'] },
  'services/economic-service/test/portal-history.ts': { positionals: ['enum'] },
  'services/economic-service/test/reward-pending-writer.fixture.ts': { positionals: ['path'] },
  'services/economic-service/src/transaction/resolved-dispute-backfill.cli.ts': {
    positionals: [],
  },
  'services/economic-service/src/transaction/resolved-dispute-backfill.ts': {
    accepts: {
      '--after': 'identifier',
      '--apply': 'switch',
      '--batch-size': 'integer',
      '--lock-timeout-ms': 'integer',
      '--max-batches': 'integer',
      '--statement-timeout-ms': 'integer',
    },
  },
  'services/fleet-service/src/fleet/clear-transferred.args.ts': {
    accepts: {
      '--dry-run': 'switch',
      '--include-unknown-generation': 'switch',
      '--organization': 'identifier',
      '--page-size': 'integer',
    },
  },
  'services/fleet-service/src/fleet/clear-transferred.cli.ts': { positionals: [] },
  'services/fleet-service/src/fleet/drain-check.cli.ts': { positionals: [] },
  'services/maintenance-service/src/maintenance/meter-reconcile.cli.ts': { positionals: [] },
  'services/maintenance-service/src/maintenance/meter-reconcile.args.ts': {
    accepts: { '--dry-run': 'switch', '--apply': 'switch', '--organization-id': 'identifier' },
  },
  'services/identity-service/src/keycloak/projection.cli.ts': { positionals: ['enum'] },
  'services/identity-service/src/openapi/document.ts': { other: PRETTIER },
  'services/inventory-service/src/openapi/document.ts': { other: PRETTIER },
  // FU-234: the operator's legacy hold-deadline backfill. The instant must be one exact ISO-8601
  // instant with its zone, not before D-150; operator and ticket match the audit table's CHECK.
  // Each is refused by name, never echoed.
  'services/marketplace-service/src/ops/hold-deadline-backfill.cli.ts': { positionals: [] },
  'services/marketplace-service/src/ops/hold-deadline-backfill.ts': {
    accepts: {
      '--apply': 'switch',
      '--batch-size': 'integer',
      '--dry-run': 'switch',
      '--economic-rule-since': 'identifier',
      '--max-batches': 'integer',
      '--operator': 'identifier',
      '--ticket': 'identifier',
    },
  },
  'services/notification-service/src/openapi/document.ts': { other: PRETTIER },
  'services/organization-service/src/openapi/document.ts': { other: PRETTIER },
  'services/procurement-service/src/openapi/document.ts': { other: PRETTIER },
});
