ALTER TABLE volley.bench_stations
    ADD COLUMN IF NOT EXISTS a_last_seen_ms BIGINT,
    ADD COLUMN IF NOT EXISTS b_last_seen_ms BIGINT;
