import { ECONOMIC_TEST_SOURCE, provinceJson, PURCHASING_PROVINCE } from './province';

// Exercise main.ts through AppModule.forRoot without opening a socket or database.
// app.module.shutdown.spec.ts exercises the resulting providers in a real Nest app.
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
  preflightRuntimeRole: jest.fn(async () => {
    // A second read after the asynchronous database check would now fail.
    delete process.env.RASTA_PROVINCE_PROFILE;
  }),
  bootstrapLogger: jest.fn(),
  installNestLogger: jest.fn(),
  installGracefulShutdown: jest.fn(),
  logFatal: jest.fn(),
}));
jest.mock('@nestjs/core', () => ({
  ...jest.requireActual<typeof import('@nestjs/core')>('@nestjs/core'),
  NestFactory: {
    create: jest.fn(async () => ({
      enableVersioning: jest.fn(),
      use: jest.fn(),
      useBodyParser: jest.fn(),
      listen: jest.fn(),
    })),
  },
}));

describe('economic provincial bootstrap', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.replaceProperty(process, 'env', {
      ...ECONOMIC_TEST_SOURCE,
      DATABASE_URL: 'postgresql://rasta_economic@localhost:5432/rasta_economic',
      NODE_ENV: 'test',
      KAFKA_ALLOW_PLAINTEXT: 'true',
    });
    jest
      .spyOn(process, 'exit')
      .mockImplementation(jest.fn<never, Parameters<typeof process.exit>>());
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    undefined,
    'malformed',
    provinceJson(),
    provinceJson('rfq'),
    provinceJson('parts', 'parts'),
    '{"provinceId":"test","modules":["parts"],"mod\\u0075les":["rewards"]}',
  ])('refuses invalid selection %# before telemetry, database or Nest startup', async (raw) => {
    process.env.RASTA_PROVINCE_PROFILE = raw;
    const { EnvValidationError } = await import('@rasta/config');
    const { initTelemetry } = await import('@rasta/observability');
    const { preflightRuntimeRole } = await import('@rasta/nest-common');
    const { NestFactory } = await import('@nestjs/core');

    await expect(import('../src/main')).rejects.toThrow(EnvValidationError);
    expect(initTelemetry).not.toHaveBeenCalled();
    expect(preflightRuntimeRole).not.toHaveBeenCalled();
    expect(NestFactory.create).not.toHaveBeenCalled();
  });

  it.each([
    provinceJson('parts'),
    provinceJson('procurement'),
    provinceJson('procurement', 'rfq'),
    provinceJson('inventory'),
    PURCHASING_PROVINCE,
  ])(
    'passes the single validated profile %s to Nest and registers one shutdown path',
    async (raw) => {
      process.env.RASTA_PROVINCE_PROFILE = raw;
      const { loadProvinceProfile } = await import('@rasta/config');
      const { preflightRuntimeRole, installGracefulShutdown } = await import('@rasta/nest-common');
      const { initTelemetry, shutdownTelemetry } = await import('@rasta/observability');
      const { AppModule } = await import('../src/app.module');
      const { NestFactory } = await import('@nestjs/core');
      const root = jest.spyOn(AppModule, 'forRoot');

      await import('../src/main');
      // main launches bootstrap without awaiting it. Drain its resolved mock I/O.
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(process.exit).not.toHaveBeenCalled();
      expect(initTelemetry).toHaveBeenCalledTimes(1);
      expect(preflightRuntimeRole).toHaveBeenCalledTimes(1);
      expect(loadProvinceProfile).toHaveBeenCalledTimes(1);
      expect(root).toHaveBeenCalledTimes(1);
      const profile = root.mock.calls[0]?.[0].RASTA_PROVINCE_PROFILE;
      expect(profile).toBe(jest.mocked(loadProvinceProfile).mock.results[0]?.value);
      expect(profile).toEqual(JSON.parse(raw));
      const create = jest.mocked(NestFactory.create);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0]?.[0]).toBe(root.mock.results[0]?.value);
      const result = create.mock.results[0];
      if (result?.type !== 'return') throw new Error('Nest did not return an application');
      const app = await result.value;
      expect(app.listen).toHaveBeenCalledTimes(1);
      expect(installGracefulShutdown).toHaveBeenCalledTimes(1);
      expect(installGracefulShutdown).toHaveBeenCalledWith(
        app,
        expect.objectContaining({ afterClose: shutdownTelemetry }),
      );
    },
  );
});
