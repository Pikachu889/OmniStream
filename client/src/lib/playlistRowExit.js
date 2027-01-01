export function shouldAnimateConfirmedRemoval({
  prevPlaylistId,
  nextPlaylistId,
  prevTracks,
  nextTracks,
  confirmedRemoval,
  isShuffled = false,
  reduceMotion = false,
} = {}) {
  const none = { animate: false, removedTrack: null, removedIndex: -1 };
  if (reduceMotion || isShuffled) return none;
  if (!confirmedRemoval || confirmedRemoval.trackId == null || confirmedRemoval.playlistId == null) {
    return none;
  }
  if (prevPlaylistId == null || nextPlaylistId == null) return none;
  if (String(prevPlaylistId) !== String(nextPlaylistId)) return none;
  if (String(confirmedRemoval.playlistId) !== String(nextPlaylistId)) return none;
  if (!Array.isArray(prevTracks) || !Array.isArray(nextTracks)) return none;
  if (prevTracks.length - nextTracks.length !== 1) return none;

  const targetId = String(confirmedRemoval.trackId);
  const removedIndex = prevTracks.findIndex(
    (track) => track?.master_track_id != null && String(track.master_track_id) === targetId
  );
  if (removedIndex < 0) return none;

  const stillPresent = nextTracks.some(
    (track) => track?.master_track_id != null && String(track.master_track_id) === targetId
  );
  if (stillPresent) return none;

  // Verify the remaining tracks are unchanged (no concurrent reorder/bulk edit/refresh)
  const expectedRemaining = prevTracks.filter((_, idx) => idx !== removedIndex);
  for (let i = 0; i < expectedRemaining.length; i += 1) {
    if (String(expectedRemaining[i]?.master_track_id) !== String(nextTracks[i]?.master_track_id)) {
      return none;
    }
  }

  return {
    animate: true,
    removedTrack: prevTracks[removedIndex],
    removedIndex,
  };
}

export function resolvePostRemovalFocusTarget({ remainingTracks, removedIndex = 0 } = {}) {
  if (!Array.isArray(remainingTracks) || remainingTracks.length === 0) {
    return { type: 'heading' };
  }
  const safeIdx = Math.max(0, Math.min(Number(removedIndex) || 0, remainingTracks.length - 1));
  const target = remainingTracks[safeIdx];
  if (!target || target.master_track_id == null) {
    return { type: 'heading' };
  }
  return {
    type: 'track',
    trackId: target.master_track_id,
  };
}
