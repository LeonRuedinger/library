CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY NOT NULL,
    normalized_key TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    publisher TEXT NOT NULL,
    lang TEXT NOT NULL,
    description TEXT,
    finished TEXT,
    isbn TEXT CHECK (isbn IS NULL OR (length(isbn)=13 AND isbn NOT GLOB '*[^0-9]*')),
    pages INTEGER CHECK (pages BETWEEN 1 AND 100000),
    minutes INTEGER CHECK (minutes BETWEEN 1 AND 600000),
    genre TEXT,
    genre_source TEXT,
    bookbeat_genre_ids TEXT,
    buyer TEXT CHECK (buyer IN ('him','her')),
    cover_ref TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    series_only INTEGER NOT NULL DEFAULT 0
        CHECK (series_only IN (0, 1) AND (series_only = 0 OR archived = 0)),
    reading INTEGER NOT NULL DEFAULT 0
        CHECK (reading IN (0, 1) AND (reading = 0 OR (archived = 0 AND series_only = 0))),
    sort_order INTEGER NOT NULL,
    created_at TEXT,
    checked_at TEXT,
    lookup TEXT,
    lookup_state TEXT NOT NULL
        CHECK (lookup_state IN ('pending', 'checked'))
);

CREATE INDEX IF NOT EXISTS books_shelf_order
    ON books (archived, sort_order DESC, id);

CREATE INDEX IF NOT EXISTS books_reading_shelf_order
    ON books (archived, reading, sort_order DESC, id) WHERE series_only = 0;

CREATE TABLE IF NOT EXISTS book_availability (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('audible', 'storytel', 'bookbeat')),
    url TEXT,
    status TEXT,
    note TEXT,
    lookup_state_json TEXT,
    PRIMARY KEY (book_id, provider)
);

CREATE TABLE IF NOT EXISTS book_covers (
    book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    jpeg TEXT NOT NULL CHECK (length(jpeg) <= 699052)
);

CREATE TABLE IF NOT EXISTS book_publication (
    book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    first_published_year INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS catalogue_refresh_control (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    lease_token TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER NOT NULL DEFAULT 0,
    failure_streak INTEGER NOT NULL DEFAULT 0
);

INSERT INTO catalogue_refresh_control (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS catalogue_refresh_books (
    book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    last_attempt_at INTEGER NOT NULL,
    next_check_at INTEGER NOT NULL,
    outcomes_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS catalogue_series_rosters (
    id TEXT PRIMARY KEY NOT NULL,
    lang TEXT NOT NULL,
    member_keys TEXT NOT NULL CHECK (json_valid(member_keys)),
    roster_json TEXT NOT NULL CHECK (json_valid(roster_json)),
    revision INTEGER NOT NULL DEFAULT 1,
    materialized_revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS reading_goals (
    year INTEGER PRIMARY KEY CHECK (year BETWEEN 1000 AND 9999),
    goal INTEGER NOT NULL CHECK (goal BETWEEN 1 AND 9999)
);

CREATE TABLE IF NOT EXISTS monthly_favorites (
    scope TEXT NOT NULL,
    month TEXT NOT NULL,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    automatic INTEGER NOT NULL CHECK (automatic IN (0,1)),
    PRIMARY KEY (scope, month)
);

CREATE TABLE IF NOT EXISTS yearly_favorites (
    scope TEXT NOT NULL,
    year INTEGER NOT NULL,
    month TEXT NOT NULL,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    PRIMARY KEY (scope, year)
);

CREATE TABLE IF NOT EXISTS reading_duels (
    scope TEXT NOT NULL,
    month TEXT NOT NULL,
    incumbent TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    challenger TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    winner TEXT NOT NULL CHECK (winner IN (incumbent, challenger)),
    PRIMARY KEY (scope, month)
);
