"""Overlay D1 audiobook availability on a temporary Advent release CSV."""

import argparse
import csv
import json
import os
import re
import unicodedata
from pathlib import Path
from urllib.request import Request, urlopen

PROVIDERS = ("audible", "storytel", "bookbeat")
STATUSES = {"included": "included", "credit": "credit", "buy": "buy",
            "purchase": "buy", "none": "none", "unavailable": "none"}

QUERY = """
SELECT b.id, b.checked_at, a.provider, a.url, a.status, a.note
FROM books b JOIN book_availability a ON a.book_id = b.id
ORDER BY b.id, a.provider
"""


def read_d1():
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
    database = os.environ.get("CATALOGUE_D1_DATABASE_ID", "")
    token = os.environ.get("CLOUDFLARE_D1_READ_TOKEN", "")
    if not re.fullmatch(r"[a-fA-F0-9]{32}", account) or not re.fullmatch(r"[a-fA-F0-9-]{36}", database) or not token:
        raise ValueError("Set CLOUDFLARE_ACCOUNT_ID, CATALOGUE_D1_DATABASE_ID and CLOUDFLARE_D1_READ_TOKEN.")
    endpoint = f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{database}/query"
    request = Request(endpoint, data=json.dumps({"sql": QUERY}).encode(),
                      headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    with urlopen(request, timeout=30) as response:
        payload = json.load(response)
    if not payload.get("success") or not payload["result"][0].get("success"):
        raise ValueError("Cloudflare did not return a successful D1 query.")
    return payload["result"][0]["results"]


def overlay(source, ids_path, output, records):
    ids = json.loads(ids_path.read_text(encoding="utf-8"))["ids"]
    available = {}
    for record in records:
        if record["provider"] in PROVIDERS:
            available.setdefault(record["id"], []).append(record)

    with source.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        columns = list(reader.fieldnames or ())
        rows = list(reader)

    updated = 0
    for row in rows:
        normalized = {key.strip().lower(): (value or "").strip() for key, value in row.items()}
        key = unicodedata.normalize("NFKC", f"{normalized['title']}|{normalized.get('author', '')}").casefold()
        matches = available.get(normalized.get("id") or ids.get(" ".join(key.split())))
        if not matches:
            continue
        updated += 1
        for record in matches:
            provider = record["provider"]
            row[provider] = record["url"] or ""
            row[f"{provider}_status"] = STATUSES.get(record["status"], "")
            row[f"{provider}_note"] = record["note"] or ""
        row["checked"] = (matches[0]["checked_at"] or "")[:10]

    if not updated:
        raise ValueError("No Advent book IDs matched D1 availability.")
    for column in ["checked", *(key for provider in PROVIDERS
                                for key in (provider, f"{provider}_status", f"{provider}_note"))]:
        if column not in columns:
            columns.append(column)
    with output.open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=columns)
        writer.writeheader()
        writer.writerows(rows)
    return updated


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("ids", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        updated = overlay(args.source, args.ids, args.output, read_d1())
    except (OSError, ValueError, KeyError, IndexError) as error:
        parser.exit(1, f"Advent availability overlay failed: {error}\n")
    print(f"Overlaid D1 availability for {updated} Advent books.")


if __name__ == "__main__":
    main()
