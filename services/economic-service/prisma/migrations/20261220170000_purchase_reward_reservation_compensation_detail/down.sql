-- Run with psql --single-transaction. Never discard an offset or its award.
LOCK TABLE reward_purchase_reservation_compensation_detail IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM reward_purchase_reservation_compensation_detail) THEN
        RAISE EXCEPTION 'refusing rollback: purchase reward reservation compensations exist';
    END IF;
END
$$;
DROP TABLE reward_purchase_reservation_compensation_detail;
DROP INDEX ux_purchase_reservation_award;
DELETE FROM "_prisma_migrations"
    WHERE migration_name = '20261220170000_purchase_reward_reservation_compensation_detail';
