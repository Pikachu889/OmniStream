#!/usr/bin/env python3
"""Read-only Spotify editorial chart lookup helper using spotifyscraper==3.9.2.

Accepts exactly 1 validated chart key from the fixed allowlist:
  - top-50-usa
  - top-50-global
  - top-songs-global

Supports both real SpotifyScraper 3.9.2 PlaylistTrack wrappers (entry.track)
and transitional flat track objects. Prints a compact JSON object to stdout.
Never emits preview_url or raw exception messages, and never accepts arbitrary URLs.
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


def get_field(obj: object, key: str, default: object = None) -> object:
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def safe_https_url(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned or not SAFE_HTTPS_RE.match(cleaned):
        return None
    return cleaned


def extract_artwork_url(track: object) -> str | None:
    images = get_field(track, "images", None) or ()
    for img in images:
        url = safe_https_url(get_field(img, "url", None))
        if url:
            return url
    album = get_field(track, "album", None)
    album_images = get_field(album, "images", None) or () if album is not None else ()
    for img in album_images:
        url = safe_https_url(get_field(img, "url", None))
        if url:
            return url
    return None


def parse_positive_int(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value > 0:
        return value
    if isinstance(value, float) and value > 0:
        return int(value)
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
        import spotify_scraper as sp_mod
        from spotify_scraper import (
            NetworkError,
            NotFoundError,
            RateLimitedError,
            SpotifyClient,
            SpotifyScraperError,
        )
        AuthError = getattr(sp_mod, "AuthenticationError", None)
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
    retry_after_seconds: int | None = None
    error_code: str | None = None
    title: str | None = None
    source_url: str = default_source_url
    items: list[dict] = []

    try:
        with SpotifyClient() as client:
            playlist = client.get_chart(chart_key, max_tracks=MAX_TRACKS)
            if playlist is None:
                error_code = "metadata_only"
            else:
                raw_title = get_field(playlist, "name", None)
                if isinstance(raw_title, str) and raw_title.strip():
                    title = raw_title.strip()[:200]

                raw_share_url = safe_https_url(get_field(playlist, "share_url", None))
                if raw_share_url and raw_share_url.startswith("https://open.spotify.com/"):
                    source_url = raw_share_url
                else:
                    playlist_id = str(get_field(playlist, "id", "") or "").strip()
                    if SPOTIFY_ID_RE.match(playlist_id):
                        source_url = f"https://open.spotify.com/playlist/{playlist_id}"

                raw_tracks = get_field(playlist, "tracks", None)
                total_tracks = parse_positive_int(
                    get_field(playlist, "total_tracks", None)
                ) or parse_positive_int(get_field(playlist, "track_count", None))

                if raw_tracks is None:
                    error_code = "metadata_only"
                else:
                    tracks_list = list(raw_tracks)
                    if len(tracks_list) == 0:
                        if total_tracks is not None and total_tracks > 0:
                            error_code = "metadata_only"
                    else:
                        malformed_count = 0
                        for position, entry in enumerate(tracks_list[:MAX_TRACKS], start=1):
                            is_wrapped = (
                                (isinstance(entry, dict) and "track" in entry)
                                or (entry is not None and not isinstance(entry, dict) and hasattr(entry, "track"))
                            )
                            track = get_field(entry, "track", None) if is_wrapped else entry

                            if track is None:
                                if not is_wrapped:
                                    malformed_count += 1
                                continue

                            if get_field(track, "is_local", False) is True or (
                                is_wrapped and get_field(entry, "is_local", False) is True
                            ):
                                continue

                            raw_type = get_field(track, "type", None)
                            if isinstance(raw_type, str) and raw_type.strip() and raw_type.strip().lower() != "track":
                                continue

                            ext_id = str(get_field(track, "id", "") or "").strip()
                            track_title = str(get_field(track, "name", "") or "").strip()
                            if not SPOTIFY_ID_RE.match(ext_id) or not track_title:
                                malformed_count += 1
                                continue

                            raw_artists = get_field(track, "artists", None) or ()
                            artists: list[str] = []
                            for artist in raw_artists:
                                artist_name = str(get_field(artist, "name", "") or "").strip()
                                if artist_name:
                                    artists.append(artist_name[:150])

                            album = get_field(track, "album", None)
                            raw_album_title = get_field(album, "name", None) if album is not None else None
                            album_title = (
                                raw_album_title.strip()[:200]
                                if isinstance(raw_album_title, str) and raw_album_title.strip()
                                else None
                            )

                            raw_duration = get_field(track, "duration_ms", 0)
                            duration_ms = (
                                int(raw_duration)
                                if isinstance(raw_duration, (int, float))
                                and not isinstance(raw_duration, bool)
                                and raw_duration >= 0
                                else 0
                            )

                            raw_track_url = safe_https_url(get_field(track, "share_url", None))
                            canonical_url = (
                                raw_track_url
                                if raw_track_url and raw_track_url.startswith("https://open.spotify.com/")
                                else f"https://open.spotify.com/track/{ext_id}"
                            )

                            raw_playable = get_field(track, "playable", None)
                            playable = False if raw_playable is False else True

                            # Real PlaylistTrack wrappers preserve exact 1-based published playlist position
                            # in both rank and position; flat transitional fixtures use contiguous rank.
                            rank_value = position if is_wrapped else (len(items) + 1)

                            entry_payload: dict = {
                                "rank": rank_value,
                                "position": position,
                                "external_id": ext_id,
                                "title": track_title[:255],
                                "artists": artists,
                                "album_title": album_title,
                                "duration_ms": duration_ms,
                                "artwork_url": extract_artwork_url(track),
                                "canonical_url": canonical_url,
                                "playable": playable,
                            }

                            play_count = get_field(track, "play_count", None)
                            if (
                                isinstance(play_count, int)
                                and not isinstance(play_count, bool)
                                and play_count >= 0
                            ):
                                entry_payload["play_count"] = str(play_count)

                            items.append(entry_payload)

                        if len(items) == 0 and malformed_count > 0:
                            error_code = "invalid_chart_rows"
    except RateLimitedError as exc:
        rate_limited = True
        error_code = "rate_limited"
        retry_after_seconds = parse_positive_int(getattr(exc, "retry_after", None))
    except NotFoundError:
        error_code = "not_found"
    except (NetworkError, TimeoutError):
        error_code = "network_error"
    except SpotifyScraperError as exc:
        status_code = getattr(exc, "status_code", None)
        if AuthError is not None and isinstance(exc, AuthError):
            error_code = "auth_error"
        elif status_code in (401, 403):
            error_code = "auth_error"
        elif status_code == 429:
            rate_limited = True
            error_code = "rate_limited"
            retry_after_seconds = parse_positive_int(getattr(exc, "retry_after", None))
        else:
            error_code = "lookup_failed"
    except Exception as exc:
        if AuthError is not None and isinstance(exc, AuthError):
            error_code = "auth_error"
        else:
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
    if retry_after_seconds is not None:
        payload["retry_after_seconds"] = retry_after_seconds

    return emit(payload)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
