import type { ComponentProps, ReactElement, ReactNode } from 'react';

import { supplierCapabilityLabel } from '@/lib/supplier-fields';
import { mintSubmissionId } from '@/server/submission';
import type { WebSession } from '@/server/session';
import {
  canActAsSupplier,
  canDecideAbout,
  isOwnCase,
  offerableCapabilities,
  latestSuspensionIdOf,
  openSuspensionIdOf,
  sealSupplierBaseline,
  supplierActor,
  type SupplierActor,
} from '@/server/supplier-commands';
import type { SupplierDetail } from '@/server/suppliers';

import {
  QualificationDecisionForm,
  QualificationDecisionGroup,
  ReinstateSupplierForm,
  SubmitQualificationForm,
  SuspendSupplierForm,
} from '../SupplierForms';
import { setOwn } from '@/lib/own-key';

/**
 * What the supplier page offers to do, drawn from the token's roles and the
 * record as the API returned it.
 *
 * supplier-service answers **no** permission list (no `availableActions`), so
 * this is the portal's mirror of `access.ts` (`server/supplier-commands.ts`,
 * pinned by the contract spec): a form is drawn only for a person the service
 * would admit on a record in the state that allows it, and each one is signed
 * (`sealSupplierBaseline`). The service decides again on every send. This is not
 * a `'use client'` module: it only builds elements the screen places.
 */

export interface SupplierCommandsView {
  /** Send a qualification request, when the person may and a capability is open. */
  readonly submit: ReactElement<ComponentProps<typeof SubmitQualificationForm>> | null;
  /** Approve and reject, per qualification awaiting a decision. */
  readonly decisions: Readonly<Record<string, ReactNode>>;
  /** Suspend (an active supplier) or reinstate (a suspended one). */
  readonly suspension: ReactNode;
  /** Said when the person is offered nothing, and why, only where the reason is known. */
  readonly note: string | null;
}

export const NO_COMMANDS: SupplierCommandsView = {
  submit: null,
  decisions: {},
  suspension: null,
  note: null,
};

/**
 * Stays closed until asked for: a decision about another organization is not
 * what most people open its page for.
 */
export function Disclosure({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details>
      <summary className="cursor-pointer text-content underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
        {summary}
      </summary>
      <div className="mt-4">{children}</div>
    </details>
  );
}

export const OWN_CASE_NOTE =
  'سازمان شما صاحب این پرونده است؛ هیچ نقشی به سازمان تأمین‌کننده اجازه نمی‌دهد درباره صلاحیت، تعلیق یا رفع تعلیق خودش تصمیم بگیرد.';
export const READ_ONLY_NOTE = 'نقش شما در این پرونده فقط خواندن را می‌دهد.';

export function supplierCommandsFor(
  session: WebSession,
  supplier: SupplierDetail,
  /**
   * An earlier write on this supplier is unresolved, or the store that would say
   * could not be checked: the forms cannot send. Required — omitting it must not
   * open a path (a form drawn "open" by default).
   */
  held: boolean,
  /** Only applications the private authorship check allowed on this read. */
  allowedDecisions?: ReadonlySet<string>,
  actor: SupplierActor | null = supplierActor(session),
): SupplierCommandsView {
  if (!actor) return NO_COMMANDS;

  // A form that showed its warning is drawn anew once the person has reconciled.
  const formKey = held ? 'held' : 'open';
  const identity = (
    command: Parameters<typeof sealSupplierBaseline>[1]['command'],
    bound: { qualificationId?: string; suspensionId?: string | null } = {},
  ) => ({
    supplierId: supplier.id,
    csrfToken: session.csrfToken,
    submissionId: mintSubmissionId(session),
    held,
    baseline: sealSupplierBaseline(session, {
      supplierId: supplier.id,
      command,
      qualificationId: bound.qualificationId ?? null,
      suspensionId: bound.suspensionId ?? null,
    }),
  });

  let submit: SupplierCommandsView['submit'] = null;
  if (canActAsSupplier(actor, supplier.organizationId)) {
    const capabilities = offerableCapabilities(supplier.qualifications);
    if (capabilities.length > 0) {
      submit = (
        <SubmitQualificationForm
          key={formKey}
          {...identity('SUBMIT_QUALIFICATION')}
          capabilities={capabilities}
        />
      );
    }
  }

  const decisions: Record<string, ReactNode> = {};
  let suspension: ReactNode = null;
  if (canDecideAbout(actor, supplier.organizationId)) {
    for (const qualification of supplier.qualifications) {
      if (qualification.state !== 'SUBMITTED' || !allowedDecisions?.has(qualification.id)) continue;
      const capabilityLabel = supplierCapabilityLabel(qualification.capability);
      const approval = identity('APPROVE_QUALIFICATION', { qualificationId: qualification.id });
      const rejection = identity('REJECT_QUALIFICATION', { qualificationId: qualification.id });
      // One decision at a time for this application. A fresh read mints a new pair,
      // retiring the draft even when the qualification id stayed the same.
      setOwn(
        decisions,
        qualification.id,
        <QualificationDecisionGroup key={approval.submissionId}>
          <Disclosure summary="تأیید صلاحیت…">
            <QualificationDecisionForm
              command="APPROVE_QUALIFICATION"
              {...approval}
              capabilityLabel={capabilityLabel}
            />
          </Disclosure>
          <Disclosure summary="رد صلاحیت…">
            <QualificationDecisionForm
              command="REJECT_QUALIFICATION"
              {...rejection}
              capabilityLabel={capabilityLabel}
            />
          </Disclosure>
        </QualificationDecisionGroup>,
      );
    }
    // Each signed with the episode it was drawn on (Codex review of PR 366,
    // finding 2): the newest for a suspension, the open one for a lifting.
    const open = openSuspensionIdOf(supplier.suspensions);
    if (supplier.status === 'ACTIVE') {
      suspension = (
        <Disclosure summary="تعلیق این تأمین‌کننده…">
          <SuspendSupplierForm
            key={formKey}
            supplierName={supplier.displayName}
            {...identity('SUSPEND', { suspensionId: latestSuspensionIdOf(supplier.suspensions) })}
          />
        </Disclosure>
      );
    } else if (supplier.status === 'SUSPENDED' && open !== null) {
      // A suspended record showing no open episode names nothing to lift, so
      // no form is drawn for it.
      suspension = (
        <ReinstateSupplierForm
          key={formKey}
          supplierName={supplier.displayName}
          {...identity('REINSTATE', { suspensionId: open })}
        />
      );
    }
  }

  const offered = submit !== null || suspension !== null || Object.keys(decisions).length > 0;
  const note = offered
    ? null
    : isOwnCase(actor, supplier.organizationId)
      ? OWN_CASE_NOTE
      : submit === null && canActAsSupplier(actor, supplier.organizationId)
        ? null
        : READ_ONLY_NOTE;

  return { submit, decisions, suspension, note };
}
