import { useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { PlaylistMosaic } from './ui/TrackArtwork';
import TrackArtwork from './ui/TrackArtwork';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import BlendAvatarStack from './ui/BlendAvatarStack';
import SuggestionShelf from './SuggestionShelf';
import {
  AlertIcon,
  CloseIcon,
  ListPlusIcon,
  PlayIcon,
  QueueIcon,
  RefreshIcon,
  ShuffleIcon,
  SignalBars,
  SparkIcon,
  SyncIcon,
  TrashIcon,
} from './ui/Icons';
import {
  displayArtists,
  formatCatalogDuration,
  formatCount,
  formatLongDuration,
  playlistTypeLabel,
} from '../lib/format';
import { buildStatsKey } from '../lib/listeningOccurrence';
import { normalizeBlendMembers } from '../lib/blendMembers';
import {
  resolvePostRemovalFocusTarget,
  shouldAnimateConfirmedRemoval,
} from '../lib/playlistRowExit';

const ROW_TRANSITION = {
  duration: 0.26,
  ease: [0.22, 1, 0.36, 1],
};

export default function PlaylistView({
  playlist,
  loading,
  error,
  isShuffled,
  activeTrackId,
  onPlayTrack,
  onPlayAll,
  onPlayAllShuffled,
  onPlayNext,
  onAddToQueue,
  onOpenCredits,
  onSmartShuffle,
  onRefresh,
  onExport,
  onRemoveTrack,
  removingTrackIds,
  lastConfirmedTrackRemoval = null,
  actionError,
  onDismissActionError,
  onSelectArtist,
  onBackToLibrary,
  authToken = '',
  accountScope = '',
  onRequireAuth,
  onLikeError,
  statsByKey = {},
  queueTracks = [],
  queueRevision = 0,
  onRegisterVisibleTracks,
  onAddTrackToPlaylist,
}) {
  const reduceMotion = useReducedMotion();
  const [exitingRow, setExitingRow] = useState(null); // { track, index, key }
  const prevSnapshotRef = useRef({ playlistId: null, tracks: [] });
  const exitTimerRef = useRef(0);
  const exitSeqRef = useRef(0);
  const rowFocusRefs = useRef(new Map());
  const headingRef = useRef(null);
  const listWrapRef = useRef(null);
  const pendingFocusTargetRef = useRef(null);
  const handledRemovalSeqRef = useRef(0);

  const playlistId = playlist?.playlist_id ?? null;
  const playlistTracks = playlist?.tracks || [];

  const clearExitingRow = () => {
    if (exitTimerRef.current) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = 0;
    }
    setExitingRow(null);
  };

  useEffect(() => {
    if (reduceMotion) clearExitingRow();
  }, [reduceMotion]);

  useEffect(() => () => {
    if (exitTimerRef.current) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = 0;
    }
  }, []);

  useEffect(() => {
    const prev = prevSnapshotRef.current;
    prevSnapshotRef.current = { playlistId, tracks: playlistTracks };

    const isNewConfirmation =
      lastConfirmedTrackRemoval &&
      lastConfirmedTrackRemoval.seq != null &&
      lastConfirmedTrackRemoval.seq !== handledRemovalSeqRef.current;

    if (!playlistId || String(prev.playlistId) !== String(playlistId) || isShuffled) {
      clearExitingRow();
      return;
    }

    if (isNewConfirmation && String(lastConfirmedTrackRemoval.playlistId) === String(playlistId)) {
      handledRemovalSeqRef.current = lastConfirmedTrackRemoval.seq;
      const targetId = String(lastConfirmedTrackRemoval.trackId);
      const removedIndex = prev.tracks.findIndex(
        (t) => t?.master_track_id != null && String(t.master_track_id) === targetId
      );
      if (removedIndex >= 0) {
        const focusTarget = resolvePostRemovalFocusTarget({
          remainingTracks: playlistTracks,
          removedIndex,
        });
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const lostFocus = !activeEl || activeEl === document.body || activeEl === document.documentElement;
        const wasInsideRemoved =
          activeEl && rowFocusRefs.current.get(targetId)?.contains?.(activeEl);
        if (lostFocus || wasInsideRemoved || (listWrapRef.current && listWrapRef.current.contains(activeEl))) {
          pendingFocusTargetRef.current = focusTarget;
        }
      }

      const decision = shouldAnimateConfirmedRemoval({
        prevPlaylistId: prev.playlistId,
        nextPlaylistId: playlistId,
        prevTracks: prev.tracks,
        nextTracks: playlistTracks,
        confirmedRemoval: lastConfirmedTrackRemoval,
        isShuffled,
        reduceMotion,
      });

      if (decision.animate && decision.removedTrack) {
        if (exitTimerRef.current) window.clearTimeout(exitTimerRef.current);
        const key = `exit-${lastConfirmedTrackRemoval.seq}-${++exitSeqRef.current}-${decision.removedTrack.master_track_id}`;
        setExitingRow({
          track: decision.removedTrack,
          index: decision.removedIndex,
          key,
        });
        exitTimerRef.current = window.setTimeout(() => {
          setExitingRow((curr) => (curr?.key === key ? null : curr));
          exitTimerRef.current = 0;
        }, 240);
      } else {
        clearExitingRow();
      }
    } else if (exitingRow && prev.tracks.length !== playlistTracks.length) {
      clearExitingRow();
    }
  }, [playlistId, playlistTracks, lastConfirmedTrackRemoval, isShuffled, reduceMotion]);

  useEffect(() => {
    const focusTarget = pendingFocusTargetRef.current;
    if (!focusTarget) return;
    pendingFocusTargetRef.current = null;
    window.requestAnimationFrame(() => {
      if (focusTarget.type === 'track' && focusTarget.trackId != null) {
        const el = rowFocusRefs.current.get(String(focusTarget.trackId));
        if (el && typeof el.focus === 'function') {
          el.focus();
          return;
        }
      }
      headingRef.current?.focus?.();
    });
  }, [playlistTracks.length, playlistId]);

  if (loading && !playlist) {
    return (
      <div className="center-inner">
        <div className="state-block" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p className="state-text">Loading playlist tracks…</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="center-inner">
        <div className="state-block" role="alert">
          <span className="state-icon">
            <AlertIcon />
          </span>
          <h1 className="state-title">Could not open playlist</h1>
          <p className="state-error-text">{error}</p>
          <div className="state-actions">
            <button type="button" onClick={onRefresh} className="btn btn-primary btn-sm">
              Try again
            </button>
            <button type="button" onClick={onBackToLibrary} className="btn btn-secondary btn-sm">
              Back to library
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!playlist) {
    return (
      <div className="center-inner">
        <div className="state-block">
          <span className="state-icon">
            <SparkIcon />
          </span>
          <h1 className="state-title">Select a playlist</h1>
          <p className="state-text">
            Choose a playlist from Your Library to view its tracks, run Smart Shuffle, or play all tracks.
          </p>
        </div>
      </div>
    );
  }

  const tracks = playlist.tracks || [];
  const blendInfo = playlist.playlist_type === 'Blend' ? normalizeBlendMembers(playlist) : null;
  const hasBlendMembers = Boolean(blendInfo && blendInfo.members.length > 0);
  const canEdit =
    playlist.user_permission === 'Owner' || playlist.user_permission === 'Editor';
  const pendingSet = removingTrackIds instanceof Set
    ? removingTrackIds
    : new Set(removingTrackIds || []);

  const displayItems = tracks.map((track, trackIndex) => ({
    kind: 'track',
    track,
    trackIndex,
    key: String(track.master_track_id),
  }));
  if (exitingRow && !reduceMotion && !isShuffled) {
    const insertAt = Math.max(0, Math.min(exitingRow.index, displayItems.length));
    displayItems.splice(insertAt, 0, {
      kind: 'exiting',
      track: exitingRow.track,
      trackIndex: exitingRow.index,
      key: exitingRow.key,
    });
  }

  return (
    <section id="playlist-detail" aria-labelledby="playlist-detail-title" className="center-inner playlist-hero-wash">
      <div className="playlist-split">
        <aside className="playlist-split-aside">
          <PlaylistMosaic
            tracks={tracks}
            title={playlist.title}
            owner={playlist.owner_username || playlist.playlist_type}
            coverArtUrl={playlist.cover_art_url}
            size={210}
          />

          <p className="view-kicker mt-4">{playlistTypeLabel(playlist)}</p>
          <h1 ref={headingRef} id="playlist-detail-title" tabIndex={-1} className="playlist-split-title">
            {playlist.title}
          </h1>
          {hasBlendMembers ? (
            <div className="mt-2">
              <BlendAvatarStack playlist={playlist} interactive />
            </div>
          ) : playlist.owner_username ? (
            <p className="text-xs font-semibold text-secondary mt-1">
              {playlist.owner_username}
            </p>
          ) : null}
          {playlist.description && (
            <p className="playlist-split-desc">{playlist.description}</p>
          )}
          <p className="text-xs text-muted mt-2 tabular">
            {formatCount(tracks.length || playlist.track_count)} track
            {Number(tracks.length || playlist.track_count) === 1 ? '' : 's'}
            {playlist.total_duration_seconds
              ? ` · ${formatLongDuration(playlist.total_duration_seconds)}`
              : ''}
            {' · '}
            {isShuffled ? 'Smart shuffled' : 'Playlist order'}
          </p>
          <p className="visually-hidden" role="status" aria-live="polite">
            {isShuffled ? 'Playlist reordered with Smart Shuffle.' : ''}
          </p>

          <div className="playlist-split-actions">
            <button
              type="button"
              onClick={() => onPlayAll(tracks)}
              disabled={loading || tracks.length === 0}
              className="play-all-circle"
            >
              <PlayIcon width={15} height={15} />
              Play all
            </button>

            <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
              {onPlayAllShuffled && (
                <button
                  type="button"
                  onClick={() => onPlayAllShuffled(tracks)}
                  disabled={loading || tracks.length === 0}
                  className="btn btn-secondary btn-sm"
                >
                  <ShuffleIcon width={14} height={14} />
                  Shuffle
                </button>
              )}
              <button
                type="button"
                onClick={onSmartShuffle}
                disabled={loading || tracks.length === 0}
                className="btn btn-secondary btn-sm"
              >
                <SparkIcon width={13} height={13} />
                {isShuffled ? 'Reshuffle' : 'Smart shuffle'}
              </button>

              <button
                type="button"
                onClick={() => onExport(playlist.playlist_id)}
                className="btn btn-secondary btn-sm"
              >
                <SyncIcon width={13} height={13} />
                Export
              </button>

              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                className="icon-btn icon-btn-sm"
                aria-label="Refresh playlist"
                title="Refresh playlist"
              >
                <RefreshIcon width={14} height={14} />
              </button>
            </div>
          </div>
        </aside>

        <div className="playlist-split-main">
          {actionError && (
            <div className="alert alert-error mb-3 flex items-start justify-between gap-2" role="alert">
              <span>{actionError}</span>
              {onDismissActionError && (
                <button
                  type="button"
                  onClick={onDismissActionError}
                  className="icon-btn icon-btn-sm"
                  aria-label="Dismiss error"
                >
                  <CloseIcon width={13} height={13} />
                </button>
              )}
            </div>
          )}

          {tracks.length === 0 && !exitingRow ? (
            <div className="state-block">
              <h2 className="state-title">No tracks yet</h2>
              <p className="state-text">This playlist doesn&apos;t have any tracks in it yet.</p>
            </div>
          ) : (
            <div ref={listWrapRef} className="track-table-wrap">
              <ol aria-label={`Tracks in ${playlist.title}`}>
                {displayItems.map((entry) => {
                  const { track, trackIndex } = entry;
                  const artists = displayArtists(track.artists);
                  if (entry.kind === 'exiting') {
                    return (
                      <motion.li
                        key={entry.key}
                        layout={false}
                        aria-hidden="true"
                        inert
                        className="track-row playlist-split-row is-exiting"
                        initial={{ opacity: 1, height: 'auto' }}
                        animate={{ opacity: 0, height: 0, paddingTop: 0, paddingBottom: 0 }}
                        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                        style={{ overflow: 'hidden', pointerEvents: 'none' }}
                        onAnimationComplete={() => {
                          if (exitTimerRef.current) {
                            window.clearTimeout(exitTimerRef.current);
                            exitTimerRef.current = 0;
                          }
                          setExitingRow((curr) => (curr?.key === entry.key ? null : curr));
                        }}
                      >
                        <div className="track-index-cell">
                          <span className="track-index" aria-hidden="true">{trackIndex + 1}</span>
                        </div>
                        <div className="track-main">
                          <TrackArtwork
                            src={track.cover_art_url}
                            title={track.title}
                            artists={artists}
                            size={40}
                          />
                          <div className="min-w-0">
                            <div className="track-title-line">
                              <span className="track-title-btn">{track.title}</span>
                            </div>
                            <p className="track-sub">{artists}</p>
                          </div>
                        </div>
                        <span className="track-time">{formatCatalogDuration(track.duration_seconds, '—')}</span>
                        <div className="flex items-center justify-end gap-0.5">
                          <button type="button" disabled tabIndex={-1} className="icon-btn icon-btn-sm" aria-hidden="true" />
                        </div>
                      </motion.li>
                    );
                  }

                  const isActive = track.master_track_id === activeTrackId;
                  const removeKey = `${playlist.playlist_id}:${track.master_track_id}`;
                  const isRemoving = pendingSet.has(removeKey);
                  const primaryArtist = artists.split(',')[0].trim();
                  const statsKey = buildStatsKey(track);
                  const stats = statsKey ? statsByKey[statsKey] : null;
                  const menuItems = [
                    {
                      id: 'play',
                      label: isActive ? 'Play again' : 'Play now',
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
                  ];
                  if (onOpenCredits) {
                    menuItems.push({
                      id: 'credits',
                      label: 'Song credits',
                      icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>,
                      onSelect: () => onOpenCredits(track),
                    });
                  }
                  if (canEdit && onRemoveTrack) {
                    menuItems.push({
                      id: 'remove-from-playlist',
                      label: isRemoving ? 'Removing…' : 'Remove from playlist',
                      icon: <TrashIcon width={14} height={14} />,
                      danger: true,
                      disabled: isRemoving,
                      onSelect: () => onRemoveTrack(playlist.playlist_id, track),
                    });
                  }
                  return (
                    <motion.li
                      layout={reduceMotion ? false : 'position'}
                      transition={reduceMotion ? { duration: 0 } : ROW_TRANSITION}
                      key={track.master_track_id}
                      aria-busy={isRemoving || undefined}
                      className={`track-row playlist-split-row ${isActive ? 'is-active' : ''}`}
                      style={isRemoving ? { opacity: 0.55 } : undefined}
                    >
                      <div className="track-index-cell">
                        {isActive ? (
                          <SignalBars />
                        ) : (
                          <span className="track-index" aria-hidden="true">
                            {trackIndex + 1}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => onPlayTrack(track)}
                          className="track-hover-play"
                          aria-label={`Play ${track.title} by ${artists}`}
                        >
                          <PlayIcon />
                        </button>
                      </div>

                      <div className="track-main">
                        <TrackArtwork
                          src={track.cover_art_url}
                          title={track.title}
                          artists={artists}
                          size={40}
                          active={isActive}
                        />
                        <div className="min-w-0">
                          <div className="track-title-line">
                            <button
                              ref={(el) => {
                                const idKey = String(track.master_track_id);
                                if (el) rowFocusRefs.current.set(idKey, el);
                                else rowFocusRefs.current.delete(idKey);
                              }}
                              type="button"
                              onClick={() => onPlayTrack(track)}
                              className="track-title-btn"
                            >
                              {track.title}
                            </button>
                            {isActive && <span className="badge badge-signal">Playing</span>}
                          </div>
                          <p className="track-sub">
                            {primaryArtist !== 'Unknown artist' && onSelectArtist ? (
                              <button
                                type="button"
                                onClick={() => onSelectArtist(primaryArtist)}
                                className="track-artist-link"
                              >
                                {artists}
                              </button>
                            ) : (
                              artists
                            )}
                            {track.genre_name ? ` · ${track.genre_name}` : ''}
                          </p>
                          {stats && (
                            <div className="mt-1">
                              <TrackStatsBadge stats={stats} compact />
                            </div>
                          )}
                        </div>
                      </div>

                      <span className="track-time">{formatCatalogDuration(track.duration_seconds, '—')}</span>

                      <div className="flex items-center justify-end gap-0.5">
                        <LikeButton
                          track={track}
                          authToken={authToken}
                          onRequireAuth={onRequireAuth}
                          onError={onLikeError}
                        />
                        <ContextMenu
                          label={`Actions for ${track.title}`}
                          items={menuItems}
                        />
                      </div>
                    </motion.li>
                  );
                })}
              </ol>
            </div>
          )}

          <SuggestionShelf
            surface={playlist.playlist_type === 'Blend' ? 'blend' : 'playlist'}
            playlistId={playlist.playlist_id}
            seed={tracks[tracks.length - 1] || tracks[0] || null}
            excludeTracks={[...tracks, ...queueTracks]}
            queueTracks={queueTracks}
            limit={10}
            variant="grid"
            title={playlist.playlist_type === 'Blend' ? 'Blend additions' : 'Recommended for this playlist'}
            subtitle="Excludes tracks already in this playlist and your queue"
            token={authToken}
            accountScope={accountScope}
            queueRevision={queueRevision}
            statsByKey={statsByKey}
            onRegisterVisibleTracks={onRegisterVisibleTracks}
            onPlayTrack={onPlayTrack}
            onPlayNext={onPlayNext}
            onAddToQueue={onAddToQueue}
            onAddToPlaylist={canEdit && onAddTrackToPlaylist ? (t) => onAddTrackToPlaylist(t, playlist.playlist_id) : undefined}
            addToPlaylistLabel={canEdit ? `Add to ${playlist.title}` : 'Add to playlist'}
            onOpenCredits={onOpenCredits}
            onRequireAuth={onRequireAuth}
            onLikeError={onLikeError}
          />
        </div>
      </div>
    </section>
  );
}
