import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import {
  parseOrganizationRoles,
  rolesForRequest,
  RolesGuard,
  runWithContext,
} from '@rasta/nest-common';
import { RegistrationController } from '../src/identity/identity.controller';
import type { IdentityRepository } from '../src/identity/identity.repository';
import { IdentityService } from '../src/identity/identity.service';
import type { KeycloakAdminClient } from '../src/keycloak/keycloak.client';
import type { KeycloakProjector } from '../src/keycloak/keycloak.projector';

describe('registration review scope from token grants (ADR-060)', () => {
  const findMany = jest.fn<Promise<never[]>, [{ where: unknown }]>().mockResolvedValue([]);
  const service = new IdentityService(
    { client: { registrationRequest: { findMany } } } as unknown as IdentityRepository,
    {} as KeycloakAdminClient,
    {} as KeycloakProjector,
  );
  const controller = new RegistrationController(service);
  const guard = new RolesGuard(new Reflector());

  function read(pairs: string[], realm: string[] = []): Promise<unknown> {
    return runWithContext(
      {
        requestId: 'req-registration',
        correlationId: 'corr-registration',
        authType: 'USER',
        userId: 'USR_REVIEWER',
        organizationId: 'A',
        organizationIds: ['A', 'B'],
        roles: rolesForRequest('A', parseOrganizationRoles(pairs), realm),
        startedAt: 0,
      },
      async () => {
        guard.canActivate(
          new ExecutionContextHost([], RegistrationController, controller.listRequests),
        );
        return controller.listRequests({ limit: 5 });
      },
    );
  }

  it('refuses a tenant-only global grant before reading registrations', async () => {
    await expect(read(['A:SYSTEM_ADMIN'])).rejects.toMatchObject({ code: 'INSUFFICIENT_ROLE' });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('keeps mixed grants constrained to the selected organization', async () => {
    await read(['A:SYSTEM_ADMIN', 'A:UNION_ADMIN', 'B:UNION_ADMIN']);
    expect(findMany.mock.calls[0]?.[0].where).toEqual({ requestedOrganizationId: 'A' });
  });

  it('preserves the cross-organization queue for the realm administrator', async () => {
    await read(['A:DRIVER'], ['SYSTEM_ADMIN']);
    expect(findMany.mock.calls[0]?.[0].where).toEqual({});
  });
});
