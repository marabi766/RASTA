// Offline review of the download produced by the platform's province planner.
// Read only the explicit deployment selection; no secrets, commands or mutations.
import { prepareBundle } from './province-bundle-plan.mjs';

const FORMAT = 'province-change-v1';
const LIMIT = 4096;
const invalid = 'Invalid province change proposal.';
const stale = 'The proposal does not match this deployment selection.';

/**
 * @param {string} raw
 * @param {NodeJS.ProcessEnv} source
 */
export async function checkProvinceChange(raw, source) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > LIMIT) return { error: invalid };
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return { error: invalid };
  }
  // Only accept the exact exported envelope. This also rejects duplicate JSON
  // fields, non-canonical escapes, extra keys and reordered/duplicated modules.
  if (
    !input ||
    input.format !== FORMAT ||
    typeof input.source !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.source) ||
    !Array.isArray(input.modules) ||
    input.modules.some((/** @type {unknown} */ value) => typeof value !== 'string') ||
    raw.trim() !==
      JSON.stringify({ format: FORMAT, source: input.source, modules: [...input.modules].sort() })
  )
    return { error: invalid };
  const before = await prepareBundle(source);
  if ('error' in before) return before;
  if (before.digest !== input.source) return { error: stale };
  const current = JSON.parse(source.RASTA_PROVINCE_PROFILE ?? '');
  const after = await prepareBundle({
    RASTA_PROVINCE_PROFILE: JSON.stringify({
      provinceId: current.provinceId,
      modules: input.modules,
    }),
  });
  if ('error' in after || after.digest === before.digest) return { error: invalid };
  const prior = before.plan;
  const target = after.plan;
  return {
    kind: 'change-preview',
    enable: target.modules.filter((key) => !prior.modules.includes(key)),
    disable: prior.modules.filter((key) => !target.modules.includes(key)),
    start: target.services.filter((name) => !prior.services.includes(name)),
    retireCandidates: prior.services.filter((name) => !target.services.includes(name)),
    target,
  };
}

async function cli() {
  if (process.argv.length !== 2 || process.stdin.isTTY) return { error: invalid };
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > LIMIT) return { error: invalid };
    chunks.push(chunk);
  }
  return checkProvinceChange(Buffer.concat(chunks).toString('utf8'), process.env);
}
if (import.meta.main) {
  const result = await cli().catch(() => ({ error: invalid }));
  if ('error' in result) {
    process.stderr.write(result.error + '\n');
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
}
