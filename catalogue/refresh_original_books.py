"""Refresh the imported catalogue books on a development Worker."""

import argparse
import getpass
import io
import json
import re
import subprocess
import time
from functools import partial
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from import_catalogue import source_records


def request(worker, path, token=None, method="GET", body=None, *, use_curl=False):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    if use_curl:
        # Keep the password and bearer token off the process command line.
        options = [("header", f"{name}: {value}") for name, value in headers.items()]
        if body is not None:
            options.append(("data-binary", body.decode("ascii")))
        config = "".join(f"{name} = {json.dumps(value)}\n" for name, value in options)
        response = subprocess.run(
            ["curl", "-q", "--config", "-", "--silent", "--show-error", "--max-time", "15",
             "--request", method, "--write-out", r"\n%{http_code}", "--url", worker + path],
            input=config.encode("ascii"), capture_output=True, timeout=20,
        )
        if response.returncode:
            raise OSError(f"{method} {path}: {response.stderr.decode(errors='replace').strip()}")
        payload, _, code = response.stdout.rpartition(b"\n")
        status = int(code)
        if not 200 <= status < 300:
            raise HTTPError(worker + path, status, f"{method} {path}", None, io.BytesIO(payload))
        return json.loads(payload)
    with urlopen(Request(worker + path, data=body, headers=headers, method=method), timeout=15) as response:
        return json.load(response)


def refresh(worker, ids, token, request):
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


def refresh_titles(worker, ids, token, apply, request):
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
        differences = []
        if result["before"] != result["title"]:
            differences.append(f"title: {result['before']} -> {result['title']}")
        if result.get("beforeAuthor") != result.get("author"):
            differences.append(f"author: {result['beforeAuthor']} -> {result['author']}")
        if differences:
            status = "updated" if result["updated"] else "skipped" if apply else "proposed"
            changed += int(status != "skipped")
            skipped += int(status == "skipped")
            print(f"{book_id}: {'; '.join(differences)} ({result['source']}, {status})", flush=True)
        time.sleep(1)

    action = "updated" if apply else "proposed"
    print(f"{changed} books with metadata changes {action}, {skipped} skipped.")
    return int(bool(skipped))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker-url", required=True)
    parser.add_argument("--limit", type=int, help="Refresh only the first N selected books")
    parser.add_argument("--curl", action="store_true", help="Use the system curl HTTP client (curl.exe on Windows)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--all-catalogue", action="store_true", help="Refresh all active and archived books returned by D1")
    mode.add_argument("--titles", action="store_true", help="Preview API title and author corrections for original books")
    mode.add_argument("--apply-titles", action="store_true", help="Apply API title and author corrections to original books")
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
    send = partial(request, use_curl=args.curl)
    try:
        token = send(
            worker, "/admin/login", method="POST",
            body={"password": getpass.getpass("Development library password: ")},
        )["token"]
        if args.all_catalogue:
            ids = list(dict.fromkeys(
                book["id"] for path in ("/catalogue", "/catalogue?archived=1")
                for book in send(worker, path, token)["books"]
            ))[:args.limit]
        else:
            ids = [row[0] for row in source_records()[0]][:args.limit]
        if args.titles or args.apply_titles:
            return refresh_titles(worker, ids, token, args.apply_titles, send)
        return refresh(worker, ids, token, send)
    except (OSError, KeyError, ValueError, URLError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"Refresh stopped: {error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
