CREATE TABLE IF NOT EXISTS catalogue_series_rosters (
    id TEXT PRIMARY KEY NOT NULL,
    lang TEXT NOT NULL,
    member_keys TEXT NOT NULL CHECK (json_valid(member_keys)),
    roster_json TEXT NOT NULL CHECK (json_valid(roster_json)),
    revision INTEGER NOT NULL DEFAULT 1
);
