// Run on a clean, trusted production build BEFORE handing it to staging.
// The assembler receives the pin independently and never reads one from staging.
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readlinkSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { prepareBundle } from './province-bundle-plan.mjs';

const WEB_FILES = ['.next', 'public', 'next.config.mjs', 'discovery-pages.cjs', 'upload-limit.cjs'];
const OMIT_NEXT = new Set(['cache', 'diagnostics', 'trace', 'types', 'standalone']);
const CHUNK_BYTES = 64 * 1024;

/** @param {string[]} services @returns {string[]} */
export function deploymentApps(services) {
  return ['web', 'api-gateway', ...services.map((service) => service + '-service')];
}

/** @param {string} app @returns {string[]} */
export function deploymentEntries(app) {
  return ['node_modules', ...(app === 'web' ? WEB_FILES : ['dist'])];
}

/** @param {string} entry @param {string} path @returns {boolean} */
export function omittedEntry(entry, path) {
  return entry === '.next' && OMIT_NEXT.has(path);
}

/** @param {string} path @param {Buffer} chunk @returns {string} */
function fileDigest(path, chunk) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    for (;;) {
      const size = readSync(fd, chunk);
      if (!size) return hash.digest('hex');
      hash.update(chunk.subarray(0, size));
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Sorted, framed records bind content to its application, path and kind.
 * Hash links themselves, never resolve them. Their targets are covered by
 * the complete node_modules walk and must stay inside it after relocation.
 * @param {string} root
 * @param {string[]} apps
 * @param {string} profileDigest Canonical selection from the trusted planner.
 * @returns {string}
 */
export function deploymentDigest(root, apps, profileDigest) {
  if (!/^[a-f0-9]{64}$/.test(profileDigest)) throw new Error('Invalid profile digest.');
  const hash = createHash('sha256').update('rasta-province-build-v2\n');
  hash.update(JSON.stringify(['profile', profileDigest]) + '\n');
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  for (const app of apps) {
    for (const entry of deploymentEntries(app)) {
      /** @param {string} part */
      function visit(part) {
        if (omittedEntry(entry, part)) return;
        const path = join(root, app, entry, part);
        const stat = lstatSync(path);
        const key = [app, entry, part];
        if (stat.isDirectory()) {
          hash.update(JSON.stringify([...key, 'directory']) + '\n');
          for (const name of readdirSync(path).sort()) {
            if (name.includes('\uFFFD')) throw new Error();
            visit(join(part, name));
          }
        } else if (stat.isSymbolicLink()) {
          const link = readlinkSync(path, { encoding: 'buffer' }).toString('hex');
          hash.update(JSON.stringify([...key, 'link', link]) + '\n');
        } else if (stat.isFile()) {
          hash.update(
            JSON.stringify([...key, 'file', stat.mode & 0o111, fileDigest(path, chunk)]) + '\n',
          );
        } else throw new Error();
      }
      visit('');
    }
  }
  return hash.digest('hex');
}

if (import.meta.main) {
  try {
    const selection = await prepareBundle(process.env);
    if ('error' in selection || process.argv.length !== 3) throw new Error();
    const apps = deploymentApps(selection.plan.services);
    process.stdout.write(deploymentDigest(process.argv[2], apps, selection.digest) + '\n');
  } catch {
    process.stderr.write('Cannot digest province build.\n');
    process.exitCode = 1;
  }
}
