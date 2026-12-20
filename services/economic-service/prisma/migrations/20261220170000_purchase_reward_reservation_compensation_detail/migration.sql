-- Include the immutable award in the referenced key so a caller cannot
-- inflate the bound. The original four-column reservation key stays unique.
CREATE UNIQUE INDEX ux_purchase_reservation_award
    ON reward_purchase_reservation_detail
    (organization_id, trigger_event, source_reference, rule_id, points);

CREATE TABLE reward_purchase_reservation_compensation_detail (
    organization_id TEXT NOT NULL,
    trigger_event TEXT NOT NULL,
    source_reference TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    reserved_points INTEGER NOT NULL,
    compensation_points INTEGER NOT NULL,
    -- Sibling reversals and retries share one slot, even for a partial offset.
    CONSTRAINT pk_purchase_compensation
        PRIMARY KEY (organization_id, trigger_event, source_reference, rule_id),
    CONSTRAINT fk_purchase_compensation_reservation
        FOREIGN KEY (organization_id, trigger_event, source_reference, rule_id, reserved_points)
        REFERENCES reward_purchase_reservation_detail
            (organization_id, trigger_event, source_reference, rule_id, points)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    CONSTRAINT ck_purchase_compensation_points
        CHECK (compensation_points BETWEEN -reserved_points::bigint AND -1)
);

CREATE TRIGGER tg_purchase_compensation_immutable
    BEFORE UPDATE OR DELETE OR TRUNCATE ON reward_purchase_reservation_compensation_detail
    FOR EACH STATEMENT EXECUTE FUNCTION preserve_purchase_reward_detail();
