"""Refresh the imported catalogue books on a development Worker."""

import argparse
import getpass
import json
import re
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from import_catalogue import source_records


def request(worker, path, token=None, method="GET", body=None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    with urlopen(Request(worker + path, data=body, headers=headers, method=method), timeout=15) as response:
        return json.load(response)


def refresh(worker, ids, token):
    completed = incomplete = missing = timed_out = 0
    for number, book_id in enumerate(ids, start=1):
        path = f"/catalogue/{book_id}"
        try:
            before = request(worker, path, token)["book"]
            request(worker, path + "/availability", token, method="POST")
        except HTTPError as error:
            if error.code != 404:
                raise
            missing += 1
            print(f"[{number}/{len(ids)}] {book_id}: removed", flush=True)
            continue

        until = time.monotonic() + 40
        while time.monotonic() < until:
            time.sleep(1)
            try:
                book = request(worker, path, token)["book"]
            except HTTPError as error:
                if error.code != 404:
                    raise
                missing += 1
                status = "removed"
                break
            if book["checked_at"] != before["checked_at"]:
                if book["lookup_state"] == "checked":
                    completed += 1
                    status = "checked"
                else:
                    incomplete += 1
                    status = "some providers could not be checked"
                break
        else:
            timed_out += 1
            status = "refresh was not confirmed"
        print(f"[{number}/{len(ids)}] {before['title']}: {status}", flush=True)

    print(f"Checked {completed}; incomplete {incomplete}; removed {missing}; unconfirmed {timed_out}.")
    return int(bool(incomplete or timed_out))


def refresh_titles(worker, ids, token, apply):
    changed = skipped = 0
    path_suffix = "?apply=1" if apply else ""
    for book_id in ids:
        try:
            result = request(worker, f"/catalogue/{book_id}/canonical-title{path_suffix}", token, method="POST")
        except HTTPError as error:
            if error.code != 404:
                raise
            skipped += 1
            print(f"{book_id}: missing book or title endpoint", flush=True)
            continue
        if result["before"] != result["title"]:
            status = "updated" if result["updated"] else "skipped" if apply else "proposed"
            changed += int(status != "skipped")
            skipped += int(status == "skipped")
            print(f"{book_id}: {result['before']} -> {result['title']} ({result['source']}, {status})", flush=True)
        time.sleep(1)

    action = "updated" if apply else "proposed"
    print(f"{changed} title changes {action}, {skipped} skipped.")
    return int(bool(skipped))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker-url", required=True)
    parser.add_argument("--limit", type=int, help="Refresh only the first N original books")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--titles", action="store_true", help="Preview API title corrections for original books")
    mode.add_argument("--apply-titles", action="store_true", help="Apply API title corrections to original books")
    args = parser.parse_args()
    url = urlsplit(args.worker_url)
    dev = url.scheme == "https" and re.fullmatch(
        r"library-submissions-dev\.[a-z0-9-]+\.workers\.dev", url.hostname or ""
    )
    local = url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost")
    if (not (dev or local) or url.username or url.password or url.path not in ("", "/")
            or url.query or url.fragment):
        parser.error("use the library-submissions-dev Worker origin or a local test origin")
    if args.limit is not None and args.limit < 1:
        parser.error("--limit must be positive")
    worker = args.worker_url.rstrip("/")
    ids = [row[0] for row in source_records()[0]][:args.limit]
    try:
        token = request(
            worker, "/admin/login", method="POST",
            body={"password": getpass.getpass("Development library password: ")},
        )["token"]
        if args.titles or args.apply_titles:
            return refresh_titles(worker, ids, token, args.apply_titles)
        return refresh(worker, ids, token)
    except (OSError, KeyError, ValueError, URLError) as error:
        parser.exit(1, f"Refresh stopped: {error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
