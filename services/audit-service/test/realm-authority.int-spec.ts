import type { Logger } from '@rasta/logging';
import { parseOrganizationRoles, rolesForRequest, runWithContext } from '@rasta/nest-common';
import { AuditQueryService } from '../src/audit/audit.query.service';
import type { AuditRepository } from '../src/audit/audit.repository';

describe('audit search scope from token grants (ADR-060)', () => {
  const search = jest.fn().mockResolvedValue({ rows: [], hasMore: false });
  const repository = {
    search,
    findCorrectionIds: async () => new Map<string, string[]>(),
  } as unknown as AuditRepository;
  const service = new AuditQueryService(repository, { info: jest.fn() } as unknown as Logger);

  function read(pairs: string[], realm: string[] = []): Promise<unknown> {
    return runWithContext(
      {
        requestId: 'req-audit',
        correlationId: 'corr-audit',
        authType: 'USER',
        userId: 'USR_REVIEWER',
        organizationId: 'A',
        organizationIds: ['A', 'B'],
        roles: rolesForRequest('A', parseOrganizationRoles(pairs), realm),
        startedAt: 0,
      },
      () =>
        service.search({
          from: new Date('2026-01-01T00:00:00Z'),
          to: new Date('2026-01-02T00:00:00Z'),
          limit: 5,
        }),
    );
  }

  it('refuses a tenant-only global grant before any search', async () => {
    await expect(read(['A:SYSTEM_ADMIN'])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(search).not.toHaveBeenCalled();
  });

  it('restricts a mixed grant to the selected organization', async () => {
    await read(['A:SYSTEM_ADMIN', 'A:UNION_ADMIN', 'B:UNION_ADMIN']);
    expect(search).toHaveBeenCalledWith(
      { kind: 'ORGANIZATION', organizationId: 'A' },
      expect.anything(),
    );
  });

  it('preserves platform scope for the realm administrator', async () => {
    await read(['A:DRIVER'], ['SYSTEM_ADMIN']);
    expect(search).toHaveBeenCalledWith(
      { kind: 'PLATFORM', organizationId: undefined },
      expect.anything(),
    );
  });
});
