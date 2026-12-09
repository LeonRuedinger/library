"""Build the legacy site with D1 covers and availability overlaid on its linked CSV."""

import argparse
import base64
import io
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.request import urlopen

from PIL import Image

from overlay_advent_availability import overlay, read_d1


def resolve_cover(folder, book_id, ref):
    try:
        if ref == "d1:jpeg":
            records = read_d1("SELECT jpeg FROM book_covers WHERE book_id = ?", (book_id,))
            if not records:
                raise ValueError("uploaded image is missing")
            data = base64.b64decode(records[0]["jpeg"], validate=True)
        elif ref.startswith("https://"):
            with urlopen(ref, timeout=10) as response:
                data = response.read(5_000_001)
            if len(data) > 5_000_000:
                raise ValueError("image exceeds 5 MB")
        else:
            local = Path(ref).resolve()
            if local.is_relative_to(Path.cwd()) and local.is_file():
                return ref
            raise ValueError("cover file is missing")

        with Image.open(io.BytesIO(data)) as image:
            image.verify()
        with tempfile.NamedTemporaryFile(dir=folder, suffix=".image", delete=False) as image_file:
            image_file.write(data)
            return image_file.name
    except (OSError, ValueError, KeyError, Image.DecompressionBombError) as error:
        print(f"Using the legacy cover for {book_id}: {error}", file=sys.stderr)
        return None


def main():
    os.environ.setdefault("CATALOGUE_D1_DATABASE_ID", "63c45d3d-0561-4717-829c-77543835b0c1")
    source = Path("books_linked.csv")
    ids = Path("books_linked.ids.json")
    with tempfile.TemporaryDirectory() as working:
        folder = Path(working)
        linked = folder / source.name
        parser = argparse.ArgumentParser(add_help=False)
        parser.add_argument("--out", default="site", type=Path)
        parser.add_argument("--lang")
        args, build_args = parser.parse_known_args()
        cover_resolver = None
        if "--no-covers" not in build_args:
            cover_resolver = lambda book_id, ref: resolve_cover(folder, book_id, ref)
        try:
            count = overlay(source, ids, linked, read_d1(), resolve_cover=cover_resolver)
        except (OSError, ValueError, KeyError, IndexError) as error:
            sys.exit(f"D1 availability overlay failed: {error}")
        print(f"Overlaid D1 availability for {count} books.", flush=True)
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
