#!/usr/bin/env python3
"""Read-only Spotify editorial chart lookup helper using spotifyscraper==3.9.2.

Accepts exactly 1 validated chart key from the fixed allowlist:
  - top-50-usa
  - top-50-global
  - top-songs-global

Prints a compact JSON object to stdout. Never emits preview_url or raw exception
messages, and never accepts arbitrary URLs.
"""

from __future__ import annotations

import datetime
import json
import re
import sys

ALLOWED_CHART_KEYS = {
    "top-50-usa": "https://open.spotify.com/playlist/37i9dQZEVXbLRQDuF5jeBp",
    "top-50-global": "https://open.spotify.com/playlist/37i9dQZEVXbMDoHDwVN2tF",
    "top-songs-global": "https://open.spotify.com/playlist/37i9dQZEVXbNG2KDcFcKOF",
}
SPOTIFY_ID_RE = re.compile(r"^[A-Za-z0-9]{22}$")
SAFE_HTTPS_RE = re.compile(r"^https://[^\s\"'<>]{1,1000}$")
MAX_TRACKS = 50


def utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def emit(payload: dict) -> int:
    sys.stdout.write(json.dumps(payload, separators=(",", ":"), ensure_ascii=True) + "\n")
    sys.stdout.flush()
    return 0


def safe_https_url(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned or not SAFE_HTTPS_RE.match(cleaned):
        return None
    return cleaned


def extract_artwork_url(track: object) -> str | None:
    images = getattr(track, "images", None) or ()
    for img in images:
        url = safe_https_url(getattr(img, "url", None))
        if url:
            return url
    album = getattr(track, "album", None)
    album_images = getattr(album, "images", None) or () if album is not None else ()
    for img in album_images:
        url = safe_https_url(getattr(img, "url", None))
        if url:
            return url
    return None


def main(argv: list[str]) -> int:
    as_of = utc_now_iso()

    if len(argv) != 1:
        return emit(
            {
                "ok": False,
                "chart_key": "",
                "title": None,
                "source_url": None,
                "as_of": as_of,
                "items": [],
                "rate_limited": False,
                "error": "invalid_chart_key",
            }
        )

    chart_key = str(argv[0]).strip().lower()
    if chart_key not in ALLOWED_CHART_KEYS:
        return emit(
            {
                "ok": False,
                "chart_key": "",
                "title": None,
                "source_url": None,
                "as_of": as_of,
                "items": [],
                "rate_limited": False,
                "error": "invalid_chart_key",
            }
        )

    default_source_url = ALLOWED_CHART_KEYS[chart_key]

    try:
        from spotify_scraper import (
            NetworkError,
            NotFoundError,
            RateLimitedError,
            SpotifyClient,
            SpotifyScraperError,
        )
    except Exception:
        return emit(
            {
                "ok": False,
                "chart_key": chart_key,
                "title": None,
                "source_url": default_source_url,
                "as_of": as_of,
                "items": [],
                "rate_limited": False,
                "error": "package_unavailable",
            }
        )

    rate_limited = False
    error_code: str | None = None
    title: str | None = None
    source_url: str = default_source_url
    items: list[dict] = []

    try:
        with SpotifyClient() as client:
            playlist = client.get_chart(chart_key, max_tracks=MAX_TRACKS)
            raw_title = getattr(playlist, "name", None)
            if isinstance(raw_title, str) and raw_title.strip():
                title = raw_title.strip()[:200]

            raw_share_url = safe_https_url(getattr(playlist, "share_url", None))
            if raw_share_url and raw_share_url.startswith("https://open.spotify.com/"):
                source_url = raw_share_url
            else:
                playlist_id = str(getattr(playlist, "id", "") or "").strip()
                if SPOTIFY_ID_RE.match(playlist_id):
                    source_url = f"https://open.spotify.com/playlist/{playlist_id}"

            tracks = getattr(playlist, "tracks", None) or ()
            rank = 0
            for track in tracks:
                if rank >= MAX_TRACKS:
                    break
                ext_id = str(getattr(track, "id", "") or "").strip()
                track_title = str(getattr(track, "name", "") or "").strip()
                if not SPOTIFY_ID_RE.match(ext_id) or not track_title:
                    continue

                rank += 1
                raw_artists = getattr(track, "artists", None) or ()
                artists: list[str] = []
                for artist in raw_artists:
                    artist_name = str(getattr(artist, "name", "") or "").strip()
                    if artist_name:
                        artists.append(artist_name[:150])

                album = getattr(track, "album", None)
                raw_album_title = getattr(album, "name", None) if album is not None else None
                album_title = (
                    raw_album_title.strip()[:200]
                    if isinstance(raw_album_title, str) and raw_album_title.strip()
                    else None
                )

                raw_duration = getattr(track, "duration_ms", 0)
                duration_ms = (
                    int(raw_duration)
                    if isinstance(raw_duration, (int, float))
                    and not isinstance(raw_duration, bool)
                    and raw_duration >= 0
                    else 0
                )

                raw_track_url = safe_https_url(getattr(track, "share_url", None))
                canonical_url = (
                    raw_track_url
                    if raw_track_url and raw_track_url.startswith("https://open.spotify.com/")
                    else f"https://open.spotify.com/track/{ext_id}"
                )

                raw_playable = getattr(track, "playable", None)
                playable = False if raw_playable is False else True

                entry: dict = {
                    "rank": rank,
                    "external_id": ext_id,
                    "title": track_title[:255],
                    "artists": artists,
                    "album_title": album_title,
                    "duration_ms": duration_ms,
                    "artwork_url": extract_artwork_url(track),
                    "canonical_url": canonical_url,
                    "playable": playable,
                }

                play_count = getattr(track, "play_count", None)
                if isinstance(play_count, int) and not isinstance(play_count, bool) and play_count >= 0:
                    entry["play_count"] = str(play_count)

                items.append(entry)
    except RateLimitedError:
        rate_limited = True
        error_code = "rate_limited"
    except NotFoundError:
        error_code = "not_found"
    except (NetworkError, TimeoutError):
        error_code = "network_error"
    except SpotifyScraperError as exc:
        status_code = getattr(exc, "status_code", None)
        if status_code == 429:
            rate_limited = True
            error_code = "rate_limited"
        else:
            error_code = "lookup_failed"
    except Exception:
        error_code = "client_error"

    payload: dict = {
        "ok": error_code is None,
        "chart_key": chart_key,
        "title": title,
        "source_url": source_url,
        "as_of": utc_now_iso(),
        "items": items if error_code is None else [],
        "rate_limited": rate_limited,
    }
    if error_code is not None:
        payload["error"] = error_code

    return emit(payload)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
