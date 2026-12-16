import { randomUUID } from 'node:crypto';
import { expect, idempotencyKey, type Actor } from '../../src/api';
import { ORG } from '../../src/env';

export const GOODS = 'GOODS_SUPPLY';
const STATEMENT = 'E2E marketplace parts supplier';

interface Qualification {
  id: string;
  capability: string;
  statement: string | null;
  state: string;
  current: boolean;
}

export interface Seller {
  id: string;
  organizationId: string;
  displayName: string;
  status: string;
  capabilities: string[];
  qualifiedFor: string[];
  qualifications: Qualification[];
  suspensions: { id: string; open: boolean }[];
}

// Registration is unique per organization. Reuse only our synthetic profile,
// including when a single spec is rerun against the same isolated stack.
export async function activeSeller(
  seller: Actor,
  organizationId: typeof ORG.a | typeof ORG.b,
): Promise<Seller> {
  const displayName = `E2E marketplace ${organizationId}`;
  const directory = await seller.get(
    `/v1/suppliers?organizationId=${encodeURIComponent(organizationId)}`,
  );
  expect(directory.status).toBe(200);
  const { items } = directory.body as { items: { id: string; organizationId: string }[] };
  expect(items.length).toBeLessThanOrEqual(1);
  const existing = items[0];
  if (existing) expect(existing.organizationId).toBe(organizationId);

  const response = existing
    ? await seller.get(`/v1/suppliers/${existing.id}`)
    : await seller.post('/v1/suppliers', { body: { displayName, capabilities: [GOODS] } });
  expect(response.status).toBe(existing ? 200 : 201);
  const profile = response.body as Seller;
  expect(profile.organizationId).toBe(organizationId);
  expect(profile.displayName === displayName).toBe(true);
  expect(profile.status).toBe('ACTIVE');
  expect(profile.capabilities).toContain(GOODS);
  return profile;
}

export async function qualifySeller(tenantB: Actor, systemAdmin: Actor): Promise<Seller> {
  let profile = await activeSeller(tenantB, ORG.b);
  if (!profile.qualifiedFor.includes(GOODS)) {
    const path = `/v1/suppliers/${profile.id}/qualifications`;
    let submission = profile.qualifications.find(
      (q) => q.capability === GOODS && q.state === 'SUBMITTED',
    );
    if (!submission) {
      const submitted = await tenantB.post(path, {
        body: { capability: GOODS, statement: STATEMENT },
      });
      expect(submitted.status).toBe(201);
      submission = submitted.body as Qualification;
    }
    // Never approve a different request left on this organization.
    expect(submission.capability).toBe(GOODS);
    expect(submission.statement === STATEMENT).toBe(true);
    expect(submission.state).toBe('SUBMITTED');
    const approved = await systemAdmin.post(`${path}/${submission.id}/approve`, { body: {} });
    expect(approved.status).toBe(200);
    const decision = approved.body as Qualification;
    expect(decision.id).toBe(submission.id);
    expect(decision.state).toBe('APPROVED');
    profile = await activeSeller(tenantB, ORG.b);
  }
  expect(profile.qualifiedFor).toContain(GOODS);
  expect(
    profile.qualifications.some(
      (q) => q.capability === GOODS && q.state === 'APPROVED' && q.current,
    ),
  ).toBe(true);
  return profile;
}

export async function publishedOffer(
  seller: Actor,
  unitPriceMinor = '300000',
): Promise<{ offerId: string; offerVersion: number }> {
  const product = await seller.post('/v1/products', {
    idempotencyKey: idempotencyKey('e2e-catalogue'),
    body: {
      sku: `E2E-SKU-${randomUUID()}`,
      name: 'شیلنگ هیدرولیک',
      category: 'PARTS',
      kind: 'GOOD',
      unit: 'عدد',
    },
  });
  expect(product.status).toBe(201);
  const offer = await seller.post('/v1/offers', {
    idempotencyKey: idempotencyKey('e2e-catalogue'),
    body: {
      productId: (product.body as { id: string }).id,
      unitPriceMinor,
      currency: 'IRR',
      availableQuantity: 30,
      leadTimeDays: 2,
      minimumQuantity: 1,
      publish: true,
    },
  });
  expect(offer.status).toBe(201);
  const { id, version, status } = offer.body as { id: string; version: number; status: string };
  expect(status).toBe('PUBLISHED');
  expect(id).toBeTruthy();
  expect(version).toBeGreaterThan(0);
  return { offerId: id, offerVersion: version };
}
