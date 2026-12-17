// -----------------------------------------------------------------------------
// Telemetry must be initialised before anything else is imported.
//
// The OpenTelemetry auto-instrumentations patch modules (http, pg, kafkajs) as
// they load. Requiring the database client first would leave those spans
// missing entirely — a silent gap that is confusing to diagnose later.
// -----------------------------------------------------------------------------
import { initTelemetry, shutdownTelemetry } from '@rasta/observability';
import { loadEconomicEnv, corsOrigins, SERVICE_NAME } from './config/env';
import { assertNoMigratorCredentials } from '@rasta/config';

// D-045: a service never holds its database owner's credential. Refuse to start,
// before anything is loaded or connected, if one reached this environment
// (@rasta/config owner-credentials.ts).
assertNoMigratorCredentials(process.env);

const env = loadEconomicEnv();

initTelemetry({
  serviceName: SERVICE_NAME,
  serviceVersion: env.SERVICE_VERSION,
  environment: env.NODE_ENV,
  namespace: env.OTEL_SERVICE_NAMESPACE,
  otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
  enabled: env.OTEL_TRACES_ENABLED,
  sampleRatio: env.NODE_ENV === 'production' ? 0.1 : 1,
});

// These imports deliberately sit below initTelemetry(). The auto-instrumentations
// patch http, pg and kafkajs as those modules load, so importing the app graph
// first would leave those spans missing entirely.
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { VersioningType } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { allowsDeveloperTooling } from '@rasta/config';
import helmet from 'helmet';
import {
  installGracefulShutdown,
  bootstrapLogger,
  installNestLogger,
  logFatal,
  preflightRuntimeRole,
} from '@rasta/nest-common';
import { PrismaClient } from './generated/prisma';
import { AppModule } from './app.module';
import { enrichOpenApiDocument, publishOperationSecurity } from './openapi/document';

async function bootstrap(): Promise<void> {
  // D-045: refuse to start as anything but the runtime role before Nest builds a
  // single provider. Nest runs every provider's onModuleInit before AppModule's,
  // and a consumer or a timer starts in its own — gated only there, it could take
  // and commit work under an owner connection first (Codex on #178). A
  // short-lived connection of its own; AppModule still checks, belt and braces.
  await preflightRuntimeRole(
    () => new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } }),
    { service: SERVICE_NAME, runtimeVariable: 'DATABASE_URL_ECONOMIC' },
  );

  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(env), {
    // Nest's own logger is replaced by pino at the module level; this keeps
    // bootstrap noise out of the structured stream.
    logger: bootstrapLogger(env, SERVICE_NAME),
    bufferLogs: true,
  });

  // Every `new Logger(...)` and Nest itself write through the pino logger, so
  // message scrubbing and capping apply to them too (installNestLogger).
  installNestLogger(app);

  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  app.use(
    helmet({
      // This service serves JSON only, so the CSP can be maximally restrictive.
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      hsts: env.NODE_ENV === 'production' ? { maxAge: 31_536_000, includeSubDomains: true } : false,
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );

  const origins = corsOrigins(env);
  if (origins.length > 0) {
    app.enableCors({
      origin: origins,
      credentials: true,
      allowedHeaders: [
        'authorization',
        'content-type',
        'x-correlation-id',
        'x-organization-id',
        'idempotency-key',
        'idempotency-replay-deadline',
        'if-match',
      ],
      exposedHeaders: ['x-correlation-id', 'x-request-id', 'x-trace-id', 'etag', 'retry-after'],
      maxAge: 600,
    });
  }

  // A request body large enough to matter here is a malformed or hostile one.
  app.useBodyParser('json', { limit: '256kb' });

  if (allowsDeveloperTooling(env)) {
    // Nest derives paths, methods and security from the decorators but cannot
    // see a Zod schema, so the payload shapes are filled in afterwards from
    // the very schemas the service validates with (src/openapi/document.ts).
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle('Rasta — Economic Service')
        .setDescription(
          'Wallets, an immutable double-entry ledger, transactions, commission and rewards — ' +
            'the platform financial engine. Every balance is derived from the ledger, every ' +
            'posted entry is append-only, and every correction is a reversal. ' +
            '**The payment provider in this MVP is simulated: there is no bank connection, no ' +
            'custody of funds and no real money movement (ADR-024).** Every payment response ' +
            'says so. Commission rates and reward rules are configuration, not code: with no ' +
            'active rule the commission is zero rather than a default (ADR-023).',
        )
        .setVersion(env.SERVICE_VERSION)
        .addBearerAuth()
        .build(),
    );
    SwaggerModule.setup(
      'docs',
      app,
      publishOperationSecurity(enrichOpenApiDocument(document), app),
    );
  }

  // The one shutdown path (`installGracefulShutdown`, @rasta/nest-common): close
  // the app so Nest's hooks finish, flush telemetry, then exit 0 — or 1 if the
  // close fails or outlasts SHUTDOWN_TIMEOUT_MS. No `enableShutdownHooks()`
  // beside it: two competing paths let the exit cut an in-flight batch off.
  installGracefulShutdown(app, {
    serviceName: SERVICE_NAME,
    timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    afterClose: shutdownTelemetry,
  });

  await app.listen(env.PORT, '0.0.0.0');

  console.warn(
    `[${SERVICE_NAME}] listening on :${env.PORT} (${env.NODE_ENV})` +
      (allowsDeveloperTooling(env) ? ` — docs at http://localhost:${env.PORT}/docs` : ''),
  );
}

bootstrap().catch((error) => {
  logFatal({ serviceName: SERVICE_NAME }, `[${SERVICE_NAME}] failed to start`, error);
  process.exit(1);
});
