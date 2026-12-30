import { issuanceHandoffRef, type OfflineIssuanceEvidence } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { mintSubmissionId } from '@/server/submission';
import { IssuanceLookup } from './IssuanceLookup';

/** Server component. Pass the beneficiary evidence resolved for this policy, or null. */
export function IssuanceHandoff({
  session,
  evidence,
}: {
  session: WebSession;
  evidence: OfflineIssuanceEvidence | null;
}): React.JSX.Element | null {
  const handoffRef = issuanceHandoffRef(session, evidence);
  if (!handoffRef) return null;

  return (
    <IssuanceLookup
      csrf={session.csrfToken}
      submission={mintSubmissionId(session)}
      handoffRef={handoffRef}
    />
  );
}
