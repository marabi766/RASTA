-- ADR-070 §6. No default policy or approval authority. The command service
-- allocates policy_version under the buyer/workflow advisory lock.
CREATE TABLE approval_policy (
    organization_id TEXT NOT NULL,
    workflow_key TEXT NOT NULL,
    id TEXT NOT NULL,
    policy_version INTEGER NOT NULL,
    author_organization_id TEXT NOT NULL,
    author_role TEXT NOT NULL,
    author JSONB NOT NULL,
    steps JSONB NOT NULL,
    created_at TIMESTAMPTZ(3) NOT NULL,
    status TEXT NOT NULL,
    version INTEGER NOT NULL,
    hierarchy_version BIGINT NOT NULL,
    submitted_by JSONB,
    submitted_at TIMESTAMPTZ(3),
    decided_by JSONB,
    decided_at TIMESTAMPTZ(3),
    rejection_reason TEXT,
    active BOOLEAN,
    PRIMARY KEY (organization_id, workflow_key, id),
    CONSTRAINT ck_po_policy_versions CHECK (
        policy_version > 0 AND version > 0 AND hierarchy_version > 0
    ),
    CONSTRAINT ck_po_policy_status CHECK (
        status IN ('DRAFT', 'PENDING_PLATFORM_APPROVAL', 'ACTIVE', 'REJECTED', 'RETIRED', 'SUSPENDED')
    ),
    CONSTRAINT ck_po_policy_active CHECK (
        (status = 'ACTIVE' AND active IS TRUE) OR
        (status <> 'ACTIVE' AND active IS NULL)
    ),
    CONSTRAINT ck_po_policy_evidence CHECK (
        jsonb_typeof(author) = 'object' AND
        jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) > 0 AND
        (submitted_by IS NULL) = (submitted_at IS NULL) AND
        (decided_by IS NULL) = (decided_at IS NULL) AND
        (submitted_by IS NULL OR jsonb_typeof(submitted_by) = 'object') AND
        (decided_by IS NULL OR jsonb_typeof(decided_by) = 'object') AND
        (status = 'DRAFT') = (submitted_at IS NULL) AND
        (status = 'SUSPENDED' OR (status IN ('ACTIVE', 'RETIRED', 'REJECTED')) = (decided_at IS NOT NULL)) AND
        (status = 'REJECTED') = (rejection_reason IS NOT NULL)
    )
);

CREATE UNIQUE INDEX ux_po_policy_sequence ON approval_policy (organization_id, workflow_key, policy_version);
-- Historical rows use NULL, leaving just one TRUE per slot.
CREATE UNIQUE INDEX ux_po_policy_active ON approval_policy (organization_id, workflow_key, active);
CREATE INDEX ix_po_policy_hierarchy ON approval_policy (organization_id, workflow_key, hierarchy_version);

CREATE TABLE approval_policy_audit (
    organization_id TEXT NOT NULL,
    workflow_key TEXT NOT NULL,
    policy_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    status TEXT NOT NULL,
    hierarchy_version BIGINT NOT NULL,
    action TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_organization_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    occurred_at TIMESTAMPTZ(3) NOT NULL,
    PRIMARY KEY (organization_id, workflow_key, policy_id, version),
    CONSTRAINT ck_po_policy_audit_versions CHECK (version > 0 AND hierarchy_version > 0),
    CONSTRAINT fk_po_policy_audit_policy FOREIGN KEY (organization_id, workflow_key, policy_id)
        REFERENCES approval_policy (organization_id, workflow_key, id) ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE FUNCTION approval_policy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(NEW.organization_id, NEW.workflow_key, NEW.id, NEW.policy_version,
           NEW.author_organization_id, NEW.author_role, NEW.author, NEW.steps, NEW.created_at)
       IS DISTINCT FROM
       ROW(OLD.organization_id, OLD.workflow_key, OLD.id, OLD.policy_version,
           OLD.author_organization_id, OLD.author_role, OLD.author, OLD.steps, OLD.created_at)
       OR NEW.version <> OLD.version + 1 OR NEW.hierarchy_version < OLD.hierarchy_version
       OR (OLD.submitted_at IS NOT NULL AND
           ROW(NEW.submitted_by, NEW.submitted_at) IS DISTINCT FROM ROW(OLD.submitted_by, OLD.submitted_at))
       OR (OLD.decided_at IS NOT NULL AND
           ROW(NEW.decided_by, NEW.decided_at, NEW.rejection_reason) IS DISTINCT FROM
           ROW(OLD.decided_by, OLD.decided_at, OLD.rejection_reason))
    THEN
        RAISE EXCEPTION 'invalid approval policy revision' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;

CREATE FUNCTION approval_policy_preserve_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'approval policy history is immutable' USING ERRCODE = '23514';
END
$$;

CREATE TRIGGER tg_approval_policy_guard BEFORE UPDATE ON approval_policy
    FOR EACH ROW EXECUTE FUNCTION approval_policy_guard();
CREATE TRIGGER tg_approval_policy_preserve BEFORE DELETE OR TRUNCATE ON approval_policy
    FOR EACH STATEMENT EXECUTE FUNCTION approval_policy_preserve_history();
CREATE TRIGGER tg_approval_policy_audit_guard BEFORE UPDATE OR DELETE OR TRUNCATE ON approval_policy_audit
    FOR EACH STATEMENT EXECUTE FUNCTION approval_policy_preserve_history();
