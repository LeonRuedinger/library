"""Build the legacy site with D1 availability overlaid on its linked CSV."""

import os
import subprocess
import sys
import tempfile
from pathlib import Path

from overlay_advent_availability import overlay, read_d1


def main():
    os.environ.setdefault("CATALOGUE_D1_DATABASE_ID", "63c45d3d-0561-4717-829c-77543835b0c1")
    source = Path("books_linked.csv")
    ids = Path("books_linked.ids.json")
    with tempfile.TemporaryDirectory() as working:
        folder = Path(working)
        linked = folder / source.name
        try:
            count = overlay(source, ids, linked, read_d1())
        except (OSError, ValueError, KeyError, IndexError) as error:
            sys.exit(f"D1 availability overlay failed: {error}")
        print(f"Overlaid D1 availability for {count} books.", flush=True)
        return subprocess.call([
            sys.executable, "-B", "bookpages.py", str(linked),
            "--ids-file", str(ids), "--archive-file", "books_linked.archive.json",
            "--tags-out", str(folder / "tag_urls.csv"), *sys.argv[1:],
        ])


if __name__ == "__main__":
    raise SystemExit(main())
