import { organizationIdSchema } from '@rasta/contracts';
import { InternalTokenService } from '@rasta/nest-common';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const CAPABILITIES = '/v1/transactions/capabilities';
const ELIGIBILITY = '/v1/suppliers/order-eligibility';
export const OTHER_SUPPLIER = organizationIdSchema.parse('ORG-TEST-OTHER-SELLER');

export interface OrderUpstreams {
  readonly url: string;
  economic: 'simulated' | 'not-simulated' | 'unavailable';
  supplier: 'eligible' | 'suspended' | 'wrong-tenant' | 'unavailable';
  readonly capabilityChecks: string[];
  readonly eligibilityChecks: string[];
  reset(): void;
  close(): Promise<void>;
}

/** Read-only placement probes. No payment or workflow routes exist on this listener. */
export async function startOrderUpstreams(
  secret: string,
  eligibleSupplier?: string | readonly string[],
): Promise<OrderUpstreams> {
  const eligible = new Set(
    typeof eligibleSupplier === 'string' ? [eligibleSupplier] : eligibleSupplier,
  );
  const tokens = new InternalTokenService(secret, 'rasta-internal', 300);

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const send = (status: number, body: object = {}): void => {
      response.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      response.end(JSON.stringify(body));
    };
    const path = request.url;
    if (request.method !== 'GET' || (path !== CAPABILITIES && path !== ELIGIBILITY)) {
      return send(404);
    }
    const audience = path === CAPABILITIES ? 'economic-service' : 'supplier-service';
    const token = request.headers['x-internal-token'];
    if (typeof token !== 'string') return send(401);
    const claims = await tokens.verify(token, audience).catch(() => null);
    if (!claims) return send(401);
    const { organizationId } = claims;
    if (
      claims.callerService !== 'marketplace-service' ||
      claims.purpose !== 'SERVICE' ||
      !organizationId
    ) {
      return send(403);
    }
    if (path === CAPABILITIES) {
      fixture.capabilityChecks.push(organizationId);
      if (fixture.economic === 'unavailable') return send(503);
      return send(200, {
        heldProven: true,
        orderHoldDeadlineRequired: true,
        simulated: fixture.economic === 'simulated',
      });
    }
    fixture.eligibilityChecks.push(organizationId);
    if (fixture.supplier === 'unavailable') return send(503);
    if (fixture.supplier === 'wrong-tenant' && eligible.has(organizationId)) {
      return send(200, { organizationId: OTHER_SUPPLIER, eligible: true });
    }
    return send(200, {
      organizationId,
      eligible: eligible.has(organizationId) && fixture.supplier === 'eligible',
    });
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const fixture: OrderUpstreams = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    economic: 'simulated',
    supplier: 'eligible',
    capabilityChecks: [],
    eligibilityChecks: [],
    reset() {
      this.economic = 'simulated';
      this.supplier = 'eligible';
      this.capabilityChecks.length = 0;
      this.eligibilityChecks.length = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return fixture;
}
