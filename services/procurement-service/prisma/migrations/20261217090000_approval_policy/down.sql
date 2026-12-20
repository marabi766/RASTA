-- Run with psql --single-transaction. Hold both locks through the drops so
-- the emptiness check cannot race a first submission.
LOCK TABLE approval_policy, approval_policy_audit IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM approval_policy) OR EXISTS (SELECT 1 FROM approval_policy_audit) THEN
        RAISE EXCEPTION 'refusing to reverse 20261217090000_approval_policy: policy history exists';
    END IF;
END
$$;

DROP TABLE approval_policy_audit;
DROP TABLE approval_policy;
DROP FUNCTION approval_policy_preserve_history();
DROP FUNCTION approval_policy_guard();

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261217090000_approval_policy';
