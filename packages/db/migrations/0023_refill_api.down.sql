-- Rücknahme von 0023: Stand nach 0022 (of_api liest wieder auch refill_probe). Die vier anderen Rechte
-- stammen aus 0022 und bleiben.
SET LOCAL lock_timeout = '5s';

GRANT SELECT ON refill_probe TO of_api;
