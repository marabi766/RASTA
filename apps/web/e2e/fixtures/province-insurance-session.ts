import { guardedFetch } from '@rasta/testing';
import { BUYER, STRANGER } from '../../src/test/return-fixtures';
import { actingAccessToken } from '../../src/test/session-token';

export const userId = 'USR-TEST';

export function customer(organizationId: typeof BUYER | typeof STRANGER): {
  subject: string;
  organizationId: string;
  accessToken: string;
} {
  const subject = 'fixture-customer';
  return {
    subject,
    organizationId,
    accessToken: actingAccessToken(organizationId, ['ORGANIZATION_ADMIN'], {
      sub: subject,
      rasta_uid: userId,
    }),
  };
}

export function isCustomer(
  org: string | string[] | undefined,
  authorization: string | undefined,
): boolean {
  return (
    (org === BUYER || org === STRANGER) && authorization === 'Bearer ' + customer(org).accessToken
  );
}

export function replayAsStranger(
  url: string,
  lookup: { key: string; body: unknown },
): Promise<Response> {
  return guardedFetch(url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + customer(STRANGER).accessToken,
      'x-organization-id': STRANGER,
      'idempotency-key': lookup.key,
      'content-type': 'application/json',
    },
    body: JSON.stringify(lookup.body),
  });
}
