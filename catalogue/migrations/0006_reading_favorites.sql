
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
