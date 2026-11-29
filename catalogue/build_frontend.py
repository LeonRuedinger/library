"""Build the development frontend backed by the authenticated catalogue Worker."""

import argparse
import json
import re
import shutil
import sys
from hashlib import sha256
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from bookpages import (
    DEFAULT_SEARCH, ZXING_SCRIPT, IdStore, esc, load_books, page, read_csv_rows, render, script_tags, write_static,
)
from strings import STRINGS


def build(out, worker, lang):
    strings = STRINGS[lang]
    site = strings["mini"]
    out.mkdir(parents=True, exist_ok=True)
    write_static(out)
    shutil.copyfile(ROOT / "static/catalogue-theme.css", out / "static/catalogue-theme.css")
    store = IdStore(ROOT / "books_linked.ids.json")
    ids = set(store.ids.values())
    if any(not re.fullmatch(r"[a-z0-9][a-z0-9-]{2,23}", book_id) for book_id in ids):
        raise ValueError("Invalid legacy book ID")

    warnings, missing = [], []
    books, _ = load_books(
        read_csv_rows(ROOT / "books_linked.csv"), store, warnings, out, ROOT, True, missing
    )
    config = {
        "worker": worker,
        "unifiedShelf": True,
        "tokenKey": f"library_catalogue_token:{worker}",
        "strings": strings,
        "searchLinks": {
            **DEFAULT_SEARCH,
            "audible": "https://www.audible.de/search?keywords={q}",
        },
        "covers": [book["id"] for book in books if book["has_cover"]],
    }
    (out / "static/js/catalogue-config.js").write_text(
        f"window.catalogueConfig = {json.dumps(config, ensure_ascii=True)};\n", encoding="utf-8"
    )

    script_digest = sha256()
    for script in sorted((out / "static/js").glob("*.js")):
        script_digest.update(script.name.encode("utf-8"))
        script_digest.update(script.read_bytes())
    script_version = script_digest.hexdigest()[:16]

    def write(path, title, body, scripts=("catalogue-frontend",), root="", external=()):
        path.parent.mkdir(parents=True, exist_ok=True)
        config_tag = script_tags(("catalogue-config",), root=root, version=script_version)
        config_tag = f'<link rel="stylesheet" href="{root}static/catalogue-theme.css">\n' + config_tag
        script_markup = script_tags(scripts, root=root, external=external, version=script_version)
        path.write_text(
            page(title, body, site, lang, root=root, scripts=script_markup,
                 catalogue_config=config_tag + "\n"),
            encoding="utf-8",
        )

    loading = "Katalog wird geladen…" if lang == "de" else "Loading catalogue…"
    status = f'<p id="catalogue-status" role="status">{loading}</p>'
    common = dict(site=esc(site), search=esc(strings["search"]),
                  count_template=esc(strings["count"]), count="", catalogue_status=status)
    form = render(
        "partials/book_form.html",
        cover_fields=render(
            "partials/cover_fields.html", cover_preview=render("partials/entry_lookup.html"),
            cover_search='<button type="button" class="entry-action entry-cover-search" disabled>'
                         'Run online cover search</button>'
                         '<button type="button" class="entry-action entry-run-lookup" disabled>'
                         'Run audiobook lookup</button>',
        ), turnstile_widget="",
        collapsed_providers='<span class="entry-provider-summary" hidden></span>',
        form_intro='<p class="book-form-intro">Check audiobook availability here without saving a book.</p>',
    )
    shelf_name, archive_name, nav_label = (
        ("Bücherregal", "Archiv", "Bücherregale") if lang == "de"
        else ("Bookshelf", "Archive", "Bookshelves")
    )
    add_title, add_hint = (
        ("Bücher hinzufügen", "Oder Hörbuchverfügbarkeit prüfen") if lang == "de"
        else ("Add books", "Or check availability")
    )
    tile = (
        '<button type="button" class="cardlink add-book-card" id="open-book-form">'
        '<span class="add-book-icon" aria-hidden="true">+</span>'
        f'<span class="shelf-add-title">{add_title}</span>'
        f'<span class="shelf-add-hint">{add_hint}</span></button>'
    )
    shelf = render(
        "catalogue/shelf.html", **common, heading=shelf_name, nav_label=nav_label,
        navigation=f'<a href="./" data-shelf="active" aria-current="page">{shelf_name}</a>'
                   f'<a href="?archived=1" data-shelf="archive">{archive_name}</a>',
        cards=tile, book_form=form,
    )
    shelf_scripts = (
        "config", "book-dialog", "overlay", "book-entries", "audiobook-metadata",
        "isbn-lookup", "barcode-scanner", "catalogue-frontend",
    )
    write(out / "index.html", strings["all"], shelf, shelf_scripts, external=(ZXING_SCRIPT,))
    write(out / "archived.html", archive_name, shelf, shelf_scripts, external=(ZXING_SCRIPT,))

    def detail(root="", legacy_id=""):
        return render(
            "catalogue/book.html", site=esc(site), catalogue_status=status,
            book_marker=f'<div id="catalogue-book" data-book-id="{legacy_id}"></div>',
            back=f'<a class="detail-back" href="{root or "./"}">← Back to library</a>',
        )

    detail_scripts = ("audiobook-metadata", "catalogue-frontend")
    write(out / "book.html", strings["listen"], detail(), detail_scripts)
    for book_id in sorted(ids):
        write(out / book_id / "index.html", strings["listen"], detail("../", book_id), detail_scripts, root="../")
    labels = (
        ("Bibliothek öffnen", "Passwort", "Anmelden", "Zum Bücherregal", "Abmelden") if lang == "de"
        else ("Unlock the library", "Library password", "Sign in", "Open bookshelf", "Sign out")
    )
    login = render(
        "catalogue/login.html", site=esc(site),
        **dict(zip(("heading", "password_label", "sign_in", "open_shelf", "sign_out"), labels)),
    )
    write(out / "admin.html", labels[0], login, ("config", "admin"))
    (out / ".nojekyll").touch()
    (out / "robots.txt").write_text("User-agent: *\nDisallow: /\n", encoding="utf-8")
    for warning in warnings:
        print(warning, file=sys.stderr)
    print(f"Built development catalogue at {out} with {len(ids)} legacy book routes.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path, help="New or empty output directory")
    parser.add_argument("--worker-url", required=True, help="Development Worker origin")
    parser.add_argument("--lang", choices=STRINGS, default="en")
    parser.add_argument("--preview-theme", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    worker = urlsplit(args.worker_url)
    if (worker.scheme not in ("http", "https") or not worker.hostname or worker.username
            or worker.password or worker.path not in ("", "/") or worker.query or worker.fragment
            or (worker.scheme == "http" and worker.hostname not in ("localhost", "127.0.0.1"))):
        parser.error("--worker-url must be an HTTPS origin or a local HTTP origin")
    if args.out.exists() and (not args.out.is_dir() or any(args.out.iterdir())):
        parser.error("--out must be a new or empty directory")
    build(args.out, args.worker_url.rstrip("/"), args.lang)


if __name__ == "__main__":
    main()
