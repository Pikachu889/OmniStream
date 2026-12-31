import TrackArtwork from './ui/TrackArtwork';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import {
  ArrowLeftIcon,
  ListPlusIcon,
  PlayIcon,
  QueueIcon,
  SignalBars,
} from './ui/Icons';
import { formatCount, formatDuration, isDbTrue } from '../lib/format';
import { getTrackKey } from '../lib/queue';
import { buildStatsKey } from '../lib/listeningOccurrence';

export default function ArtistView({
  artist,
  activeTrack,
  onPlayTrack,
  onPlayAll,
  onPlayNext,
  onAddToQueue,
  onBack,
  authToken = '',
  onRequireAuth,
  onLikeError,
  statsByKey = {},
}) {
  if (!artist) {
    return (
      <div className="center-inner">
        <div className="state-block">
          <h1 className="state-title">Artist not found</h1>
          <p className="state-text">Choose an artist from Home or your Library to explore their tracks.</p>
          <div className="state-actions">
            <button type="button" onClick={onBack} className="btn btn-primary btn-sm">
              Back
            </button>
          </div>
        </div>
      </div>
    );
  }

  const activeKey = getTrackKey(activeTrack);

  return (
    <section aria-labelledby="artist-discography-title" className="center-inner playlist-hero-wash">
      <div className="mb-3">
        <button type="button" onClick={onBack} className="btn btn-ghost btn-sm">
          <ArrowLeftIcon />
          Back
        </button>
      </div>

      <div className="playlist-split">
        <aside className="playlist-split-aside">
          <TrackArtwork
            src={artist.artwork_url}
            title={artist.name}
            artists={artist.genres.join(', ')}
            size={200}
            circle
            className="shadow-art"
          />
          <p className="view-kicker mt-3">Artist discography</p>
          <h1 id="artist-discography-title" className="view-title">
            {artist.name}
          </h1>
          <p className="view-sub">
            {formatCount(artist.trackCount)} track{artist.trackCount === 1 ? '' : 's'}
            {artist.albums.length > 0 ? ` · ${artist.albums.length} album${artist.albums.length === 1 ? '' : 's'}` : ''}
          </p>
          {artist.genres.length > 0 && (
            <div className="flex flex-wrap justify-center gap-1.5 mt-2">
              {artist.genres.map((g) => (
                <span key={g} className="badge badge-muted">{g}</span>
              ))}
            </div>
          )}
          <div className="playlist-split-actions">
            <button
              type="button"
              onClick={() => onPlayAll(artist.tracks)}
              disabled={artist.tracks.length === 0}
              className="play-all-circle"
            >
              <PlayIcon width={15} height={15} />
              Play all
            </button>
          </div>
        </aside>

        <div className="playlist-split-main">
          <div className="track-table-wrap">
            <ol aria-label={`Tracks by ${artist.name}`}>
              {artist.tracks.map((track, idx) => {
                const isActive = activeKey && getTrackKey(track) === activeKey;
                const isLive = track._kind === 'live';
                const statsKey = buildStatsKey(track);
                const stats = statsKey ? statsByKey[statsKey] : null;
                return (
                  <li
                    key={`${getTrackKey(track)}-${idx}`}
                    className={`track-row playlist-split-row ${isActive ? 'is-active' : ''}`}
                  >
                    <div className="track-index-cell">
                      {isActive ? (
                        <SignalBars />
                      ) : (
                        <span className="track-index" aria-hidden="true">
                          {idx + 1}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => onPlayTrack(track)}
                        className="track-hover-play"
                        aria-label={`Play ${track.title}`}
                      >
                        <PlayIcon />
                      </button>
                    </div>

                    <div className="track-main">
                      <TrackArtwork
                        src={isLive ? track.artwork_url : track.cover_art_url}
                        title={track.title}
                        artists={track.artists}
                        size={40}
                        active={isActive}
                      />
                      <div className="min-w-0">
                        <div className="track-title-line">
                          <button
                            type="button"
                            onClick={() => onPlayTrack(track)}
                            className="track-title-btn"
                          >
                            {track.title}
                          </button>
                          {isLive && (
                            <span className="badge badge-signal">{track.provider}</span>
                          )}
                          {isDbTrue(track.is_demo) && (
                            <span className="badge badge-demo">Demo</span>
                          )}
                        </div>
                        <p className="track-sub">
                          {track.album_title || track.genre_name || track.artists}
                        </p>
                        {stats && (
                          <div className="mt-1">
                            <TrackStatsBadge stats={stats} compact />
                          </div>
                        )}
                      </div>
                    </div>

                    <span className="track-time">
                      {track.duration_seconds ? formatDuration(track.duration_seconds) : 'Live'}
                    </span>

                    <div className="flex items-center justify-end gap-0.5">
                      <LikeButton
                        track={track}
                        authToken={authToken}
                        onRequireAuth={onRequireAuth}
                        onError={onLikeError}
                      />
                      <ContextMenu
                        label={`Actions for ${track.title}`}
                        items={[
                          {
                            id: 'play',
                            label: 'Play now',
                            icon: <PlayIcon width={13} height={13} />,
                            onSelect: () => onPlayTrack(track),
                          },
                          {
                            id: 'play-next',
                            label: 'Play next',
                            icon: <QueueIcon width={14} height={14} />,
                            onSelect: () => onPlayNext(track),
                          },
                          {
                            id: 'add-queue',
                            label: 'Add to queue',
                            icon: <ListPlusIcon width={14} height={14} />,
                            onSelect: () => onAddToQueue(track),
                          },
                        ]}
                      />
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>
      </div>
    </section>
  );
}
