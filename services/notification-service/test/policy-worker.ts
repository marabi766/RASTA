import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { FactoryProvider } from '@nestjs/common';
import { parseProvinceProfile } from '@rasta/config';
import { InternalTokenService } from '@rasta/nest-common';
import { AppModule } from '../src/app.module';
import type { ScrubbedLogger } from '../src/logging/scrub';
import { NotificationRepository } from '../src/notification/notification.repository';
import { RECIPIENT_PORT, type RecipientPort } from '../src/recipients/recipient.port';
import { ResolutionWorker } from '../src/resolution/resolution.worker';
import { rulesForProfile } from '../src/rules/rules';
import { ACTIVE_RULES, ENV, SCRUBBED_LOGGER } from '../src/tokens';

type StandingRequest = {
  url: string;
  organizationId: string;
  correlationId: string | null;
};

/** Drive the registered factory without starting timers. Only the HTTP peer is simulated. */
export async function policyWorker(
  repository: NotificationRepository,
  recipients: RecipientPort,
  logger: ScrubbedLogger,
  respond: (tenant: string) => Response,
  configured = true,
): Promise<{ tick(): Promise<number>; requests: StandingRequest[] }> {
  const providers = Reflect.getMetadata('providers', AppModule) as unknown[];
  const provider = providers.find(
    (p): p is FactoryProvider<ResolutionWorker> =>
      typeof p === 'object' && p !== null && 'provide' in p && p.provide === ResolutionWorker,
  );
  if (!provider) throw new Error('Missing resolution worker provider');
  expect(provider.inject).toEqual([
    ENV,
    SCRUBBED_LOGGER,
    NotificationRepository,
    RECIPIENT_PORT,
    InternalTokenService,
    ACTIVE_RULES,
  ]);
  const tokens = new InternalTokenService(randomBytes(32).toString('hex'), 'rasta-internal', 300);
  const worker = await provider.useFactory(
    {
      ASSET_SERVICE_URL: configured ? 'https://assets.example.invalid/' : undefined,
      NOTIFICATION_ASSET_REQUEST_TIMEOUT_MS: 1000,
      NOTIFICATION_IDENTITY_REQUEST_TIMEOUT_MS: 1000,
      NOTIFICATION_RESOLUTION_BATCH_SIZE: 10,
      NOTIFICATION_RESOLUTION_LEASE_SECONDS: 180,
      NOTIFICATION_RESOLUTION_POLL_INTERVAL_MS: 1000,
      NOTIFICATION_RESOLUTION_BACKOFF_MAX_SECONDS: 600,
      NOTIFICATION_MAX_RECIPIENTS_PER_INTENT: 100,
      NOTIFICATION_IN_APP_TTL_DAYS: 60,
    },
    logger,
    repository,
    recipients,
    tokens,
    rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['insurance'] })),
  );
  const requests: StandingRequest[] = [];
  return {
    requests,
    async tick(): Promise<number> {
      const peer = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const headers = new Headers(init?.headers);
        const claims = await tokens.verify(headers.get('x-internal-token') ?? '', 'asset-service');
        if (
          init?.method !== 'GET' ||
          init.redirect !== 'manual' ||
          headers.has('x-organization-id') ||
          headers.has('authorization') ||
          claims.callerService !== 'notification-service' ||
          claims.purpose !== 'SERVICE' ||
          !claims.organizationId
        )
          throw new Error('Unexpected policy reader credentials or method');
        requests.push({
          url: String(input),
          organizationId: claims.organizationId,
          correlationId: headers.get('x-correlation-id'),
        });
        return respond(claims.organizationId);
      });
      try {
        return await worker.tick();
      } finally {
        peer.mockRestore();
      }
    },
  };
}
