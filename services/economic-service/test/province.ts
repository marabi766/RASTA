import type { ProvinceModule } from '@rasta/config';

/** Synthetic startup input shared by unit, service and HTTP fixtures. */
export function provinceJson(...modules: ProvinceModule[]): string {
  return JSON.stringify({ provinceId: 'economic-test', modules });
}

export const PURCHASING_PROVINCE = provinceJson('parts', 'procurement', 'rfq');
export const TEST_PROVINCE = provinceJson('parts', 'procurement', 'rfq', 'rewards');

/** Everything the schema demands, with nothing optional decided. */
export const ECONOMIC_TEST_SOURCE: NodeJS.ProcessEnv = {
  RASTA_PROVINCE_PROFILE: TEST_PROVINCE,
  DATABASE_URL: 'postgresql://u:p@localhost:5432/rasta_economic?schema=public',
  KAFKA_BROKERS: 'localhost:9092',
  OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
  OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
  OIDC_AUDIENCE: 'rasta-api',
  INTERNAL_TOKEN_SECRET: 'a_secret_that_is_at_least_thirty_two_chars',
  MAINTENANCE_SERVICE_URL: 'http://localhost:3105',
  FLEET_SERVICE_URL: 'http://localhost:3104',
  CONTRACT_SERVICE_URL: 'http://localhost:3111',
};

export const DUPLICATE_PROFILE_KEYS = [
  '{"provinceId":"profile-probe","modules":["parts"],"modules":["procurement","rfq","rewards"]}',
  '{"provinceId":"profile-probe","modules":["procurement","rfq","rewards"],"modules":["parts"]}',
  '{"provinceId":"profile-probe","modules":["parts"],"m\\u006fdules":["procurement","rfq","rewards"]}',
  '{"m\\u006fdules":["procurement","rfq","rewards"],"provinceId":"profile-probe","modules":["parts"]}',
  '{"m\\u006fdules":["parts"],"provinceId":"profile-probe","modules":["procurement","rfq","rewards"]}',
  '{"provinceId":"profile-probe","modules":["procurement","rfq","rewards"],"province\\u0049d":"other"}',
  '{"provinceId":"profile-probe","provinceId":"profile-probe","modules":["procurement","rfq","rewards"]}',
];
