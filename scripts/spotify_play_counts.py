#!/usr/bin/env python3
"""Read-only Spotify track play-count lookup helper using spotifyscraper==3.9.2.

Accepts up to 20 validated 22-character Base62 Spotify track IDs as positional
CLI arguments and prints a compact JSON object to stdout:
  {"as_of":"<ISO>","counts":{"<id>":"<decimal string>"},"rate_limited":false,"errors":{}}
"""

from __future__ import annotations

import datetime
import json
import re
import sys

TRACK_ID_RE = re.compile(r"^[A-Za-z0-9]{22}$")
MAX_BATCH_SIZE = 20


def utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def emit(payload: dict) -> int:
    sys.stdout.write(json.dumps(payload, separators=(",", ":"), ensure_ascii=True) + "\n")
    sys.stdout.flush()
    return 0


def main(argv: list[str]) -> int:
    as_of = utc_now_iso()
    counts: dict[str, str] = {}
    errors: dict[str, str] = {}
    rate_limited = False

    valid_ids: list[str] = []
    seen: set[str] = set()
    for raw in argv:
        candidate = str(raw).strip()
        if not TRACK_ID_RE.match(candidate):
            key = candidate[:64] if candidate else "_empty"
            errors[key] = "invalid_track_id"
            continue
        if candidate in seen:
            continue
        if len(valid_ids) >= MAX_BATCH_SIZE:
            errors[candidate] = "batch_limit_exceeded"
            continue
        seen.add(candidate)
        valid_ids.append(candidate)

    if not valid_ids:
        return emit(
            {
                "as_of": as_of,
                "counts": counts,
                "rate_limited": False,
                "errors": errors,
            }
        )

    try:
        from spotify_scraper import (
            NetworkError,
            NotFoundError,
            RateLimitedError,
            SpotifyClient,
            SpotifyScraperError,
        )
    except Exception:
        errors["_runtime"] = "package_unavailable"
        return emit(
            {
                "as_of": as_of,
                "counts": counts,
                "rate_limited": False,
                "errors": errors,
            }
        )

    try:
        with SpotifyClient() as client:
            for track_id in valid_ids:
                try:
                    track = client.get_track(track_id)
                except RateLimitedError:
                    rate_limited = True
                    errors[track_id] = "rate_limited"
                    break
                except NotFoundError:
                    errors[track_id] = "not_found"
                    continue
                except (NetworkError, TimeoutError):
                    errors[track_id] = "network_error"
                    continue
                except SpotifyScraperError as exc:
                    status_code = getattr(exc, "status_code", None)
                    if status_code == 429:
                        rate_limited = True
                        errors[track_id] = "rate_limited"
                        break
                    errors[track_id] = "lookup_failed"
                    continue
                except Exception:
                    errors[track_id] = "lookup_failed"
                    continue

                play_count = getattr(track, "play_count", None)
                if isinstance(play_count, int) and not isinstance(play_count, bool) and play_count >= 0:
                    counts[track_id] = str(play_count)
    except RateLimitedError:
        rate_limited = True
        errors["_client"] = "rate_limited"
    except Exception:
        errors["_client"] = "client_error"

    return emit(
        {
            "as_of": utc_now_iso(),
            "counts": counts,
            "rate_limited": rate_limited,
            "errors": errors,
        }
    )


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
