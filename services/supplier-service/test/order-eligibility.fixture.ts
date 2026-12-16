import { VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OutboxPurgeScheduler, OutboxRelay } from '@rasta/nest-common';
import { AppModule } from '../src/app.module';
import { InMemoryEventPublisher, KafkaEventPublisher } from '../src/outbox/kafka.publisher';
import { PrismaService } from '../src/prisma/prisma.service';

// The marketplace contract test boots this service in its own process. Keep the
// production token verifier, guards and repository. Supply synthetic standing
// dates for the repository to evaluate against a fixed database instant.
async function serve(): Promise<void> {
  const seller = process.env.TEST_ELIGIBLE_SELLER;
  if (process.env.NODE_ENV !== 'test' || !process.send || !seller) {
    throw new Error('Expected the marketplace contract test harness');
  }
  Object.assign(process.env, {
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'sample', modules: ['parts'] }),
    DATABASE_URL: 'postgresql://127.0.0.1:1/test',
    OIDC_ISSUER_URL: 'http://apitest.invalid/realms/rasta',
    OIDC_JWKS_URI: 'http://apitest.invalid/realms/rasta/certs',
    OIDC_AUDIENCE: 'rasta-api',
    KAFKA_BROKERS: '127.0.0.1:1',
    KAFKA_ALLOW_PLAINTEXT: 'true',
  });
  const inert = { start: () => undefined, stop: async () => undefined };
  const registeredAt = new Date('2026-01-01T00:00:00Z');
  const submittedAt = new Date('2026-01-02T00:00:00Z');
  const suspendedAt = new Date('2026-01-03T00:00:00Z');
  const now = new Date('2026-01-04T00:00:00Z');
  const future = new Date('2026-01-04T00:00:00.001Z');
  const tx = {
    $queryRawUnsafe: async () => [{ now }],
    supplier: {
      findFirst: async ({ where: { organizationId } }: { where: { organizationId: string } }) => {
        if (
          ![seller, 'ORG-FUTURE-APPROVAL', 'ORG-FUTURE-LIFT', 'ORG-OPEN'].includes(organizationId)
        ) {
          return null;
        }
        const decidedAt = organizationId === 'ORG-FUTURE-APPROVAL' ? future : submittedAt;
        const reinstatedAt = organizationId === 'ORG-FUTURE-LIFT' ? future : now;
        return {
          organizationId,
          registeredAt,
          qualifications: [{ submittedAt, decidedAt }],
          suspensions: [
            { suspendedAt, reinstatedAt: organizationId === 'ORG-OPEN' ? null : reinstatedAt },
          ],
        };
      },
    },
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue({
      assertRuntimeRole: async () => undefined,
      client: {
        $transaction: (read: (client: typeof tx) => Promise<boolean>) => read(tx),
      },
    })
    .overrideProvider(KafkaEventPublisher)
    .useValue(new InMemoryEventPublisher())
    .overrideProvider(OutboxRelay)
    .useValue(inert)
    .overrideProvider(OutboxPurgeScheduler)
    .useValue(inert)
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.listen(0, '127.0.0.1');
  process.once('disconnect', () => void app.close());
  process.send(await app.getUrl());
}

void serve();
