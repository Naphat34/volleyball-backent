CREATE TABLE IF NOT EXISTS volley.bench_stations (
    court_key VARCHAR(64) PRIMARY KEY,
    setup_key VARCHAR(36) NOT NULL,
    match_id INTEGER UNIQUE REFERENCES volley.matches(id) ON DELETE SET NULL,
    assignment_id VARCHAR(36),
    home_verified BOOLEAN NOT NULL DEFAULT FALSE,
    away_verified BOOLEAN NOT NULL DEFAULT FALSE
);
