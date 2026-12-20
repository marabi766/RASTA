import { EnvValidationError } from '@rasta/config';
import { loadAuditEnv, type AuditEnv } from '../src/config/env';
import { ENV } from '../src/tokens';
import { compileApiModule, startApi } from './api-helpers';

describe('audit API harness startup configuration', () => {
  const original = process.env;

  beforeEach(() => {
    // Compile the actual provider graph without starting database or broker I/O.
    process.env = {
      NODE_ENV: 'test',
      DATABASE_URL_AUDIT: 'postgresql://rasta_audit:pw@db.invalid/rasta_audit?schema=audit',
    };
  });

  afterEach(() => {
    process.env = original;
  });

  describe.each([
    ['absent', undefined],
    ['malformed', 'private-marker{'],
    ['different', JSON.stringify({ provinceId: 'other-test', modules: ['insurance'] })],
  ] as const)('with a %s inherited profile', (_label, raw) => {
    beforeEach(() => {
      if (raw !== undefined) process.env.RASTA_PROVINCE_PROFILE = raw;
    });

    it('pins the test selection and preserves the environment through teardown', async () => {
      const inherited = { ...process.env };
      const moduleRef = await compileApiModule();
      try {
        expect(moduleRef.get<AuditEnv>(ENV).profile).toEqual({
          provinceId: 'audit-test',
          modules: ['parts', 'procurement', 'rfq'],
        });
        expect(process.env).toStrictEqual(inherited);
      } finally {
        await moduleRef.close();
      }
      expect(process.env).toStrictEqual(inherited);
    });

    it('restores the environment when startApi rejects an invalid port', async () => {
      process.env.PORT = 'invalid';
      const inherited = { ...process.env };
      const startup = startApi();
      await expect(startup).rejects.toThrow(EnvValidationError);
      await expect(startup).rejects.toThrow(/\bPORT\b/);
      expect(process.env).toStrictEqual(inherited);
    });
  });

  it('keeps the profile mandatory in the production loader', () => {
    process.env.NODE_ENV = 'production';
    expect(() => loadAuditEnv()).toThrow(/RASTA_PROVINCE_PROFILE/);
  });
});
