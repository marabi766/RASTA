import { createApprovalRefusalAudit } from './approval-refusal-audit';
import {
  getApproverInboxDetail,
  listApproverInbox,
  type ApprovalDetail,
  type ApproverInbox,
  type ApproverInboxDependencies,
} from './approver-inbox';

export interface ApproverInboxReader {
  list(after?: unknown): Promise<ApproverInbox>;
  detail(id: unknown, query?: unknown): Promise<ApprovalDetail>;
}

/** ADR-070 §6. Resolve the caller afresh on each read. No route or command registration. */
export function createApproverInboxReader({
  access,
  memberships,
  env,
  prisma,
  clock,
  keys,
}: Omit<ApproverInboxDependencies, 'auditInboxRefusal'>): ApproverInboxReader {
  const { auditInboxRefusal } = createApprovalRefusalAudit({ prisma, clock, env });
  const deps = { access, memberships, env, prisma, clock, keys, auditInboxRefusal };
  return {
    list: (after) => listApproverInbox(deps, after),
    detail: (id, query) => getApproverInboxDetail(deps, id, query),
  };
}
