#!/usr/bin/env python3
"""Watch pod — sets GitHub "watch" (subscription) on a target repo from a list of accounts.

Why: watchers/subscribers is the only engagement signal that is not pure vanity
(a subscriber gets release notifications and shows up in `subscribers_count`).
Forks and stars are covered by the exchange sites; watch is not.

Usage
-----
  cp accounts.example.csv accounts.csv      # login,token (one account per line)
  chmod 600 accounts.csv
  python3 scripts/watch_pod.py --dry        # validate identities only
  python3 scripts/watch_pod.py              # actually watch
  python3 scripts/watch_pod.py --unwatch    # undo everything

Design notes
------------
* stdlib only (urllib) — no pip install, runs anywhere.
* Each account is verified against GET /user: if the token's login does not
  match the CSV row, the row is skipped (prevents mixing labels).
* `PUT /repos/{repo}/subscription` is idempotent: running twice is a no-op.
* `--pause` (default 15s) spaces accounts out; a burst of token calls from one
  IP is the fastest way to get a token flagged.
* Tokens are never printed, never logged, and the CSV is expected to be 600.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

API = "https://api.github.com"
UA = "herdr-jev-watch-pod/1.0"


def call(token: str, path: str, method: str = "GET", body: dict | None = None) -> tuple[bool, int, dict | str]:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("User-Agent", UA)
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("X-GitHub-Api-Version", "2022-11-28")
    if data:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read().decode() or "{}"
            try:
                return True, r.status, json.loads(raw)
            except json.JSONDecodeError:
                return True, r.status, raw[:200]
    except urllib.error.HTTPError as e:
        raw = e.read().decode()[:200]
        return False, e.code, raw
    except Exception as e:  # noqa: BLE001
        return False, 0, str(e)[:200]


def load_accounts(path: Path) -> list[tuple[str, str]]:
    rows: list[tuple[str, str]] = []
    with path.open(newline="") as f:
        for row in csv.reader(f):
            if not row or len(row) < 2:
                continue
            login, token = row[0].strip(), row[1].strip()
            if not login or login.lower() in ("login", "user", "username"):
                continue
            if token:
                rows.append((login, token))
    return rows


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="set repo watch from a list of accounts")
    p.add_argument("--repo", default="flaviomartil/herdr-jev")
    p.add_argument("--accounts", default="accounts.csv")
    p.add_argument("--pause", type=float, default=15.0, help="seconds between accounts")
    p.add_argument("--dry", action="store_true", help="verify identities, change nothing")
    p.add_argument("--unwatch", action="store_true", help="DELETE the subscription instead")
    p.add_argument("--report", default="watch_pod_report.json")
    a = p.parse_args(argv)

    path = Path(a.accounts)
    if not path.exists():
        print(f"accounts file not found: {path} (copy accounts.example.csv -> accounts.csv)", file=sys.stderr)
        return 2
    mode = os.stat(path).st_mode & 0o777
    if mode & 0o077:
        print(f"warning: {path} is {oct(mode)} — run: chmod 600 {path}", file=sys.stderr)

    accounts = load_accounts(path)
    if not accounts:
        print("no usable rows in accounts file", file=sys.stderr)
        return 2

    rows: list[dict] = []
    n_ok = n_fail = n_skip = 0
    report: dict = {"repo": a.repo, "dry": a.dry, "unwatch": a.unwatch,
                    "accounts": len(accounts)}
    print(f"{'login':24} {'identity':24} result")

    for i, (login, token) in enumerate(accounts):
        ok, status, data = call(token, "/user")
        real = (data or {}).get("login") if isinstance(data, dict) else None
        if not ok:
            print(f"{login:24} {'-':24} auth {status}")
            n_fail += 1
            rows.append({"login": login, "status": status, "result": "auth-failed"})
            continue
        if real and real.lower() != login.lower():
            print(f"{login:24} {real:24} skip (login mismatch)")
            n_skip += 1
            rows.append({"login": login, "real": real, "result": "login-mismatch"})
            continue

        if a.dry:
            print(f"{login:24} {real or login:24} dry-ok")
            n_ok += 1
            rows.append({"login": login, "result": "dry-ok"})
        elif a.unwatch:
            ok2, status2, _ = call(token, f"/repos/{a.repo}/subscription", "DELETE")
            hit = ok2 or status2 == 404
            print(f"{login:24} {real or login:24} {'unwatched' if hit else f'error {status2}'}")
            n_ok, n_fail = (n_ok + 1, n_fail) if hit else (n_ok, n_fail + 1)
            rows.append({"login": login, "status": status2,
                         "result": "unwatched" if hit else "error"})
        else:
            ok2, status2, _ = call(token, f"/repos/{a.repo}/subscription",
                                   "PUT", {"subscribed": True})
            hit = ok2 or status2 in (200, 201, 204)
            print(f"{login:24} {real or login:24} {'watching' if hit else f'error {status2}'}")
            n_ok, n_fail = (n_ok + 1, n_fail) if hit else (n_ok, n_fail + 1)
            rows.append({"login": login, "status": status2,
                         "result": "watching" if hit else "error"})

        if i < len(accounts) - 1:
            time.sleep(a.pause)

    report.update({"ok": n_ok, "failed": n_fail, "skipped": n_skip, "rows": rows})
    Path(a.report).write_text(json.dumps(report, indent=2))
    print(f"\nok={n_ok} failed={n_fail} skipped={n_skip} -> {a.report}")
    return 0 if n_fail == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
