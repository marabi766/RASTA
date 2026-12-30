import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { act, fireEvent, render, within } from '@testing-library/react';

import { pickSubmitAndRead } from '@/test/refusal';

import { RegisterAssetForm } from './assets/RegisterAssetForm';
import { AttachDocumentForm } from './assets/[id]/AssetDocumentForm';
import { ChangeStatusForm as AssetChangeStatusForm } from './assets/[id]/AssetLifecycleForms';
import { RecordInspectionForm, RecordPolicyForm } from './assets/[id]/AssetRecordForms';
import { DeclareAvailabilityForm } from './assets/[id]/AvailabilityForms';
import { ChangeStatusForm as DriverChangeStatusForm } from './drivers/[id]/ChangeStatusForm';
import { EndAssignmentForm } from './drivers/[id]/EndAssignmentForm';
import { NewDriverForm } from './drivers/NewDriverForm';
import { PlaceOrderForm } from './marketplace/[productId]/PlaceOrderForm';
import { ReportRequestForm } from './maintenance/ReportRequestForm';
import { RecordCostForm, RecordPartForm } from './maintenance/[id]/RepairOrderForms';
import { StatementCommandForm } from './contracts/[id]/StatementCommandForm';
import { bindingOf } from '@/test/unresolved-binding';
import { SubmitQualificationForm } from './suppliers/SupplierForms';
import { reviewQualification } from './suppliers/supplier-registration.fixture';

/**
 * A `<select>` keeps the choice a person made after an attempt is refused.
 *
 * React reads a select's `defaultValue` once, at mount; the form reset that
 * follows every action restores the *mounted* selection, so a form that comes
 * back `INVALID` with the person's values showed every select blank again and
 * the person had to pick it twice. Text inputs, textareas, checkboxes and radios
 * follow their new default unaided; a select needs a `key` of its default, so it
 * remounts when the default changes (docs/16 § ۱۶٫۱).
 *
 * Every select that takes its default from returned action state is here, one
 * case each. The sequence is the real one — pick, submit, refused, reset — with
 * only the action replaced (`@/test/refusal`).
 */

jest.mock('./assets/actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return { submitRegisterAsset: refuse };
});
jest.mock('./assets/[id]/lifecycle-actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return { submitActivateAsset: refuse, submitChangeStatus: refuse, submitDecommission: refuse };
});
jest.mock('./assets/[id]/document-actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return { submitAttachDocument: refuse };
});
jest.mock('./assets/[id]/availability-actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return { submitDeclareAvailability: refuse, submitRevokeAvailability: refuse };
});
jest.mock('./assets/[id]/record-actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return { submitRecordPolicy: refuse, submitRecordInspection: refuse };
});
jest.mock('./drivers/[id]/actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return { submitChangeStatus: refuse, submitEndAssignment: refuse };
});
jest.mock('./drivers/actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return { submitCreateDriver: refuse };
});
jest.mock('./marketplace/[productId]/place-order-actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return { submitPlaceOrder: refuse };
});
jest.mock('./maintenance/actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return { submitReportRequest: refuse };
});
jest.mock('./maintenance/[id]/repair-actions', () => {
  const { refuse } = jest.requireActual('@/test/refusal');
  return {
    submitStartRepair: refuse,
    submitCompleteRepair: refuse,
    submitCancelRepair: refuse,
    submitRecordPart: refuse,
    submitRecordLabour: refuse,
    submitRecordCost: refuse,
  };
});

jest.mock('./contracts/[id]/statement-actions', () => {
  const { REFUSED_SUBMISSION } = jest.requireActual('@/test/refusal');
  const { draftFormLines } = jest.requireActual('@/lib/statement-draft');
  // The statement forms keep their rows, not `values`: the same refusal, in that shape.
  const refuseDraft = async (...args: unknown[]) => ({
    kind: 'INVALID',
    command: 'DRAFT',
    submissionId: REFUSED_SUBMISSION,
    rows: draftFormLines(args[args.length - 1] as FormData),
    fieldErrors: {},
    message: 'refused',
  });
  return { submitStatementDraft: refuseDraft, submitStatementCommand: refuseDraft };
});

jest.mock('./suppliers/supplier-actions', () => {
  const { REFUSED_SUBMISSION } = jest.requireActual('@/test/refusal');
  const { submitFormValues } = jest.requireActual('@/lib/supplier-commands');
  // The qualification form keeps structured values (evidence rows): the same refusal, in that shape.
  const refuseRequest = async (...args: unknown[]) => ({
    kind: 'INVALID',
    submissionId: REFUSED_SUBMISSION,
    values: submitFormValues(args[args.length - 1] as FormData),
    fieldErrors: {},
    message: 'refused',
  });
  return { submitQualificationRequest: refuseRequest };
});

const CSRF = 'csrf-token-for-this-session';
const SUBMISSION = 'sub_AAAAAAAAAAAAAAAAAAAA';
const ASSET = 'AST_01J00000000000000000000000';
const BASELINE = 'eyJzaWduZWQiOiJieS10aGUtcGFnZSJ9.sig';
const ASSET_IDENTITY = {
  assetId: ASSET,
  csrfToken: CSRF,
  submissionId: SUBMISSION,
  baseline: BASELINE,
};
const REPAIR_IDENTITY = {
  csrfToken: CSRF,
  submissionId: SUBMISSION,
  requestId: 'MNT_01J00000000000000000000000',
  baseline: BASELINE,
};

const PLACE_ORDER_OFFERS = ['OFR_1', 'OFR_2', 'OFR_3'].map((id) => ({
  id,
  productId: 'PRD_1',
  supplierOrganizationId: `ORG_${id}`,
  unitPriceMinor: '300000',
  currency: 'IRR',
  availableQuantity: 15,
  leadTimeDays: 5,
  minimumQuantity: 1,
  version: 1,
  supplierQualification: 'UNAVAILABLE',
}));

const CASES = [
  {
    form: 'register asset',
    select: 'type',
    mount: () => <RegisterAssetForm csrfToken={CSRF} submissionId={SUBMISSION} />,
  },
  {
    form: 'change asset status',
    select: 'status',
    mount: () => (
      <AssetChangeStatusForm
        {...ASSET_IDENTITY}
        currentStatus="ACTIVE"
        targets={['OUT_OF_SERVICE', 'IDLE']}
      />
    ),
  },
  {
    form: 'record policy',
    select: 'coverage',
    mount: () => <RecordPolicyForm {...ASSET_IDENTITY} />,
  },
  {
    form: 'record inspection',
    select: 'result',
    mount: () => <RecordInspectionForm {...ASSET_IDENTITY} />,
  },
  {
    form: 'attach asset document',
    select: 'kind',
    mount: () => <AttachDocumentForm {...ASSET_IDENTITY} />,
  },
  {
    form: 'declare asset availability',
    select: 'available',
    mount: () => <DeclareAvailabilityForm {...ASSET_IDENTITY} />,
  },
  {
    form: 'change driver status',
    select: 'status',
    mount: () => (
      <DriverChangeStatusForm
        driverId="DRV_01J00000000000000000000000"
        currentStatus="ACTIVE"
        csrfToken={CSRF}
        submissionId={SUBMISSION}
      />
    ),
  },
  {
    form: 'end assignment',
    select: 'reason',
    mount: () => (
      <EndAssignmentForm
        driverId="DRV_01J00000000000000000000000"
        assignmentId="ASG_01J00000000000000000000000"
        csrfToken={CSRF}
        submissionId={SUBMISSION}
      />
    ),
  },
  {
    form: 'register driver (the member picked)',
    select: 'userId',
    mount: () => (
      <NewDriverForm
        csrfToken={CSRF}
        submissionId={SUBMISSION}
        picker={{
          kind: 'PICK',
          candidates: [
            { userId: 'USR_01J00000000000000000000001', name: 'نخست', username: 'one' },
            { userId: 'USR_01J00000000000000000000002', name: 'دوم', username: 'two' },
          ],
        }}
      />
    ),
  },
  {
    form: 'place order',
    select: 'offerId',
    mount: () => (
      <PlaceOrderForm
        offers={PLACE_ORDER_OFFERS}
        offerStamps={Object.fromEntries(PLACE_ORDER_OFFERS.map((o) => [o.id, `stamp-${o.id}`]))}
        csrfToken={CSRF}
        submissionId={SUBMISSION}
        newOrderHref="/marketplace/PRD_1"
        productId="PRD_1"
        binding={bindingOf('owner-tag', 'session-tag')}
        sessionMaxAgeSeconds={3600}
      />
    ),
  },
  {
    form: 'report maintenance request (type)',
    select: 'type',
    mount: () => <ReportRequestForm csrfToken={CSRF} submissionId={SUBMISSION} />,
  },
  {
    form: 'report maintenance request (severity)',
    select: 'severity',
    mount: () => <ReportRequestForm csrfToken={CSRF} submissionId={SUBMISSION} />,
  },
  {
    form: 'record repair part (source)',
    select: 'source',
    mount: () => <RecordPartForm {...REPAIR_IDENTITY} />,
  },
  {
    form: 'draft statement (a line’s milestone)',
    select: 'line.0.milestoneId',
    mount: () => (
      <StatementCommandForm
        scope={{ contractId: 'CTR_1', statementId: null }}
        command="DRAFT"
        csrfToken={CSRF}
        submissionId={SUBMISSION}
        replay={{ token: 'stamp', until: Date.now() + 60_000 }}
        binding={bindingOf('owner-tag', 'session-tag')}
        sessionMaxAgeSeconds={3600}
        milestones={[
          { id: 'MST_1', title: 'نخست' },
          { id: 'MST_2', title: 'دوم' },
        ]}
        pageHref="/contracts/CTR_1"
      />
    ),
  },
  {
    form: 'send a supplier qualification request (capability)',
    select: 'capability',
    submit: async (container: HTMLElement) => {
      await reviewQualification(container);
      await act(async () => {
        fireEvent.click(within(container).getByRole('button', { name: 'ارسال درخواست صلاحیت' }));
      });
    },
    mount: () => (
      <SubmitQualificationForm
        supplierId="SUP_01J00000000000000000000000"
        csrfToken={CSRF}
        submissionId={SUBMISSION}
        baseline={BASELINE}
        capabilities={['GOODS_SUPPLY', 'CONTRACTING']}
      />
    ),
  },
  {
    form: 'record repair cost (category)',
    select: 'category',
    mount: () => <RecordCostForm {...REPAIR_IDENTITY} />,
  },
] as const;

describe('a select keeps the choice after the action refuses the attempt and the form is reset', () => {
  it.each(CASES)('$form — $select', async (entry) => {
    const { mount, select } = entry;
    const submit = entry.select === 'capability' ? entry.submit : undefined;
    const { container } = render(mount());

    const { picked, shownAfter } = await pickSubmitAndRead(container, select, submit);

    expect(shownAfter).toBe(picked);
  });
});

/**
 * The cases above cover the selects that exist; this keeps the next one honest.
 * A `<select>` in a form whose default comes from returned action state
 * (`defaultValue={values.x}`) must carry `key={values.x}`, or it forgets the
 * choice the first time an attempt is refused. Filter selects, whose default
 * comes from the URL and which no action resets, are not in scope.
 */
function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(name) && !/\.spec\.tsx$/.test(name) ? [path] : [];
  });
}

describe('every select that takes its default from action state is keyed by it', () => {
  const selects = sourceFiles(__dirname).flatMap((path) =>
    [...readFileSync(path, 'utf8').matchAll(/<select\b[^>]*>/g)].map((match) => ({
      path: path.slice(__dirname.length + 1),
      tag: match[0],
    })),
  );
  const fromState = selects.filter(({ tag }) => /defaultValue=\{values\./.test(tag));

  it('finds the selects it is meant to guard', () => {
    const controlled = selects.filter(
      ({ tag }) => tag.includes('name="offerId"') && tag.includes('value={offerId}'),
    );
    expect(controlled).toHaveLength(1);
    expect(fromState).toHaveLength(CASES.filter(({ select }) => select !== 'offerId').length);
  });

  it.each(fromState.map(({ path, tag }) => [path, tag] as const))('%s', (_path, tag) => {
    const expression = /defaultValue=\{(values\.\w+)\}/.exec(tag)![1]!;
    expect(tag).toContain(`key={${expression}}`);
  });
});
