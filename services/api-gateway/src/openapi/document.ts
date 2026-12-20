import { Module, VersioningType, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { publishApiErrors } from '@rasta/nest-common';
import { GatewayHealthController, GatewayMetricsController } from '../app.module';
import { GatewayController } from '../proxy/gateway.controller';
import { GATEWAY_ENV, PROVINCE_PROFILE } from '../tokens';
import { ProxyService } from '../proxy/proxy.service';
import { RateLimiter } from '../proxy/rate-limiter';
import { RevocationGate } from '../revocation/revocation-gate';

/** What the routes themselves declare, before the shared error envelope is published. */
export function gatewayRouteDocument(app: INestApplication, version = '0.1.0'): OpenAPIObject {
  return SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('Rasta — API Gateway')
      .setDescription(
        'The single entry point for external traffic. Authenticates, resolves the ' +
          'tenant, rate limits and routes. Holds no business logic and no database.',
      )
      .setVersion(version)
      .addBearerAuth()
      .build(),
  );
}

/** The builder used by the real application and the documentation fixture. */
export function buildGatewayOpenApiDocument(
  app: INestApplication,
  version = '0.1.0',
): OpenAPIObject {
  return publishApiErrors(gatewayRouteDocument(app, version));
}

/** Decorators only: no database, broker, credentials or external requests. */
@Module({
  controllers: [GatewayHealthController, GatewayMetricsController, GatewayController],
  providers: [
    ...[ProxyService, RateLimiter, RevocationGate].map((provide) => ({ provide, useValue: {} })),
    { provide: GATEWAY_ENV, useValue: {} },
    { provide: PROVINCE_PROFILE, useValue: {} },
  ],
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
