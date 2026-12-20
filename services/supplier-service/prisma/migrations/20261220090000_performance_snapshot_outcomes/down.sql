-- Refuse lossy rollback, including a recorded *empty* set of completions.
-- Run as one transaction, before rolling back performance_consumer_facts.
SET LOCAL lock_timeout = '5s';
LOCK TABLE "performance_score_private_snapshot" IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "performance_score_private_snapshot") THEN
    RAISE EXCEPTION 'private snapshot provenance prevents rollback' USING ERRCODE = 'restrict_violation';
  END IF;
END;
$$;

DROP TRIGGER "trg_performance_score_private_sources" ON "performance_score_snapshot";
DROP FUNCTION "performance_score_private_sources"();
DROP TABLE "performance_score_source_outcome";
DROP TABLE "performance_score_private_snapshot";
DROP FUNCTION "performance_score_private_sealed"();
DROP INDEX "ux_performance_concluded_outcome_tenant_source";
DROP INDEX "ux_supplier_tenant_id";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261220090000_performance_snapshot_outcomes';
