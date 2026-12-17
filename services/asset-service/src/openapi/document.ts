import { Module, VersioningType, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { publishApiErrors, healthProbeErrorSchema, type PublishedSchema } from '@rasta/nest-common';
import { AssetController } from '../asset/asset.controller';
import { AssetInternalController, TransferRecordService } from '../asset/transfer-record';
import { AssetSnapshotService } from '../asset/asset-snapshot';
import { InsurancePolicyStandingService } from '../insurance/policy-standing';
import { AssetService } from '../asset/asset.service';
import { InsuranceService } from '../insurance/insurance.service';
import { ClaimService } from '../insurance/claim.service';
import { IdempotencyStore } from '../asset/idempotency';
import { HealthController, MetricsController } from '../health/health.controller';
import { PrismaService } from '../prisma/prisma.service';
import { KafkaEventPublisher } from '../outbox/kafka.publisher';

/** What the routes themselves declare, before the shared error envelope is published. */
export function assetRouteDocument(app: INestApplication, version = '0.1.0'): OpenAPIObject {
  return SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Rasta — Asset Service')
      .setDescription(
        'The asset is the centre of the platform, not the user. Every machine ' +
          'carries an electronic dossier assembled from the events other services ' +
          'publish about it — usage, maintenance, insurance, cost and location. ' +
          'When insurance is disabled, public asset policy and claim operations, insurance ' +
          'document attachments, expiringWithinDays and the INSURANCE timeline filter return ' +
          '403 before replay. Dossiers and timelines omit insurance details, including combined ' +
          'cost totals and counts. Technical inspections remain available.',
      )
      .setVersion(version)
      .addBearerAuth()
      .build(),
  );
}

/** D-121: the one registry of probe routes whose 503 is a health body, not the envelope. */
export const ASSET_PROBE_EXCEPTIONS: Readonly<Record<string, PublishedSchema>> = {
  'GET /health/ready 503': healthProbeErrorSchema('asset-service', 'ready'),
  'GET /health/startup 503': healthProbeErrorSchema('asset-service', 'startup'),
};

/** The builder used by the real application and the documentation fixture. */
export function buildAssetOpenApiDocument(app: INestApplication, version = '0.1.0'): OpenAPIObject {
  return publishApiErrors(assetRouteDocument(app, version), ASSET_PROBE_EXCEPTIONS);
}

/** Decorators only: no database, broker, credentials or external requests. */
@Module({
  controllers: [AssetController, AssetInternalController, HealthController, MetricsController],
  providers: [
    AssetService,
    TransferRecordService,
    AssetSnapshotService,
    InsurancePolicyStandingService,
    InsuranceService,
    ClaimService,
    IdempotencyStore,
    PrismaService,
    KafkaEventPublisher,
  ].map((provide) => ({ provide, useValue: {} })),
})
export class DocumentationModule {}

export async function buildDocumentationApp(
  configure?: (app: INestApplication) => void,
): Promise<INestApplication> {
  const app = await NestFactory.create(DocumentationModule, { logger: false });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  configure?.(app);
  await app.init();
  return app;
}
