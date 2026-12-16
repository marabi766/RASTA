import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { TEST_USER_A } from '@rasta/testing';
import type { KeycloakAdminClient } from '../keycloak/keycloak.client';
import type { KeycloakProjector } from '../keycloak/keycloak.projector';
import type { DirectoryQuery } from './dto';
import type { IdentityRepository } from './identity.repository';
import { IdentityService } from './identity.service';

const selected = 'ORG-TEST-B';
const now = new Date(500);
const user = { firstName: 'کاربر', lastName: 'آزمایشی', phone: 'private', email: 'private' };

function setup(crossOrgRoles = ['SYSTEM_ADMIN']) {
  const members = jest.fn().mockResolvedValue([]);
  const requests = jest.fn().mockResolvedValue([]);
  const databaseNow = jest.fn().mockResolvedValue(now);
  const repo = {
    databaseNow,
    client: { membership: { findMany: members }, registrationRequest: { findMany: requests } },
  } as unknown as IdentityRepository;
  const service = new IdentityService(
    repo,
    {} as KeycloakAdminClient,
    {} as KeycloakProjector,
    undefined,
    { crossOrgRoles },
  );
  const read = (actor: Partial<RequestContext> = {}, query: DirectoryQuery = {}, id = selected) =>
    runWithContext(
      {
        correlationId: 'CORR_1',
        requestId: 'REQ_1',
        userId: TEST_USER_A,
        authType: 'USER',
        organizationIds: ['ORG-TEST-A'],
        organizationId: 'ORG-TEST-A',
        roles: ['SYSTEM_ADMIN'],
        startedAt: 0,
        ...actor,
      },
      () => service.organizationDirectory(id, query),
    );
  return { read, members, requests, databaseNow };
}

describe('Organization directory', () => {
  it('refuses tenant admins, non-user principals, missing scope and disabled cross-organization access before lookup', async () => {
    const h = setup();
    await expect(h.read({ roles: ['ORGANIZATION_ADMIN'] })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(h.read({ authType: 'SERVICE' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(h.read({}, {}, '')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.databaseNow).not.toHaveBeenCalled();
    const disabled = setup(['UNION_ADMIN']);
    await expect(disabled.read()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(disabled.databaseNow).not.toHaveBeenCalled();
  });

  it('reads only B while A is active, with live windows, separate cursors and no contact or account fields', async () => {
    const h = setup();
    h.members.mockResolvedValue([{ user, id: 'm', roles: ['DRIVER'] }]);
    h.requests.mockResolvedValue([
      { user, id: 'r', requestedRoles: ['OPERATOR'], justification: 'private' },
    ]);
    const result = await h.read({}, { membersAfter: 'M_1', pendingAfter: 'R_2' });
    const names = { select: { firstName: true, lastName: true } };
    expect(h.members).toHaveBeenCalledWith({
      where: {
        organizationId: selected,
        id: { gt: 'M_1' },
        status: 'ACTIVE',
        deletedAt: null,
        validFrom: { lte: now },
        OR: [{ validUntil: null }, { validUntil: { gt: now } }],
        user: { is: { status: 'ACTIVE', deletedAt: null } },
      },
      select: { id: true, roles: true, user: names },
      orderBy: { id: 'asc' },
      take: 41,
    });
    expect(h.requests).toHaveBeenCalledWith({
      where: {
        requestedOrganizationId: selected,
        id: { gt: 'R_2' },
        status: 'PENDING',
        user: { is: { status: 'PENDING', deletedAt: null } },
      },
      select: { id: true, requestedRoles: true, user: names },
      orderBy: { id: 'asc' },
      take: 41,
    });
    expect(result).toEqual({
      organizationId: selected,
      members: [{ name: 'کاربر آزمایشی', roles: ['DRIVER'] }],
      pending: [{ name: 'کاربر آزمایشی', roles: ['OPERATOR'] }],
      membersAfter: null,
      pendingAfter: null,
    });
  });

  it('uses the last visible row only when another page exists in that list', async () => {
    const h = setup();
    const rows = Array.from({ length: 41 }, (_, i) => ({
      id: String(i),
      user,
      roles: ['DRIVER'],
      requestedRoles: ['DRIVER'],
    }));
    h.members.mockResolvedValueOnce(rows);
    h.requests.mockResolvedValueOnce(rows.slice(0, 40)).mockResolvedValueOnce(rows);
    const first = await h.read();
    expect(first.members).toHaveLength(40);
    expect(first.membersAfter).toBe('39');
    expect(first.pendingAfter).toBeNull();
    const next = await h.read({}, { membersAfter: '39' });
    expect(next.pending).toHaveLength(40);
    expect(next.pendingAfter).toBe('39');
    expect(next.membersAfter).toBeNull();
  });

  it('rejects phone numbers written in Persian digits in legacy names', async () => {
    const h = setup();
    h.members.mockResolvedValue([
      { user: { ...user, lastName: '۰۹۰۰۰۰۰۰۰۰۰' }, id: 'm', roles: ['DRIVER'] },
    ]);
    await expect(h.read()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Invalid directory record',
    });
  });

  it('fails closed on contact data in a legacy role', async () => {
    const h = setup();
    h.requests.mockResolvedValue([{ user, id: 'r', requestedRoles: ['private@example.invalid'] }]);
    await expect(h.read()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Invalid directory record',
    });
  });
});
