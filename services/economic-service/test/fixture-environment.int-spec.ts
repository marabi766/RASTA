import { EnvValidationError } from '@rasta/config';
import { RewardService } from '../src/reward/reward.service';
import { apiEnvironment, apiTokenVerifier, bearer } from './api-helpers';
import { ITEST_ISSUER, newPrisma, testEnv, wire } from './helpers';
import { ECONOMIC_TEST_SOURCE, provinceJson, PURCHASING_PROVINCE, TEST_PROVINCE } from './province';

describe('the economic fixture environment', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    provinceJson('parts'),
    provinceJson('procurement'),
    provinceJson('procurement', 'rfq'),
    PURCHASING_PROVINCE,
    TEST_PROVINCE,
  ])('constructs services with the same validated selection as HTTP for %s', (profile) => {
    jest.replaceProperty(process, 'env', {
      ...ECONOMIC_TEST_SOURCE,
      NODE_ENV: 'test',
      KAFKA_ALLOW_PLAINTEXT: 'true',
      RASTA_PROVINCE_PROFILE: 'invalid host profile',
    });
    const env = testEnv(profile);
    const api = apiEnvironment({ RASTA_PROVINCE_PROFILE: profile });
    expect(env.RASTA_PROVINCE_PROFILE).toEqual(JSON.parse(profile));
    expect(env.RASTA_PROVINCE_PROFILE).toEqual(api.RASTA_PROVINCE_PROFILE);
    expect(Object.isFrozen(env.RASTA_PROVINCE_PROFILE.modules)).toBe(true);
    // Exercise the real constructors without starting Prisma or any workers.
    const { transactions, rewards } = wire(newPrisma(), env);
    expect(rewards).toBeInstanceOf(RewardService);
    expect(rewards.grantsEnabled).toBe(false);
    const { modules } = env.RASTA_PROVINCE_PROFILE;
    expect(rewards.moduleEnabled).toBe(modules.includes('rewards'));
    expect(testEnv(modules).RASTA_PROVINCE_PROFILE).toEqual(env.RASTA_PROVINCE_PROFILE);
    expect(transactions.isSimulated()).toBe(true);
    const direct = (): void => transactions.assertCreationEnabled('MARKETPLACE_ORDER', null);
    if (modules.includes('parts')) expect(direct).not.toThrow();
    else expect(direct).toThrow();
    expect(() => transactions.assertCreationEnabled('PROCUREMENT_ORDER', 'PROCUREMENT')).toThrow();
  });

  it('validates module lists before constructing any service', () => {
    jest.replaceProperty(process, 'env', {
      ...ECONOMIC_TEST_SOURCE,
      NODE_ENV: 'test',
      KAFKA_ALLOW_PLAINTEXT: 'true',
    });
    expect(() => testEnv([])).toThrow(EnvValidationError);
    expect(() => testEnv(['rfq'])).toThrow(EnvValidationError);
  });

  it('isolates each API profile and issuer across valid and invalid configurations', () => {
    const host = {
      NODE_ENV: 'test',
      DATABASE_URL_ECONOMIC: ECONOMIC_TEST_SOURCE.DATABASE_URL,
      RASTA_PROVINCE_PROFILE: provinceJson('parts'),
      OIDC_ISSUER_URL: ITEST_ISSUER,
    };
    jest.replaceProperty(process, 'env', { ...host });
    const issuer = 'https://other.invalid/realms/rasta';
    const rfq = apiEnvironment({
      RASTA_PROVINCE_PROFILE: provinceJson('procurement', 'rfq'),
      OIDC_ISSUER_URL: issuer,
    });
    expect(rfq.RASTA_PROVINCE_PROFILE.modules).toEqual(['procurement', 'rfq']);
    expect(rfq.OIDC_ISSUER_URL).toBe(issuer);
    expect(process.env).toEqual(host);
    expect(() => apiEnvironment({ RASTA_PROVINCE_PROFILE: provinceJson('rfq') })).toThrow(
      EnvValidationError,
    );
    expect(() => testEnv(provinceJson('rfq'))).toThrow(EnvValidationError);
    expect(process.env).toEqual(host);
    const next = apiEnvironment();
    expect(next.RASTA_PROVINCE_PROFILE).toEqual(JSON.parse(TEST_PROVINCE));
    expect(next.OIDC_ISSUER_URL).toBe(ITEST_ISSUER);
    expect(process.env).toEqual(host);
  });

  it('binds the same subject to each app issuer and preserves explicit issuer claims', async () => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      DATABASE_URL_ECONOMIC: ECONOMIC_TEST_SOURCE.DATABASE_URL,
      OIDC_ISSUER_URL: ITEST_ISSUER,
    });
    const issuer = 'https://other.invalid/realms/rasta';
    const first = apiTokenVerifier(apiEnvironment({ OIDC_ISSUER_URL: issuer }));
    const second = apiTokenVerifier(apiEnvironment());
    const subject = { sub: 'person', roles: [] };
    const token = bearer(subject);
    expect((await first.verifyUserToken(token)).issuer).toBe(issuer);
    expect((await second.verifyUserToken(token)).issuer).toBe(ITEST_ISSUER);
    const previous = bearer({ ...subject, iss: ITEST_ISSUER });
    expect((await first.verifyUserToken(previous)).issuer).toBe(ITEST_ISSUER);
  });

  it('keeps the fixture issuer when a full host environment supplies a different issuer', () => {
    jest.replaceProperty(process, 'env', {
      ...ECONOMIC_TEST_SOURCE,
      NODE_ENV: 'test',
      OIDC_ISSUER_URL: 'https://host-environment.invalid/realms/other',
    });
    expect(wire(newPrisma(), testEnv()).rewards.grantsEnabled).toBe(true);
    expect(testEnv().OIDC_ISSUER_URL).toBe(ITEST_ISSUER);
  });
});
