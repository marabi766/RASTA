import { z } from 'zod';
import { parsableUrl, legacyParse } from '@rasta/contracts';

import { isTenantRole } from './realm-roles';
import {
  MAX_BOOTABLE_CONSTRUCTION_RETENTION_HOURS,
  MAX_REPLAY_MARGIN_SECONDS,
  MIN_REPLAY_MARGIN_MS,
  procurementDemandWindowFits,
  projectCreateWindowFits,
  replayMarginCoversClockBudget,
} from './unresolved-request-policy';

/**
 * Server-only configuration for the portal (ADR-059).
 *
 * Every value here is read on the server and **none of it is prefixed
 * `NEXT_PUBLIC_`**, which is what keeps it out of the browser bundle. That is
 * not a style preference: `docs/16 § ۱۶٫۱۱` forbids a secret in a
 * `NEXT_PUBLIC_` variable, and Next.js decides what ships to the browser by
 * exactly that prefix.
 *
 * ## Why a missing session key refuses the boot
 *
 * The same shape `ECONOMIC_PAYMENT_PROVIDER` and `NOTIFICATION_MAIL_ADAPTER`
 * already use in this repository. A portal that started without a key would
 * have to do one of two things with the session cookie: leave it unencrypted,
 * or invent a key at startup. The first hands anybody who can read a cookie a
 * working refresh token. The second logs every user out on every deploy and on
 * every replica that happens to answer, which reads as an outage nobody can
 * reproduce. Refusing to start is the honest third option.
 */

/** Long enough that a key is a key rather than a password somebody typed. */
const MIN_SECRET_LENGTH = 32;

/**
 * A URL a browser or a server could actually fetch.
 *
 * `z.string().url()` alone accepts `gateway:3000`, because that parses as a
 * URL with the scheme `gateway:`. It would then be stored, joined against and
 * fetched, and the failure would surface as a connection error at runtime
 * rather than as a refusal at boot — which is the whole point of validating
 * configuration.
 *
 * Nor a username or password in it: the portal calls these with `fetch`, which
 * refuses such a URL on every call with a TypeError that repeats it whole —
 * the password in it — into the server log (#385 r5).
 */
const httpUrl = z
  .string()
  .check(parsableUrl())
  .refine(
    (value) => value.startsWith('http://') || value.startsWith('https://'),
    'Expected an http(s) URL',
  )
  .refine((value) => {
    // Not URL.parse: jsdom's URL (the tests' environment) has no static parse.
    try {
      const url = new URL(value);
      return url.username === '' && url.password === '';
    } catch {
      // Not a URL: refused by `.url()` above. The error is dropped, not kept.
      return true;
    }
  }, 'Expected a URL without a username or password');

/** The oversight role has aggregate access only; no setting here may grant it a screen. */
const OVERSIGHT_ROLE = 'AUDITOR';

/** The platform administrator, whom inventory-service refuses too (Q-103). */
const PLATFORM_ROLE = 'SYSTEM_ADMIN';

/**
 * The smallest `WEB_PROCUREMENT_REPLAY_MARGIN_SECONDS`. procurement-service refuses a
 * passed deadline on its own clock (FU-156); this margin is kept as a second guard,
 * wide enough to absorb a wait inside the service on its own.
 */
const PROCUREMENT_MIN_REPLAY_MARGIN_SECONDS = 5 * 60;

/**
 * A comma-separated role list, trimmed, empty elements dropped, never naming the
 * oversight role — nor any other role in `alsoRefused`.
 */
function roleList(name: string, fallback: string, alsoRefused: readonly string[] = []) {
  const refused = [OVERSIGHT_ROLE, ...alsoRefused];
  return z
    .string()
    .prefault(fallback)
    .transform((raw) =>
      raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    )
    .refine((roles) => !roles.some((role) => refused.includes(role)), {
      message: `${name} may not name ${refused.join(' or ')}`,
    });
}

/** A closed code, as contract-service keeps it: upper-case words, 2 to 64 characters. */
const REASON_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

/** A comma-separated list of closed codes, trimmed, at least one, none twice. */
function reasonCodeList(name: string, fallback: string) {
  return z
    .string()
    .prefault(fallback)
    .transform((raw) =>
      raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    )
    .refine((codes) => codes.length > 0, { message: `${name} must name at least one reason` })
    .refine((codes) => codes.every((code) => REASON_CODE.test(code)), {
      message: `${name} names a code that is not upper-case words`,
    })
    .refine((codes) => new Set(codes).size === codes.length, {
      message: `${name} names a reason twice`,
    });
}

const schema = z.object({
  /**
   * The only origin this portal's server code is allowed to call.
   *
   * ADR-058 § 3 and ADR-059 § 3: every cross-cutting control — JWT
   * verification, tenant resolution, rate limiting, correlation, the circuit
   * breaker — lives in the gateway. `gateway.ts` refuses any other host, and a
   * test holds that rather than a sentence in a README.
   */
  API_GATEWAY_URL: httpUrl,

  /** Keycloak realm issuer. The discovery document hangs off it. */
  OIDC_ISSUER_URL: httpUrl,
  /** The public client the development realm already ships (`rasta-web`). */
  OIDC_CLIENT_ID: z.string().min(1),

  /**
   * Where Keycloak sends the browser back, as the browser sees it.
   *
   * Explicit rather than derived from the request host: a redirect URI built
   * from a header is a redirect URI an attacker can influence, and Keycloak
   * matches it exactly against its registered list.
   */
  WEB_PUBLIC_ORIGIN: httpUrl,

  /** 32 bytes or more. Seals the session cookie; never leaves the server. */
  WEB_SESSION_SECRET: z.string().min(MIN_SECRET_LENGTH),

  /**
   * How long a session cookie may live at most, regardless of token lifetimes.
   *
   * A ceiling rather than the whole story: the access token inside it expires
   * far sooner and is refreshed. This bounds how long a stolen cookie is worth
   * anything, which matters because ADR-059 accepts that a sealed session
   * cannot be revoked centrally.
   */
  WEB_SESSION_MAX_AGE_SECONDS: z.coerce
    .number()
    .int()
    .min(300)
    .max(30 * 24 * 60 * 60)
    .prefault(12 * 60 * 60),

  /**
   * Whether the session cookie carries `Secure`.
   *
   * Defaults to true, and the only reason it can be turned off is local
   * development over plain HTTP, where a `Secure` cookie is simply never sent
   * and the portal appears to log nobody in.
   */
  /**
   * Redis, for coordinating token refreshes across replicas
   * (`refresh-coordinator.ts`).
   *
   * **Required in production** (see `loadWebServerEnv`): the documented
   * topology runs two replicas (`docs/12` § 12.4), where per-process
   * coordination is not a safe fallback. Optional in development and test,
   * where one process is the norm and a warning says what is missing.
   */
  WEB_REDIS_URL: z
    .string()
    .check(parsableUrl())
    .refine(
      (value) => value.startsWith('redis://') || value.startsWith('rediss://'),
      'Expected a redis:// or rediss:// URL',
    )
    .optional(),

  /**
   * Which roles are shown the Projects link, and the owner side of the Tenders
   * link (`server/portal-nav.ts`) — construction-service gates both by the
   * same configured roles. The bidder side of Tenders needs `CONTRACTOR`, fixed
   * in the service, so it has no setting.
   *
   * These **mirror** construction-service's `CONSTRUCTION_PROJECT_ROLES`
   * (default `ORGANIZATION_ADMIN`) and `CONSTRUCTION_PROJECT_READER_ROLES`
   * (default none) and must be changed together with them. They decide only
   * whether a link is drawn; the service still decides who may read, and a
   * refusal is rendered as an outcome. `AUDITOR` is refused at boot, as the
   * service refuses it: the oversight role has aggregate access only.
   */
  WEB_PROJECT_ROLES: roleList('WEB_PROJECT_ROLES', 'ORGANIZATION_ADMIN'),
  WEB_PROJECT_READER_ROLES: roleList('WEB_PROJECT_READER_ROLES', ''),

  /**
   * Who may open a tender's bids and read them afterwards
   * (`server/tender-owner.ts`). This **mirrors** construction-service's
   * `CONSTRUCTION_TENDER_OPEN_ROLES` and must be changed together with it:
   * empty (the default) means the owner's own role set, `WEB_PROJECT_ROLES`,
   * as there. `SYSTEM_ADMIN` and `CONTRACTOR` are refused here as they are
   * there — neither opens or reads a bid (ADR-066 § 4). It decides only which
   * forms are drawn; the service decides again.
   */
  WEB_TENDER_OPEN_ROLES: roleList('WEB_TENDER_OPEN_ROLES', '', ['SYSTEM_ADMIN', 'CONTRACTOR']),

  /**
   * Who may evaluate a tender's opened bids and read the matrix, and who may
   * award an evaluated tender (`server/tender-evaluation.ts`). These **mirror**
   * construction-service's `CONSTRUCTION_TENDER_EVALUATE_ROLES` and
   * `CONSTRUCTION_TENDER_AWARD_ROLES` and must be changed together with them:
   * empty (the default) means the owner's own role set, `WEB_PROJECT_ROLES`,
   * as there. `SYSTEM_ADMIN` and `CONTRACTOR` are refused as they are there.
   */
  WEB_TENDER_EVALUATE_ROLES: roleList('WEB_TENDER_EVALUATE_ROLES', '', [
    'SYSTEM_ADMIN',
    'CONTRACTOR',
  ]),
  WEB_TENDER_AWARD_ROLES: roleList('WEB_TENDER_AWARD_ROLES', '', ['SYSTEM_ADMIN', 'CONTRACTOR']),

  /**
   * The optional conflict-of-interest rules in force (`server/tender-evaluation.ts`).
   * This **mirrors** construction-service's `CONSTRUCTION_COI_RULES` — the same
   * closed set, the same default (`AWARDER_NOT_EVALUATOR`, on unless switched
   * off; an empty value switches every rule off) — and must be changed together
   * with it. A name outside the set stops the portal at boot, as it stops the
   * service. It decides only which forms are drawn; the service decides again.
   */
  WEB_TENDER_COI_RULES: z
    .string()
    .prefault('AWARDER_NOT_EVALUATOR')
    .transform((raw) =>
      raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    )
    .pipe(z.array(z.enum(['AWARDER_NOT_EVALUATOR', 'EVALUATOR_NOT_TENDER_AUTHOR']))),

  /**
   * Which roles are shown the Inventory link (`server/portal-nav.ts`).
   *
   * These **mirror** inventory-service's `INVENTORY_OPERATOR_ROLES` and
   * `INVENTORY_READER_ROLES` (both default `ORGANIZATION_ADMIN`, Q-103) and
   * must be changed together with them. They gate warehouse reads and origin
   * shipment visibility in the portal. The service independently refuses
   * `AUDITOR` and `SYSTEM_ADMIN` whatever the configuration says and refuses to
   * start naming either, so the portal does the same.
   */
  WEB_INVENTORY_ROLES: roleList('WEB_INVENTORY_ROLES', 'ORGANIZATION_ADMIN', [PLATFORM_ROLE]),
  WEB_INVENTORY_READER_ROLES: roleList('WEB_INVENTORY_READER_ROLES', 'ORGANIZATION_ADMIN', [
    PLATFORM_ROLE,
  ]),

  /**
   * Which roles are shown the Contracts link, on the employer's side
   * (`server/portal-nav.ts`). The contractor's side needs `CONTRACTOR`, fixed
   * in contract-service (ADR-068 § 7), so it has no setting here — the same
   * shape as the bidder side of Tenders.
   *
   * This **mirrors** contract-service's `CONTRACT_READER_ROLES` (default
   * `ORGANIZATION_ADMIN`) and must be changed together with it. It decides
   * only whether a link is drawn; the service still decides who may read, and
   * a refusal is rendered as an outcome. `AUDITOR` is refused at boot, as the
   * service refuses it on both sides.
   *
   * contract-service has no separate "extra reader" role the way
   * construction-service's projects do, so there is one setting here, not a
   * pair — see docs/16 § ۱۶٫۶ for the note that explains this choice.
   */
  WEB_CONTRACT_READER_ROLES: roleList('WEB_CONTRACT_READER_ROLES', 'ORGANIZATION_ADMIN'),

  /**
   * How long marketplace-service keeps an idempotency record, in hours — the
   * window in which a return command re-sent under its original key is a
   * replay rather than a new command (`server/return-replay.ts`). A return
   * request run again under a fresh record is a **second request** for the
   * same goods, so past this window the portal never re-sends one.
   *
   * This **mirrors** marketplace-service's `MARKETPLACE_IDEMPOTENCY_TTL_HOURS`
   * (same bounds, 1..168) and must be changed together with it, or set lower.
   * The default is that setting's floor, as for economic-service's below.
   */
  WEB_MARKETPLACE_IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).prefault(1),

  /**
   * How much earlier than that retention the portal stops re-sending a
   * return command, in seconds: room for the request to reach
   * marketplace-service. Same bounds as the dispute margin.
   */
  WEB_RETURN_REPLAY_MARGIN_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(30 * 60)
    .prefault(10 * 60),

  /**
   * Who, on the employer's side, is drawn the forms that cancel a draft,
   * propose an amendment and plan or change a milestone (`server/contract-commands.ts`).
   *
   * These **mirror** contract-service's `CONTRACT_CANCEL_ROLES`,
   * `CONTRACT_AMENDMENT_ROLES` and `CONTRACT_MILESTONE_ROLES` (each default
   * `ORGANIZATION_ADMIN`; empty means nobody, as there) and must be changed
   * together with them. The contract view carries no list of what the caller
   * may do, so this is how the page knows; they decide only what is drawn —
   * the service decides again, and a refusal is said in fixed words. Who signs
   * for the employer is not one of these: it is the `contract.signature`
   * policy in force, which the page reads.
   */
  WEB_CONTRACT_CANCEL_ROLES: roleList('WEB_CONTRACT_CANCEL_ROLES', 'ORGANIZATION_ADMIN'),
  WEB_CONTRACT_AMENDMENT_ROLES: roleList('WEB_CONTRACT_AMENDMENT_ROLES', 'ORGANIZATION_ADMIN'),
  WEB_CONTRACT_MILESTONE_ROLES: roleList('WEB_CONTRACT_MILESTONE_ROLES', 'ORGANIZATION_ADMIN'),

  /**
   * The closed lists of reasons a draft is cancelled for and an amendment is
   * proposed for — the choices the two forms offer. These **mirror**
   * contract-service's `CONTRACT_CANCEL_REASON_CODES` and
   * `CONTRACT_AMENDMENT_REASON_CODES` (same defaults, same shape) and must be
   * changed together with them: a code the service does not list is refused
   * (`CANCEL_REASON_NOT_ALLOWED`, `AMENDMENT_REASON_NOT_ALLOWED`) and said in
   * fixed words. The codes have no legal meaning; a code the portal has no
   * Persian word for is offered as itself (`lib/contract-command-fields.ts`).
   */
  WEB_CONTRACT_CANCEL_REASON_CODES: reasonCodeList(
    'WEB_CONTRACT_CANCEL_REASON_CODES',
    'TERMS_NOT_AGREED,CONTRACTOR_WITHDREW,AWARD_ERROR,OTHER',
  ),
  WEB_CONTRACT_AMENDMENT_REASON_CODES: reasonCodeList(
    'WEB_CONTRACT_AMENDMENT_REASON_CODES',
    'SCOPE_CHANGE,PRICE_ADJUSTMENT,SCHEDULE_CHANGE,OTHER',
  ),

  /**
   * Whether a draft one side has already signed is still drawn a cancel form.
   * This **mirrors** contract-service's `CONTRACT_CANCEL_AFTER_SIGNATURE`
   * (default false, Q-95 (4)) and must be changed together with it.
   */
  WEB_CONTRACT_CANCEL_AFTER_SIGNATURE: z
    .enum(['true', 'false'])
    .prefault('false')
    .transform((value) => value === 'true'),

  /**
   * How long economic-service keeps an idempotency record, in hours — the
   * window in which a dispute command re-sent under its original key is a
   * replay rather than a new command (`server/dispute-replay.ts`, PR 319
   * review 2, finding 2).
   *
   * This **mirrors** economic-service's `ECONOMIC_IDEMPOTENCY_TTL_HOURS`
   * (same bounds, 1..168) and must be changed together with it, or set lower.
   * The default is that setting's **floor**, not its default: a value lower
   * than the service's only offers the re-send for less time than it could
   * be; a higher one would offer a re-send the service may execute as new.
   */
  WEB_ECONOMIC_IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).prefault(1),

  /**
   * How much earlier than that retention the portal stops re-sending a
   * dispute command, in seconds: room for the request to travel from the
   * portal to economic-service, so a re-send let through just before the
   * deadline cannot arrive after the record is gone. At most half an hour,
   * so the window is never shorter than thirty minutes.
   */
  WEB_DISPUTE_REPLAY_MARGIN_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(30 * 60)
    .prefault(10 * 60),

  /**
   * How long contract-service keeps an idempotency record, in hours — the
   * window in which a statement or contract command re-sent under its
   * original key is a replay rather than a new command
   * (`server/statement-replay.ts`, `server/contract-command-replay.ts`). A
   * draft, an amendment or a milestone run again under a fresh record is a
   * **second one**, so past this window the portal never re-sends one.
   *
   * This **mirrors** contract-service's `CONTRACT_IDEMPOTENCY_TTL_HOURS`
   * (same bounds, 1..168) and must be changed together with it, or set lower.
   * The default is that setting's floor, as for economic-service's above.
   *
   * The project-create window (this retention less the margin below, plus the
   * portal's 30 s clock allowance) may not exceed
   * `PROJECT_CREATE_MAX_REPLAY_WINDOW_SECONDS` (`@rasta/contracts`, 3 300 s):
   * construction-service refuses a replay deadline past its own retention
   * less its fence budget, and refuses to start unless it can accept that
   * much. Beyond it the portal refuses to start (`loadWebServerEnv`), so an
   * honest client never meets the refusal. With 1 h that means a margin of at
   * least 330 s.
   */
  WEB_CONTRACT_IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).prefault(1),

  /**
   * How much earlier than that retention the portal stops re-sending a
   * statement command, in seconds: room for the request to reach
   * contract-service. Same bounds as the dispute margin.
   */
  WEB_CONTRACT_REPLAY_MARGIN_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(30 * 60)
    .prefault(10 * 60),

  /**
   * How long construction-service keeps an idempotency record, in hours — the
   * window in which a bid re-sent under its original key is answered with its
   * stored receipt rather than run again (`server/bid-replay.ts`).
   *
   * This is the portal's own bound on construction-service's
   * `CONSTRUCTION_IDEMPOTENCY_TTL_HOURS` (the service accepts 1..168 and keeps
   * records that long): it must not exceed the service's setting, and it may be
   * no more than `MAX_BOOTABLE_CONSTRUCTION_RETENTION_HOURS` (1), the longest
   * retention that can boot at all given the cap below
   * (`unresolved-request-policy.ts` derives it; a larger value could only fail
   * at start, so the schema refuses it here). The default is the service
   * setting's floor.
   *
   * The project-create window (this retention less the margin below, plus the
   * portal's 30 s clock allowance) may not exceed
   * `PROJECT_CREATE_MAX_REPLAY_WINDOW_SECONDS` (`@rasta/contracts`, 3 300 s):
   * construction-service refuses a replay deadline past its own retention
   * less its fence budget, and refuses to start unless it can accept that
   * much. Beyond it the portal refuses to start (`loadWebServerEnv`), so an
   * honest client never meets the refusal. With 1 h that means a margin of at
   * least 330 s.
   */
  WEB_CONSTRUCTION_IDEMPOTENCY_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_BOOTABLE_CONSTRUCTION_RETENTION_HOURS)
    .prefault(1),

  /**
   * How much earlier than that retention the portal stops re-sending a bid
   * command, in seconds: room for the request to reach construction-service.
   * Same bounds as the dispute margin, and at least `2 × MAX_CLOCK_SKEW_MS +
   * MAX_REQUEST_TIMEOUT_MS` (75 s: `unresolved-request-policy.ts`) — below that
   * the portal refuses to start (`loadWebServerEnv`).
   */
  WEB_CONSTRUCTION_REPLAY_MARGIN_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(MAX_REPLAY_MARGIN_SECONDS)
    .prefault(10 * 60),

  /**
   * How long inventory-service keeps an idempotency record, in hours — the
   * window in which an inventory command re-sent under its original key is
   * answered with its stored response rather than run again
   * (`server/inventory-replay.ts`). A receipt or an adjustment run again under
   * a fresh record would move stock **twice**, so past this window the portal
   * never re-sends one.
   *
   * This **mirrors** inventory-service's `INVENTORY_IDEMPOTENCY_TTL_HOURS`
   * (same bounds, 1..168; the service's default is 24) and must be changed
   * together with it, or set lower. The default is that setting's floor, as for
   * the services above.
   */
  WEB_INVENTORY_IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).prefault(1),

  /**
   * How much earlier than that retention the portal stops re-sending an
   * inventory command, in seconds: room for the request to reach
   * inventory-service. Same bounds as the dispute margin.
   */
  WEB_INVENTORY_REPLAY_MARGIN_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(30 * 60)
    .prefault(10 * 60),

  /**
   * Which roles are offered the demand screens and the demand form
   * (`/procurement/demands`, `server/demand-commands.ts`).
   *
   * This **mirrors** procurement-service's `PROCUREMENT_DEMAND_ROLES` (default
   * `PROCUREMENT_USER,ORGANIZATION_ADMIN`) and must be changed together with it.
   * It decides only what is drawn; the service decides on every request. The
   * service refuses `AUDITOR` and `SYSTEM_ADMIN` whatever its configuration says
   * and refuses to start naming either, so the portal does the same.
   */
  WEB_PROCUREMENT_DEMAND_ROLES: roleList(
    'WEB_PROCUREMENT_DEMAND_ROLES',
    'PROCUREMENT_USER,ORGANIZATION_ADMIN',
    [PLATFORM_ROLE],
  ),
  // Mirror PROCUREMENT_AGGREGATION_SETTING_ROLES. Demand roles also have read access.
  WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: roleList(
    'WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES',
    'ORGANIZATION_ADMIN',
    [PLATFORM_ROLE],
  ).refine((roles) => roles.length > 0 && roles.every(isTenantRole), {
    message: 'Expected a non-empty list of known tenant roles',
  }),
  // Mirror the procurement service's buyer and invited-supplier list grants.
  WEB_PROCUREMENT_RFQ_ISSUER_ROLES: roleList(
    'WEB_PROCUREMENT_RFQ_ISSUER_ROLES',
    'ORGANIZATION_ADMIN',
    [PLATFORM_ROLE],
  ),
  WEB_PROCUREMENT_SUPPLIER_ROLES: roleList('WEB_PROCUREMENT_SUPPLIER_ROLES', 'SUPPLIER', [
    PLATFORM_ROLE,
  ]),

  /**
   * How long, in hours, procurement-service answers a demand command re-sent
   * under its original key with its stored response instead of running it again
   * (`server/demand-replay.ts`). A demand submitted again under a fresh record is
   * a second demand in the window, so past this window the portal never re-sends.
   *
   * This **mirrors** procurement-service's `PROCUREMENT_IDEMPOTENCY_TTL_HOURS`
   * (same bounds, 1..168; the service's default is 24) and must be changed
   * together with it, or set lower. The default is that setting's floor.
   */
  WEB_PROCUREMENT_IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).prefault(1),

  /**
   * How much earlier than that retention the portal stops re-sending a demand
   * command, in seconds. Every send carries its deadline as
   * `Idempotency-Replay-Deadline`, which procurement-service refuses on its own
   * clock once passed (FU-156): that is the guarantee, and this margin a second
   * guard — two clock skews and one request (`MIN_REPLAY_MARGIN_MS`) plus a wait
   * inside the service, so the floor stays five minutes. The window (retention
   * less this margin, plus the portal's 30 s allowance) may not exceed
   * `PROCUREMENT_MAX_REPLAY_WINDOW_SECONDS` (`@rasta/contracts`, 3 300 s), or the
   * portal refuses to start (`loadWebServerEnv`).
   */
  WEB_PROCUREMENT_REPLAY_MARGIN_SECONDS: z.coerce
    .number()
    .int()
    .min(Math.max(MIN_REPLAY_MARGIN_MS / 1000, PROCUREMENT_MIN_REPLAY_MARGIN_SECONDS))
    .max(MAX_REPLAY_MARGIN_SECONDS)
    .prefault(10 * 60),

  WEB_COOKIE_SECURE: z
    .enum(['true', 'false'])
    .prefault('true')
    .transform((value) => value === 'true'),
});

export type WebServerEnv = z.infer<typeof schema>;

/**
 * Reads and validates the server environment.
 *
 * Takes its source rather than reaching for `process.env`, so the tests
 * exercise the real schema instead of a copy of it.
 */
export function loadWebServerEnv(
  // A plain record rather than `NodeJS.ProcessEnv`: that type requires
  // `NODE_ENV`, and a test would have to supply it to talk about anything
  // else. `NODE_ENV` is read for one rule only: `WEB_REDIS_URL` in production.
  source: Record<string, string | undefined> = process.env,
): WebServerEnv {
  const parsed = legacyParse(schema, source);
  const missing = parsed.success ? [] : parsed.refusal.issues.map((issue) => issue.path.join('.'));

  // The one rule that depends on where the portal runs. Production is two
  // replicas, and two replicas without shared coordination race for every
  // refresh token (ADR-059 addendum).
  if (source.NODE_ENV === 'production' && !source.WEB_REDIS_URL) missing.push('WEB_REDIS_URL');

  // The clock budget of the replay deadlines (`unresolved-request-policy.ts`):
  // the margin must cover two clock skews and one request, or a key could be
  // resent after the service forgot it. Refuse to start rather than run without.
  if (
    parsed.success &&
    !replayMarginCoversClockBudget(parsed.data.WEB_CONSTRUCTION_REPLAY_MARGIN_SECONDS)
  ) {
    missing.push('WEB_CONSTRUCTION_REPLAY_MARGIN_SECONDS');
  }
  // The window itself must fit what construction-service accepts: its replay fence refuses a deadline
  // later than its retention less B, and both sides are held to one shared constant
  // (`PROJECT_CREATE_MAX_REPLAY_WINDOW_SECONDS`). The portal cannot read the service's settings, so it is
  // this side that refuses to start when its own window is too long (D-067).
  if (
    parsed.success &&
    !projectCreateWindowFits(
      parsed.data.WEB_CONSTRUCTION_IDEMPOTENCY_TTL_HOURS,
      parsed.data.WEB_CONSTRUCTION_REPLAY_MARGIN_SECONDS,
    )
  ) {
    missing.push('WEB_CONSTRUCTION_IDEMPOTENCY_TTL_HOURS');
  }
  // The demand window against procurement-service's fence, by the same shared-constant rule (FU-156).
  if (
    parsed.success &&
    !procurementDemandWindowFits(
      parsed.data.WEB_PROCUREMENT_IDEMPOTENCY_TTL_HOURS,
      parsed.data.WEB_PROCUREMENT_REPLAY_MARGIN_SECONDS,
    )
  ) {
    missing.push('WEB_PROCUREMENT_IDEMPOTENCY_TTL_HOURS');
  }

  if (!parsed.success || missing.length > 0) {
    // Names only, never values: this object holds the session key.
    throw new Error(
      `The portal cannot start: its server configuration is incomplete or invalid (${missing.join(', ')}). ` +
        'See ADR-059 and .env.example.',
    );
  }
  return parsed.data;
}

let cached: WebServerEnv | undefined;

/** The validated environment, read once per process. */
export function webServerEnv(): WebServerEnv {
  cached ??= loadWebServerEnv();
  return cached;
}
