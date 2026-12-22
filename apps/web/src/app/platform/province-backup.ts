// This reads small CLI manifests, never a database archive. Keep validation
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
  | { kind: 'listed' | 'dump'; count: number; bytes: bigint };

export function databaseName({ service }: BackupTarget): string {
  return 'rasta_' + service.replaceAll('-', '_');
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function inspectBackup(
  contents: readonly string[],
  source: string,
  services: readonly BackupTarget[],
): Coverage {
  const invalid = { kind: 'invalid' } as const;
  if (contents.length < 1 || contents.length > 2 || !digest.test(source) || !services.length)
    return invalid;
  const expected = new Map(services.map((target) => [databaseName(target), target.label]));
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
  if (!seen.has('dumps')) return invalid;
  if (missing.targets.length || missing.dumps.length) {
    return { kind: 'incomplete', restore: missing.targets, dumps: missing.dumps };
  }
  return { kind: seen.has('targets') ? 'listed' : 'dump', count: expected.size, bytes };
}

// Hash only a validated dump list. Never reserialize it or retain the file.
// Valid manifest text is ASCII. File.text() strips a BOM, so refuse to bind
// evidence if encoding the validated text does not account for every byte.
export async function inspectFiles(
  files: File[],
  source: string,
  services: readonly BackupTarget[],
): Promise<Coverage & { manifestHash?: string }> {
  if (!files.length || files.length > 2 || files.some((f) => !f.size || f.size > MAX_LIST_BYTES))
    return { kind: 'invalid' };
  const contents = await Promise.all(files.map((file) => file.text()));
  const coverage = inspectBackup(contents, source, services);
  if (coverage.kind !== 'listed' && coverage.kind !== 'dump') return coverage;
  const index = contents.findIndex((raw) => Object.hasOwn(JSON.parse(raw), 'dumps'));
  const bytes = new TextEncoder().encode(contents[index]);
  if (bytes.length !== files[index].size || !globalThis.crypto?.subtle) return coverage;
  try {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    const manifestHash = Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    return { ...coverage, manifestHash };
  } catch {
    return coverage;
  }
}
