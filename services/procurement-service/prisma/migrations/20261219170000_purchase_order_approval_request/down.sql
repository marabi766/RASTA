-- Run with psql --single-transaction. Fence concurrent first submissions
-- until the table and its migration record have both been removed.
LOCK TABLE purchase_order_approval_request IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM purchase_order_approval_request) THEN
        RAISE EXCEPTION 'refusing to reverse 20261219170000_purchase_order_approval_request: request history exists';
    END IF;
END
$$;

DROP TABLE purchase_order_approval_request;
DROP FUNCTION po_request_preserve_history();

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261219170000_purchase_order_approval_request';
