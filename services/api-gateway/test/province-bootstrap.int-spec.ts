import { NestApplication } from '@nestjs/core';
import { loadProvinceProfile } from '@rasta/config';
import { installGracefulShutdown } from '@rasta/nest-common';
import { initTelemetry, shutdownTelemetry } from '@rasta/observability';
import type { GatewayEnv } from '../src/config/env';
import { GATEWAY_ENV, PROVINCE_PROFILE } from '../src/tokens';
import { testGatewaySource, testProfile } from './province';

jest.mock('../src/proxy/rate-limiter', () => ({ RateLimiter: jest.fn() }));
jest.mock('@rasta/config', () => {
  const config = jest.requireActual<typeof import('@rasta/config')>('@rasta/config');
  return {
    ...config,
    loadProvinceProfile: jest.fn(config.loadProvinceProfile),
    allowsDeveloperTooling: () => false,
  };
});
jest.mock('@rasta/observability', () => ({
  ...jest.requireActual<typeof import('@rasta/observability')>('@rasta/observability'),
  initTelemetry: jest.fn(),
  shutdownTelemetry: jest.fn(),
}));
jest.mock('@rasta/nest-common', () => ({
  ...jest.requireActual<typeof import('@rasta/nest-common')>('@rasta/nest-common'),
  bootstrapLogger: () => false,
  installNestLogger: jest.fn(),
  installGracefulShutdown: jest.fn(),
  logFatal: jest.fn(),
}));

afterEach(() => jest.restoreAllMocks());

it('keeps the validated purchasing profile and upstreams through gateway startup', async () => {
  const purchasing = { ...testProfile, modules: ['parts', 'procurement', 'rfq'] };
  jest.replaceProperty(process, 'env', {
    ...testGatewaySource(),
    RASTA_PROVINCE_PROFILE: JSON.stringify(purchasing),
  });
  // A second read would silently switch to a different valid deployment.
  jest.mocked(initTelemetry).mockImplementationOnce(() => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ ...testProfile, modules: ['rewards'] });
    process.env.ECONOMIC_SERVICE_URL = 'http://changed:3000';
    return undefined;
  });
  jest.spyOn(process, 'exit').mockImplementation(jest.fn<never, Parameters<typeof process.exit>>());
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const listen = jest.spyOn(NestApplication.prototype, 'listen').mockResolvedValue(undefined);

  await import('../src/main');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(listen).toHaveBeenCalledTimes(1);
  const app = listen.mock.contexts[0] as NestApplication;
  try {
    await app.init();
    expect(process.exit).not.toHaveBeenCalled();
    expect(loadProvinceProfile).toHaveBeenCalledTimes(1);
    const env = app.get<GatewayEnv>(GATEWAY_ENV);
    expect(app.get(PROVINCE_PROFILE)).toBe(env.profile);
    expect(env.profile).toEqual(purchasing);
    expect(env.upstreams).toMatchObject({
      MARKETPLACE_SERVICE_URL: 'http://marketplace:3000',
      PROCUREMENT_SERVICE_URL: 'http://procurement:3000',
      ECONOMIC_SERVICE_URL: 'http://economic:3000',
    });
    expect(installGracefulShutdown).toHaveBeenCalledTimes(1);
    expect(installGracefulShutdown).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        afterClose: shutdownTelemetry,
        timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
      }),
    );
  } finally {
    await app.close();
  }
});
