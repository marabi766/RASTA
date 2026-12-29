import {
  requestRfqApproval,
  reviewRfqApproval,
  type ApprovalRequestState,
  type ApprovalReview,
} from './rfq-approval-request';
import type { WebSession } from './session';

interface BuyerApproval {
  review(session: WebSession, form: FormData): Promise<ApprovalReview>;
  request(session: WebSession, form: FormData): Promise<ApprovalRequestState>;
}

// ADR-070 §6. Only an isolated server composition can supply the buyer command.
// The RFQ profile alone permits neither signing a request nor sending one.
export function buyerApproval(command: typeof fetch | null = null): BuyerApproval {
  return {
    review: (session, form) => reviewRfqApproval(session, form, command),
    request: (session, form) => requestRfqApproval(session, form, command),
  };
}
