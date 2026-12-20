import { runWithContext } from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';

export function recordTestContext(req: Request, _res: Response, next: NextFunction): void {
  const organizationId = req.get('test-org') ?? 'org-a';
  runWithContext(
    {
      requestId: 'req-sample',
      correlationId: 'corr-sample',
      userId: req.get('test-user') ?? 'user-sample',
      organizationId,
      organizationIds: [organizationId],
      roles: [req.get('test-role') ?? 'FLEET_MANAGER'],
      authType: 'USER',
      startedAt: 0,
    },
    next,
  );
}
