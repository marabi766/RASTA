import { webServerEnv, type WebServerEnv } from './env';

// The coordinator owns profile validation. Keep the optional binding here so
// a web build without the server profile cannot grant RFQ access by default.
type DiscoveryEnvironment = WebServerEnv & {
  readonly capabilities?: { readonly procurement: boolean; readonly rfq: boolean };
};

export function procurementEnabled(): boolean {
  const { capabilities }: DiscoveryEnvironment = webServerEnv();
  return capabilities?.procurement === true;
}

export function rfqEnabled(): boolean {
  const { capabilities }: DiscoveryEnvironment = webServerEnv();
  return capabilities?.procurement === true && capabilities.rfq === true;
}
