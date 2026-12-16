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
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { provinceBundlePlan } from './province-bundle-plan.mjs';
import { profileDigest } from './province-start.mjs';

const WEB_FILES = ['.next', 'public', 'next.config.mjs', 'discovery-pages.cjs', 'upload-limit.cjs'];
const OMIT_NEXT = new Set(['cache', 'diagnostics', 'trace', 'types', 'standalone']);
const PRIVATE_FILE = /^(?:\.env.*|\.npmrc|\.netrc|\.pgpass|\.git|.*\.(?:pem|key|p12|pfx))$/i;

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

/** @param {string} stage @param {string} target @param {string} app */
function copyDeployment(stage, target, app) {
  const source = join(stage, app);
  const web = app === 'web';
  const expected = manifest(resolve(import.meta.dirname, '..', web ? 'apps' : 'services', app));
  if (!lstatSync(source).isDirectory()) throw new Error();
  const staged = manifest(source);
  if (
    staged.name !== expected.name ||
    typeof staged.version !== 'string' ||
    staged.version.trim() === '' ||
    staged.version !== expected.version
  )
    throw new Error();
  mkdirSync(target);
  // Don't inherit deployment scripts, local paths or registry metadata.
  writeFileSync(
    join(target, 'package.json'),
    JSON.stringify({ name: expected.name, type: expected.type, version: expected.version }),
  );
  const dependencies = join(source, 'node_modules');
  /** @type {string[]} */
  const links = [];
  for (const entry of ['node_modules', ...(web ? WEB_FILES : ['dist'])]) {
    const root = join(source, entry);
    cpSync(root, join(target, entry), {
      recursive: true,
      verbatimSymlinks: true,
      filter(path) {
        if (entry === '.next' && OMIT_NEXT.has(relative(root, path))) return false;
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
  if (web && !lstatSync(join(target, '.next/static')).isDirectory()) throw new Error();
  // Verify pnpm's relative links after relocation, including dangling links.
  for (const link of links) {
    if (!inside(join(target, 'node_modules'), realpathSync(link))) throw new Error();
  }
  const required = web
    ? [
        '.next/BUILD_ID',
        '.next/required-server-files.json',
        '.next/server/server-reference-manifest.json',
        'node_modules/next/dist/bin/next',
      ]
    : ['dist/main.js'];
  for (const dep of Object.keys(expected.dependencies)) {
    const dir = join('node_modules', dep);
    if (manifest(join(target, dir)).name !== dep) throw new Error();
    if (dep.startsWith('@rasta/')) required.push(join(dir, 'dist/index.js'));
  }
  if (!web && app !== 'api-gateway') required.push('dist/generated/prisma/index.js');
  for (const file of required) {
    if (!lstatSync(join(target, file)).isFile()) throw new Error();
  }
  copyFileSync(join(import.meta.dirname, 'province-start.mjs'), join(target, 'start.mjs'));
}

/** @param {string[]} args @param {NodeJS.ProcessEnv} env */
async function assemble(args, env) {
  if (args.length !== 2) return 'Expected a staging directory and a new output directory.';
  const plan = await provinceBundlePlan(env);
  if ('error' in plan) return plan.error;
  const config = await import('../packages/config/dist/index.js');
  const digest = profileDigest(config.loadProvinceProfile(env));
  const stage = realpathSync(args[0]);
  const dest = resolve(args[1]);
  const output = join(realpathSync(dirname(dest)), basename(dest));
  if (inside(stage, output)) return 'Output must be outside staging.';
  // Exclusive creation prevents stale deployments surviving a reduced selection.
  mkdirSync(output, { mode: 0o700 });
  const partial = join(output, '.partial');
  let current = 'bundle';
  try {
    mkdirSync(partial);
    const apps = ['web', 'api-gateway', ...plan.services.map((service) => service + '-service')];
    for (const app of apps) {
      current = app;
      const target = join(partial, app);
      const databaseSetting = app.endsWith('-service')
        ? 'DATABASE_URL_' + app.slice(0, -'-service'.length).replaceAll('-', '_').toUpperCase()
        : null;
      if (databaseSetting && !plan.databaseSettings.runtime.includes(databaseSetting))
        throw new Error();
      copyDeployment(stage, target, app);
      writeFileSync(join(target, 'selection.json'), JSON.stringify({ digest, databaseSetting }));
    }
    current = 'bundle';
    writeFileSync(
      join(output, 'provisioning.json'),
      JSON.stringify(plan.databaseSettings.migrator, null, 2),
    );
    renameSync(partial, join(output, 'runtime'));
  } catch {
    rmSync(output, { recursive: true, force: true });
    return `Incomplete or unsafe province deployment (${current}).`;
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
