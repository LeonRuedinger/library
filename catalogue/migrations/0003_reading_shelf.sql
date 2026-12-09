ALTER TABLE books ADD COLUMN reading INTEGER NOT NULL DEFAULT 0
    CHECK (reading IN (0, 1) AND (reading = 0 OR (archived = 0 AND series_only = 0)));

CREATE INDEX IF NOT EXISTS books_reading_shelf_order
    ON books (archived, reading, sort_order DESC, id) WHERE series_only = 0;
