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
  const isPlaying = Boolean(stream && !loading && !error);

  return (
    <section
      aria-label="Unified audio player"
      className="fixed inset-x-0 bottom-0 z-20 border-t border-border-subtle/60 bg-ink/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-2xl"
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          {!track ? (
            <div className="text-sm text-muted">
              Select a track to choose a source.
            </div>
          ) : (
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-semibold text-primary">
                  {track.title}
                </span>
                {stream?.platform && (
                  <span className="badge badge-source">
                    {stream.platform}
                  </span>
                )}
                {stream?.fallback_triggered && (
                  <span
                    role="status"
                    className="rounded-full border border-amber/30 bg-amber/10 px-2.5 py-0.5 text-xs font-semibold text-amber-300"
                  >
                    Fallback Triggered
                  </span>
                )}
                {stream?.cached && (
                  <span className="rounded bg-cyan-500/15 px-2 py-0.5 text-[11px] text-cyan-300">
                    LRU Cache Hit
                  </span>
                )}
              </div>

              {loading && (
                <p className="mt-1 text-xs text-muted">Resolving source...</p>
              )}
              {error && <p className="mt-1 text-xs text-rose-400">{error}</p>}

              {!loading && !error && stream && (
                <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-muted">
                  {localAudioSrc && (
                    <audio controls src={localAudioSrc} className="h-8 max-w-xs" />
                  )}

                  {isPlaying && (
                    <div className="flex w-32 items-center gap-1">
                      {[1, 2, 3, 4, 5].map((i) => (
                        <div
                          key={i}
                          className="w-1 h-4 bg-signal-cyan rounded animate-waveform"
                          style={{ animationDelay: `${i * 100}ms` }}
                        />
                      ))}
                    </div>
                  )}

                  {stream.platform === 'YouTube' && embedValid && (
                    <iframe
                      title={`YouTube player for ${track.title}`}
                      src={stream.embed_url}
                      className="h-16 w-full max-w-64 rounded-lg border border-border-subtle sm:w-64"
                      allow="autoplay; encrypted-media"
                      allowFullScreen
                    />
                  )}

                  {stream.platform === 'Spotify' && embedValid && (
                    <iframe
                      title={`Spotify player for ${track.title}`}
                      src={stream.embed_url}
                      className="h-20 w-full max-w-72 rounded-lg border border-border-subtle sm:w-72"
                      allow="encrypted-media"
                    />
                  )}

                  {stream.platform === 'SoundCloud' && embedValid && (
                    <iframe
                      title={`SoundCloud widget for ${track.title}`}
                      src={stream.embed_url}
                      className="h-20 w-full max-w-72 rounded-lg border border-border-subtle sm:w-72"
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
                      className="text-emerald-400 underline hover:text-emerald-300 focus-ring px-2 py-1 rounded"
                    >
                      Open on {stream.platform}
                    </a>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex w-full shrink-0 items-center justify-between gap-2 sm:w-auto sm:justify-end">
          <label htmlFor="preferred-platform" className="text-xs text-muted">
Source
          </label>
          <select
            id="preferred-platform"
            value={preferredPlatform}
            onChange={(e) => onChangePlatform(e.target.value)}
            className="input-base shrink-0 min-w-[120px] px-2.5 py-1.5 text-xs"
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
