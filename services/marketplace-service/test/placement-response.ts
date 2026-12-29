/**
 * A completed placement persists its binding with the public projection. The
 * two transport proofs are added only when the response goes over HTTP.
 * Check both directions, including the absence of transport data at rest.
 */
export function expectStoredPlacement(stored: unknown, received: Record<string, unknown>): void {
  const { placementProof, receiptProof, ...view } = received;
  expect(placementProof).toMatch(/^[a-f0-9]{64}$/);
  expect(receiptProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(received).not.toHaveProperty('binding');
  expect(stored).toEqual({ ...view, binding: expect.stringMatching(/^[a-f0-9]{64}$/) });
}
