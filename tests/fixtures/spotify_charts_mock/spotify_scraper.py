"""Mock spotify_scraper module for offline Spotify chart worker tests."""

import os
from types import SimpleNamespace

VALID_ID = "AbCdEfGhIjKlMnOpQrStUv"


class SpotifyScraperError(Exception):
    def __init__(self, message="synthetic scraper failure", status_code=None):
        super().__init__(message)
        self.status_code = status_code


class NetworkError(Exception):
    pass


class NotFoundError(Exception):
    pass


class RateLimitedError(Exception):
    def __init__(self, message="synthetic 429 rate limit", retry_after=37):
        super().__init__(message)
        self.retry_after = retry_after


class AuthenticationError(SpotifyScraperError):
    pass


def make_track(index=1):
    ext_id = (VALID_ID[:20] + f"{index:02d}")
    return SimpleNamespace(
        id=ext_id,
        name=f"Mock Chart Song {index}",
        artists=[SimpleNamespace(name=f"Mock Artist {index}")],
        album=SimpleNamespace(
            name=f"Mock Album {index}",
            images=[SimpleNamespace(url=f"https://i.scdn.co/image/mock{index}")],
        ),
        images=[SimpleNamespace(url=f"https://i.scdn.co/image/art{index}")],
        duration_ms=180000 + index * 1000,
        share_url=f"https://open.spotify.com/track/{ext_id}",
        playable=index != 2,
        play_count=1000 + index,
        preview_url="https://p.scdn.co/mp3-preview/must-not-appear",
    )


class SpotifyClient:
    def __enter__(self):
        return self

    def __exit__(self, _exc_type, _exc_value, _traceback):
        return False

    def get_chart(self, chart_key, max_tracks=50):
        mode = os.environ.get("OMNISTREAM_TEST_CHARTS_MODE", "")
        if mode == "rate_limited":
            raise RateLimitedError("synthetic 429 rate limit")
        if mode == "auth_error":
            raise AuthenticationError("synthetic authentication failure", status_code=401)
        if mode == "status_429":
            raise SpotifyScraperError("synthetic status error", status_code=429)
        if mode == "not_found":
            raise NotFoundError("synthetic missing chart")
        if mode == "network_error":
            raise NetworkError("synthetic network error")
        if mode == "timeout":
            raise TimeoutError("synthetic timeout")
        if mode == "error":
            raise SpotifyScraperError("synthetic scraper error", status_code=500)
        if mode == "empty":
            tracks = []
        elif mode == "partial":
            tracks = [
                make_track(1),
                SimpleNamespace(id="bad", name="Invalid", artists=[], duration_ms=0),
                SimpleNamespace(id=VALID_ID, name="", artists=[], duration_ms=0),
                make_track(3),
            ]
        elif mode == "unsafe":
            bad = make_track(1)
            bad.share_url = "http://open.spotify.com/track/unsafe"
            bad.images = [SimpleNamespace(url="javascript:alert(1)")]
            bad.play_count = -1
            bad.duration_ms = "not-a-number"
            tracks = [bad, make_track(2)]
        elif mode == "oversized":
            tracks = [make_track(i % 90 + 1) for i in range(65)]
        elif mode == "wrapped":
            local = make_track(2)
            tracks = [
                SimpleNamespace(track=make_track(1), is_local=False),
                SimpleNamespace(track=local, is_local=True),
                SimpleNamespace(track=None, is_local=False),
                SimpleNamespace(track=make_track(3), is_local=False),
            ]
        else:
            tracks = [make_track(1), make_track(2), make_track(3)]

        return SimpleNamespace(
            name=f"Mock Chart {chart_key}",
            share_url=f"https://open.spotify.com/playlist/{chart_key}",
            id="37i9dQZEVXbLRQDuF5jeBp",
            tracks=tracks[:max_tracks] if mode == "oversized" else tracks,
        )
