import { cookies } from 'next/headers';
import { z } from 'zod';

import { contextTagFor } from '@/server/context-tag';
import { webServerEnv } from '@/server/env';
import { inventoryReplayWindowSeconds } from '@/server/inventory-replay';
import type { WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { submissionBinding } from '@/server/submission';

const PURPOSE = 'shipment-reservation-retry/v1';
const MS_PER_SECOND = 1000;
const proof = z.object({
  replay: z.string().min(1),
  heldTag: z.string().min(1),
  retryAt: z.number().int().nonnegative(),
});

type Pending = { replay: string; heldTag: string; retryAfterSeconds: number };

// Only an ambiguous result after the full first-send checks earns a proof.
// The original signed replay still governs the deadline, order and submission.
export async function shipmentReservationRetry(
  session: WebSession,
  orderId: string,
  warehouseId: string,
): Promise<{
  marker: string;
  pending: Pending | null;
  remember: (replay: string, heldTag: string, delay?: number) => void;
  clear: () => void;
}> {
  const env = webServerEnv();
  const scope = contextTagFor(
    env.WEB_SESSION_SECRET,
    JSON.stringify([PURPOSE, submissionBinding(session).session, orderId, warehouseId]),
  );
  const name = `rasta-reserve-${scope}`;
  const purpose = `${PURPOSE}/${scope}`;
  const jar = await cookies();
  const saved = verifyPayload(session, purpose, jar.get(name)?.value, proof);
  const options = {
    httpOnly: true,
    secure: env.WEB_COOKIE_SECURE,
    sameSite: 'strict',
    path: '/inventory',
  } as const;
  return {
    marker: name,
    pending: saved && {
      replay: saved.replay,
      heldTag: saved.heldTag,
      retryAfterSeconds: Math.max(0, Math.ceil((saved.retryAt - Date.now()) / MS_PER_SECOND)),
    },
    remember(replay, heldTag, delay = 0) {
      const maxAge = inventoryReplayWindowSeconds();
      const retryAt = Date.now() + delay * MS_PER_SECOND;
      const value = signPayload(session, purpose, { replay, heldTag, retryAt }, maxAge);
      jar.set(name, value, { ...options, maxAge });
    },
    clear() {
      jar.set(name, '', { ...options, maxAge: 0 });
    },
  };
}
