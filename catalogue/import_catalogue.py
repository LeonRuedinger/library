"""Seed and verify a local SQLite database using the D1 catalogue schema."""

import argparse
import csv
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from audiolink import norm
from bookpages import norm_key, normalize_row

PROVIDERS = ("audible", "storytel", "bookbeat")
BOOK_COLUMNS = (
    "id", "normalized_key", "title", "author", "publisher", "lang", "description",
    "finished", "cover_ref", "archived", "sort_order", "created_at", "checked_at",
    "lookup", "lookup_state",
)
AVAILABILITY_COLUMNS = ("book_id", "provider", "url", "status", "note", "lookup_state_json")


def read_books(path):
    books = {}
    with path.open(encoding="utf-8-sig", newline="") as stream:
        for line, raw in enumerate(csv.DictReader(stream), start=2):
            row = normalize_row(raw)
            if not row.get("title"):
                if any(row.values()):
                    raise ValueError(f"{path.name}:{line}: missing title")
                continue
            key = norm_key(row["title"], row.get("author", ""))
            if key in books:
                raise ValueError(f"{path.name}:{line}: duplicate book {key!r}")
            books[key] = row
    return books


def read_json(name):
    return json.loads((ROOT / name).read_text(encoding="utf-8-sig"))


def source_records():
    master = read_books(ROOT / "books.csv")
    linked = read_books(ROOT / "books_linked.csv")
    ids = read_json("books_linked.ids.json")["ids"]
    archived = set(read_json("books_linked.archive.json")["archived"])
    state = read_json("books_linked.csv.state.json")

    missing_ids = master.keys() - ids.keys()
    if missing_ids:
        raise ValueError(f"Missing stable IDs: {sorted(missing_ids)}")
    active_ids = {ids[key] for key in master}
    if len(active_ids) != len(master):
        raise ValueError("Multiple catalogue books share a stable ID")

    books, availability = [], []
    claimed_state, used_state = {}, set()
    missing_covers = 0
    for rank, (key, metadata) in enumerate(master.items()):
        book_id = ids[key]
        details = linked.get(key, {})
        title, author = metadata["title"], metadata.get("author", "")
        lang = metadata.get("lang") or details.get("lang", "")
        cover = metadata.get("front") or details.get("front") or None
        missing_covers += bool(cover and not (ROOT / cover).is_file())
        checked = details.get("checked") or None
        books.append((
            book_id, key, title, author,
            metadata.get("publisher") or details.get("publisher", ""), lang,
            details.get("description") or metadata.get("description") or None,
            details.get("finished") or metadata.get("finished") or None,
            cover, int(book_id in archived), len(master) - rank, None, checked,
            details.get("lookup") or None, "checked" if checked else "pending",
        ))
        prefix = f"{norm(title)}|{norm(author)}"
        for provider in PROVIDERS:
            state_key = f"{prefix}|{norm(details.get('lang', lang))}|{provider}"
            legacy_key = f"{prefix}|{provider}"
            if state_key not in state:
                state_key = legacy_key
            snapshot = None
            if state_key in state:
                previous = claimed_state.setdefault(state_key, book_id)
                if previous != book_id:
                    raise ValueError(f"Ambiguous lookup state key: {state_key!r}")
                used_state.add(state_key)
                snapshot = json.dumps(state[state_key], ensure_ascii=False, sort_keys=True)
            availability.append((
                book_id, provider, details.get(provider) or None,
                details.get(f"{provider}_status") or None,
                details.get(f"{provider}_note") or None, snapshot,
            ))

    report = {
        "books": len(books),
        "archived_books": len(active_ids & archived),
        "cover_references": sum(row[8] is not None for row in books),
        "missing_cover_files": missing_covers,
        "provider_rows": len(availability),
        "provider_links": sum(row[2] is not None for row in availability),
        "lookup_state_records": len(used_state),
        "master_only_books": len(master.keys() - linked.keys()),
        "linked_only_books": len(linked.keys() - master.keys()),
        "historical_id_entries": len(ids.keys() - master.keys()),
        "unmatched_archive_ids": len(archived - active_ids),
        "unmatched_lookup_state_records": len(state.keys() - used_state),
    }
    return books, availability, report


def seed_table(db, table, columns, rows, order_by):
    names = ", ".join(columns)
    placeholders = ", ".join("?" for _ in columns)
    db.executemany(
        f"INSERT INTO {table} ({names}) VALUES ({placeholders}) ON CONFLICT DO NOTHING",
        rows,
    )
    actual = db.execute(f"SELECT {names} FROM {table} ORDER BY {order_by}").fetchall()
    if actual != rows:
        raise ValueError(f"{table} differs from the source snapshot. Use a fresh local database.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path, help="Path to a local SQLite database")
    args = parser.parse_args()
    try:
        books, availability, report = source_records()
        availability.sort()
        with closing(sqlite3.connect(args.database)) as db:
            db.execute("PRAGMA foreign_keys = ON")
            db.executescript(Path(__file__).with_name("schema.sql").read_text(encoding="utf-8"))
            with db:
                seed_table(db, "books", BOOK_COLUMNS, books, "sort_order DESC, id")
                seed_table(
                    db, "book_availability", AVAILABILITY_COLUMNS, availability, "book_id, provider"
                )
    except (OSError, KeyError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f"Import failed: {error}\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
