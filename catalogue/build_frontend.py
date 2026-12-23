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
    ZXING_SCRIPT, IdStore, esc, load_books, page, read_csv_rows, render, script_tags, write_static,
)
from strings import BOOK_FORM_TEXT, STRINGS


def build(out, worker, lang, bilingual=True):
    strings = STRINGS[lang]
    site = "Schatzi’s Little Library"
    german = lang == "de"
    form_text = BOOK_FORM_TEXT[lang]
    shelves = {"active": "SUB", "reading": "Lese gerade", "archive": "Gelesene Bücher"} if german else {
        "active": "TBR", "reading": "Currently reading", "archive": "Archive",
    }
    out.mkdir(parents=True, exist_ok=True)
    write_static(out)
    shutil.copyfile(ROOT / "catalogue/book-key.mjs", out / "static/js/book-key.mjs")
    shutil.copyfile(ROOT / "static/catalogue-theme.css", out / "static/catalogue-theme.css")
    store = IdStore(ROOT / "books_linked.ids.json")
    ids = set(store.ids.values())
    if any(not re.fullmatch(r"[a-z0-9][a-z0-9-]{2,23}", book_id) for book_id in ids):
        raise ValueError("Invalid legacy book ID")

    warnings, missing = [], []
    books, book_ids = load_books(
        read_csv_rows(ROOT / "books_linked.csv"), store, warnings, out, ROOT, True, missing
    )
    cover_ids = {book["id"] for book in books if book["has_cover"]}
    config = {
        "worker": worker,
        "unifiedShelf": True,
        "shelves": shelves,
        "tokenKey": f"library_catalogue_token:{worker}",
        "strings": strings,
        "translations": (json.loads((ROOT / "catalogue/ui-de.json").read_text(encoding="utf-8")) if german else {}),
        "covers": sorted(cover_ids),
        "coverAliases": {key: id for key, id in book_ids.items() if id in cover_ids},
    }
    (out / "static/js/catalogue-config.js").write_text(
        f"window.catalogueConfig = {json.dumps(config, ensure_ascii=True)};\n", encoding="utf-8"
    )

    style_version = sha256((out / "static/catalogue-theme.css").read_bytes()).hexdigest()[:16]
    script_digest = sha256()
    for script in sorted((out / "static/js").iterdir()):
        if script.suffix not in (".js", ".mjs"):
            continue
        script_digest.update(script.name.encode("utf-8"))
        script_digest.update(script.read_bytes())
    script_version = script_digest.hexdigest()[:16]
    # ES module imports do not inherit the entry script's release query.
    # Pin the ranking and parsing modules to the same build as the search UI.
    for name in ("discovery-ui.mjs", "discovery-results.mjs"):
        module = out / "static/js" / name
        source = module.read_text(encoding="utf-8")
        module.write_text(re.sub(
            r'(from "\./[a-z-]+\.mjs)"', rf'\1?v={script_version}"', source
        ), encoding="utf-8")

    def write(path, title, body, scripts=("catalogue-frontend",), root="", external=()):
        language_controls = ""
        if bilingual:
            other = "en" if german else "de"
            other_path = root + ("en/" if german else "../")
            relative = path.relative_to(out).as_posix()
            if relative != "index.html":
                other_path += relative.removesuffix("index.html")
            display = {"de": "DE", "en": "EN"}
            native = {"de": "Deutsch", "en": "English"}
            links = {
                lang: f'<span aria-current="true" lang="{lang}" title="{native[lang]}">{display[lang]}</span>',
                other: f'<a data-catalogue-language href="{esc(other_path)}" hreflang="{other}" '
                       f'lang="{other}" aria-label="{native[other]}">{display[other]}</a>',
            }
            label = "Sprache" if german else "Language"
            language_controls = f'<nav class="catalogue-segmented" aria-label="{label}">{links["de"]}{links["en"]}</nav>'
        header = render("catalogue/header.html", root=root, language_controls=language_controls,
                        theme_label="Farbschema" if german else "Color scheme",
                        light="Hell" if german else "Light", dark="Dunkel" if german else "Dark")

        path.parent.mkdir(parents=True, exist_ok=True)
        config_tag = script_tags(("catalogue-config",), root=root, version=script_version)
        config_tag = (f'<link rel="stylesheet" href="{root}static/catalogue-theme.css?v={style_version}">\n' +
                      script_tags(("catalogue-theme",), root=root, version=script_version) + "\n" + config_tag)
        script_markup = script_tags(scripts, root=root, external=external, version=script_version)
        path.write_text(
            page(title, header + body, site, lang, root=root, scripts=script_markup,
                 catalogue_config=config_tag + "\n"),
            encoding="utf-8",
        )

    loading = "Katalog wird geladen…" if lang == "de" else "Loading catalogue…"
    status = f'<p id="catalogue-status" role="status">{loading}</p>'
    common = dict(site=esc(site), search=esc(strings["search"]),
                  count_template=esc(strings["count"]), count_one="1 Buch" if german else "1 book", catalogue_status=status)
    form = render(
        "partials/book_form.html", **form_text,
        cover_fields=render(
            "partials/cover_fields.html", **form_text, cover_preview=render(
                "partials/entry_lookup.html",
                current_cover="Aktuelles Cover" if german else "Current cover",
                other_covers="Weitere Coveroptionen" if german else "Other covers",
            ),
            cover_search='<button type="button" class="entry-action entry-run-lookup" disabled>' +
                         ("Hörbuch suchen" if german else "Run audiobook lookup") + '</button>',
        ), turnstile_widget="",
        collapsed_providers='<span class="entry-provider-summary" hidden></span>',
        form_intro='<p class="book-form-intro">' +
                   ("Hier kannst du die Hörbuchverfügbarkeit prüfen, ohne ein Buch zu speichern." if german
                    else "Check audiobook availability here without saving a book.") + '</p>',
    )
    nav_label = "Bücherregale" if german else "Bookshelves"
    add_title = "Buch hinzufügen/Verfügbarkeit prüfen" if german else "Add book / Check availability"

    optimizer_name = "Abo-Optimierer" if german else "Subscription planner"

    def shelf_navigation(current, unified=False):
        items = (("active", "./", shelves["active"]), ("reading", "./?reading=1", shelves["reading"]),
                 ("archive", "./?archived=1", shelves["archive"]),
                 ("optimizer", "optimizer.html", optimizer_name))
        links = []
        for key, href, label in items:
            state = ' aria-current="page"' if key == current else ""
            tab = f' data-shelf="{key}"' if unified and key != "optimizer" else ""
            links.append(f'<a href="{href}"{tab}{state}>{label}</a>')
        return "".join(links)

    def shelf(current="active"):
        return render(
            "catalogue/shelf.html", **common, heading=shelves[current], nav_label=nav_label,
            navigation=shelf_navigation(current, unified=True),
            sort_label="Sortieren" if german else "Sort by",
            sort_recent="Zuletzt hinzugefügt" if german else "Recently added",
            sort_title="Titel A–Z" if german else "Title A–Z",
            sort_author="Autor A–Z" if german else "Author A–Z",
            sort_audio="Mit Hörbuchlink zuerst" if german else "Audiobook links first",
            random_label="Zufälliges Hörbuch" if german else "Pick a random audiobook",
            random_hidden=" hidden" if current != "active" else "",
            add_title=add_title, book_form=form,
        )

    shelf_scripts = (
        "config", "book-dialog", "overlay", "book-entries", "audiobook-metadata",
        "isbn-lookup", "barcode-scanner", "catalogue-frontend",
    )
    write(out / "index.html", shelves["active"], shelf(), shelf_scripts, external=(ZXING_SCRIPT,))
    write(out / "archived.html", shelves["archive"], shelf("archive"), shelf_scripts, external=(ZXING_SCRIPT,))

    optimizer = render("catalogue/optimizer.html", heading=optimizer_name, nav_label=nav_label,
                       navigation=shelf_navigation("optimizer"), catalogue_status=status)
    write(out / "optimizer.html", optimizer_name, optimizer, ("config", "catalogue-frontend"))

    def detail(root="", legacy_id=""):
        return render(
            "catalogue/book.html", site=esc(site), catalogue_status=status,
            book_marker=f'<div id="catalogue-book" data-book-id="{legacy_id}"></div>',
            back=f'<a class="detail-back" href="{root or "./"}">← {"Zur Bibliothek" if german else "Back to library"}</a>',
        )

    detail_scripts = ("config", "audiobook-metadata", "catalogue-frontend")
    write(out / "book.html", strings["listen"], detail(), detail_scripts)
    for book_id in sorted(ids):
        write(out / book_id / "index.html", strings["listen"], detail("../", book_id), detail_scripts, root="../")
    labels = (
        ("Bibliothek öffnen", "Passwort", "Anmelden", "Zum SUB", "Abmelden") if lang == "de"
        else ("Unlock the library", "Library password", "Sign in", "Open TBR", "Sign out")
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
    parser.add_argument("--lang", choices=STRINGS, help="Build just this language at the output root")
    parser.add_argument("--preview-theme", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    worker = urlsplit(args.worker_url)
    if (worker.scheme not in ("http", "https") or not worker.hostname or worker.username
            or worker.password or worker.path not in ("", "/") or worker.query or worker.fragment
            or (worker.scheme == "http" and worker.hostname not in ("localhost", "127.0.0.1"))):
        parser.error("--worker-url must be an HTTPS origin or a local HTTP origin")
    if args.out.exists() and (not args.out.is_dir() or any(args.out.iterdir())):
        parser.error("--out must be a new or empty directory")
    worker_url = args.worker_url.rstrip("/")
    if args.lang:
        build(args.out, worker_url, args.lang, bilingual=False)
    else:
        build(args.out, worker_url, "de")
        build(args.out / "en", worker_url, "en")


if __name__ == "__main__":
    main()
