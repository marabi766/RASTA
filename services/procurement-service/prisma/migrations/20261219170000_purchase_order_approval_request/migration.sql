-- ADR-070 §6. The writer freezes the buyer's reviewed selection and the
-- applicable policy under the RFQ lock. A request is never an approval.
CREATE TABLE purchase_order_approval_request (
    organization_id TEXT NOT NULL,
    id TEXT NOT NULL,
    rfq_id TEXT NOT NULL,
    quotation_id TEXT NOT NULL,
    status TEXT NOT NULL,
    current_step_order INTEGER NOT NULL,
    requester JSONB NOT NULL,
    terms JSONB NOT NULL,
    policy_snapshot JSONB NOT NULL,
    steps JSONB NOT NULL,
    requested_at TIMESTAMPTZ(3) NOT NULL,
    request_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    PRIMARY KEY (organization_id, id),
    CONSTRAINT fk_po_request_quotation FOREIGN KEY (organization_id, rfq_id, quotation_id)
        REFERENCES quotation (organization_id, rfq_id, id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    CONSTRAINT ck_po_request_identity CHECK (
        id ~ '^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$' AND
        btrim(request_id) <> '' AND btrim(correlation_id) <> '' AND
        (jsonb_typeof(requester -> 'userId') = 'string' AND btrim(requester ->> 'userId') <> '') IS TRUE
    ),
    CONSTRAINT ck_po_request_terms CHECK (
        terms @> jsonb_build_object('organizationId', organization_id, 'rfqId', rfq_id,
                                    'quotationId', quotation_id) AND
        (jsonb_typeof(terms -> 'unitPriceMinor') = 'string' AND
         jsonb_typeof(terms -> 'amountMinor') = 'string' AND
         terms ->> 'unitPriceMinor' ~ '^[1-9][0-9]{0,18}$' AND
         terms ->> 'amountMinor' ~ '^[1-9][0-9]{0,18}$') IS TRUE
    ),
    -- Thresholds can skip early steps. Preserve the original step numbers.
    CONSTRAINT ck_po_request_policy CHECK (
        status = 'PENDING' AND current_step_order > 0 AND
        policy_snapshot @> jsonb_build_object('organizationId', organization_id,
                                              'workflowKey', 'procurement.purchase_order') AND
        (jsonb_typeof(steps) = 'array' AND
         policy_snapshot -> 'steps' @> steps AND
         steps -> 0 -> 'stepOrder' = to_jsonb(current_step_order)) IS TRUE
    )
);

-- Different keys and even different quotations compete for the same RFQ.
CREATE UNIQUE INDEX ux_po_request_live ON purchase_order_approval_request (organization_id, rfq_id)
    WHERE status IN ('PENDING', 'APPROVED', 'CONSUMED');

-- Keep the bootstrap's runtime DML grants (SELECT FOR UPDATE needs UPDATE).
-- Reject mutations even for callers with table DML. Never echo the snapshots.
CREATE FUNCTION po_request_preserve_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'purchase order approval request is immutable' USING ERRCODE = '23514';
END
$$;

CREATE TRIGGER tg_po_request_preserve BEFORE UPDATE OR DELETE OR TRUNCATE ON purchase_order_approval_request
    FOR EACH STATEMENT EXECUTE FUNCTION po_request_preserve_history();
