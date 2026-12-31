import os
from types import SimpleNamespace


class SpotifyScraperError(Exception):
    pass


class NetworkError(Exception):
    pass


class NotFoundError(Exception):
    pass


class RateLimitedError(Exception):
    pass


class SpotifyClient:
    def __enter__(self):
        return self

    def __exit__(self, _exc_type, _exc_value, _traceback):
        return False

    def get_track(self, track_id):
        mode = os.environ.get("OMNISTREAM_TEST_SPOTIFY_MODE", "")
        if mode == "rate_limited":
            raise RateLimitedError()
        if mode == "timeout":
            raise TimeoutError()
        if mode == "not_found":
            raise NotFoundError()
        if mode == "error":
            raise SpotifyScraperError()
        if track_id.endswith("0"):
            return SimpleNamespace(play_count=0)
        if track_id.endswith("1"):
            return SimpleNamespace(play_count=None)
        return SimpleNamespace(play_count=42)
