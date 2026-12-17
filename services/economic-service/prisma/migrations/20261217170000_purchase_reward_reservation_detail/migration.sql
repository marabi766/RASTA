-- Persist the clipped split once, under the same tenant and evaluation as the
-- reservation. Replays read the recorded points, never a recalculated amount.
CREATE TABLE reward_purchase_reservation_detail (
    organization_id TEXT NOT NULL,
    trigger_event TEXT NOT NULL,
    source_reference TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    points INTEGER NOT NULL,
    period_key TEXT NOT NULL,
    PRIMARY KEY (organization_id, trigger_event, source_reference, rule_id),
    CONSTRAINT fk_purchase_detail_evaluation
        FOREIGN KEY (organization_id, trigger_event, source_reference)
        REFERENCES reward_source_evaluation (organization_id, trigger_event, source_reference)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    CONSTRAINT ck_purchase_detail_event CHECK (trigger_event = 'ORDER_COMPLETED'),
    CONSTRAINT ck_purchase_detail_rule CHECK (btrim(rule_id) <> ''),
    CONSTRAINT ck_purchase_detail_points CHECK (points > 0),
    CONSTRAINT ck_purchase_detail_period CHECK (btrim(period_key) <> '')
);

CREATE FUNCTION preserve_purchase_reward_detail() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'purchase reward reservation details are immutable' USING ERRCODE = '23001';
END
$$;

CREATE TRIGGER tg_purchase_reward_detail_immutable
    BEFORE UPDATE OR DELETE OR TRUNCATE ON reward_purchase_reservation_detail
    FOR EACH STATEMENT EXECUTE FUNCTION preserve_purchase_reward_detail();
