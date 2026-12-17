// Read-only handoff for the provincial integration branch. Never check out or
// execute sibling code. A coordinator supplies the two independently reviewed IDs.
import { execFileSync } from 'node:child_process';

const BASE = 'cf41c6bf291c72421fab11aa12b691cf15ca1868';
const PARTS = '6ec8d2b';
const RFQ = 'f7c600b';
const SELLER = ['41260ce', 'f62a6bb'];
const OBJECT_ID = /^[0-9a-f]{40}$/;
const SOURCES = [
  'services/marketplace-service/src',
  'services/supplier-service/src',
  'services/procurement-service/src',
];

/** @param {string[]} args */
function localGit(args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: new URL('../', import.meta.url),
    env: {
      PATH: process.env.PATH,
      GIT_DIR: '.git',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * @param {string[]} ids
 * @param {(args: string[]) => string} git
 */
export function inspectInputs(ids, git = localGit) {
  /** @type {string[]} */
  const issues = [];
  /** @type {Record<string, string>} */
  const commits = {};
  /** @type {Set<string>} */
  const overlaps = new Set();
  const validIds =
    ids.length === 2 &&
    ids[0] !== ids[1] &&
    ids.every((id) => typeof id === 'string' && OBJECT_ID.test(id));
  if (!validIds) {
    issues.push('Expected distinct full commit IDs for parts and RFQ, in that order.');
  }

  /** @param {string} prefix */
  function resolveCommit(prefix) {
    const matches = git(['rev-parse', '--disambiguate=' + prefix])
      .trim()
      .split('\n')
      .filter(Boolean);
    const [oid] = matches;
    if (!oid) issues.push('Missing local object ' + prefix);
    else if (matches.length !== 1) issues.push('Ambiguous local prefix ' + prefix);
    else if (
      !OBJECT_ID.test(oid) ||
      !oid.startsWith(prefix) ||
      git(['cat-file', '-t', oid]).trim() !== 'commit'
    ) {
      issues.push('Invalid commit ' + prefix);
    } else {
      return oid;
    }
    return undefined;
  }

  for (const prefix of [PARTS, RFQ, ...SELLER]) {
    const oid = resolveCommit(prefix);
    if (oid) commits[prefix] = oid;
  }

  // The coordinator may supply reviewed descendants. Validate the exact local
  // objects independently and never substitute a checkpoint for a missing tip.
  const [parts, rfq] = validIds ? ids.map(resolveCommit) : [];
  if (parts && rfq && !issues.length) {
    const head = git(['rev-parse', '--verify', 'HEAD']).trim();
    for (const tip of [head, commits[PARTS], commits[RFQ]]) {
      if (git(['merge-base', BASE, tip]).trim() !== BASE) issues.push('Wrong base for ' + tip);
    }
    for (const [prefix, tip] of [
      [PARTS, parts],
      [RFQ, rfq],
    ]) {
      const checkpoint = commits[prefix];
      if (git(['merge-base', checkpoint, tip]).trim() !== checkpoint) {
        issues.push('Missing reviewed checkpoint ' + prefix + ' in ' + tip);
      }
    }
    for (const prefix of SELLER) {
      const source = commits[prefix];
      if (git(['merge-base', source, parts]).trim() !== source) {
        issues.push('Seller change outside parts history ' + prefix);
      }
    }
    if (!issues.length) {
      // Include deletes and both sides of renames. Shared paths need manual
      // review even when the changes touch different lines.
      /** @type {Set<string>} */
      const seen = new Set();
      for (const tip of [head, parts, rfq]) {
        const files = git([
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--name-only',
          '-z',
          BASE,
          tip,
          '--',
          ...SOURCES,
        ]);
        for (const file of files.split('\0').filter(Boolean)) {
          if (seen.has(file)) overlaps.add(file);
          seen.add(file);
        }
      }
    }
  }
  return { commits, heads: { parts, rfq }, issues, sharedServicePaths: [...overlaps].sort() };
}

if (import.meta.main) {
  try {
    const report = inspectInputs(process.argv.slice(2));
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (report.issues.length) process.exitCode = 1;
  } catch {
    process.stderr.write(
      'Local integration history could not be verified. Check object availability and ancestry.\n',
    );
    process.exitCode = 1;
  }
}
