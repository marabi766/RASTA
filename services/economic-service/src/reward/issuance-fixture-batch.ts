import {
  type IssuanceFixtureRecovery,
  issuanceFixtureReference,
} from './issuance-fixture-recovery';
import {
  type IndexedFixtureGrant,
  issuanceDeliveryRefusal,
  type IssuanceReconciliationPage,
  IssuanceReversalSimulation,
} from './issuance-reversal-simulation';

/** Reopen the trusted fixture manifest in its original posting order. Only
 * references are indexed here. Each visit locks and verifies the stored grant
 * and its offsets, even on a retry after an uncertain commit. */
export class IssuanceFixtureBatch {
  private readonly ids: string[] = [];
  private readonly byBeneficiary = new Map<string, string[]>();
  private readonly entries = new Map<string, IndexedFixtureGrant>();

  private constructor(
    private readonly recovery: IssuanceFixtureRecovery,
    private readonly organizationId: string,
  ) {}

  static open(recovery: IssuanceFixtureRecovery, references: unknown): IssuanceFixtureBatch | null {
    if (process.env.NODE_ENV !== 'test') return null;
    const rows = issuanceFixtureReference.array().nonempty().safeParse(references).data;
    if (!rows || issuanceDeliveryRefusal(rows[0].organizationId)) return null;
    const batch = new IssuanceFixtureBatch(recovery, rows[0].organizationId);
    const grants = new Set<string>();
    for (const row of rows) {
      const { organizationId, issuanceId, beneficiaryUserId, grantId, ruleId } = row;
      if (
        organizationId !== batch.organizationId ||
        grants.has(grantId) ||
        batch.entries.has(issuanceId)
      )
        return null;
      grants.add(grantId);
      const personal = batch.byBeneficiary.get(beneficiaryUserId) ?? [];
      batch.entries.set(issuanceId, {
        beneficiaryUserId,
        tenantPosition: batch.ids.length,
        beneficiaryPosition: personal.length,
        reversal: {
          fixtureOwner: recovery.owner,
          reconcile: (scope, cutoff) => recovery.reconcile({ ...scope, grantId, ruleId }, cutoff),
        },
      });
      batch.ids.push(issuanceId);
      personal.push(issuanceId);
      batch.byBeneficiary.set(beneficiaryUserId, personal);
    }
    return batch;
  }

  reconcile(input: unknown, asOf: Date): Promise<IssuanceReconciliationPage | null> {
    return this.page('BENEFICIARY', input, asOf);
  }

  reconcileTenant(input: unknown, asOf: Date): Promise<IssuanceReconciliationPage | null> {
    return this.page('TENANT', input, asOf);
  }

  /** Resume retryPage in the same scope before advancing nextCursor. If the
   * transaction throws, restart the same page from its last saved cursor. */
  private page(
    selection: 'TENANT' | 'BENEFICIARY',
    input: unknown,
    asOf: Date,
  ): Promise<IssuanceReconciliationPage | null> {
    return IssuanceReversalSimulation.reconcilePostedPage(
      this.recovery.owner,
      selection,
      input,
      asOf,
      (scope) => {
        if (process.env.NODE_ENV !== 'test' || scope.organizationId !== this.organizationId)
          return null;
        const ids =
          'beneficiaryUserId' in scope
            ? (this.byBeneficiary.get(scope.beneficiaryUserId) ?? [])
            : this.ids;
        return { ids, get: (id) => this.entries.get(id) };
      },
    );
  }
}
