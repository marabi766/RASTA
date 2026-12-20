-- ADR-052 §§8,12,15. Existing snapshots cannot establish completion membership.
-- No rewrite or inference from today's facts. An absent marker means unknown.
SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX "ux_supplier_tenant_id" ON "supplier" ("organization_id", "id");
CREATE UNIQUE INDEX "ux_performance_concluded_outcome_tenant_source"
    ON "performance_concluded_outcome" ("organization_id", "source_event_id");

-- Reserve the command key before creating a snapshot. A conflicting retry
-- cannot leave an extra snapshot. The FK and seal must both hold at commit.
CREATE TABLE "performance_score_private_snapshot" (
    "organization_id" TEXT NOT NULL,
    "snapshot_id" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "replay_key" TEXT NOT NULL,
    PRIMARY KEY ("organization_id", "snapshot_id"),
    CONSTRAINT "ck_performance_score_snapshot_replay" CHECK (
        "supplier_id" ~ '[^[:space:]]' AND "replay_key" ~ '[^[:space:]]'
    ),
    CONSTRAINT "performance_score_private_snapshot_snapshot_fkey"
        FOREIGN KEY ("organization_id", "snapshot_id")
        REFERENCES "performance_score_snapshot" ("organization_id", "id")
        ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT "performance_score_private_snapshot_supplier_fkey"
        FOREIGN KEY ("organization_id", "supplier_id")
        REFERENCES "supplier" ("organization_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "ux_performance_score_snapshot_supplier"
    ON "performance_score_private_snapshot" ("organization_id", "snapshot_id", "supplier_id");
CREATE UNIQUE INDEX "ux_performance_score_snapshot_replay"
    ON "performance_score_private_snapshot" ("organization_id", "supplier_id", "replay_key");

-- A new marker or link can only belong to this transaction's snapshot.
CREATE FUNCTION "performance_score_private_sealed"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "performance_score_snapshot"
    WHERE "organization_id" = NEW."organization_id" AND "id" = NEW."snapshot_id"
      AND xmin = pg_current_xact_id()::xid
  ) THEN
    RAISE EXCEPTION 'private snapshot is sealed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "trg_performance_score_private_snapshot_append_only"
    BEFORE UPDATE OR DELETE ON "performance_score_private_snapshot"
    FOR EACH ROW EXECUTE FUNCTION "performance_score_append_only"();
CREATE TRIGGER "trg_performance_score_private_snapshot_no_truncate"
    BEFORE TRUNCATE ON "performance_score_private_snapshot"
    FOR EACH STATEMENT EXECUTE FUNCTION "performance_score_append_only"();
CREATE CONSTRAINT TRIGGER "trg_performance_score_private_snapshot_sealed"
    AFTER INSERT ON "performance_score_private_snapshot" DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION "performance_score_private_sealed"();

-- Supplier.organization_id is unique. An outcome belongs to exactly that
-- organization's profile. Neither a foreign nor a legacy parent can match.
CREATE TABLE "performance_score_source_outcome" (
    "organization_id" TEXT NOT NULL,
    "snapshot_id" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "source_event_id" TEXT NOT NULL,
    PRIMARY KEY ("organization_id", "snapshot_id", "source_event_id"),
    CONSTRAINT "performance_score_source_outcome_snapshot_fkey"
        FOREIGN KEY ("organization_id", "snapshot_id", "supplier_id")
        REFERENCES "performance_score_private_snapshot" ("organization_id", "snapshot_id", "supplier_id")
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT "performance_score_source_outcome_outcome_fkey"
        FOREIGN KEY ("organization_id", "source_event_id")
        REFERENCES "performance_concluded_outcome" ("organization_id", "source_event_id")
        ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "ix_performance_score_source_outcome_source"
    ON "performance_score_source_outcome" ("organization_id", "source_event_id");

CREATE TRIGGER "trg_performance_score_source_outcome_append_only"
    BEFORE UPDATE OR DELETE ON "performance_score_source_outcome"
    FOR EACH ROW EXECUTE FUNCTION "performance_score_append_only"();
CREATE TRIGGER "trg_performance_score_source_outcome_no_truncate"
    BEFORE TRUNCATE ON "performance_score_source_outcome"
    FOR EACH STATEMENT EXECUTE FUNCTION "performance_score_append_only"();
CREATE TRIGGER "trg_performance_score_source_outcome_sealed"
    BEFORE INSERT ON "performance_score_source_outcome"
    FOR EACH ROW EXECUTE FUNCTION "performance_score_private_sealed"();

-- Validate both sets at commit, independent of the order of child inserts.
-- Each store has its own source key. A collision is ambiguous even if only
-- one side is cited. No recomputation of scores or historical membership.
CREATE FUNCTION "performance_score_private_sources"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "performance_score_private_snapshot"
    WHERE "organization_id" = NEW."organization_id" AND "snapshot_id" = NEW."id"
  ) THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "performance_score_source_outcome" l
    JOIN "performance_concluded_outcome" o USING ("organization_id", "source_event_id")
    LEFT JOIN "performance_event" e USING ("organization_id", "source_event_id")
    WHERE l."organization_id" = NEW."organization_id" AND l."snapshot_id" = NEW."id"
      AND (o."source_event_name" <> 'ORDER_COMPLETED' OR o."outcome_kind" <> 'ORDER'
           OR o."occurred_at" < NEW."window_start" OR o."occurred_at" >= NEW."window_end"
           OR e."source_event_id" IS NOT NULL)
  ) OR EXISTS (
    SELECT 1 FROM "performance_score_source_event" l
    JOIN "performance_event" e USING ("organization_id", "source_event_id")
    LEFT JOIN "performance_concluded_outcome" o USING ("organization_id", "source_event_id")
    WHERE l."organization_id" = NEW."organization_id" AND l."snapshot_id" = NEW."id"
      AND (e."outcome_kind" <> 'ORDER' OR e."compensates_source_event_id" IS NOT NULL
           OR e."occurred_at" < NEW."window_start" OR e."occurred_at" >= NEW."window_end"
           OR o."source_event_id" IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'invalid private snapshot evidence' USING ERRCODE = 'check_violation';
  END IF;

  -- ADR-052 §8. Every cited order has exactly one conclusion, including
  -- cancellations stored as performance events. Count distinct orders.
  IF EXISTS (
    WITH sources AS (
      SELECT o."outcome_key", true AS terminal
      FROM "performance_score_source_outcome" l
      JOIN "performance_concluded_outcome" o USING ("organization_id", "source_event_id")
      WHERE l."organization_id" = NEW."organization_id" AND l."snapshot_id" = NEW."id"
      UNION ALL
      SELECT e."outcome_key", e."source_event_name" = 'ORDER_CANCELLED'
        AND e."component" = 'CANCELLATION_ABSENCE'
      FROM "performance_score_source_event" l
      JOIN "performance_event" e USING ("organization_id", "source_event_id")
      WHERE l."organization_id" = NEW."organization_id" AND l."snapshot_id" = NEW."id"
    ), per_order AS (
      SELECT "outcome_key", count(*) FILTER (WHERE terminal) AS conclusions
      FROM sources GROUP BY "outcome_key"
    )
    SELECT 1 FROM per_order
    HAVING count(*) <> NEW."eligible_sample_count" OR bool_or(conclusions <> 1)
  ) THEN
    RAISE EXCEPTION 'inconsistent private snapshot orders' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "trg_performance_score_private_sources"
    AFTER INSERT ON "performance_score_snapshot" DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION "performance_score_private_sources"();

GRANT SELECT, INSERT ON "performance_score_private_snapshot", "performance_score_source_outcome" TO rasta_supplier;
