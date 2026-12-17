/**
 * @jest-environment node
 */
import { createHash } from 'node:crypto';
import type { WebSession } from './session';
import { signPayload } from './signed-payload';
import { drawnOffer, stampOffer } from './offer-stamp';
import { actingAccessToken } from '@/test/session-token';

/**
 * The offer version a page drew (D-156): signed when the page draws the offer,
 * read back by the action as the only source of the body's `offerVersion`.
 */

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
  WEB_SESSION_MAX_AGE_SECONDS: '3600',
});

const session = (overrides: Partial<WebSession> = {}): WebSession =>
  ({
    subject: 'user-1',
    organizationId: 'ORG-DEH-0001',
    accessToken: actingAccessToken('ORG-DEH-0001'),
    csrfToken: 'csrf-token-for-this-session',
    ...overrides,
  }) as WebSession;

const OFFER = {
  id: 'OFR_SEED_AGGREGATE_D2',
  version: 3,
  productId: 'PRD_TEST',
  supplierOrganizationId: 'ORG-TEST-SUPPLIER',
  unitPriceMinor: '100',
  currency: 'IRR',
};

describe('an offer stamp', () => {
  it('gives back the version the page drew, for the offer it was drawn for', () => {
    expect(drawnOffer(session(), stampOffer(session(), OFFER), OFFER.id)).toEqual({
      offerId: OFFER.id,
      version: OFFER.version,
      termsTag: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
  });

  it('exposes only the offer, version, expiry and a private tag in the readable body', () => {
    const [body] = stampOffer(session(), OFFER).split('.');
    const payload = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const publicDigest = createHash('sha256')
      .update(
        JSON.stringify([
          OFFER.productId,
          OFFER.supplierOrganizationId,
          OFFER.unitPriceMinor,
          OFFER.currency,
        ]),
      )
      .digest('base64url');
    expect(payload).toEqual({
      offerId: OFFER.id,
      version: OFFER.version,
      exp: expect.any(Number),
      termsTag: expect.any(String),
    });
    expect(payload.termsTag).not.toBe(publicDigest);
  });

  it('separates equal terms by buyer organization, person, login, offer and version', () => {
    function tag(buyer: WebSession, offer = OFFER): string {
      const stamp = drawnOffer(buyer, stampOffer(buyer, offer), offer.id);
      if (!stamp) throw new Error('Invalid test stamp');
      return stamp.termsTag;
    }
    const original = tag(session());
    expect(tag(session())).toBe(original);
    const tags = [
      original,
      tag(session({ organizationId: 'ORG-OTHER', accessToken: actingAccessToken('ORG-OTHER') })),
      tag(session({ subject: 'user-2' })),
      tag(session({ csrfToken: 'new-login' })),
      tag(session(), { ...OFFER, id: 'OFR_OTHER' }),
      tag(session(), { ...OFFER, version: OFFER.version + 1 }),
    ];
    expect(new Set(tags).size).toBe(tags.length);
  });

  it.each([
    { productId: 'PRD_OTHER' },
    { supplierOrganizationId: 'ORG-OTHER' },
    { unitPriceMinor: '900' },
    { currency: 'USD' },
  ])('binds the displayed terms independently of the offer version (%p)', (change) => {
    const token = stampOffer(session(), { ...OFFER, ...change });
    const drawn = drawnOffer(session(), token, OFFER.id);
    expect(drawn).not.toBeNull();
    expect(drawn?.termsTag).not.toBe(
      drawnOffer(session(), stampOffer(session(), OFFER), OFFER.id)?.termsTag,
    );
  });

  it('refuses a correctly signed legacy stamp without terms', () => {
    const token = signPayload(
      session(),
      'place-order-offer-version',
      {
        offerId: OFFER.id,
        version: OFFER.version,
      },
      3600,
    );
    expect(drawnOffer(session(), token, OFFER.id)).toBeNull();
  });

  it('is not another offer’s stamp: a stamp moved to another offer sends nothing', () => {
    expect(drawnOffer(session(), stampOffer(session(), OFFER), 'OFR_OTHER')).toBeNull();
  });

  it.each([
    [
      'another organization',
      { organizationId: 'ORG-OTHER', accessToken: actingAccessToken('ORG-OTHER') },
    ],
    ['another person', { subject: 'user-2' }],
    ['another login of the same person', { csrfToken: 'another-login' }],
  ])('is refused for %s', (_label, other) => {
    expect(drawnOffer(session(other), stampOffer(session(), OFFER), OFFER.id)).toBeNull();
  });

  it('is refused once the login it was drawn for could have ended', () => {
    const drawnAt = Date.now();
    const token = stampOffer(session(), OFFER, drawnAt);
    expect(drawnOffer(session(), token, OFFER.id, drawnAt + 3_599_000)?.version).toBe(
      OFFER.version,
    );
    expect(drawnOffer(session(), token, OFFER.id, drawnAt + 3_601_000)).toBeNull();
  });

  it.each([{ version: 2 }, { termsTag: 'A'.repeat(43) }])(
    'rejects a tampered payload (%p)',
    (change) => {
      const token = stampOffer(session(), OFFER);
      const [body, mac] = token.split('.') as [string, string];
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as object;
      const forged = Buffer.from(JSON.stringify({ ...payload, ...change })).toString('base64url');
      expect(drawnOffer(session(), `${forged}.${mac}`, OFFER.id)).toBeNull();
    },
  );

  it.each([undefined, null, '', 'not-a-stamp', 3, { version: 3 }])(
    'reads %p as no stamp at all',
    (token) => {
      expect(drawnOffer(session(), token, OFFER.id)).toBeNull();
    },
  );
});
