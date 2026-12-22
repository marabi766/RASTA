import { parseProcurementProfile } from '@rasta/contracts/dist/common/procurement-profile';
import { z } from 'zod';
import {
  authEnvSchema,
  baseEnvSchema,
  databaseEnvSchema,
  fixedEnvMessages,
  kafkaEnvSchema,
  loadEnv,
  loadProvinceProfile,
  provinceServices,
  type ProvinceProfile,
  outboxPurgeEnvSchema,
  serviceUrlSchema,
  wholeBigintEnv,
} from '@rasta/config';
import { CLAIM_STATUSES } from '../asset/dto';
import { INSURANCE_COVERAGES } from '../insurance/ownership';
import { assetOperationBudgets } from './operation-budgets';

/** The fixed texts this schema refuses with; `loadEnv` keeps only these verbatim (#385 r2 F2). */
const { fixed, seal } = fixedEnvMessages();

// Required only for selected work owners. Clearance still needs both (ADR-062).
const optionalWorkOwners = {
  FLEET_SERVICE_URL: serviceUrlSchema.optional(),
  MAINTENANCE_SERVICE_URL: serviceUrlSchema.optional(),
};

/**
 * asset-service configuration.
 */
export const assetEnvSchema = baseEnvSchema
  .merge(databaseEnvSchema)
  .merge(kafkaEnvSchema)
  .merge(outboxPurgeEnvSchema)
  .merge(authEnvSchema)
  .extend({
    RASTA_PROVINCE_PROFILE: z.string().optional().transform(parseProcurementProfile),
    CORS_ORIGINS: z.string().prefault(''),

    /**
     * How far ahead to warn about an expiring insurance policy or inspection.
     *
     * Configurable rather than fixed: a dehyari renewing through the platform
     * needs more notice than one renewing at a counter, and the right number
     * is the client's call, not the platform's.
     */
    EXPIRY_WARNING_DAYS: z.coerce.number().int().min(1).max(365).prefault(30),

    /**
     * Who may decide an insurance claim and record its settlement.
     *
     * The product document names no approval authority for claims, and the
     * platform does not invent one (AGENTS.md § 1, principle 2): the roles come
     * from configuration and the question is recorded as docs/24 Q-59. The
     * default is the narrow reading — the organization's own administrators —
     * not the fleet manager who files the claim.
     */
    INSURANCE_CLAIM_DECISION_ROLES: z
      .string()
      .prefault('ORGANIZATION_ADMIN,UNION_ADMIN')
      .transform((raw) => raw.split(',').map((role) => role.trim()))
      .pipe(z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).nonempty()),

    /**
     * The largest amount the configured roles may approve, in minor units.
     *
     * Empty means no ceiling. When a higher authority exists for larger claims
     * it is set here, and an approval above it is refused rather than granted
     * by whoever happened to hold the role (Q-59). Parsed as a bigint: rial
     * amounts leave the safe-integer range quickly.
     */
    INSURANCE_CLAIM_APPROVAL_CEILING_MINOR: z
      .string()
      .regex(/^\d{0,30}$/, fixed('Must be a non-negative integer in minor units, or empty'))
      .prefault('')
      .pipe(
        z.union([
          z.literal('').transform(() => null),
          wholeBigintEnv(0n, 999_999_999_999_999_999_999_999_999_999n),
        ]),
      ),

    /**
     * The most documents one insurance claim holds (docs/24 Q-128, temporary).
     * Configuration, not code (AGENTS.md § 9); the conservative default is 20.
     */
    INSURANCE_CLAIM_MAX_DOCUMENTS: z.coerce.number().int().min(1).max(200).prefault(20),

    /**
     * The claim statuses in which a document may still be attached (Q-128).
     * Default: the open ones. A later decision to accept evidence after the
     * decision adds a status here; an unknown or repeated status, or an empty
     * list, stops the service at start-up.
     */
    INSURANCE_CLAIM_DOCUMENT_STATUSES: z
      .string()
      .prefault('SUBMITTED,UNDER_REVIEW')
      .transform((raw) => raw.split(',').map((status) => status.trim()))
      .pipe(
        z
          .array(z.enum(CLAIM_STATUSES))
          .nonempty()
          .refine((list) => new Set(list).size === list.length, {
            message: fixed('INSURANCE_CLAIM_DOCUMENT_STATUSES lists a status more than once'),
          }),
      ),

    /**
     * Which coverages follow the vehicle when it changes owner.
     *
     * The project owner decided docs/24 Q-66 on 2026-09-25: after a transfer,
     * the previous owner's in-force policy counts for the new owner, for every
     * coverage, until its own validTo — for activation, the dossier and claims.
     * So the default is all four. A later legal change can narrow the list
     * without a code change (AGENTS.md § 9): a coverage left out counts only
     * when the current owner recorded it. Empty means none follows.
     */
    INSURANCE_COVERAGES_FOLLOWING_VEHICLE: z
      .string()
      .prefault(INSURANCE_COVERAGES.join(','))
      .transform((raw) =>
        raw
          .split(',')
          .map((coverage) => coverage.trim())
          .filter((coverage) => coverage.length > 0),
      )
      .pipe(
        z
          .array(z.enum(INSURANCE_COVERAGES))
          // A repeated coverage is a typo, not a wider rule, and it made
          // "all four" and "this one" disagree (PR #108 round 2 #6).
          .refine((list) => new Set(list).size === list.length, {
            message: fixed('INSURANCE_COVERAGES_FOLLOWING_VEHICLE lists a coverage more than once'),
          }),
      ),

    ...optionalWorkOwners,
    /**
     * document-service, asked who owns a document before a reference to it is
     * stored (EXP-002 slice 7). Required: without it nothing can be verified,
     * and an unverified document is never attached.
     */
    DOCUMENT_SERVICE_URL: serviceUrlSchema,
    /** One document lookup, body included. A timeout refuses the attach (503-class). */
    ASSET_DOCUMENT_LOOKUP_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).prefault(3000),

    /** One clearance exchange, body included. A timeout refuses the transfer. */
    ASSET_TRANSFER_CLEARANCE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(30_000)
      .prefault(3000),

    /**
     * How long an owner keeps the machine fenced for a transfer that neither
     * lands nor is released: the backstop for a crash between the question and
     * the commit. The transfer itself must commit within half of it. The
     * owners accept 30 to 3600.
     */
    ASSET_TRANSFER_FENCE_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).prefault(600),

    /**
     * How long a **completed** `POST /v1/assets` under an `Idempotency-Key` is
     * remembered (#169, docs/06 § 6.8). Within it a retry by the same caller
     * with the same body replays the original 201; after it the key is free.
     */
    ASSET_IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).prefault(24),

    /**
     * How long a claim on an `Idempotency-Key` stays **in flight**, in seconds:
     * the lease a registration holds while it works, separate from the hours a
     * completed response is kept (above). A process that dies after its claim
     * committed and before its asset did leaves the claim behind; past the
     * lease a retry takes it over under a new fencing token, and the first
     * holder's late work is refused by that token.
     *
     * Floor 30 s: well above the gateway's upstream timeout (3 s by default),
     * so a request that is merely slow keeps its claim. Ceiling one hour.
     * Default two minutes, as maintenance-service's (#187).
     */
    ASSET_IDEMPOTENCY_CLAIM_LEASE_SECONDS: z.coerce.number().int().min(30).max(3_600).prefault(120),
  });

export const ASSET_ENV_MESSAGES = seal();

export type AssetEnv = z.infer<typeof assetEnvSchema> & { readonly profile: ProvinceProfile };

export function loadAssetEnv(source: NodeJS.ProcessEnv = process.env): AssetEnv {
  const profile = loadProvinceProfile(source);
  const services = provinceServices(profile);
  const fleet = services.has('fleet');
  const maintenance = services.has('maintenance');
  // Discard stale settings before validation, without mutating the caller's environment.
  const selected = { ...source };
  if (!fleet) delete selected.FLEET_SERVICE_URL;
  if (!maintenance) delete selected.MAINTENANCE_SERVICE_URL;
  const env = loadEnv(
    assetEnvSchema.extend({
      ...optionalWorkOwners,
      ...(fleet ? { FLEET_SERVICE_URL: serviceUrlSchema } : {}),
      ...(maintenance ? { MAINTENANCE_SERVICE_URL: serviceUrlSchema } : {}),
    }),
    {
      ...selected,
      SERVICE_NAME: source.SERVICE_NAME ?? 'asset-service',
      PORT: source.PORT ?? source.PORT_ASSET ?? '3103',
      DATABASE_URL: source.DATABASE_URL ?? source.DATABASE_URL_ASSET,
      KAFKA_CLIENT_ID: source.KAFKA_CLIENT_ID ?? 'asset-service',
      KAFKA_CONSUMER_GROUP: source.KAFKA_CONSUMER_GROUP ?? 'asset-service.main',
      CORS_ORIGINS: source.CORS_ORIGINS ?? source.GATEWAY_CORS_ORIGINS ?? '',
    },
    { operationBudgets: assetOperationBudgets, fixedMessages: ASSET_ENV_MESSAGES },
  );
  return { ...env, profile };
}

export function corsOrigins(env: AssetEnv): string[] {
  return env.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

export const SERVICE_NAME = 'asset-service';

/** This service publishes to two topics: the asset stream and, from the
 *  insurance module, its own. Separate topics keep the extraction seam clean
 *  (docs/04 § 4.1) — a consumer that only cares about policies need not read
 *  every asset update. */
export const ASSET_TOPIC = 'rasta.asset.v1';
export const INSURANCE_TOPIC = 'rasta.insurance.v1';
