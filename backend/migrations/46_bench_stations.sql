CREATE TABLE IF NOT EXISTS bench_stations (
    court_key CHAR(64) NOT NULL PRIMARY KEY,
    setup_key CHAR(36) NOT NULL,
    match_id INT NULL UNIQUE,
    assignment_id CHAR(36) NULL,
    home_verified BOOLEAN NOT NULL DEFAULT FALSE,
    away_verified BOOLEAN NOT NULL DEFAULT FALSE
);
