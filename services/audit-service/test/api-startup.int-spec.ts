import { EnvValidationError } from '@rasta/config';
import { loadAuditEnv, type AuditEnv } from '../src/config/env';
import { ENV } from '../src/tokens';
import { compileApiModule } from './api-helpers';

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

  it.each([
    ['absent', undefined],
    ['malformed', 'private-marker{'],
    ['different', JSON.stringify({ provinceId: 'other-test', modules: ['insurance'] })],
  ] as const)('pins the test selection with a %s inherited profile', async (_label, raw) => {
    if (raw !== undefined) process.env.RASTA_PROVINCE_PROFILE = raw;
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
  });

  it('restores the environment when another startup setting fails validation', async () => {
    process.env.PORT = 'invalid';
    const inherited = { ...process.env };
    await expect(compileApiModule()).rejects.toThrow(EnvValidationError);
    expect(process.env).toStrictEqual(inherited);
  });

  it('keeps the profile mandatory in the production loader', () => {
    process.env.NODE_ENV = 'production';
    expect(() => loadAuditEnv()).toThrow(/RASTA_PROVINCE_PROFILE/);
  });
});
