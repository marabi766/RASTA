// This reads two small CLI manifests, never a database archive. Keep validation
// aligned with scripts/{province-bundle-plan,restore-targets}.mjs.
const digest = /^[a-f0-9]{64}$/;
export const MAX_LIST_BYTES = 64 * 1024;
export interface BackupTarget {
  service: string;
  label: string;
}
type Coverage =
  | { kind: 'mismatch' | 'invalid' }
  | { kind: 'incomplete'; restore: string[]; dumps: string[] }
  | { kind: 'listed'; count: number; bytes: bigint };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function inspectBackup(
  contents: readonly string[],
  source: string,
  services: readonly BackupTarget[],
): Coverage {
  const invalid = { kind: 'invalid' } as const;
  if (contents.length !== 2 || !digest.test(source) || services.length === 0) return invalid;
  const expected = new Map(
    services.map(({ service, label }) => ['rasta_' + service.replaceAll('-', '_'), label]),
  );
  if (expected.size !== services.length) return invalid;
  const seen = new Set<string>();
  const missing = { targets: [] as string[], dumps: [] as string[] };
  let bytes = 0n;
  for (const raw of contents) {
    if (raw.length === 0 || raw.length > MAX_LIST_BYTES) return invalid;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return invalid;
    }
    if (
      !record(parsed) ||
      !Object.hasOwn(parsed, 'profileDigest') ||
      typeof parsed.profileDigest !== 'string' ||
      !digest.test(parsed.profileDigest)
    )
      return invalid;
    if (parsed.profileDigest !== source) return { kind: 'mismatch' };
    const key = Object.hasOwn(parsed, 'targets') ? 'targets' : 'dumps';
    const list = parsed[key];
    if (
      seen.has(key) ||
      !Object.hasOwn(parsed, key) ||
      !Array.isArray(list) ||
      list.length > expected.size
    )
      return invalid;
    // None of the allowed string values can include ':'. Count separators
    // before trusting JSON.parse, which otherwise discards duplicate keys.
    const fields = 2 + (key === 'dumps' ? list.length * 3 : 0);
    if (raw.match(/:/g)?.length !== fields) return invalid;
    seen.add(key);
    const remaining = new Map(expected);
    for (const entry of list) {
      if (key === 'targets') {
        if (typeof entry !== 'string' || !remaining.delete(entry)) return invalid;
      } else {
        if (
          !record(entry) ||
          !['database', 'bytes', 'sha256'].every((k) => Object.hasOwn(entry, k)) ||
          typeof entry.database !== 'string' ||
          !remaining.delete(entry.database) ||
          typeof entry.bytes !== 'number' ||
          !Number.isSafeInteger(entry.bytes) ||
          entry.bytes <= 0 ||
          typeof entry.sha256 !== 'string' ||
          !digest.test(entry.sha256)
        )
          return invalid;
        bytes += BigInt(entry.bytes);
      }
    }
    missing[key] = [...remaining.values()];
  }
  if (missing.targets.length || missing.dumps.length) {
    return { kind: 'incomplete', restore: missing.targets, dumps: missing.dumps };
  }
  return { kind: 'listed', count: expected.size, bytes };
}
