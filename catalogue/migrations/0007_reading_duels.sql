
CREATE TABLE IF NOT EXISTS reading_duels (
    scope TEXT NOT NULL,
    month TEXT NOT NULL,
    incumbent TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    challenger TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    winner TEXT NOT NULL CHECK (winner IN (incumbent, challenger)),
    PRIMARY KEY (scope, month)
);
