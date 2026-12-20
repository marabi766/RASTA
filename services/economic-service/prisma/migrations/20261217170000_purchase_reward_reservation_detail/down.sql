-- Run with psql --single-transaction. Refuse to discard any recorded entitlement.
LOCK TABLE reward_purchase_reservation_detail IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM reward_purchase_reservation_detail) THEN
        RAISE EXCEPTION 'refusing rollback: purchase reward reservation details exist';
    END IF;
END
$$;
DROP TABLE reward_purchase_reservation_detail;
DROP FUNCTION preserve_purchase_reward_detail();
DELETE FROM "_prisma_migrations"
    WHERE migration_name = '20261217170000_purchase_reward_reservation_detail';
