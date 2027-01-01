import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  measureIndicatorRect,
  shouldAnimateIndicator,
} from '../src/lib/travelingIndicator.js';
import {
  computeQueueDragTilt,
  isTiltEligiblePointer,
  MAX_QUEUE_DRAG_TILT_DEG,
} from '../src/lib/queueDragTilt.js';
import { shouldTriggerLikeBurst } from '../src/lib/likeBurst.js';
import { resolveCounterTransition } from '../src/lib/counterMotion.js';
import {
  getMemberInitials,
  getMemberTone,
  normalizeBlendMembers,
} from '../src/lib/blendMembers.js';
import {
  resolvePostRemovalFocusTarget,
  shouldAnimateConfirmedRemoval,
} from '../src/lib/playlistRowExit.js';
import { deriveAccordionPanelState } from '../src/lib/accordionMotion.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFile(path.join(root, file), 'utf8');

test('Phase 26: travelingIndicator measures safely and animates only on user selection after mount', () => {
  const container = {
    scrollLeft: 40,
    scrollTop: 0,
    getBoundingClientRect: () => ({ left: 100, top: 20, width: 300, height: 40 }),
  };

  // Direct offsetParent match uses offset metrics (scrolls naturally with container)
  const sameParentEl = {
    offsetParent: container,
    offsetLeft: 84,
    offsetTop: 4,
    offsetWidth: 72,
    offsetHeight: 32,
  };
  assert.deepEqual(measureIndicatorRect(container, sameParentEl), {
    left: 84,
    top: 4,
    width: 72,
    height: 32,
  });

  // Fallback uses rect delta + scroll offset when offsetParent differs
  const differentParentEl = {
    offsetParent: {},
    getBoundingClientRect: () => ({ left: 150, top: 26, width: 64, height: 28 }),
  };
  assert.deepEqual(measureIndicatorRect(container, differentParentEl), {
    left: 90,
    top: 6,
    width: 64,
    height: 28,
  });

  // Unmeasured / zero-sized / missing nodes return null
  assert.equal(measureIndicatorRect(null, sameParentEl), null);
  assert.equal(measureIndicatorRect(container, null), null);
  assert.equal(measureIndicatorRect(container, { offsetParent: container, offsetLeft: 0, offsetTop: 0, offsetWidth: 0, offsetHeight: 28 }), null);

  // Animation gating
  assert.equal(shouldAnimateIndicator({ prevKey: 'all', nextKey: 'Blend', hasMeasured: true, reduceMotion: false, reason: 'selection' }), true);
  assert.equal(shouldAnimateIndicator({ prevKey: null, nextKey: 'all', hasMeasured: true, reduceMotion: false, reason: 'selection' }), false);
  assert.equal(shouldAnimateIndicator({ prevKey: 'all', nextKey: 'Blend', hasMeasured: false, reduceMotion: false, reason: 'selection' }), false);
  assert.equal(shouldAnimateIndicator({ prevKey: 'all', nextKey: 'Blend', hasMeasured: true, reduceMotion: true, reason: 'selection' }), false);
  assert.equal(shouldAnimateIndicator({ prevKey: 'all', nextKey: 'Blend', hasMeasured: true, reduceMotion: false, reason: 'resize' }), false);
  assert.equal(shouldAnimateIndicator({ prevKey: 'all', nextKey: 'Blend', hasMeasured: true, reduceMotion: false, reason: 'mount' }), false);
  assert.equal(shouldAnimateIndicator({ prevKey: 'all', nextKey: 'all', hasMeasured: true, reduceMotion: false, reason: 'selection' }), false);
});

test('Phase 26: queueDragTilt enforces mouse/pen only, <= 3deg clamp, damping, and reduced-motion zero', () => {
  assert.equal(MAX_QUEUE_DRAG_TILT_DEG, 3);
  assert.equal(isTiltEligiblePointer('mouse'), true);
  assert.equal(isTiltEligiblePointer('pen'), true);
  assert.equal(isTiltEligiblePointer('touch'), false);
  assert.equal(isTiltEligiblePointer(''), false);

  assert.equal(computeQueueDragTilt({ deltaY: 120, deltaTimeMs: 10, pointerType: 'touch', reduceMotion: false }), 0);
  assert.equal(computeQueueDragTilt({ deltaY: 120, deltaTimeMs: 10, pointerType: 'mouse', reduceMotion: true }), 0);

  const downTilt = computeQueueDragTilt({ deltaY: 500, deltaTimeMs: 16, pointerType: 'mouse', reduceMotion: false, prevTiltDeg: 0 });
  assert.ok(downTilt > 0 && downTilt <= 3);

  const upTilt = computeQueueDragTilt({ deltaY: -500, deltaTimeMs: 16, pointerType: 'pen', reduceMotion: false, prevTiltDeg: 0 });
  assert.ok(upTilt < 0 && upTilt >= -3);

  // Max clamp stays strictly within [-3, 3] even starting from extreme prevTiltDeg
  assert.ok(computeQueueDragTilt({ deltaY: 10000, deltaTimeMs: 8, pointerType: 'mouse', prevTiltDeg: 3 }) <= 3);
  assert.ok(computeQueueDragTilt({ deltaY: -10000, deltaTimeMs: 8, pointerType: 'mouse', prevTiltDeg: -3 }) >= -3);

  // Tiny movement snaps cleanly to 0
  assert.equal(computeQueueDragTilt({ deltaY: 0.1, deltaTimeMs: 100, pointerType: 'mouse', prevTiltDeg: 0 }), 0);
  assert.equal(computeQueueDragTilt({ deltaY: 0, deltaTimeMs: 0, pointerType: 'mouse', prevTiltDeg: 0.1 }), 0);
});

test('Phase 26: likeBurst triggers only on accepted optimistic unliked->liked clicks with auth and motion enabled', () => {
  assert.equal(shouldTriggerLikeBurst({ wasLiked: false, hasAuthToken: true, isPending: false, reduceMotion: false, acceptedOptimistically: true }), true);
  assert.equal(shouldTriggerLikeBurst({ wasLiked: true, hasAuthToken: true, isPending: false, reduceMotion: false, acceptedOptimistically: true }), false);
  assert.equal(shouldTriggerLikeBurst({ wasLiked: false, hasAuthToken: false, isPending: false, reduceMotion: false, acceptedOptimistically: true }), false);
  assert.equal(shouldTriggerLikeBurst({ wasLiked: false, hasAuthToken: true, isPending: true, reduceMotion: false, acceptedOptimistically: true }), false);
  assert.equal(shouldTriggerLikeBurst({ wasLiked: false, hasAuthToken: true, isPending: false, reduceMotion: true, acceptedOptimistically: true }), false);
  assert.equal(shouldTriggerLikeBurst({ wasLiked: false, hasAuthToken: true, isPending: false, reduceMotion: false, acceptedOptimistically: false }), false);
});

test('Phase 26: counterMotion reports direction only on post-mount finite value changes', () => {
  assert.deepEqual(resolveCounterTransition({ prevValue: 0, nextValue: 10, hasMounted: false, reduceMotion: false }), { animate: false, direction: 'none' });
  assert.deepEqual(resolveCounterTransition({ prevValue: 10, nextValue: 20, hasMounted: true, reduceMotion: true }), { animate: false, direction: 'none' });
  assert.deepEqual(resolveCounterTransition({ prevValue: 10, nextValue: 10, hasMounted: true, reduceMotion: false }), { animate: false, direction: 'none' });
  assert.deepEqual(resolveCounterTransition({ prevValue: 10, nextValue: Number.NaN, hasMounted: true, reduceMotion: false }), { animate: false, direction: 'none' });
  assert.deepEqual(resolveCounterTransition({ prevValue: 10, nextValue: 25, hasMounted: true, reduceMotion: false }), { animate: true, direction: 'up' });
  assert.deepEqual(resolveCounterTransition({ prevValue: 25, nextValue: 10, hasMounted: true, reduceMotion: false }), { animate: true, direction: 'down' });
});

test('Phase 26: blendMembers uses only real validated blend_members and produces deterministic initials/tones', () => {
  assert.equal(getMemberInitials('ali_dev'), 'AD');
  assert.equal(getMemberInitials('sara'), 'SA');
  assert.equal(getMemberInitials('  '), '?');
  assert.equal(getMemberTone(7, 'ali'), getMemberTone(7, 'other'));
  assert.match(getMemberTone(7, 'ali'), /^blend-tone-/);

  const normalized = normalizeBlendMembers({
    blend_members: [
      { user_id: 1, username: 'ali_dev' },
      { user_id: 1, username: 'ali_duplicate' },
      { user_id: 0, username: 'invalid_zero' },
      { user_id: 2, username: '   ' },
      { user_id: 3, username: 'sara' },
      { user_id: 4, username: 'omar.khan' },
      { user_id: 5, username: 'nina' },
    ],
  }, { maxVisible: 3 });

  assert.equal(normalized.members.length, 4);
  assert.equal(normalized.visible.length, 3);
  assert.equal(normalized.overflowCount, 1);
  assert.deepEqual(normalized.visible.map((m) => m.initials), ['AD', 'SA', 'OK']);
  assert.equal(normalized.accessibleLabel, 'Blend members: ali_dev, sara, omar.khan, nina');

  const empty = normalizeBlendMembers({ owner_username: 'ghost' });
  assert.deepEqual(empty, { members: [], visible: [], overflowCount: 0, accessibleLabel: '' });
});

test('Phase 26: playlistRowExit animates only confirmed single non-shuffled removals and resolves stable focus targets', () => {
  const tracks = [
    { master_track_id: 1, title: 'One' },
    { master_track_id: 2, title: 'Two' },
    { master_track_id: 3, title: 'Three' },
  ];
  const remaining = [tracks[0], tracks[2]];

  const ok = shouldAnimateConfirmedRemoval({
    prevPlaylistId: 10,
    nextPlaylistId: 10,
    prevTracks: tracks,
    nextTracks: remaining,
    confirmedRemoval: { playlistId: 10, trackId: 2, seq: 1 },
    isShuffled: false,
    reduceMotion: false,
  });
  assert.equal(ok.animate, true);
  assert.equal(ok.removedIndex, 1);
  assert.equal(ok.removedTrack.master_track_id, 2);

  // Rejects playlist switch, shuffle, reduced motion, mismatched confirmation, bulk diff, or reorder
  assert.equal(shouldAnimateConfirmedRemoval({ prevPlaylistId: 10, nextPlaylistId: 11, prevTracks: tracks, nextTracks: remaining, confirmedRemoval: { playlistId: 11, trackId: 2 } }).animate, false);
  assert.equal(shouldAnimateConfirmedRemoval({ prevPlaylistId: 10, nextPlaylistId: 10, prevTracks: tracks, nextTracks: remaining, confirmedRemoval: { playlistId: 10, trackId: 2 }, isShuffled: true }).animate, false);
  assert.equal(shouldAnimateConfirmedRemoval({ prevPlaylistId: 10, nextPlaylistId: 10, prevTracks: tracks, nextTracks: remaining, confirmedRemoval: { playlistId: 10, trackId: 2 }, reduceMotion: true }).animate, false);
  assert.equal(shouldAnimateConfirmedRemoval({ prevPlaylistId: 10, nextPlaylistId: 10, prevTracks: tracks, nextTracks: remaining, confirmedRemoval: null }).animate, false);
  assert.equal(shouldAnimateConfirmedRemoval({ prevPlaylistId: 10, nextPlaylistId: 10, prevTracks: tracks, nextTracks: [tracks[0]], confirmedRemoval: { playlistId: 10, trackId: 2 } }).animate, false);
  assert.equal(shouldAnimateConfirmedRemoval({ prevPlaylistId: 10, nextPlaylistId: 10, prevTracks: tracks, nextTracks: [tracks[2], tracks[0]], confirmedRemoval: { playlistId: 10, trackId: 2 } }).animate, false);

  assert.deepEqual(resolvePostRemovalFocusTarget({ remainingTracks: remaining, removedIndex: 1 }), { type: 'track', trackId: 3 });
  assert.deepEqual(resolvePostRemovalFocusTarget({ remainingTracks: remaining, removedIndex: 5 }), { type: 'track', trackId: 3 });
  assert.deepEqual(resolvePostRemovalFocusTarget({ remainingTracks: [], removedIndex: 0 }), { type: 'heading' });
});

test('Phase 26: accordionMotion derives inert, aria-hidden, and reduced-motion zero duration', () => {
  assert.deepEqual(deriveAccordionPanelState({ isOpen: false, reduceMotion: false }), {
    inert: true,
    ariaHidden: true,
    duration: 0.2,
    targetHeight: 0,
    targetOpacity: 0,
  });
  assert.deepEqual(deriveAccordionPanelState({ isOpen: true, reduceMotion: false }), {
    inert: false,
    ariaHidden: false,
    duration: 0.2,
    targetHeight: 'auto',
    targetOpacity: 1,
  });
  assert.deepEqual(deriveAccordionPanelState({ isOpen: false, reduceMotion: true }), {
    inert: true,
    ariaHidden: true,
    duration: 0,
    targetHeight: 0,
    targetOpacity: 0,
  });
});

test('Phase 26: all 11 motion placements and reduced-motion CSS contracts are wired cleanly', async () => {
  const [
    audioPlayer,
    profilePage,
    librarySidebar,
    chartsView,
    artistView,
    searchBar,
    nowPlaying,
    likeButton,
    milestonesPanel,
    trackStatsBadge,
    playlistView,
    songCredits,
    app,
    tokensCss,
    shellCss,
    playerCss,
    profileCss,
    componentsCss,
  ] = await Promise.all([
    read('client/src/components/AudioPlayer.jsx'),
    read('client/src/components/ProfilePage.jsx'),
    read('client/src/components/LibrarySidebar.jsx'),
    read('client/src/components/ChartsView.jsx'),
    read('client/src/components/ArtistView.jsx'),
    read('client/src/components/SearchBar.jsx'),
    read('client/src/components/NowPlayingPanel.jsx'),
    read('client/src/components/ui/LikeButton.jsx'),
    read('client/src/components/MilestonesPanel.jsx'),
    read('client/src/components/ui/TrackStatsBadge.jsx'),
    read('client/src/components/PlaylistView.jsx'),
    read('client/src/components/SongCreditsDialog.jsx'),
    read('client/src/App.jsx'),
    read('client/src/styles/tokens.css'),
    read('client/src/styles/shell.css'),
    read('client/src/styles/player.css'),
    read('client/src/styles/profile.css'),
    read('client/src/styles/components.css'),
  ]);

  // 1a & 1b: toggle squash
  assert.match(audioPlayer, /toggle-squash-icon/);
  assert.match(audioPlayer, /shufflePulse/);
  assert.match(audioPlayer, /repeatPulse/);
  assert.match(profilePage, /role="switch"/);
  assert.match(profilePage, /switch-thumb/);
  assert.match(playerCss, /@keyframes toggle-squash-pop/);
  assert.match(profileCss, /@keyframes switch-thumb-squash/);

  // 2a & 2b: traveling selected background
  assert.match(librarySidebar, /traveling-pill-bg/);
  assert.match(librarySidebar, /has-traveling-indicator/);
  assert.match(profilePage, /profile-tab-indicator/);
  assert.match(profilePage, /has-traveling-indicator/);
  assert.match(shellCss, /\.traveling-pill-bg/);
  assert.match(profileCss, /\.profile-tab-indicator/);

  // 3a & 3b: initial skeleton fades
  assert.match(chartsView, /ChartsSkeleton/);
  assert.match(chartsView, /is-ready-fade/);
  assert.match(artistView, /ArtistTracksSkeleton/);
  assert.match(artistView, /hadLoadingByKeyRef/);
  assert.match(componentsCss, /@keyframes ready-fade-in/);

  // 4: SearchBar focus resize within reserved grid cell
  assert.match(searchBar, /is-expanded/);
  assert.match(shellCss, /grid-template-columns:\s*auto minmax\(0, 1fr\) auto/);
  assert.match(shellCss, /\.shell-header \.search-root/);
  assert.match(shellCss, /max-width:\s*31\.85rem/);

  // 5: queue velocity-based tilt without rotate( in NowPlayingPanel.jsx
  assert.match(nowPlaying, /computeQueueDragTilt/);
  assert.match(nowPlaying, /--queue-drag-tilt/);
  assert.match(nowPlaying, /queue-row-inner/);
  assert.doesNotMatch(nowPlaying, /rotate\(/);
  assert.match(playerCss, /rotate\(var\(--queue-drag-tilt,\s*0deg\)\)/);

  // 6: LikeButton central heart burst
  assert.match(likeButton, /shouldTriggerLikeBurst/);
  assert.match(likeButton, /like-burst-ring/);
  assert.match(componentsCss, /@keyframes like-burst-expand/);

  // 7a & 7b: numeric counter roll/crossfade
  assert.match(milestonesPanel, /<AnimatedCounter value=\{totalXp\}/);
  assert.match(milestonesPanel, /<AnimatedCounter value=\{levelXp\}/);
  assert.match(milestonesPanel, /<AnimatedCounter value=\{nextLevelXp\}/);
  assert.match(trackStatsBadge, /<AnimatedCounter value=\{stats\.local_listens\}/);

  // 8a & 8b: Blend avatar fanout
  assert.match(playlistView, /<BlendAvatarStack playlist=\{playlist\} interactive/);
  assert.match(librarySidebar, /<BlendAvatarStack playlist=\{pl\} rail/);
  assert.match(librarySidebar, /<BlendAvatarStack playlist=\{pl\} maxVisible=\{3\}/);

  // 9: confirmed individual track delete exit collapse
  assert.match(app, /lastConfirmedTrackRemoval/);
  assert.match(app, /confirmedRemovalSeqRef/);
  assert.match(playlistView, /shouldAnimateConfirmedRemoval/);
  assert.match(playlistView, /resolvePostRemovalFocusTarget/);
  assert.match(playlistView, /is-exiting/);

  // 10a & 10b: DisclosureAccordion
  assert.match(profilePage, /<DisclosureAccordion title="Source coverage"/);
  assert.match(songCredits, /<DisclosureAccordion[\s\S]*?title="Source diagnostics"/);

  // Global reduced-motion coverage in tokens.css
  assert.match(tokensCss, /\.queue-row-inner,/);
  assert.match(tokensCss, /\.toggle-squash-icon,/);
  assert.match(tokensCss, /\.switch-thumb,/);
  assert.match(tokensCss, /\.like-burst-ring,/);
  assert.match(tokensCss, /\.animated-counter-ghost/);

  // Reduced-motion static state preservation regressions
  const reducedBlock = tokensCss.slice(tokensCss.indexOf('@media (prefers-reduced-motion: reduce)'));
  const transformNoneRule = reducedBlock.match(/([^{}]+)\{\s*transform:\s*none\s*!important;\s*\}/);
  assert.ok(transformNoneRule, 'reduced-motion transform: none !important rule must exist');
  assert.doesNotMatch(transformNoneRule[1], /\.switch-thumb\b/);
  assert.doesNotMatch(transformNoneRule[1], /\.disclosure-accordion-chevron\b/);
  assert.doesNotMatch(transformNoneRule[1], /\.traveling-pill-bg\b/);
  assert.doesNotMatch(transformNoneRule[1], /\.profile-tab-indicator\b/);
  assert.match(reducedBlock, /\.traveling-pill-bg,\s*\.profile-tab-indicator\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(reducedBlock, /\.sidebar-filters\.has-traveling-indicator\s+\.chip\[aria-pressed="true"\]\s*\{[^}]*background:\s*var\(--color-paper\)/);
  assert.match(reducedBlock, /\.profile-tabs\.has-traveling-indicator\s+\.profile-tab\[aria-current="page"\]\s*\{[^}]*border-bottom-color:\s*var\(--color-signal\)/);
  assert.match(shellCss, /@media\s*\(min-width:\s*1024px\)\s+and\s+\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.shell-header\s+\.search-root\s*\{\s*max-width:\s*31\.85rem;/);
});
