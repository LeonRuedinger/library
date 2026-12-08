"""Build the legacy site with D1 availability overlaid on its linked CSV."""

import argparse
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
        parser = argparse.ArgumentParser(add_help=False)
        parser.add_argument("--out", default="site", type=Path)
        parser.add_argument("--lang")
        args, build_args = parser.parse_known_args()
        command = [
            sys.executable, "-B", "bookpages.py", str(linked),
            "--ids-file", str(ids), "--archive-file", "books_linked.archive.json",
            "--tags-out", str(folder / "tag_urls.csv"), *build_args,
        ]
        if args.lang:
            return subprocess.call([*command, "--lang", args.lang, "--out", str(args.out)])
        env = {**os.environ, "LIBRARY_LANGUAGE_SELECTOR": "1"}
        for lang, output in (("de", args.out), ("en", args.out / "en")):
            status = subprocess.call([*command, "--lang", lang, "--out", str(output)], env=env)
            if status:
                return status
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
