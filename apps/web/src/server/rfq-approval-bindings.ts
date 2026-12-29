import { AsyncLocalStorage } from 'node:async_hooks';
import { approverTransport, type ApproverTransport } from './rfq-approver-transport';
import { buyerApproval } from './rfq-buyer-transport';
import type { WebSession } from './session';

type Transport = { readonly mode: 'BUYER'; readonly fetchImpl: typeof fetch } | ApproverTransport;
type Binding = { session: WebSession; transport: Transport };

// ADR-070 §6. Only an isolated server test can bind a command to its own
// authenticated request. No profile, form field or HTTP header enables writes.
const isolated = process.env.NODE_ENV === 'test' ? new AsyncLocalStorage<Binding>() : null;

export function withIsolatedRfqTransport<T>(
  session: WebSession,
  transport: Transport,
  run: () => Promise<T>,
): Promise<T> {
  if (!isolated || typeof transport?.fetchImpl !== 'function')
    throw new Error('Isolated RFQ transport unavailable');
  return isolated.run({ session, transport: Object.freeze({ ...transport }) }, run);
}

function transportFor(session: WebSession): Transport | null {
  const binding = isolated?.getStore();
  return binding?.session === session ? binding.transport : null;
}

export function buyerApprovalFor(session: WebSession): ReturnType<typeof buyerApproval> {
  const binding = transportFor(session);
  return buyerApproval(binding?.mode === 'BUYER' ? binding.fetchImpl : null);
}

export function approverTransportFor(session: WebSession): ApproverTransport | null {
  const binding = transportFor(session);
  return binding?.mode === 'OBSERVE' || binding?.mode === 'DECIDE' ? binding : approverTransport();
}
