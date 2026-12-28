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

type Role = 'targets' | 'dumps';
interface Inventory {
  readonly raw: string;
  readonly size: number;
}
export type InventoryPair = Partial<Record<Role, Inventory>>;
type Failure = { error: 'invalid' | 'mismatch' | 'unreadable' };
type Inspection = {
  result: (Coverage | { kind: 'unreadable' }) & { manifestHash?: string };
  pair: InventoryPair;
};

function inspectList(
  raw: string,
  source: string,
  expected: ReadonlyMap<string, string>,
): { key: Role; missing: string[]; bytes: bigint } | Failure {
  const invalid = { error: 'invalid' } as const;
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
  if (parsed.profileDigest !== source) return { error: 'mismatch' };
  const key = Object.hasOwn(parsed, 'targets') ? 'targets' : 'dumps';
  const list = parsed[key];
  if (!Object.hasOwn(parsed, key) || !Array.isArray(list) || list.length > expected.size)
    return invalid;
  // None of the allowed string values can include ':'. Count separators
  // before trusting JSON.parse, which otherwise discards duplicate keys.
  const fields = 2 + (key === 'dumps' ? list.length * 3 : 0);
  if (raw.match(/:/g)?.length !== fields) return invalid;
  let bytes = 0n;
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
  return { key, missing: [...remaining.values()], bytes };
}

// Classify each list independently so that a bad first file cannot hide a valid
// second one. A replacement must pass the same checks as a fresh two-file import.
function inspectSelection(
  contents: readonly (Inventory | Failure)[],
  source: string,
  services: readonly BackupTarget[],
  retained?: Inventory,
): Inspection {
  const invalid = { kind: 'invalid' } as const;
  const inputs = retained ? [retained, ...contents] : contents;
  if (inputs.length < 1 || inputs.length > 2 || !digest.test(source) || !services.length)
    return { result: invalid, pair: {} };
  const expected = new Map(services.map((target) => [databaseName(target), target.label]));
  if (expected.size !== services.length) return { result: invalid, pair: {} };
  const pair: InventoryPair = {};
  const missing = { targets: [] as string[], dumps: [] as string[] };
  let failure: Failure | undefined;
  let bytes = 0n;
  for (const input of inputs) {
    if ('error' in input) {
      failure ??= input;
      continue;
    }
    const list = inspectList(input.raw, source, expected);
    if ('error' in list) {
      failure ??= list;
      continue;
    }
    // Never guess between duplicates on initial import. During repair the
    // retained inventory always comes first and must not be overwritten.
    if (pair[list.key]) return { result: invalid, pair: retained ? pair : {} };
    pair[list.key] = input;
    missing[list.key] = list.missing;
    bytes += list.bytes;
  }
  if (failure) return { result: { kind: failure.error }, pair };
  if (!pair.dumps) return { result: invalid, pair };
  if (missing.targets.length || missing.dumps.length) {
    return { result: { kind: 'incomplete', restore: missing.targets, dumps: missing.dumps }, pair };
  }
  return { result: { kind: pair.targets ? 'listed' : 'dump', count: expected.size, bytes }, pair };
}

export function inspectBackup(
  contents: readonly string[],
  source: string,
  services: readonly BackupTarget[],
): Inspection['result'] {
  if (contents.length > 2) return { kind: 'invalid' };
  return inspectSelection(
    contents.map((raw) => ({ raw, size: raw.length })),
    source,
    services,
  ).result;
}

async function readInventory(file: File): Promise<Inventory | Failure> {
  const { size } = file;
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_LIST_BYTES)
    return { error: 'invalid' };
  try {
    return { raw: await file.text(), size };
  } catch {
    return { error: 'unreadable' };
  }
}

export async function inspectFiles(
  files: readonly File[],
  source: string,
  services: readonly BackupTarget[],
  retained?: Inventory,
): Promise<Inspection> {
  const contents =
    files.length && files.length <= (retained ? 1 : 2)
      ? await Promise.all(files.map(readInventory))
      : [{ error: 'invalid' } as const];
  const { result, pair } = inspectSelection(contents, source, services, retained);
  const selection = { result, pair: retained || files.length === 2 ? pair : {} };
  if ((result.kind !== 'listed' && result.kind !== 'dump') || !pair.dumps) return selection;

  // File.text() strips a BOM. Never bind a report unless the original, validated
  // manifest text accounts for every byte, including after a restore-list edit.
  const bytes = new TextEncoder().encode(pair.dumps.raw);
  if (bytes.length !== pair.dumps.size || !globalThis.crypto?.subtle) return selection;
  try {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    const manifestHash = Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    return { ...selection, result: { ...result, manifestHash } };
  } catch {
    return selection;
  }
}
