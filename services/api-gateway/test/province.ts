import { SERVICE_NAMES } from '../src/config/routes';
import { parseProvinceProfile } from '@rasta/config';

export const testProfile = parseProvinceProfile({
  provinceId: 'gateway-test',
  modules: ['parts', 'procurement', 'rfq', 'inventory', 'return-shipments', 'rewards', 'insurance'],
});

export const testGatewayBase: NodeJS.ProcessEnv = {
  RASTA_PROVINCE_PROFILE: JSON.stringify(testProfile),
  REDIS_URL: 'redis://localhost:6379',
  OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
  OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
  OIDC_AUDIENCE: 'rasta-api',
  INTERNAL_TOKEN_SECRET: 'not-a-secret-placeholder-for-env-parsing-only',
  NODE_ENV: 'test',
};

// Deliberately supply even excluded services to exercise selection on shared hosts.
export function testGatewaySource(url?: string): NodeJS.ProcessEnv {
  return {
    ...testGatewayBase,
    ...Object.fromEntries(
      SERVICE_NAMES.map((name) => [
        `${name.toUpperCase()}_SERVICE_URL`,
        url ?? `http://${name}:3000`,
      ]),
    ),
  };
}
