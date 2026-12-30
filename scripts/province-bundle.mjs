// Assemble trusted, already built production deployments. Never execute staged code.
import {
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import {
  deploymentApps,
  deploymentDigest,
  deploymentEntries,
  omittedEntry,
} from './province-build-digest.mjs';
import { prepareBundle } from './province-bundle-plan.mjs';

const REVIEWED_FLAG = '--reviewed';
const MAX_EVIDENCE_BYTES = 4096;
const PRIVATE_FILE = /^(?:\.env.*|\.npmrc|\.netrc|\.pgpass|\.git|.*\.(?:pem|key|p12|pfx))$/i;
const WORKSPACE_SCOPE = '@rasta/';
const DEPENDENCY_RECOVERY =
  'Restore the complete production node_modules including workspace packages and their relative link targets.';
const ROUTE_RECOVERY =
  'Rebuild web for the selected modules and restore .next/server/app-paths-manifest.json with its compiled routes.';
const DIGEST_RECOVERY =
  'Build digest mismatch. Restore the trusted build and set RASTA_PROVINCE_BUILD_SHA256 from the independent build record for the same revision and profile. Never derive it from staging.';
const WEB_DIRECTORIES = new Set(['.next', '.next/static', 'public']);
const WEB_BUILD_FILES = [
  '.next/BUILD_ID',
  '.next/required-server-files.json',
  '.next/server/server-reference-manifest.json',
];
const REQUIRED_AUTH_PATHS = [
  '/login/page',
  '/auth/login/route',
  '/auth/callback/route',
  '/auth/session/route',
  '/auth/logout/route',
];
const REQUIRED_MODULE_PATHS = {
  // Insurance is served from the shared asset dossier and its history.
  insurance: ['/assets/page', '/assets/[id]/page', '/assets/[id]/timeline/page'],
  parts: [
    '/marketplace/page',
    '/marketplace/[productId]/page',
    '/marketplace/offers/page',
    '/marketplace/products/new/page',
    '/orders/page',
    '/orders/[id]/page',
    '/returns/page',
    '/returns/[id]/page',
  ],
  procurement: [
    '/procurement/aggregation-settings/page',
    '/procurement/demands/page',
    '/procurement/demands/[id]/page',
    '/procurement/discovery/page',
    '/procurement/discovery/aggregations/[id]/page',
  ],
  rfq: ['/procurement/discovery/[id]/page', '/procurement/discovery/approvals/page'],
  rewards: ['/rewards/page', '/rewards/rules/page'],
};

// Only script constants and repository-declared names may appear in recovery text.
// Never forward filesystem errors, staged manifest values, paths or either digest.
class IncompleteInput extends Error {
  /** @param {string} recovery */
  constructor(recovery) {
    super();
    this.recovery = recovery;
  }
}

/** @param {string} recovery @param {() => void} verify @returns {void} */
function checkInput(recovery, verify) {
  try {
    verify();
  } catch {
    throw new IncompleteInput(recovery);
  }
}

/** @param {string} root @param {string} asset @returns {void} */
function verifyWebAsset(root, asset) {
  const recovery = `Restore web asset ${asset} from the complete web build for the selected modules.`;
  checkInput(recovery, () => {
    const stat = lstatSync(join(root, asset));
    if (WEB_DIRECTORIES.has(asset) ? !stat.isDirectory() : !stat.isFile()) throw new Error();
  });
}

/** @param {string} root @param {string} path */
function inside(root, path) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}

/** @param {string} path */
function manifest(path) {
  const file = join(path, 'package.json');
  if (!lstatSync(file).isFile()) throw new Error();
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** @param {unknown} staged @param {unknown} expected */
function verifyVersion(staged, expected) {
  if (typeof staged !== 'string' || staged.trim() === '' || staged !== expected) throw new Error();
}

/** @param {string} server @param {readonly string[]} modules @returns {void} */
function verifyAppPaths(server, modules) {
  const file = join(server, 'app-paths-manifest.json');
  if (!lstatSync(file).isFile()) throw new Error();
  /** @type {unknown} */
  const paths = JSON.parse(readFileSync(file, 'utf8'));
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) throw new Error();
  const entries = new Map(Object.entries(paths));
  const required = [...REQUIRED_AUTH_PATHS];
  for (const [module, routes] of Object.entries(REQUIRED_MODULE_PATHS)) {
    if (modules.includes(module)) required.push(...routes);
  }
  // The pin covers the manifest bytes even when two existing entries are swapped.
  for (const route of required) {
    if (entries.get(route) !== `app${route}.js`) throw new Error();
  }
  for (const [route, target] of entries) {
    // Next emits relative paths with forward slashes. The copy filter forbids links in .next.
    if (
      !route.startsWith('/') ||
      typeof target !== 'string' ||
      !target.trim() ||
      win32.isAbsolute(target) ||
      target.includes('\\') ||
      target.split('/').some((part) => !part || part === '.' || part === '..')
    )
      throw new Error();
    if (!lstatSync(join(server, target)).isFile()) throw new Error();
  }
}

/**
 * @param {string} stage
 * @param {string} target
 * @param {string} app
 * @param {readonly string[]} modules
 * @returns {void}
 */
function copyDeployment(stage, target, app, modules) {
  const source = join(stage, app);
  const web = app === 'web';
  const expected = manifest(resolve(import.meta.dirname, '..', web ? 'apps' : 'services', app));
  if (!lstatSync(source).isDirectory()) throw new Error();
  const staged = manifest(source);
  if (staged.name !== expected.name) throw new Error();
  verifyVersion(staged.version, expected.version);
  mkdirSync(target);
  // Don't inherit deployment scripts, local paths or registry metadata.
  writeFileSync(
    join(target, 'package.json'),
    JSON.stringify({ name: expected.name, type: expected.type, version: expected.version }),
  );
  const dependencies = join(source, 'node_modules');
  /** @type {string[]} */
  const links = [];
  for (const entry of deploymentEntries(app)) {
    const root = join(source, entry);
    if (root === dependencies) {
      checkInput(DEPENDENCY_RECOVERY, () => {
        if (!lstatSync(root).isDirectory()) throw new Error();
      });
    } else if (web) verifyWebAsset(source, entry);
    cpSync(root, join(target, entry), {
      recursive: true,
      verbatimSymlinks: true,
      filter(path) {
        if (omittedEntry(entry, relative(root, path))) return false;
        if (PRIVATE_FILE.test(basename(path))) throw new Error();
        if (basename(dirname(path)) === '@rasta' && basename(path).endsWith('-service')) {
          throw new Error();
        }
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) {
          const link = readlinkSync(path);
          // A parent component after a symlink can resolve outside the lexical path.
          if (
            root !== dependencies ||
            path === root ||
            isAbsolute(link) ||
            link
              .split(sep)
              .some((part, i, parts) => part === '..' && i > 0 && parts[i - 1] !== '..') ||
            !inside(dependencies, resolve(dirname(path), link))
          )
            throw new Error();
          links.push(join(target, relative(source, path)));
        } else if (!stat.isFile() && !stat.isDirectory()) throw new Error();
        return true;
      },
    });
  }
  if (web) {
    verifyWebAsset(target, '.next/static');
    for (const asset of WEB_BUILD_FILES) verifyWebAsset(target, asset);
    checkInput(ROUTE_RECOVERY, () => verifyAppPaths(join(target, '.next/server'), modules));
  }
  // Verify pnpm's relative links after relocation, including dangling links.
  checkInput(DEPENDENCY_RECOVERY, () => {
    for (const link of links) {
      if (!inside(join(target, 'node_modules'), realpathSync(link))) throw new Error();
    }
  });
  for (const dep of Object.keys(expected.dependencies)) {
    const workspace = dep.startsWith(WORKSPACE_SCOPE);
    const recovery = workspace
      ? `Rebuild workspace dependency ${dep} at the matching revision and restore its package.json and dist/index.js in production node_modules.`
      : `Restore production dependency ${dep} in node_modules from the same trusted build.`;
    checkInput(recovery, () => {
      const dir = join(target, 'node_modules', dep);
      const installed = manifest(dir);
      if (installed.name !== dep) throw new Error();
      if (web && dep === 'next') verifyVersion(installed.version, expected.dependencies.next);
      if (workspace) {
        const local = manifest(
          resolve(import.meta.dirname, '../packages', dep.slice(WORKSPACE_SCOPE.length)),
        );
        if (local.name !== dep) throw new Error();
        verifyVersion(installed.version, local.version);
        if (!lstatSync(join(dir, 'dist/index.js')).isFile()) throw new Error();
      }
    });
  }
  if (web) {
    verifyWebAsset(target, 'node_modules/next/dist/bin/next');
  } else {
    const required = ['dist/main.js'];
    if (app !== 'api-gateway') required.push('dist/generated/prisma/index.js');
    for (const file of required) {
      if (!lstatSync(join(target, file)).isFile()) throw new Error();
    }
  }
  copyFileSync(join(import.meta.dirname, 'province-start.mjs'), join(target, 'start.mjs'));
}

/** @returns {Promise<string>} */
async function readTargetEvidence() {
  if (process.stdin.isTTY) return '';
  const input = Buffer.alloc(MAX_EVIDENCE_BYTES);
  let bytes = 0;
  for await (const chunk of process.stdin) {
    if (chunk.length > input.length - bytes) return '';
    input.set(chunk, bytes);
    bytes += chunk.length;
  }
  return input.toString('utf8', 0, bytes);
}

/** @param {string[]} args @param {NodeJS.ProcessEnv} env @returns {Promise<string | null>} */
async function assemble(args, env) {
  const reviewed = args[0] === REVIEWED_FLAG;
  const paths = reviewed ? args.slice(1) : args;
  if (paths.length !== 2 || paths.some((path) => !path || path.startsWith('--')))
    return 'Expected [--reviewed] followed by a staging directory and a new output directory.';
  // Plan and verify against the same independently configured profile.
  const configured = { RASTA_PROVINCE_PROFILE: env.RASTA_PROVINCE_PROFILE };
  const selection = await prepareBundle(configured);
  if ('error' in selection) return selection.error;
  const { plan, digest } = selection;
  const pin = env.RASTA_PROVINCE_BUILD_SHA256;
  if (!pin || !/^[a-f0-9]{64}$/.test(pin)) return 'Missing or invalid province build digest.';
  if (reviewed) {
    const { verifyChangeEvidence } = await import('./province-change-plan.mjs');
    const review = await verifyChangeEvidence(await readTargetEvidence(), configured);
    if ('error' in review) return review.error;
  }
  const stage = realpathSync(paths[0]);
  const dest = resolve(paths[1]);
  const output = join(realpathSync(dirname(dest)), basename(dest));
  if (inside(stage, output)) return 'Output must be outside staging.';
  // Exclusive creation prevents stale deployments surviving a reduced selection.
  mkdirSync(output, { mode: 0o700 });
  const partial = join(output, '.partial');
  let current = 'bundle';
  try {
    mkdirSync(partial);
    const apps = deploymentApps(plan.services);
    for (const app of apps) {
      current = app;
      const target = join(partial, app);
      const databaseSetting = app.endsWith('-service')
        ? 'DATABASE_URL_' + app.slice(0, -'-service'.length).replaceAll('-', '_').toUpperCase()
        : null;
      if (databaseSetting && !plan.databaseSettings.runtime.includes(databaseSetting))
        throw new Error();
      copyDeployment(stage, target, app, plan.modules);
      const notificationAssetSetting =
        app === 'notification-service' ? plan.notificationAssetSetting : undefined;
      writeFileSync(
        join(target, 'selection.json'),
        JSON.stringify({ digest, databaseSetting, notificationAssetSetting }),
      );
    }
    // Measure the actual relocated bytes before exposing any runtime directory.
    current = 'build digest';
    if (deploymentDigest(partial, apps, digest) !== pin) throw new IncompleteInput(DIGEST_RECOVERY);
    current = 'bundle';
    writeFileSync(
      join(output, 'provisioning.json'),
      JSON.stringify(plan.databaseSettings.migrator, null, 2),
    );
    renameSync(partial, join(output, 'runtime'));
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    const recovery = error instanceof IncompleteInput ? ' ' + error.recovery : '';
    return `Incomplete or unsafe province deployment (${current}).${recovery}`;
  }
  return null;
}

if (import.meta.main) {
  const error = await assemble(process.argv.slice(2), process.env).catch(
    () => 'Cannot assemble province bundle.',
  );
  if (error) {
    process.stderr.write(error + '\n');
    process.exitCode = 1;
  }
}
