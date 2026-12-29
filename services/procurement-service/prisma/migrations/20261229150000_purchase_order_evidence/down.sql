-- Run via psql --single-transaction. Hold every lock through the migration
-- history update. No observation, decision or order may be discarded.
LOCK TABLE purchase_order_approval_request,
    purchase_order_quotation_result,
    purchase_order_standing_check,
    purchase_order_line,
    purchase_order,
    purchase_order_approval_decision,
    purchase_order_approval_observation
    IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM purchase_order_approval_request
               WHERE status <> 'PENDING' OR steps->0->'stepOrder' IS DISTINCT FROM to_jsonb(current_step_order))
       OR EXISTS (SELECT 1 FROM purchase_order_quotation_result)
       OR EXISTS (SELECT 1 FROM purchase_order_standing_check)
       OR EXISTS (SELECT 1 FROM purchase_order_line)
       OR EXISTS (SELECT 1 FROM purchase_order)
       OR EXISTS (SELECT 1 FROM purchase_order_approval_decision)
       OR EXISTS (SELECT 1 FROM purchase_order_approval_observation) THEN
        RAISE EXCEPTION 'refusing to reverse purchase order evidence: history exists';
    END IF;
END
$$;

DROP TRIGGER tg_po_check_consumption ON purchase_order_approval_request;
DROP TRIGGER tg_po_request_cursor ON purchase_order_approval_request;
DROP TRIGGER tg_po_request_preserve ON purchase_order_approval_request;
CREATE TRIGGER tg_po_request_preserve BEFORE UPDATE OR DELETE OR TRUNCATE ON purchase_order_approval_request
    FOR EACH STATEMENT EXECUTE FUNCTION po_request_preserve_history();
DROP TABLE purchase_order_quotation_result;
DROP TABLE purchase_order_standing_check;
DROP TABLE purchase_order_line;
DROP TABLE purchase_order;
DROP TABLE purchase_order_approval_decision;
DROP TABLE purchase_order_approval_observation;
DROP FUNCTION po_check_quotation_scope();
DROP FUNCTION po_check_issued_set();
DROP FUNCTION po_decision_require_cursor();
DROP FUNCTION po_request_check_cursor();
DROP FUNCTION po_verify_step_binding();
ALTER TABLE purchase_order_approval_request
    DROP CONSTRAINT uq_po_request_scope,
    DROP CONSTRAINT ck_po_request_cursor,
    DROP CONSTRAINT ck_po_request_policy,
    ALTER COLUMN current_step_order SET NOT NULL,
    ADD CONSTRAINT ck_po_request_policy CHECK (
        status = 'PENDING' AND current_step_order > 0 AND
        policy_snapshot @> jsonb_build_object('organizationId', organization_id,
                                              'workflowKey', 'procurement.purchase_order') AND
        (jsonb_typeof(steps) = 'array' AND
         policy_snapshot -> 'steps' @> steps AND
         steps -> 0 -> 'stepOrder' = to_jsonb(current_step_order)) IS TRUE
    );
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261229150000_purchase_order_evidence';
