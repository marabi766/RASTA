// Lookup-only forms carry the original signed confirmation.
export const NEW_SALE_STATUS_FIELD = 'newSaleStatus';
export const RENEWAL_STATUS_FIELD = 'renewalStatus';

export const CLAIM_RETURN_FIELD = 'claimReturn';

// Keep one form field and one bounded signed receipt. A comma cannot occur
// in a base64url choice. Each selection can trigger a separate owner command.
export const CLAIM_DOCUMENT_SEPARATOR = ',';
export const MAX_CLAIM_DOCUMENTS = 10;

// Bound signature checks per request independently of the size of the dossier.
export const MAX_VERIFICATION_SELECTIONS = 50;
