import { useEffect, useState } from 'react';
import { createStreamTicket, resolveApiUrl } from '../api';

export default function AudioPlayer({
  track,
  stream,
  loading,
  error,
  preferredPlatform,
  onChangePlatform,
  authToken,
}) {
  const [localAudioSrc, setLocalAudioSrc] = useState(null);

  useEffect(() => {
    let cancelled = false;
    if (stream?.platform !== 'Local_Upload' || !stream?.stream_uri) {
      setLocalAudioSrc(null);
      return;
    }

    const uploadMatch = stream.stream_uri.match(/^\/api\/uploads\/(\d+)\/stream$/);
    if (!uploadMatch) {
      setLocalAudioSrc(resolveApiUrl(stream.stream_uri));
      return;
    }

    if (!authToken) {
      setLocalAudioSrc(null);
      return;
    }

    createStreamTicket(uploadMatch[1], authToken)
      .then((res) => {
        if (!cancelled && res?.ticket) {
          setLocalAudioSrc(
            `${resolveApiUrl(stream.stream_uri)}?ticket=${encodeURIComponent(res.ticket)}`
          );
        }
      })
      .catch(() => {
        if (!cancelled) setLocalAudioSrc(null);
      });

    return () => {
      cancelled = true;
    };
  }, [stream?.platform, stream?.stream_uri, authToken]);

  const embedValid = stream?.embed_valid !== false && Boolean(stream?.embed_url);
  const openUrl =
    stream?.canonical_url ||
    (stream?.stream_uri?.startsWith('http') ? stream.stream_uri : null);

  return (
    <section
      aria-label="Unified audio player"
      className="fixed inset-x-0 bottom-0 z-20 border-t border-slate-800 bg-slate-950/95 backdrop-blur"
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          {!track ? (
            <div className="text-sm text-slate-400">
              Select a track from the library or search bar to play.
            </div>
          ) : (
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-semibold text-slate-100">
                  {track.title}
                </span>
                {stream?.platform && (
                  <span className="rounded bg-slate-800 px-2 py-0.5 text-xs font-medium text-emerald-300">
                    {stream.platform}
                  </span>
                )}
                {stream?.fallback_triggered && (
                  <span
                    role="status"
                    className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-300"
                  >
                    Fallback Triggered
                  </span>
                )}
                {stream?.cached && (
                  <span className="rounded bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300">
                    LRU Cache Hit
                  </span>
                )}
              </div>

              {loading && (
                <p className="mt-1 text-xs text-slate-400">Resolving stream route...</p>
              )}
              {error && <p className="mt-1 text-xs text-rose-400">{error}</p>}

              {!loading && !error && stream && (
                <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-slate-400">
                  {localAudioSrc && (
                    <audio controls src={localAudioSrc} className="h-8 max-w-xs" />
                  )}

                  {stream.platform === 'YouTube' && embedValid && (
                    <iframe
                      title={`YouTube player for ${track.title}`}
                      src={stream.embed_url}
                      className="h-16 w-64 rounded border border-slate-800"
                      allow="autoplay; encrypted-media"
                      allowFullScreen
                    />
                  )}

                  {stream.platform === 'Spotify' && embedValid && (
                    <iframe
                      title={`Spotify player for ${track.title}`}
                      src={stream.embed_url}
                      className="h-20 w-72 rounded border border-slate-800"
                      allow="encrypted-media"
                    />
                  )}

                  {stream.platform === 'SoundCloud' && embedValid && (
                    <iframe
                      title={`SoundCloud widget for ${track.title}`}
                      src={stream.embed_url}
                      className="h-20 w-72 rounded border border-slate-800"
                      allow="autoplay"
                    />
                  )}

                  {stream.platform !== 'Local_Upload' && !embedValid && (
                    <span className="text-amber-300">
                      Embed unavailable (non-canonical or demo ID: {stream.external_track_id})
                    </span>
                  )}

                  {openUrl && (
                    <a
                      href={openUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-emerald-400 underline hover:text-emerald-300"
                    >
                      Open on {stream.platform}
                    </a>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <label htmlFor="preferred-platform" className="text-xs text-slate-400">
            Preferred Source:
          </label>
          <select
            id="preferred-platform"
            value={preferredPlatform}
            onChange={(e) => onChangePlatform(e.target.value)}
            className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
          >
            <option value="">Auto</option>
            <option value="Spotify">Spotify</option>
            <option value="YouTube">YouTube</option>
            <option value="SoundCloud">SoundCloud</option>
            <option value="Local_Upload">Local Upload</option>
          </select>
        </div>
      </div>
    </section>
  );
}
