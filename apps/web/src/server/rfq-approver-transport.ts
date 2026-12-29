// A single server binding carries the observation, decision and receipt calls.
// Observation alone must never confer the ability to issue a decision proof.
export type ApproverTransport = {
  readonly mode: 'OBSERVE' | 'DECIDE';
  readonly fetchImpl: typeof fetch;
};

// ADR-070 §6. Storage, controllers and audit are not activated. Only server
// fixtures supply a transport. The RFQ profile cannot opt in.
export function approverTransport(): ApproverTransport | null {
  return null;
}
