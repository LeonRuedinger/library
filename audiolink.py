#!/usr/bin/env python3
"""
audiolink - find each book's audiobook page on Audible, Storytel and BookBeat
using the Cloudflare Worker and write the results into your books CSV.

For every book that needs checking, the script sends one request to the
Worker, which checks all three providers and matches title, author and language.

During weekly refreshes (--refresh), a listing is marked unavailable only
after three consecutive weekly scans return no reliable match.
Provider errors and ambiguous matches do not count as missing listings.

Usage:
    python audiolink.py books.csv
    python audiolink.py books.csv --limit 10
    python audiolink.py books.csv --only "lady macbeth"
    python audiolink.py books.csv --refresh

Useful CSV columns (all optional except title):
    author      used to confirm a match
    lang        expected language: de, en, fr, it, es ...
                if missing, the script guesses from the title and uses
                --default-lang otherwise

Results:
    <name>_linked.csv
    <name>_linked.csv.state.json
    availability_history.csv

Rerun the same command any time: finished books/services are skipped.
"""

import argparse
import csv
import json
import os
import re
import urllib.error
import urllib.request
from datetime import date
import unicodedata

AVAILABILITY_API = "https://library-submissions.thisamail2.workers.dev/availability"
SERVICES = {
    "audible": {"label": "Audible"},
    "storytel": {"label": "Storytel"},
    "bookbeat": {"label": "BookBeat"},
}


def worker_lookup(title, author, language):
    payload = json.dumps({
        "title": title,
        "author": author,
        "language": language
    }).encode("utf-8")

    req = urllib.request.Request(
        AVAILABILITY_API,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json"
        },
        method="POST"
    )

    try:
        with urllib.request.urlopen(req, timeout=120) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Worker HTTP {e.code}: {body[:300]}") from e
    except urllib.error.URLError as e:
        raise RuntimeError(f"Worker connection failed: {e.reason}") from e


# ------------------------------------------------------------------ text helpers
def norm(s):
    s = unicodedata.normalize("NFKD", (s or "").casefold().replace("ß", "ss"))
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9]+", " ", s)).strip()


def infer_lang(title):
    title = (title or "").lower()

    de_words = {
        "der", "die", "das", "und", "ein", "eine", "von", "zu", "mit",
        "für", "des", "dem", "den", "im", "ist", "nicht", "sich",
        "auf", "aus", "bei", "nach", "zum", "zur", "über", "einer",
        "eines", "oder"
    }
    en_words = {
        "the", "of", "and", "a", "an", "in", "to", "for", "with",
        "at", "on", "is", "are", "my", "your", "from"
    }

    tokens = set(norm(title).split())

    if re.search(r"[äöüß]", title) or tokens & de_words:
        return "de"
    if tokens & en_words:
        return "en"
    return None


def worker_lookup(title, author, language):
    payload = json.dumps({
        "title": title,
        "author": author,
        "language": language
    }).encode("utf-8")

    req = urllib.request.Request(
        AVAILABILITY_API,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Audiolink/1.0 (personal audiobook availability checker)"
        },
        method="POST"
    )

    try:
        with urllib.request.urlopen(req, timeout=120) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", errors="replace")

            with open("worker_error.txt", "w", encoding="utf-8") as f:
                f.write(f"HTTP {e.code}\n\n")
                f.write(body)

            raise RuntimeError(
                f"Worker HTTP {e.code}. Full response saved to worker_error.txt"
            ) from e
    except urllib.error.URLError as e:
        raise RuntimeError(f"Worker connection failed: {e.reason}") from e


def record_history(path, title, author, service, event,
                   old_url="", new_url="",
                   old_status="", new_status="",
                   old_note="", new_note=""):

    fields = [
        "date", "title", "author", "service", "event",
        "old_url", "new_url",
        "old_status", "new_status",
        "old_note", "new_note"
    ]

    file_exists = os.path.exists(path) and os.path.getsize(path) > 0

    with open(path, "a", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=fields)

        if not file_exists:
            writer.writeheader()

        writer.writerow({
            "date": str(date.today()),
            "title": title,
            "author": author,
            "service": service,
            "event": event,
            "old_url": old_url,
            "new_url": new_url,
            "old_status": old_status,
            "new_status": new_status,
            "old_note": old_note,
            "new_note": new_note
        })

# ------------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("csv")
    ap.add_argument("--out", help="result CSV (default: <csv>_linked.csv)")

    ap.add_argument("--only", help="only books whose title contains this text")
    ap.add_argument("--exact-title", help="process only this exact normalized title")
    ap.add_argument("--exact-author", help="process only this exact normalized author")
    ap.add_argument("--limit", type=int, default=0, help="stop after this many books that needed work")
    ap.add_argument("--default-lang", default="de", help="language to expect when the CSV has none (default de)")
    ap.add_argument("--overwrite", action="store_true", help="also redo cells that already have a link")
    ap.add_argument("--retry", action="store_true", help="redo services that were tried before")
    ap.add_argument("--refresh", action="store_true",
                    help="recheck every book and service, including completed lookups")
    a = ap.parse_args()

    services = list(SERVICES)
    out_path = a.out or os.path.splitext(a.csv)[0] + "_linked.csv"
    state_path = out_path + ".state.json"

    history_path = os.path.join(os.path.dirname(os.path.abspath(out_path)), "availability_history.csv")

    # Always use the master CSV as the authoritative book list.
    with open(a.csv, newline="", encoding="utf-8-sig") as f:
        rd = csv.DictReader(f)
        master_rows = list(rd)
        master_cols = list(rd.fieldnames)

    # Load previous scraper results, if available.
    old_rows = []
    old_cols = []

    if os.path.exists(out_path):
        with open(out_path, newline="", encoding="utf-8-sig") as f:
            rd = csv.DictReader(f)
            old_rows = list(rd)
            old_cols = list(rd.fieldnames)

    def book_key(r):
        return "|".join(norm(r.get(c, "")) for c in ("title", "author", "lang"))

    old_by_key = {book_key(r): r for r in old_rows}

    # Keep master data authoritative, but reuse scraper-generated fields.
    need = ["lookup", "checked"] + [
        c for s in services
        for c in (s, s + "_status", s + "_note")
    ]

    cols = list(dict.fromkeys(
        master_cols + old_cols + need
    ))

    rows = []

    for master in master_rows:
        row = dict(master)
        previous = old_by_key.get(book_key(master), {})

        for c in cols:
            if c not in master_cols:
                row[c] = previous.get(c, "")

        rows.append(row)

    # Retain state only for books that still exist.
    active_keys = {
        f"{norm(r.get('title', ''))}|{norm(r.get('author', ''))}|{norm(r.get('lang', ''))}|{s}"
        for r in rows
        for s in services
    }

    state = json.load(open(state_path, encoding="utf-8")) if os.path.exists(state_path) else {}

    # Migrate legacy keys: title|author|service -> title|author|lang|service
    for old_key, value in list(state.items()):
        parts = old_key.split("|")
        if len(parts) != 3:
            continue

        title, author, service = parts

        for row in rows:
            if (
                    norm(row.get("title", "")) == title
                    and norm(row.get("author", "")) == author
                    and service in services
            ):
                new_key = f"{title}|{author}|{norm(row.get('lang', ''))}|{service}"
                state.setdefault(new_key, value)
                break

    state = {k: v for k, v in state.items() if k in active_keys}

    def save():
        with open(out_path, "w", newline="", encoding="utf-8-sig") as f:
            w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore"); w.writeheader(); w.writerows(rows)
        json.dump(state, open(state_path, "w", encoding="utf-8"), indent=1)

    worked = 0
    worked = 0

    for r in rows:
        title = (r.get("title") or "").strip()
        author = (r.get("author") or "").strip()

        if not title or (a.only and a.only.lower() not in title.lower()):
            continue
        if a.exact_title and norm(title) != norm(a.exact_title):
            continue
        if a.exact_author and norm(author) != norm(a.exact_author):
            continue

        exp_lang = (
            (r.get("lang") or "").strip().lower()
            or infer_lang(title)
            or a.default_lang
        )

        force_check = a.overwrite or a.retry or a.refresh
        todo = {}

        for s in services:
            k = f"{norm(title)}|{norm(author)}|{norm(r.get('lang', ''))}|{s}"

            if (r.get(s) and not force_check) or (k in state and not force_check):
                continue

            todo[s] = k

        if not todo:
            continue

        if a.limit and worked >= a.limit:
            break

        worked += 1
        print(f"\n== {title} ({author}) - expecting language: {exp_lang}")

        try:
            results = worker_lookup(title, author, exp_lang)

            if not isinstance(results, dict):
                raise RuntimeError("Worker returned an invalid response")

        except Exception as e:
            msg = str(e)[:120]
            print(f"   Worker ERROR: {msg}")

            for s, k in todo.items():
                previous_state = state.get(k, {})
                state[k] = {
                    **previous_state,
                    "result": "error",
                    "msg": msg,
                    "ts": str(date.today())
                }

            r["checked"] = str(date.today())
            r["lookup"] = f"script {date.today()}: Worker error: {msg}"
            save()
            continue

        notes = []

        for s, k in todo.items():
            svc = SERVICES[s]
            result = results.get(s) or {}
            status = result.get("status", "unknown")
            previous_state = state.get(k, {})

            if status == "unknown":
                msg = result.get("message", "Provider lookup failed.")[:120]
                state[k] = {
                    **previous_state,
                    "result": "error",
                    "msg": msg,
                    "ts": str(date.today())
                }
                notes.append(f"{s}: error")
                print(f"   {svc['label']}: ERROR {msg}")
                continue

            if status == "found":
                new_url = result.get("url")

                if not new_url:
                    msg = "Worker reported a match without a URL."
                    state[k] = {
                        **previous_state,
                        "result": "error",
                        "msg": msg,
                        "ts": str(date.today())
                    }
                    notes.append(f"{s}: error")
                    print(f"   {svc['label']}: ERROR {msg}")
                    continue

                score = float(result.get("score") or 0)
                st = result.get("availability") or "included"

                lang = result.get("language") or ""
                lang_note = {
                    "de": "German edition",
                    "en": "English edition",
                    "fr": "French edition",
                    "it": "Italian edition",
                    "es": "Spanish edition"
                }.get(lang, "")

                new_note = " · ".join(
                    x for x in (lang_note, result.get("note", "")) if x
                )

                old_url = r.get(s, "")
                old_status = r.get(s + "_status", "")
                old_note = r.get(s + "_note", "")

                events = []

                if old_status == "unavailable":
                    events.append("listing_returned")
                elif not old_url:
                    events.append("new_listing")
                elif old_url != new_url:
                    events.append("listing_changed")

                if old_url and (old_status != st or old_note != new_note):
                    events.append("subscription_status_changed")

                if events:
                    record_history(
                        history_path,
                        title,
                        author,
                        s,
                        "+".join(events),
                        old_url,
                        new_url,
                        old_status,
                        st,
                        old_note,
                        new_note
                    )

                r[s] = new_url
                r[s + "_status"] = st
                r[s + "_note"] = new_note

                new_state = {
                    **previous_state,
                    "result": "found",
                    "score": score,
                    "ts": str(date.today()),
                    "misses": 0
                }
                new_state.pop("msg", None)

                if a.refresh:
                    today = date.today()
                    iso_week = today.isocalendar()
                    new_state["last_refresh_week"] = (
                        f"{iso_week.year}-W{iso_week.week:02d}"
                    )

                state[k] = new_state
                notes.append(f"{s}: ok {score}")
                print(
                    f"   {svc['label']}: FOUND {new_url} "
                    f"(score {score}, {lang or '?'})"
                )
                continue

            if status == "not_found":
                if a.refresh:
                    today = date.today()
                    iso_week = today.isocalendar()
                    week_key = f"{iso_week.year}-W{iso_week.week:02d}"

                    last_refresh_week = previous_state.get("last_refresh_week")

                    if last_refresh_week == week_key:
                        misses = int(previous_state.get("misses", 0))
                    else:
                        misses = int(previous_state.get("misses", 0)) + 1

                    if r.get(s) and misses == 1:
                        record_history(
                            history_path,
                            title,
                            author,
                            s,
                            "no_search_results_unconfirmed",
                            old_url=r.get(s, ""),
                            old_status=r.get(s + "_status", ""),
                            old_note=r.get(s + "_note", "")
                        )

                    if r.get(s) and misses >= 3:
                        old_url = r.get(s, "")
                        old_status = r.get(s + "_status", "")
                        old_note = r.get(s + "_note", "")

                        record_history(
                            history_path,
                            title,
                            author,
                            s,
                            "listing_unavailable_confirmed",
                            old_url=old_url,
                            old_status=old_status,
                            old_note=old_note
                        )

                        r[s] = ""
                        r[s + "_status"] = "unavailable"
                        r[s + "_note"] = "Not found in 3 consecutive weekly scans"

                        state[k] = {
                            "result": "unavailable",
                            "misses": misses,
                            "ts": str(today),
                            "last_refresh_week": week_key
                        }

                        print(f"   {svc['label']}: UNAVAILABLE after 3 weekly scans")

                    else:
                        state[k] = {
                            **previous_state,
                            "result": previous_state.get("result", "none"),
                            "misses": misses,
                            "ts": str(today),
                            "last_refresh_week": week_key
                        }

                        print(f"   {svc['label']}: no results ({misses}/3 weekly scans)")

                else:
                    state[k] = {
                        **previous_state,
                        "result": previous_state.get("result", "none"),
                        "ts": str(date.today())
                    }

                    print(f"   {svc['label']}: no results (existing link retained)")

                notes.append(f"{s}: no results")
                continue

            if status == "review":
                state[k] = {
                    **previous_state,
                    "result": "review",
                    "score": float(result.get("score") or 0),
                    "ts": str(date.today())
                }

                state[k].pop("msg", None)

                notes.append(f"{s}: review")
                print(
                    f"   {svc['label']}: no reliable match "
                    f"(score {result.get('score', '?')}; existing link retained)"
                )
                continue

            msg = f"Unexpected Worker status: {status}"
            state[k] = {
                **previous_state,
                "result": "error",
                "msg": msg,
                "ts": str(date.today())
            }
            notes.append(f"{s}: error")
            print(f"   {svc['label']}: ERROR {msg}")

        r["checked"] = str(date.today())
        r["lookup"] = f"script {date.today()}: " + "; ".join(notes)
        save()

    save()
    print(f"\nDone. {worked} book(s) processed. Results: {out_path}")


if __name__ == "__main__":
    main()