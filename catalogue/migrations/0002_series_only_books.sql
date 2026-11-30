ALTER TABLE books ADD COLUMN series_only INTEGER NOT NULL DEFAULT 0
    CHECK (series_only IN (0, 1) AND (series_only = 0 OR archived = 0));

ALTER TABLE catalogue_series_rosters ADD COLUMN materialized_revision INTEGER NOT NULL DEFAULT 0;
