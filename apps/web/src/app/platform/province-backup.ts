// Keep manifest validation aligned with scripts/{province-bundle-plan,restore-targets}.mjs.
const digest = /^[a-f0-9]{64}$/;
export const MAX_LIST_BYTES = 64 * 1024;
export const DESTINATION_LIST_COUNT = 2;
// SubtleCrypto.digest buffers the entire input. Bound each local check before reading.
export const MAX_DUMP_BYTES = 32 * 1024 * 1024;
export interface DumpEntry {
  readonly database: string;
  readonly label: string;
  readonly bytes: number;
  readonly sha256: string;
}
export type DumpCheck = 'match' | 'size-mismatch' | 'hash-mismatch' | 'unsupported' | 'unreadable';
type FailedDump = {
  index: number;
  issue: Exclude<DumpCheck, 'match'> | 'choose-one' | 'name-mismatch';
};
export type DumpRepair = {
  kind: 'repair';
  entries: readonly DumpEntry[];
  retained: readonly File[];
  failed: FailedDump;
  remaining: readonly FailedDump[];
};
export type DumpSetCheck =
  | { kind: 'match' | 'count-mismatch' | 'duplicate' | 'name-mismatch' | 'unbound' }
  | { kind: 'unsupported'; label: string }
  | DumpRepair;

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

// The drill selects databases. Only the validated local manifest supplies sizes,
// digests and display labels. Never silently drop a missing or repeated request.
export function restoreDumpEntries(
  entries: readonly DumpEntry[],
  requiredRestores: readonly { service: string; database: string }[],
): readonly DumpEntry[] | null {
  const available = new Map(entries.map((entry) => [entry.database, entry]));
  if (!requiredRestores.length || available.size !== entries.length) return null;
  const selected: DumpEntry[] = [];
  for (const { service, database } of requiredRestores) {
    const entry = available.get(database);
    if (!entry || databaseName({ service, label: entry.label }) !== database) return null;
    available.delete(database);
    selected.push(entry);
  }
  return selected;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type Role = 'targets' | 'dumps';
// An initial pick has no trusted order. Once a partner is identified, a retry
// must preserve both roles, even when the previously unreadable file parses.
type Picker = 'individual' | 'combined' | Readonly<Record<Role, File>>;
export interface Inventory {
  readonly raw: string;
  readonly size: number;
}
type ListInventory = Inventory & { readonly file?: File };
export type InventoryPair = Partial<Record<Role, ListInventory>>;
type Failure = { error: 'invalid' | 'mismatch' | 'unreadable' };
type Inspection = {
  result: (Coverage | { kind: 'waiting' | 'unreadable' }) & { manifestHash?: string };
  pair: InventoryPair;
  entries?: readonly DumpEntry[];
  retry?: () => Promise<Inspection>;
};

function inspectList(
  raw: string,
  source: string,
  expected: ReadonlyMap<string, string>,
): { key: Role; missing: string[]; entries: DumpEntry[] } | Failure {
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
  const entries: DumpEntry[] = [];
  const remaining = new Map(expected);
  for (const entry of list) {
    if (key === 'targets') {
      if (typeof entry !== 'string' || !remaining.delete(entry)) return invalid;
    } else {
      if (
        !record(entry) ||
        !['database', 'bytes', 'sha256'].every((k) => Object.hasOwn(entry, k)) ||
        typeof entry.database !== 'string' ||
        typeof entry.bytes !== 'number' ||
        !Number.isSafeInteger(entry.bytes) ||
        entry.bytes <= 0 ||
        typeof entry.sha256 !== 'string' ||
        !digest.test(entry.sha256)
      )
        return invalid;
      const label = remaining.get(entry.database);
      if (label === undefined) return invalid;
      remaining.delete(entry.database);
      entries.push({ database: entry.database, label, bytes: entry.bytes, sha256: entry.sha256 });
    }
  }
  return { key, missing: [...remaining.values()], entries };
}

function expectedDatabases(
  source: string,
  services: readonly BackupTarget[],
): ReadonlyMap<string, string> | null {
  if (!digest.test(source) || !services.length) return null;
  const expected = new Map(services.map((target) => [databaseName(target), target.label]));
  return expected.size === services.length ? expected : null;
}

function dumpBytes(entries: readonly DumpEntry[]): bigint {
  return entries.reduce((sum, entry) => sum + BigInt(entry.bytes), 0n);
}

// Classify each list independently so that a bad first file cannot hide a valid
// second one. A replacement must pass the same checks as a fresh two-file import.
function inspectSelection(
  contents: readonly (ListInventory | Failure)[],
  source: string,
  services: readonly BackupTarget[],
  retained?: ListInventory,
  picker?: Picker,
): Inspection {
  const invalid = { kind: 'invalid' } as const;
  const inputs = retained ? [retained, ...contents] : contents;
  if (inputs.length < 1 || inputs.length > 2) return { result: invalid, pair: {} };
  const expected = expectedDatabases(source, services);
  if (!expected) return { result: invalid, pair: {} };
  const pair: InventoryPair = {};
  const missing = { targets: [] as string[], dumps: [] as string[] };
  let failure: Failure | undefined;
  let unreadable = false;
  let entries: DumpEntry[] | undefined;
  for (const input of inputs) {
    if ('error' in input) {
      if (input.error === 'unreadable') unreadable = true;
      else failure ??= input;
      continue;
    }
    const list = inspectList(input.raw, source, expected);
    if ('error' in list) {
      failure ??= list;
      continue;
    }
    if (typeof picker === 'object' && picker[list.key] !== input.file) {
      failure ??= { error: 'invalid' };
      continue;
    }
    // Two files in one batch must be unambiguous. A role-specific repair
    // cannot overwrite its partner. A new generic pick can replace itself.
    if (pair[list.key] && (!retained || picker !== 'combined'))
      return { result: invalid, pair: retained ? pair : {} };
    pair[list.key] = input;
    missing[list.key] = list.missing;
    if (list.key === 'dumps') entries = list.entries;
  }
  if (failure) return { result: { kind: failure.error }, pair };
  if (unreadable) return { result: { kind: 'unreadable' }, pair };
  // The one-shot parser requires a backup. Only the file flow can wait for one.
  if (!picker && !pair.dumps) return { result: invalid, pair };
  if (missing.targets.length || missing.dumps.length) {
    return { result: { kind: 'incomplete', restore: missing.targets, dumps: missing.dumps }, pair };
  }
  if (!entries) return { result: { kind: 'waiting' }, pair };
  // A complete backup alone can verify a dump even while waiting for the restore list.
  if (picker === 'individual' && !pair.targets)
    return { result: { kind: 'waiting' }, pair, entries };
  const bytes = dumpBytes(entries);
  return {
    result: { kind: pair.targets ? 'listed' : 'dump', count: expected.size, bytes },
    pair,
    entries,
  };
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

export type DestinationPartner = { readonly role: Role; readonly file: File };
type DestinationFailure = Failure['error'] | 'incomplete';
export type DestinationInspection =
  | { kind: DestinationFailure; partner?: DestinationPartner }
  | {
      kind: 'listed';
      entries: readonly DumpEntry[];
      bytes: bigint;
      hashManifest: () => Promise<string>;
      drillReference: (
        report: Inventory,
        reverseReference: string | null,
      ) => Promise<string | null>;
    };

async function readDestinationList(
  { file, size }: { file: File; size: number },
  source: string,
  expected: ReadonlyMap<string, string>,
): Promise<
  | { key: Role; entries: DumpEntry[]; contents: ArrayBuffer; inventory: Inventory }
  | { error: DestinationFailure }
> {
  try {
    const bytes = await readExactBytes(file, size);
    if (!bytes) return { error: 'unreadable' };
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const list = inspectList(raw, source, expected);
    if ('error' in list) return list;
    return list.missing.length
      ? { error: 'incomplete' }
      : { ...list, contents: bytes, inventory: { raw, size } };
  } catch {
    return { error: 'unreadable' };
  }
}

// Keep only a complete partner's File on failure. Reread both files on retry,
// then release both handles before offering any destination dump checks.
export async function inspectDestinationLists(
  files: readonly File[],
  source: string,
  services: readonly BackupTarget[],
  partner?: DestinationPartner,
): Promise<DestinationInspection> {
  try {
    const expected = expectedDatabases(source, services);
    if (!expected) return { kind: 'invalid' };
    if (files.length !== (partner ? 1 : DESTINATION_LIST_COUNT))
      return { kind: 'invalid', partner };
    const selected = partner ? [partner.file, ...files] : files;
    const lists = selected.map((file) => ({ file, size: file.size }));
    if (lists.some(({ size }) => !Number.isSafeInteger(size) || size <= 0 || size > MAX_LIST_BYTES))
      return { kind: 'invalid', partner };
    const [first, second] = await Promise.all(
      lists.map((list) => readDestinationList(list, source, expected)),
    );
    if ('error' in first) {
      if ('error' in second || second.key === partner?.role) return { kind: first.error };
      return { kind: first.error, partner: { role: second.key, file: selected[1] } };
    }
    if (partner && first.key !== partner.role) return { kind: 'invalid' };
    if ('error' in second)
      return { kind: second.error, partner: { role: first.key, file: selected[0] } };
    if (first.key === second.key) return { kind: 'invalid', partner };
    const [dumps, targets] = first.key === 'dumps' ? [first, second] : [second, first];
    const { entries, contents } = dumps;
    // A rehearsal binds the original manifest bytes, including whitespace. Hash
    // that bounded snapshot on demand without rereading either operator file.
    return {
      kind: 'listed',
      entries,
      bytes: dumpBytes(entries),
      hashManifest: () => sha256(contents),
      // The validated report fixes the two builds in their respective roles.
      // Bind both lists in role order and, when present, the verified reverse plan.
      drillReference: (report, reverseReference) =>
        reviewReference(
          'rasta-province-destination-drill-v1',
          [dumps.inventory, targets.inventory, report],
          reverseReference,
        ),
    };
  } catch {
    return { kind: 'unreadable' };
  }
}

async function readInventory(file: File): Promise<ListInventory | Failure> {
  const { size } = file;
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_LIST_BYTES)
    return { error: 'invalid' };
  try {
    return { raw: await file.text(), size, file };
  } catch {
    return { error: 'unreadable' };
  }
}

export async function inspectFiles(
  files: readonly File[],
  source: string,
  services: readonly BackupTarget[],
  retained?: ListInventory,
  picker: Picker = retained ? 'individual' : 'combined',
): Promise<Inspection> {
  const contents =
    files.length && files.length <= (retained || picker === 'individual' ? 1 : 2)
      ? await Promise.all(files.map(readInventory))
      : [{ error: 'invalid' } as const];
  const { result, pair, entries } = inspectSelection(contents, source, services, retained, picker);
  const selection = { result, pair };
  if (result.kind === 'unreadable' && (!retained || retained.file)) {
    // Retry from the original files, never a cached partner or digest. A lone
    // individual pick must still wait for its counterpart after recovery.
    const selected = retained?.file ? [retained.file, ...files] : files;
    const partner = pair.dumps?.file ?? pair.targets?.file;
    const other = selected.find((file) => file !== partner);
    let mode = picker;
    if (partner && other)
      mode = pair.dumps ? { dumps: partner, targets: other } : { dumps: other, targets: partner };
    return { ...selection, retry: () => inspectFiles(selected, source, services, undefined, mode) };
  }
  if (!entries || !pair.dumps) return selection;

  // File.text() strips a BOM. Never bind a report unless the original, validated
  // manifest text accounts for every byte, including after a restore-list edit.
  const bytes = new TextEncoder().encode(pair.dumps.raw);
  if (bytes.length !== pair.dumps.size || !globalThis.crypto?.subtle) return selection;
  try {
    const manifestHash = await sha256(bytes);
    return { pair, result: { ...result, manifestHash }, entries };
  } catch {
    return selection;
  }
}

export async function sha256(bytes: BufferSource): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// A repeatable local reference, never a signature. The matched report already binds
// both builds and profiles to the manifest. Include the separate restore list too.
export async function recoveryReference(
  { dumps, targets }: InventoryPair,
  report: Inventory,
): Promise<string | null> {
  if (!dumps || !targets) return null;
  return reviewReference('rasta-recovery-review-v1', [dumps, targets, report]);
}

// The standalone fixture has its own manifest. Bind its entire report separately.
export function standaloneReference(report: Inventory): Promise<string | null> {
  return reviewReference('rasta-standalone-rollback-v1', [report]);
}

async function reviewReference(
  format: string,
  inputs: readonly Inventory[],
  reverseReference: string | null = null,
): Promise<string | null> {
  try {
    const encoder = new TextEncoder();
    // File.text() can strip a BOM or replace malformed UTF-8.
    if (
      inputs.some(({ raw, size }) => raw.includes('\uFFFD') || encoder.encode(raw).length !== size)
    )
      return null;
    const parts = [format, ...inputs.map(({ raw }) => raw)];
    if (reverseReference !== null) parts.push(reverseReference);
    const bundle = JSON.stringify(parts);
    const reference = await sha256(encoder.encode(bundle));
    return digest.test(reference) ? reference : null;
  } catch {
    return null;
  }
}

export async function readExactBytes(file: File, expected: number): Promise<ArrayBuffer | null> {
  if (file.size !== expected) return null;
  const part = file.slice(0, expected + 1);
  if (part.size !== expected) return null;
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error('File read interrupted'));
    };
    reader.readAsArrayBuffer(part);
  });
  return bytes.byteLength === expected ? bytes : null;
}

export async function compareReview(
  file: File,
  contents: string,
): Promise<'match' | 'mismatch' | 'unreadable'> {
  try {
    const expected = new TextEncoder().encode(contents);
    if (file.size !== expected.byteLength) return 'mismatch';
    const bytes = await readExactBytes(file, expected.byteLength);
    if (!bytes) return 'unreadable';
    const actual = new Uint8Array(bytes);
    return expected.every((byte, index) => byte === actual[index]) ? 'match' : 'mismatch';
  } catch {
    return 'unreadable';
  }
}

function dumpSizeIssue(file: File, entry: DumpEntry): 'unsupported' | 'size-mismatch' | null {
  const { size } = file;
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > MAX_DUMP_BYTES ||
    entry.bytes > MAX_DUMP_BYTES
  )
    return 'unsupported';
  return size === entry.bytes ? null : 'size-mismatch';
}

export async function verifyDump(
  file: File,
  entry: DumpEntry,
  isCurrent: () => boolean = () => true,
): Promise<DumpCheck> {
  try {
    const issue = dumpSizeIssue(file, entry);
    if (issue) return issue;
    if (!globalThis.crypto?.subtle) return 'unreadable';
    const bytes = await readExactBytes(file, entry.bytes);
    if (!bytes || !isCurrent()) return 'unreadable';
    return (await sha256(bytes)) === entry.sha256 ? 'match' : 'hash-mismatch';
  } catch {
    return 'unreadable';
  }
}

async function checkDumpFiles(
  files: readonly File[],
  entries: readonly DumpEntry[],
  isCurrent: () => boolean,
  onProgress: (current: number) => void,
  policy: { scope: 'source' | 'destination' } | { scope: 'restore'; verified: Set<DumpEntry> },
): Promise<DumpSetCheck | null> {
  // The validated inventory has exactly one entry per expected service. Require
  // the bundle's original filenames and check every size before reading bytes.
  if (!entries.length || files.length !== entries.length) return { kind: 'count-mismatch' };
  const remaining = new Map(files.map((file) => [file.name, file]));
  if (remaining.size !== files.length) return { kind: 'duplicate' };
  const plan: { file: File; entry: DumpEntry; issue: ReturnType<typeof dumpSizeIssue> }[] = [];
  for (const entry of entries) {
    const name = `${entry.database}.dump`;
    const file = remaining.get(name);
    if (!file) return { kind: 'name-mismatch' };
    remaining.delete(name);
    // Replacing a file cannot fix an oversized manifest entry.
    if (entry.bytes > MAX_DUMP_BYTES) return { kind: 'unsupported', label: entry.label };
    plan.push({ file, entry, issue: dumpSizeIssue(file, entry) });
  }

  // Source checks stop at the first failure. Keep even the as-yet unread
  // siblings so the operator only needs to pick the failed row again.
  function sourceRepair(failed: FailedDump): DumpRepair {
    const retained = files.filter((file) => file !== plan[failed.index].file);
    return { kind: 'repair', entries, retained, failed, remaining: [] };
  }
  if (policy.scope === 'source') {
    for (const [index, { issue }] of plan.entries()) {
      if (issue) return sourceRepair({ index, issue });
    }
  }

  // SubtleCrypto buffers a whole dump. Finish it before starting the next one.
  const retained: File[] = [];
  const failures: FailedDump[] = [];
  for (const [index, { file, entry, issue }] of plan.entries()) {
    if (!isCurrent()) return null;
    onProgress(index + 1);
    const kind = issue ?? (await verifyDump(file, entry, isCurrent));
    if (!isCurrent()) return null;
    if (kind === 'match') {
      if (policy.scope === 'restore') policy.verified.add(entry);
      else retained.push(file);
    } else if (policy.scope === 'source') return sourceRepair({ index, issue: kind });
    else failures.push({ index, issue: kind });
  }
  const [failed, ...remainingFailures] = failures;
  return failed
    ? { kind: 'repair', entries, retained, failed, remaining: remainingFailures }
    : { kind: 'match' };
}

export async function verifyDumpSet(
  files: readonly File[],
  entries: readonly DumpEntry[],
  isCurrent: () => boolean,
  onProgress: (current: number) => void,
  repair?: DumpRepair,
  scope: 'source' | 'destination' = 'source',
): Promise<DumpSetCheck | null> {
  if (repair) {
    // Each inspection creates fresh entries, even for reselected identical lists.
    if (repair.entries !== entries) return { kind: 'unbound' };
    const { index } = repair.failed;
    const entry = entries[index];
    if (files.length !== 1) return { ...repair, failed: { index, issue: 'choose-one' } };
    const [file] = files;
    if (file.name !== `${entry.database}.dump`)
      return { ...repair, failed: { index, issue: 'name-mismatch' } };
    const [failed, ...remaining] = repair.remaining;
    if (failed) {
      const issue = await verifyDump(file, entry, isCurrent);
      if (!isCurrent()) return null;
      if (issue !== 'match') return { ...repair, failed: { index, issue } };
      return { kind: 'repair', entries, retained: [...repair.retained, file], failed, remaining };
    }
    // Retained handles save picking files again. They confer no trust on the
    // final set, which must pass the same checks as a fresh selection.
    files = [...repair.retained, file];
  }
  return checkDumpFiles(files, entries, isCurrent, onProgress, { scope });
}

const ROLLBACK_DUMPS = 'rasta-rollback-dumps-v1';

type RestorePair = { drillReference: string | null; rollbackReference: string | null };
export type RestoreRepair = Omit<DumpRepair, 'retained'> & {
  pair: RestorePair;
  verified: ReadonlySet<DumpEntry>;
};
export type RestoreSetCheck =
  Exclude<DumpSetCheck, DumpRepair> | RestoreRepair | { kind: 'linked'; reference: string };

export async function verifyRestoreSet(
  files: readonly File[],
  entries: readonly DumpEntry[],
  pair: RestorePair,
  isCurrent: () => boolean,
  onProgress: (current: number) => void,
  repair?: RestoreRepair,
): Promise<RestoreSetCheck | null> {
  if (repair) {
    if (
      repair.entries !== entries ||
      repair.pair.drillReference !== pair.drillReference ||
      repair.pair.rollbackReference !== pair.rollbackReference
    )
      return { kind: 'unbound' };
    const { index } = repair.failed;
    const entry = entries[index];
    if (files.length !== 1) return { ...repair, failed: { index, issue: 'choose-one' } };
    if (files[0].name !== `${entry.database}.dump`)
      return { ...repair, failed: { index, issue: 'name-mismatch' } };
    onProgress(index + 1);
    const issue = await verifyDump(files[0], entry, isCurrent);
    if (!isCurrent()) return null;
    if (issue !== 'match') return { ...repair, failed: { index, issue } };
    const verified = new Set(repair.verified).add(entry);
    const [failed, ...remaining] = repair.remaining;
    if (failed) return { ...repair, verified, failed, remaining };
    if (!entries.every((row) => verified.has(row))) return { kind: 'unbound' };
  } else {
    // Keep only immutable rows whose size and digest actually matched. A
    // failed row must not prevent verification of later siblings.
    const verified = new Set<DumpEntry>();
    const result = await checkDumpFiles(files, entries, isCurrent, onProgress, {
      scope: 'restore',
      verified,
    });
    if (!result || !isCurrent()) return null;
    if (result.kind === 'repair') {
      return {
        kind: 'repair',
        entries,
        pair,
        verified,
        failed: result.failed,
        remaining: result.remaining,
      };
    }
    if (result.kind !== 'match') return result;
  }
  if (!isCurrent()) return null;
  // Without both references the check is still useful on screen, but cannot travel.
  if (!pair.drillReference || !pair.rollbackReference) return { kind: 'match' };
  try {
    // The drill reference covers the exact manifest, restore list and local report.
    // Hash the checked rows in drill order so the picker order never affects the review.
    const rows = entries.map(({ database, bytes, sha256 }) => [database, bytes, sha256]);
    const review = JSON.stringify([
      ROLLBACK_DUMPS,
      pair.drillReference,
      pair.rollbackReference,
      rows,
    ]);
    const reference = await sha256(new TextEncoder().encode(review));
    if (!isCurrent()) return null;
    return digest.test(reference) ? { kind: 'linked', reference } : { kind: 'unbound' };
  } catch {
    return { kind: 'unbound' };
  }
}

const REVERSE_REVIEW = 'rasta-province-reverse-review-v1';
export type DestinationCheck =
  DumpSetCheck | { kind: 'linked'; planDigest: string; reference: string };

// Keep the planner's JSON byte-for-byte importable. Only a complete, current
// byte check may produce a separate local comparison reference for that plan.
export async function verifyDestinationSet(
  files: readonly File[],
  entries: readonly DumpEntry[],
  plan: { source: string; contents: string } | null,
  isCurrent: () => boolean,
  onProgress: (current: number) => void,
  repair?: DumpRepair,
): Promise<DestinationCheck | null> {
  const result = await verifyDumpSet(files, entries, isCurrent, onProgress, repair, 'destination');
  if (!isCurrent()) return null;
  if (result?.kind !== 'match' || !plan) return result;
  try {
    const parsed: unknown = JSON.parse(plan.contents);
    if (!record(parsed) || parsed.source !== plan.source) return { kind: 'unbound' };
    const encoder = new TextEncoder();
    const planDigest = await sha256(encoder.encode(plan.contents));
    if (!isCurrent()) return null;
    if (!digest.test(planDigest)) return { kind: 'unbound' };

    // Both lists cover this exact set. Bind each verified size and digest to
    // its database independent of selection order, without exporting any row.
    const dumps = entries.map(({ database, bytes, sha256 }) => [database, bytes, sha256] as const);
    dumps.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const review = JSON.stringify([REVERSE_REVIEW, planDigest, dumps]);
    const reference = await sha256(encoder.encode(review));
    if (!isCurrent()) return null;
    return digest.test(reference) ? { kind: 'linked', planDigest, reference } : { kind: 'unbound' };
  } catch {
    return { kind: 'unbound' };
  }
}
