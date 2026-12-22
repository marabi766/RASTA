import { z } from 'zod';
import { databaseName, MAX_LIST_BYTES, type BackupTarget } from './province-backup';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const build = z.strictObject({
  pin: sha256,
  profileDigest: sha256,
  revision: z.string().regex(/^[a-f0-9]{40}$/),
});
const databases = z.array(z.string());
// The versioned snapshot always checks transactions for these three owners.
const transactionOwners = ['rasta_marketplace', 'rasta_procurement', 'rasta_economic'];

// backup-restore-drill-main writes intermediate reports with passed=false.
// Only the versioned 'misrouted' scenario in province-restore-drill returns
// recovery. The standalone rollback output and legacy database list cannot bind a dump.
const report = z.object({
  version: z.literal(5),
  fixture: z.literal('synthetic provincial tenant markers'),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  passed: z.literal(true),
  interrupted: z.literal(false),
  cleanup: z.object({ passed: z.literal(true), foreign: z.never().optional() }),
  signals: z.tuple([]),
  error: z.never().optional(),
  reportWriteFailures: z.never().optional(),
  province: z.strictObject({
    candidateStatus: z.literal(200),
    failedRoute: z.literal('/v1/rewards/me'),
    restored: z.literal('previous'),
    enabled: z.tuple([
      z.literal('/v1/orders'),
      z.literal('/v1/demand-requests'),
      z.literal('/v1/aggregations'),
      z.literal('/v1/rfqs'),
      z.literal('/v1/rfqs/R1/quotations/mine'),
    ]),
    disabled: z.tuple([
      z.literal('/v1/rewards/me'),
      z.literal('/v1/warehouses'),
      z.literal('/v1/insurance-policies'),
    ]),
    databases,
    recovery: build.extend({ rejected: build, databases, dumpManifestSha256: sha256 }),
  }),
});

export type Evidence = 'unverified' | 'mismatch' | 'incomplete' | 'matching';

export function inspectDrill(
  raw: string,
  manifestHash: string,
  source: string,
  services: readonly BackupTarget[],
): Evidence {
  if (!raw || raw.length > MAX_LIST_BYTES) return 'unverified';
  try {
    const value: unknown = JSON.parse(raw);
    // Compare with the writer's serialization, ignoring formatting but never
    // accepting duplicate keys (including escaped spellings) lost by JSON.parse.
    const compact = raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (s) => (s.startsWith('"') ? s : ''));
    if (JSON.stringify(value) !== compact) return 'unverified';
    const parsed = report.safeParse(value);
    if (!parsed.success) return 'unverified';
    const { province, startedAt, finishedAt } = parsed.data;
    if (Date.parse(finishedAt) < Date.parse(startedAt)) return 'unverified';
    const { recovery } = province;
    const { rejected } = recovery;
    if (
      recovery.dumpManifestSha256 !== manifestHash ||
      recovery.profileDigest !== source ||
      rejected.profileDigest === source ||
      rejected.pin === recovery.pin ||
      rejected.revision !== recovery.revision
    )
      return 'mismatch';

    const expected = new Set(services.map(databaseName));
    if (!expected.size || expected.size !== services.length) return 'unverified';
    let incomplete = transactionOwners.some((name) => !expected.has(name));
    for (const list of [province.databases, recovery.databases]) {
      if (new Set(list).size !== list.length || list.some((db) => !expected.has(db)))
        return 'mismatch';
      if (list.length < expected.size) incomplete = true;
    }
    return incomplete ? 'incomplete' : 'matching';
  } catch {
    return 'unverified';
  }
}
