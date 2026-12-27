// @ts-check
import { Buffer } from 'node:buffer';

export const LAYOUT_ORGANIZATION = 'ORG-LAYOUT-0001';

/**
 * Only the loopback layout portal and its fixture gateway share this identity.
 * @param {readonly string[]} roles
 * @param {boolean} systemAdmin
 * @returns {string}
 */
export function unsignedToken(roles, systemAdmin = false) {
  /** @param {unknown} value */
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [
    part({ alg: 'none', typ: 'JWT' }),
    part({
      sub: 'layout-subject',
      preferred_username: 'layout.admin',
      org_id: LAYOUT_ORGANIZATION,
      org_ids: [LAYOUT_ORGANIZATION],
      realm_access: { roles: systemAdmin ? ['SYSTEM_ADMIN'] : [] },
      org_roles: roles.map((role) => `${LAYOUT_ORGANIZATION}:${role}`),
    }),
    'x',
  ].join('.');
}

export const BUYER_ROLES = ['PROCUREMENT_USER'];
export const BUYER_TOKEN = unsignedToken(BUYER_ROLES);

/**
 * Match only the incoming synthetic identity used by the layout buyer.
 * @param {{ authorization?: string }} headers
 * @returns {boolean}
 */
export function isLayoutBuyer(headers) {
  return headers.authorization === `Bearer ${BUYER_TOKEN}`;
}
