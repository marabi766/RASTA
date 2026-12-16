import { EnvValidationError } from '@rasta/config';
import { apiEnvironment, apiTokenVerifier, bearer } from './api-helpers';
import { ITEST_ISSUER, testEnv } from './helpers';
import { ECONOMIC_TEST_SOURCE, provinceJson, TEST_PROVINCE } from './province';

describe('the economic fixture environment', () => {
  afterEach(() => jest.restoreAllMocks());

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
    expect(testEnv().OIDC_ISSUER_URL).toBe(ITEST_ISSUER);
  });
});
