CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY NOT NULL,
    normalized_key TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    publisher TEXT NOT NULL,
    lang TEXT NOT NULL,
    description TEXT,
    finished TEXT,
    cover_ref TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    sort_order INTEGER NOT NULL,
    created_at TEXT,
    checked_at TEXT,
    lookup TEXT,
    lookup_state TEXT NOT NULL
        CHECK (lookup_state IN ('pending', 'checked'))
);

CREATE INDEX IF NOT EXISTS books_shelf_order
    ON books (archived, sort_order DESC, id);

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
