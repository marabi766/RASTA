// @ts-check
// Supplemental fixture stage for an isolated backup drill. The caller owns the
// fresh destination, process journal and cleanup, including on partial failure.
// Pass the drill's project and createProcessRunner().run. Never regenerate the
// independently trusted source manifests from the archives under test.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, open } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { DATABASES_SQL, matchRestoreTargets } from './backup-restore-drill-lib.mjs';

/**
 * @typedef {{profile: string, directory: string, restoreManifest: string, dumpManifest: string}} Bundle
 * @typedef {{database: string, bytes: number, sha256: string}} Dump
 * @typedef {{service: string, database: string}} Target
 * @typedef {(command: string, argv: string[], options: {input: string | Buffer, database: string, privateOutput: true}) => Promise<string>} DrillRun
 * @typedef {(command: string, argv: string[], options: {input: string, env: NodeJS.ProcessEnv, timeout: number, privateOutput: true}) => Promise<string>} PlannerRun
 * @typedef {{project: string, run: DrillRun, runPlanner?: PlannerRun, startFresh?: () => Promise<void>}} Drill
 * @typedef {{pin: string, profileDigest: string}} Binding
 */

const planner = fileURLToPath(new URL('./province-bundle-plan.mjs', import.meta.url));
export const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_FIXTURE_BYTES = 64 * 1024 * 1024;
const CHECK_TIMEOUT_MS = 60_000;
const DRILL_PROJECT = /^restore-drill-[a-f0-9]{16}$/;
const EMPTY_SQL = `SELECT json_build_array(current_database(), NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
));`;
// Read the entire synthetic fixture so unexpected tenants and duplicate rows fail the exact match.
const MARKERS_SQL = `SELECT json_build_array(current_database(),
  json_agg(json_build_array(organization_id, marker) ORDER BY organization_id COLLATE "C"))
FROM public.province_restore_marker;`;

/**
 * Preserve the raw input for the planner's duplicate-key and shape checks.
 * @param {string} profile
 * @param {string[]} args
 * @param {string} input
 * @param {PlannerRun} [run]
 * @returns {Promise<Target[]>}
 */
async function verify(profile, args, input, run) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > MAX_MANIFEST_BYTES)
    throw new Error('Invalid manifest.');
  const options = {
    env: { RASTA_PROVINCE_PROFILE: profile },
    input,
    timeout: CHECK_TIMEOUT_MS,
  };
  if (run) {
    const output = await run(process.execPath, [planner, ...args], {
      ...options,
      privateOutput: true,
    });
    if (Buffer.byteLength(output) > MAX_MANIFEST_BYTES) throw new Error();
    return JSON.parse(output).restoreTargets;
  }
  const result = spawnSync(process.execPath, [planner, ...args], {
    ...options,
    encoding: 'utf8',
    maxBuffer: MAX_MANIFEST_BYTES,
  });
  if (result.status !== 0 || result.error || result.stderr) throw new Error('Verification failed.');
  return JSON.parse(result.stdout).restoreTargets;
}

/**
 * Pin bounded, verified bytes before any destination command. A replacement
 * between the planner check and opening a file must also match the source hash.
 * @param {string} directory
 * @param {Dump} dump
 * @returns {Promise<Buffer>}
 */
async function pinDump(directory, { database, bytes, sha256 }) {
  const file = await open(
    join(directory, database + '.dump'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes) throw new Error('Invalid dump.');
    const input = Buffer.alloc(bytes);
    for (let offset = 0; offset < bytes;) {
      const { bytesRead } = await file.read(input, offset, bytes - offset, offset);
      if (!bytesRead) throw new Error('Truncated dump.');
      offset += bytesRead;
    }
    if (createHash('sha256').update(input).digest('hex') !== sha256)
      throw new Error('Changed dump.');
    return input;
  } finally {
    await file.close();
  }
}

/**
 * Only synthetic custom-format archives with public.province_restore_marker
 * (organization_id text, marker text) belong here. The expected marker for
 * each of the two fixture tenants is "<database>/<organization_id>".
 * @param {Bundle} bundle
 * @param {Drill} drill
 * @returns {Promise<{databases: string[]}>}
 */
export async function restoreProvinceDrill(bundle, drill) {
  const { databases } = await restoreProvinceFixtures(bundle, drill);
  return { databases };
}

/**
 * Keep the readback and runner private to this process. A combined drill must
 * use a fresh destination and the profile pinned before assembling the runtime.
 * @param {Bundle} bundle
 * @param {Drill} drill
 * @param {Binding} [binding]
 * @returns {Promise<{databases: string[], markerDigest: string, recheck: () => Promise<void>}>}
 */
export async function restoreProvinceFixtures(
  { profile, directory, restoreManifest, dumpManifest },
  { project, run, runPlanner, startFresh },
  binding,
) {
  let phase = 'preflight';
  try {
    if (
      typeof project !== 'string' ||
      !DRILL_PROJECT.test(project) ||
      typeof profile !== 'string' ||
      typeof directory !== 'string'
    )
      throw new Error();
    const targets = await verify(
      profile,
      ['--check-restore-manifest'],
      restoreManifest,
      runPlanner,
    );
    const checked = await verify(
      profile,
      ['--check-dump-manifest', directory],
      dumpManifest,
      runPlanner,
    );
    if (!targets.length || !isDeepStrictEqual(targets, checked)) throw new Error();
    if (
      binding !== undefined &&
      (typeof startFresh !== 'function' ||
        !/^[a-f0-9]{64}$/.test(binding.pin) ||
        JSON.parse(restoreManifest).profileDigest !== binding.profileDigest ||
        JSON.parse(dumpManifest).profileDigest !== binding.profileDigest)
    )
      throw new Error();
    /** @type {Dump[]} */
    const dumps = JSON.parse(dumpManifest).dumps;
    if (dumps.reduce((sum, dump) => sum + dump.bytes, 0) > MAX_FIXTURE_BYTES) throw new Error();
    const archives = [];
    for (const { database } of targets) {
      const dump = dumps.find((entry) => entry.database === database);
      if (!dump) throw new Error();
      archives.push({ database, input: await pinDump(directory, dump) });
    }

    const destination = ['exec', '-i', project + '-restored'];
    /** @param {string} database @param {string} input @returns {Promise<unknown>} */
    const query = async (database, input) =>
      JSON.parse(
        await run(
          'docker',
          [
            ...destination,
            'psql',
            '-X',
            '-qAt',
            '-w',
            '-v',
            'ON_ERROR_STOP=1',
            '-U',
            'rasta',
            '-d',
            database,
          ],
          { database, input, privateOutput: true },
        ),
      );

    if (startFresh) {
      phase = 'destination setup';
      await startFresh();
      if (!isDeepStrictEqual(await query('postgres', DATABASES_SQL), [])) throw new Error();
      for (const { database } of targets) {
        // createdb takes a positional name and fails if it already exists.
        // Never drop or reuse a previous destination, even an empty one.
        await run(
          'docker',
          [
            ...destination,
            'createdb',
            '--no-password',
            '-U',
            'rasta',
            '--template=template0',
            '--',
            database,
          ],
          { database, input: '', privateOutput: true },
        );
      }
    }
    phase = 'destination check';
    const checkInventory = async () =>
      matchRestoreTargets(
        targets.map(({ service }) => service),
        await query('postgres', DATABASES_SQL),
      );
    await checkInventory();
    for (const { database } of targets) {
      if (!isDeepStrictEqual(await query(database, EMPTY_SQL), [database, true])) throw new Error();
    }

    /** @param {string} database @returns {Promise<unknown>} */
    async function readMarkers(database) {
      const actual = await query(database, MARKERS_SQL);
      const expected = ['ORG-DRILL-A', 'ORG-DRILL-B'].map((id) => [id, database + '/' + id]);
      if (!isDeepStrictEqual(actual, [database, expected])) throw new Error();
      return actual;
    }

    const markers = [];
    for (const { database, input } of archives) {
      phase = 'archive restore';
      await run(
        'docker',
        [
          ...destination,
          'pg_restore',
          '--format=custom',
          '--exit-on-error',
          '--single-transaction',
          '--no-owner',
          '--no-acl',
          '--no-tablespaces',
          '--no-password',
          '-U',
          'rasta',
          '-d',
          database,
        ],
        { database, input, privateOutput: true },
      );
      phase = 'tenant marker check';
      markers.push(await readMarkers(database));
    }
    return {
      databases: targets.map(({ database }) => database),
      markerDigest: createHash('sha256')
        .update(JSON.stringify([binding, markers]))
        .digest('hex'),
      async recheck() {
        try {
          await checkInventory();
          for (const { database } of targets) await readMarkers(database);
        } catch {
          throw new Error('Province restore drill failed during tenant marker recheck.');
        }
      },
    };
  } catch {
    // Child output, paths, marker values and manifest contents stay private.
    throw new Error(`Province restore drill failed during ${phase}.`);
  }
}

if (import.meta.main) {
  process.stderr.write('An isolated backup drill runner is required.\n');
  process.exitCode = 1;
}
