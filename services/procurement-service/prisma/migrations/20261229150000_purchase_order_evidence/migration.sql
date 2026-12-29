-- ADR-070 section 6. Bind every receipt to one frozen buyer / RFQ / approval.
-- Additive storage only: no web operation, role or service is enabled here.
-- The application still owns grants, separation of duties and decision policy.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE purchase_order_approval_request
    ADD CONSTRAINT uq_po_request_scope UNIQUE (organization_id, rfq_id, id);

CREATE TABLE purchase_order_approval_observation (
    organization_id TEXT NOT NULL,
    rfq_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    key_hash TEXT NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
    authority_organization_id TEXT NOT NULL CHECK (btrim(authority_organization_id) <> ''),
    actor JSONB NOT NULL,
    roles JSONB NOT NULL,
    step_order INTEGER NOT NULL CHECK (step_order > 0),
    step_role TEXT NOT NULL CHECK (btrim(step_role) <> ''),
    terms_hash TEXT NOT NULL CHECK (terms_hash ~ '^[0-9a-f]{64}$'),
    observed_at TIMESTAMPTZ(3) NOT NULL CHECK (isfinite(observed_at)),
    request_id TEXT NOT NULL CHECK (btrim(request_id) <> ''),
    correlation_id TEXT NOT NULL CHECK (btrim(correlation_id) <> ''),
    PRIMARY KEY (approval_id, key_hash),
    CONSTRAINT fk_po_observation_scope FOREIGN KEY (organization_id, rfq_id, approval_id)
        REFERENCES purchase_order_approval_request (organization_id, rfq_id, id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT ck_po_observation_roles CHECK (
        jsonb_typeof(roles) = 'array' AND roles @> jsonb_build_array(step_role)
    )
);

CREATE TABLE purchase_order_approval_decision (
    organization_id TEXT NOT NULL,
    rfq_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    step_order INTEGER NOT NULL CHECK (step_order > 0),
    authority_organization_id TEXT NOT NULL CHECK (btrim(authority_organization_id) <> ''),
    step_role TEXT NOT NULL CHECK (btrim(step_role) <> ''),
    actor JSONB NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('APPROVED', 'REJECTED')),
    reason TEXT,
    decided_at TIMESTAMPTZ(3) NOT NULL CHECK (isfinite(decided_at)),
    request_id TEXT NOT NULL CHECK (btrim(request_id) <> ''),
    correlation_id TEXT NOT NULL CHECK (btrim(correlation_id) <> ''),
    PRIMARY KEY (organization_id, approval_id, step_order),
    CONSTRAINT fk_po_decision_scope FOREIGN KEY (organization_id, rfq_id, approval_id)
        REFERENCES purchase_order_approval_request (organization_id, rfq_id, id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- A decision and its receipt are append-only. Their binding is checked under
-- the same request lock even if a caller does not enter via the repository.
CREATE FUNCTION po_verify_step_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    parent purchase_order_approval_request%ROWTYPE;
BEGIN
    SELECT * INTO parent FROM purchase_order_approval_request
    WHERE organization_id = NEW.organization_id AND rfq_id = NEW.rfq_id AND id = NEW.approval_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'approval scope does not exist' USING ERRCODE = '23503';
    END IF;
    IF parent.status <> 'PENDING' OR parent.current_step_order IS DISTINCT FROM NEW.step_order
       OR (jsonb_typeof(NEW.actor) = 'object' AND
           jsonb_typeof(NEW.actor->'issuer') = 'string' AND btrim(NEW.actor->>'issuer') <> '' AND
           jsonb_typeof(NEW.actor->'subject') = 'string' AND btrim(NEW.actor->>'subject') <> '' AND
           jsonb_typeof(NEW.actor->'userId') = 'string' AND btrim(NEW.actor->>'userId') <> '') IS NOT TRUE
       OR NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(parent.steps) AS s(item)
           WHERE s.item @> jsonb_build_object('stepOrder', NEW.step_order,
                 'authorityOrganizationId', NEW.authority_organization_id, 'role', NEW.step_role)
       )
       OR (SELECT count(*) FROM jsonb_array_elements(parent.steps) AS s(item)
           WHERE s.item->'stepOrder' = to_jsonb(NEW.step_order)) <> 1 THEN
        RAISE EXCEPTION 'approval evidence does not match the current step' USING ERRCODE = '23514';
    END IF;
    IF TG_TABLE_NAME = 'purchase_order_approval_observation' THEN
        IF NEW.terms_hash IS DISTINCT FROM encode(sha256(convert_to(parent.terms::text, 'UTF8')), 'hex') THEN
            RAISE EXCEPTION 'approval snapshot mismatch' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER tg_po_observation_bind BEFORE INSERT ON purchase_order_approval_observation
    FOR EACH ROW EXECUTE FUNCTION po_verify_step_binding();
CREATE TRIGGER tg_po_decision_bind BEFORE INSERT ON purchase_order_approval_decision
    FOR EACH ROW EXECUTE FUNCTION po_verify_step_binding();

-- Only the cursor may advance. All original terms, prices, identities, policy
-- and audit references remain immutable. The next applicable ordinal may not
-- be the next integer (a middle threshold can be skipped).
ALTER TABLE purchase_order_approval_request
    DROP CONSTRAINT ck_po_request_policy,
    ALTER COLUMN current_step_order DROP NOT NULL,
    ADD CONSTRAINT ck_po_request_cursor CHECK (
        (status = 'PENDING') = (current_step_order IS NOT NULL)
    ),
    ADD CONSTRAINT ck_po_request_policy CHECK (
        ((status = 'PENDING' AND current_step_order IS NOT NULL AND current_step_order > 0
          AND steps @> jsonb_build_array(jsonb_build_object('stepOrder', current_step_order)))
         OR (status IN ('APPROVED','REJECTED','CONSUMED') AND current_step_order IS NULL))
        AND policy_snapshot @> jsonb_build_object('organizationId', organization_id,
                                                  'workflowKey', 'procurement.purchase_order')
        AND (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) > 0
             AND policy_snapshot->'steps' @> steps) IS TRUE
    );

CREATE FUNCTION po_request_check_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    choice TEXT;
    following INTEGER;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status IS DISTINCT FROM 'PENDING'
           OR NEW.steps->0->'stepOrder' IS DISTINCT FROM to_jsonb(NEW.current_step_order)
           OR EXISTS (
               SELECT 1 FROM jsonb_array_elements(NEW.steps) WITH ORDINALITY AS s(item, n)
               WHERE (jsonb_typeof(s.item->'stepOrder') = 'number'
                      AND s.item->>'stepOrder' ~ '^[1-9][0-9]*$'
                      AND (s.n = 1 OR (NEW.steps->(s.n::int - 2)->>'stepOrder')::int
                                      < (s.item->>'stepOrder')::int)) IS NOT TRUE
           ) THEN
            RAISE EXCEPTION 'invalid initial approval cursor' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF (to_jsonb(NEW) - 'status' - 'current_step_order') IS DISTINCT FROM
       (to_jsonb(OLD) - 'status' - 'current_step_order') THEN
        RAISE EXCEPTION 'purchase order approval snapshot is immutable' USING ERRCODE = '23514';
    END IF;
    -- The award writer uses one data-modifying CTE. Its dependent rows are
    -- only visible to the deferred completeness check.
    IF OLD.status = 'APPROVED' AND NEW.status = 'CONSUMED' AND NEW.current_step_order IS NULL THEN
        RETURN NEW;
    END IF;
    IF OLD.status = 'PENDING' THEN
        SELECT d.decision, (OLD.steps->s.n::int->>'stepOrder')::int
        INTO choice, following
        FROM purchase_order_approval_decision d
        CROSS JOIN LATERAL jsonb_array_elements(OLD.steps) WITH ORDINALITY AS s(item,n)
        WHERE d.organization_id = OLD.organization_id AND d.approval_id = OLD.id
          AND d.rfq_id = OLD.rfq_id AND d.step_order = OLD.current_step_order
          AND s.item->'stepOrder' = to_jsonb(OLD.current_step_order);
        IF FOUND AND (
             (choice = 'REJECTED' AND NEW.status = 'REJECTED' AND NEW.current_step_order IS NULL)
          OR (choice = 'APPROVED' AND following IS NULL AND NEW.status = 'APPROVED'
              AND NEW.current_step_order IS NULL)
          OR (choice = 'APPROVED' AND following > OLD.current_step_order AND NEW.status = 'PENDING'
              AND NEW.current_step_order = following)
        ) THEN
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION 'approval transition does not match recorded evidence' USING ERRCODE = '23514';
END
$$;

DROP TRIGGER tg_po_request_preserve ON purchase_order_approval_request;
CREATE TRIGGER tg_po_request_preserve BEFORE DELETE OR TRUNCATE ON purchase_order_approval_request
    FOR EACH STATEMENT EXECUTE FUNCTION po_request_preserve_history();
CREATE TRIGGER tg_po_request_cursor BEFORE INSERT OR UPDATE ON purchase_order_approval_request
    FOR EACH ROW EXECUTE FUNCTION po_request_check_cursor();

-- An append without its matching cursor update must not survive commit.
CREATE FUNCTION po_decision_require_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM purchase_order_approval_request r
        WHERE r.organization_id = NEW.organization_id AND r.rfq_id = NEW.rfq_id AND r.id = NEW.approval_id
          AND ((r.status = 'PENDING' AND r.current_step_order > NEW.step_order)
            OR r.status IN ('APPROVED','REJECTED','CONSUMED'))
    ) THEN
        RAISE EXCEPTION 'decision and cursor must commit together' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER tg_po_decision_cursor AFTER INSERT ON purchase_order_approval_decision
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION po_decision_require_cursor();


CREATE TABLE purchase_order (
    organization_id TEXT NOT NULL,
    id TEXT NOT NULL CHECK (id ~ '^PO_[0-7][0-9A-HJKMNP-TV-Z]{25}$'),
    rfq_id TEXT NOT NULL,
    approval_request_id TEXT NOT NULL,
    quotation_id TEXT NOT NULL,
    supplier_organization_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status = 'ISSUED'),
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    evaluated_at TIMESTAMPTZ(3) NOT NULL CHECK (isfinite(evaluated_at)),
    issued_at TIMESTAMPTZ(3) NOT NULL CHECK (isfinite(issued_at) AND issued_at >= evaluated_at),
    issued_by TEXT NOT NULL CHECK (btrim(issued_by) <> ''),
    request_id TEXT NOT NULL CHECK (btrim(request_id) <> ''),
    correlation_id TEXT NOT NULL CHECK (btrim(correlation_id) <> ''),
    read_purpose TEXT NOT NULL CHECK (read_purpose = 'ISSUE_PURCHASE_ORDER'),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, rfq_id),
    UNIQUE (organization_id, approval_request_id),
    UNIQUE (organization_id, id, supplier_organization_id),
    FOREIGN KEY (organization_id, rfq_id, approval_request_id)
        REFERENCES purchase_order_approval_request (organization_id, rfq_id, id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    FOREIGN KEY (organization_id, rfq_id, quotation_id)
        REFERENCES quotation (organization_id, rfq_id, id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE TABLE purchase_order_line (
    organization_id TEXT NOT NULL,
    purchase_order_id TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price_minor BIGINT NOT NULL CHECK (unit_price_minor > 0),
    PRIMARY KEY (organization_id, purchase_order_id),
    FOREIGN KEY (organization_id, purchase_order_id) REFERENCES purchase_order (organization_id, id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE TABLE purchase_order_standing_check (
    organization_id TEXT NOT NULL,
    purchase_order_id TEXT NOT NULL,
    supplier_organization_id TEXT NOT NULL,
    as_of TIMESTAMPTZ(3) NOT NULL CHECK (isfinite(as_of)),
    PRIMARY KEY (organization_id, purchase_order_id),
    FOREIGN KEY (organization_id, purchase_order_id, supplier_organization_id)
        REFERENCES purchase_order (organization_id, id, supplier_organization_id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE TABLE purchase_order_quotation_result (
    organization_id TEXT NOT NULL,
    purchase_order_id TEXT NOT NULL,
    quotation_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('SELECTED','NOT_SELECTED')),
    PRIMARY KEY (organization_id, purchase_order_id, quotation_id),
    FOREIGN KEY (organization_id, purchase_order_id) REFERENCES purchase_order (organization_id, id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    FOREIGN KEY (organization_id, quotation_id) REFERENCES quotation (organization_id, id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX ux_po_single_selected ON purchase_order_quotation_result
    (organization_id, purchase_order_id) WHERE status = 'SELECTED';

-- Neither side can commit on its own. The final decision, RFQ, quotation,
-- order line, standing check and receipt must refer to one frozen award.
CREATE FUNCTION po_check_issued_set() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    request_key TEXT;
BEGIN
    IF TG_TABLE_NAME = 'purchase_order_approval_request' THEN
        request_key := NEW.id;
    ELSE
        request_key := NEW.approval_request_id;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM purchase_order p
        JOIN purchase_order_approval_request r ON r.organization_id = p.organization_id
            AND r.rfq_id = p.rfq_id AND r.id = p.approval_request_id AND r.quotation_id = p.quotation_id
        JOIN purchase_order_approval_decision d ON d.organization_id = r.organization_id
            AND d.rfq_id = r.rfq_id AND d.approval_id = r.id
            AND d.step_order = (r.steps->-1->>'stepOrder')::int
        JOIN purchase_order_line l ON l.organization_id = p.organization_id AND l.purchase_order_id = p.id
        JOIN purchase_order_standing_check st ON st.organization_id = p.organization_id
            AND st.purchase_order_id = p.id AND st.supplier_organization_id = p.supplier_organization_id
        JOIN purchase_order_quotation_result result ON result.organization_id = p.organization_id
            AND result.purchase_order_id = p.id AND result.quotation_id = p.quotation_id
        JOIN quotation q ON q.organization_id = p.organization_id AND q.rfq_id = p.rfq_id
            AND q.id = p.quotation_id AND q.supplier_organization_id = p.supplier_organization_id
        JOIN rfq f ON f.organization_id = p.organization_id AND f.id = p.rfq_id
        WHERE p.organization_id = NEW.organization_id AND p.rfq_id = NEW.rfq_id
          AND p.approval_request_id = request_key AND r.status = 'CONSUMED'
          AND d.decision = 'APPROVED' AND d.actor->>'userId' = p.issued_by
          AND d.decided_at = p.issued_at AND d.request_id = p.request_id AND d.correlation_id = p.correlation_id
          AND f.status = 'AWARDED' AND f.updated_at = p.issued_at AND f.total_quantity = l.quantity
          AND q.status = 'SUBMITTED' AND q.withdrawn_at IS NULL AND result.status = 'SELECTED'
          AND p.amount_minor = l.quantity::numeric * l.unit_price_minor
          AND r.terms @> jsonb_build_object('supplierOrganizationId', p.supplier_organization_id,
                      'rfqVersion', f.version - 1, 'quantity', l.quantity, 'revision', q.revision,
                      'unitPriceMinor', l.unit_price_minor::text, 'amountMinor', p.amount_minor::text)
    ) THEN
        RAISE EXCEPTION 'incomplete or inconsistent award' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER tg_po_check_consumption AFTER UPDATE OF status ON purchase_order_approval_request
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status = 'CONSUMED')
    EXECUTE FUNCTION po_check_issued_set();
CREATE CONSTRAINT TRIGGER tg_po_check_issue AFTER INSERT ON purchase_order
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION po_check_issued_set();

CREATE FUNCTION po_check_quotation_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM purchase_order p JOIN quotation q
          ON q.organization_id = p.organization_id AND q.rfq_id = p.rfq_id AND q.id = NEW.quotation_id
        WHERE p.organization_id = NEW.organization_id AND p.id = NEW.purchase_order_id
          AND q.status = 'SUBMITTED' AND q.withdrawn_at IS NULL
          AND (NEW.quotation_id = p.quotation_id) = (NEW.status = 'SELECTED')
    ) THEN
        RAISE EXCEPTION 'quotation does not match award' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE CONSTRAINT TRIGGER tg_po_check_quotation AFTER INSERT ON purchase_order_quotation_result
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION po_check_quotation_scope();

CREATE TRIGGER tg_po_evidence_preserve BEFORE UPDATE OR DELETE OR TRUNCATE ON purchase_order_quotation_result
    FOR EACH STATEMENT EXECUTE FUNCTION po_request_preserve_history();
CREATE TRIGGER tg_po_evidence_preserve BEFORE UPDATE OR DELETE OR TRUNCATE ON purchase_order_standing_check
    FOR EACH STATEMENT EXECUTE FUNCTION po_request_preserve_history();
CREATE TRIGGER tg_po_evidence_preserve BEFORE UPDATE OR DELETE OR TRUNCATE ON purchase_order_line
    FOR EACH STATEMENT EXECUTE FUNCTION po_request_preserve_history();
CREATE TRIGGER tg_po_evidence_preserve BEFORE UPDATE OR DELETE OR TRUNCATE ON purchase_order
    FOR EACH STATEMENT EXECUTE FUNCTION po_request_preserve_history();
CREATE TRIGGER tg_po_evidence_preserve BEFORE UPDATE OR DELETE OR TRUNCATE ON purchase_order_approval_decision
    FOR EACH STATEMENT EXECUTE FUNCTION po_request_preserve_history();
CREATE TRIGGER tg_po_evidence_preserve BEFORE UPDATE OR DELETE OR TRUNCATE ON purchase_order_approval_observation
    FOR EACH STATEMENT EXECUTE FUNCTION po_request_preserve_history();
COMMIT;
