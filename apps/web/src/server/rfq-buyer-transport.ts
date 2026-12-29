import {
  lookupRfqApprovalReceipt,
  requestRfqApproval,
  reviewRfqApproval,
  type ApprovalReceiptState,
  type ApprovalRequestState,
  type ApprovalReview,
} from './rfq-approval-request';
import type { WebSession } from './session';

interface BuyerApproval {
  review(session: WebSession, form: FormData): Promise<ApprovalReview>;
  request(session: WebSession, form: FormData): Promise<ApprovalRequestState>;
  lookupReceipt(session: WebSession, form: FormData): Promise<ApprovalReceiptState>;
}

// ADR-070 §6. Only an isolated server composition can supply the buyer command.
// The RFQ profile alone cannot sign or send a request or look up its receipt.
export function buyerApproval(command: typeof fetch | null = null): BuyerApproval {
  return {
    review: (session, form) => reviewRfqApproval(session, form, command),
    request: (session, form) => requestRfqApproval(session, form, command),
    lookupReceipt: (session, form) => lookupRfqApprovalReceipt(session, form, command),
  };
}
