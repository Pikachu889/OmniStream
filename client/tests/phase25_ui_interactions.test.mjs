import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createHoldToConfirmController,
  DEFAULT_HOLD_DURATION_MS,
  DEFAULT_MOVE_TOLERANCE_PX,
} from '../src/lib/holdToConfirm.js';
import {
  damerauLevenshtein,
  extractCoreSearchTokens,
  extractVersionTags,
  filterAndRankTracks,
  foldSearchText,
  MAX_SCANNED_CANDIDATES,
  normalizeSearchText,
  scoreTrackFilterMatch,
} from '../src/lib/trackFilter.js';
import { computeContextMenuPlacement } from '../src/lib/contextMenuPosition.js';
import {
  clearCorrectedFieldError,
  deriveUploadProgressState,
  isValidEmailAddress,
  isSpotifyHistoryImportResult,
  normalizeSixDigitCode,
  validateEmailChangeCode,
  validateEmailChangeRequest,
  validatePlaylistTitle,
} from '../src/lib/formValidation.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFile(path.join(root, file), 'utf8');

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      tasks.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    get activeCount() {
      return tasks.size;
    },
    fireAll() {
      const entries = [...tasks.entries()];
      tasks.clear();
      for (const [, { fn }] of entries) fn();
    },
  };
}

test('Phase 25: holdToConfirm completes once for 700ms pointer/Space/Enter hold and suppresses ghost clicks', () => {
  assert.equal(DEFAULT_HOLD_DURATION_MS, 700);
  assert.equal(DEFAULT_MOVE_TOLERANCE_PX, 12);

  // Pointer hold completes once and blocks trailing ghost click
  {
    const timers = createFakeTimers();
    const confirms = [];
    const ctrl = createHoldToConfirmController({
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      onConfirm: (meta) => confirms.push(meta),
    });

    assert.equal(ctrl.pointerDown({ button: 0, pointerId: 1, clientX: 100, clientY: 100 }), true);
    assert.equal(ctrl.getState().status, 'holding');
    assert.equal(ctrl.getState().suppressNextClick, true);
    timers.fireAll();
    assert.equal(confirms.length, 1);
    assert.equal(confirms[0].method, 'pointer');

    // Trailing release + ghost click must NOT double-fire
    ctrl.pointerUp({ pointerId: 1 });
    let prevented = false;
    assert.equal(ctrl.click({ preventDefault() { prevented = true; } }), false);
    assert.equal(prevented, true);
    assert.equal(confirms.length, 1);
  }

  // Keyboard Space & Enter hold ignore repeat and suppress trailing synthetic click
  for (const key of [' ', 'Enter']) {
    const timers = createFakeTimers();
    const confirms = [];
    const ctrl = createHoldToConfirmController({
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      onConfirm: (meta) => confirms.push(meta),
    });

    assert.equal(ctrl.keyDown({ key, repeat: true, preventDefault() {} }), false);
    assert.equal(timers.activeCount, 0);

    let prevented = false;
    assert.equal(ctrl.keyDown({ key, repeat: false, preventDefault() { prevented = true; } }), true);
    assert.equal(prevented, true);
    assert.equal(ctrl.keyDown({ key, repeat: true, preventDefault() {} }), false);
    timers.fireAll();
    assert.equal(confirms.length, 1);
    assert.equal(confirms[0].method, 'keyboard');

    ctrl.keyUp({ key });
    assert.equal(ctrl.click({ preventDefault() {} }), false);
    assert.equal(confirms.length, 1);
  }

  // Bare screenreader / AT click completes once when no gesture preceded it
  {
    const confirms = [];
    const ctrl = createHoldToConfirmController({ onConfirm: (meta) => confirms.push(meta) });
    assert.equal(ctrl.click({ preventDefault() {} }), true);
    assert.equal(confirms.length, 1);
    assert.equal(confirms[0].method, 'click');
    assert.equal(ctrl.click({ preventDefault() {} }), false);
    assert.equal(confirms.length, 1);
  }

  // Explicit no-timing confirm completes once via the same guarded path
  {
    const confirms = [];
    const ctrl = createHoldToConfirmController({ onConfirm: (meta) => confirms.push(meta) });
    assert.equal(ctrl.confirmExplicit(), true);
    assert.equal(confirms.length, 1);
    assert.equal(confirms[0].method, 'explicit');
    assert.equal(ctrl.confirmExplicit(), false);
    assert.equal(confirms.length, 1);
  }
});

test('Phase 25: holdToConfirm cancels cleanly on every interrupt condition without completing', () => {
  const cases = [
    ['short pointerup + ghost click suppressed', (ctrl) => {
      ctrl.pointerDown({ button: 0, pointerId: 1, clientX: 50, clientY: 50 });
      ctrl.pointerUp({ pointerId: 1 });
      assert.equal(ctrl.click({ preventDefault() {} }), false, 'short release must block ghost click');
    }],
    ['movement > 12px', (ctrl) => {
      ctrl.pointerDown({ button: 0, pointerId: 1, clientX: 50, clientY: 50 });
      ctrl.pointerMove({ pointerId: 1, clientX: 63, clientY: 50 });
    }],
    ['pointercancel', (ctrl) => {
      ctrl.pointerDown({ button: 0, pointerId: 1, clientX: 50, clientY: 50 });
      ctrl.pointerCancel({ pointerId: 1 });
    }],
    ['lostpointercapture', (ctrl) => {
      ctrl.pointerDown({ button: 0, pointerId: 1, clientX: 50, clientY: 50 });
      ctrl.lostPointerCapture({ pointerId: 1 });
    }],
    ['early keyup', (ctrl) => {
      ctrl.keyDown({ key: ' ', repeat: false, preventDefault() {} });
      ctrl.keyUp({ key: ' ' });
    }],
    ['escape', (ctrl) => {
      ctrl.keyDown({ key: 'Enter', repeat: false, preventDefault() {} });
      ctrl.keyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    }],
    ['blur', (ctrl) => {
      ctrl.pointerDown({ button: 0, pointerId: 1, clientX: 50, clientY: 50 });
      ctrl.blur();
    }],
    ['disable', (ctrl) => {
      ctrl.pointerDown({ button: 0, pointerId: 1, clientX: 50, clientY: 50 });
      ctrl.setDisabled(true);
    }],
    ['dispose/unmount', (ctrl) => {
      ctrl.pointerDown({ button: 0, pointerId: 1, clientX: 50, clientY: 50 });
      ctrl.dispose();
    }],
    ['resetKey switch', (ctrl) => {
      ctrl.pointerDown({ button: 0, pointerId: 1, clientX: 50, clientY: 50 });
      ctrl.setResetKey('tok2:YouTube');
    }],
  ];

  for (const [label, run] of cases) {
    const timers = createFakeTimers();
    const confirms = [];
    const cancels = [];
    const ctrl = createHoldToConfirmController({
      resetKey: 'tok1:Spotify',
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      onConfirm: () => confirms.push(true),
      onCancel: (info) => cancels.push(info),
    });

    run(ctrl);
    timers.fireAll();
    assert.equal(confirms.length, 0, `${label} must not confirm`);
    assert.equal(cancels.length >= 1, true, `${label} must emit cancel`);
    assert.equal(timers.activeCount, 0, `${label} must clear timer`);
  }

  // Movement <= 12px must NOT cancel
  {
    const timers = createFakeTimers();
    const confirms = [];
    const ctrl = createHoldToConfirmController({
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      onConfirm: () => confirms.push(true),
    });
    ctrl.pointerDown({ button: 0, pointerId: 2, clientX: 10, clientY: 10 });
    ctrl.pointerMove({ pointerId: 2, clientX: 22, clientY: 10 });
    assert.equal(ctrl.getState().status, 'holding');
    timers.fireAll();
    assert.equal(confirms.length, 1);
  }
});

test('Phase 25: HoldToConfirm and AccountDataModal preserve safeguards without inventing playlist delete UI', async () => {
  const [holdSrc, accountSrc] = await Promise.all([
    read('client/src/components/ui/HoldToConfirm.jsx'),
    read('client/src/components/AccountDataModal.jsx'),
  ]);

  assert.match(holdSrc, /Confirm without holding/);
  assert.match(holdSrc, /role="status"/);
  assert.match(holdSrc, /aria-describedby=\{hintId\}/);
  assert.match(holdSrc, /setPointerCapture/);
  assert.match(holdSrc, /onLostPointerCapture/);
  assert.match(holdSrc, /hold-confirm-progress/);
  assert.match(holdSrc, /useReducedMotion/);
  assert.match(holdSrc, /from '\.\.\/\.\.\/lib\/overlayStack'/);
  assert.match(holdSrc, /registerOverlay\(holdOverlayId\)/);
  assert.match(holdSrc, /isTopOverlay\(holdOverlayId\)/);
  assert.match(holdSrc, /getOverlayStackSize\(\) > 0/);
  assert.match(holdSrc, /document\.addEventListener\('keydown', handleHoldKeyDown, true\)/);
  assert.match(holdSrc, /document\.removeEventListener\('keydown', handleHoldKeyDown, true\)/);
  assert.match(holdSrc, /controllerRef\.current\?\.cancel\('escape'\)/);
  assert.match(holdSrc, /unregister\(\)/);

  assert.match(accountSrc, /confirmingPlatform/);
  assert.match(accountSrc, /HoldToConfirm/);
  assert.match(accountSrc, /disconnectTriggerRefs/);
  assert.match(accountSrc, /RemoveListeningHistory/);
  assert.match(accountSrc, /deleteImportedAccountData/);
  assert.match(accountSrc, /deletePhrase !== 'DELETE'/);
  assert.doesNotMatch(accountSrc, /deletePlaylist/i);
});

test('Phase 25: trackFilter handles Unicode, punctuation, feat/ft, bounded typos, and version-aware ranking', () => {
  // Unicode & diacritics folding + non-Latin preserved
  assert.equal(foldSearchText('Café Bjørk Łódź Straße Cœur'), 'cafe bjork lodz strasse coeur');
  assert.equal(foldSearchText('東京 ナイト'), '東京 ナイト');
  assert.equal(foldSearchText('Кино Ночь'), 'кино ночь');
  assert.equal(foldSearchText('が'), 'が');
  assert.equal(foldSearchText('か\u3099'), 'が');
  assert.equal(foldSearchText('東京バンド'), '東京バンド');
  assert.equal(normalizeSearchText('東京バンド'), '東京バンド');
  assert.equal(normalizeSearchText('東京ハ\u3099ント\u3099'), '東京バンド');
  assert.equal(normalizeSearchText('が'), 'が');
  assert.equal(normalizeSearchText('か\u3099'), 'が');
  assert.equal(normalizeSearchText('か\u3099 feat. は\u3099'), 'が feat ば');
  assert.equal(normalizeSearchText('क\u094dष'), 'क\u094dष');
  assert.equal(normalizeSearchText("Don't Stop (feat. Drake)"), 'dont stop feat drake');
  assert.equal(normalizeSearchText('Song ft. Artist'), 'song feat artist');
  assert.equal(normalizeSearchText('Song featuring Artist'), 'song feat artist');
  assert.deepEqual(extractCoreSearchTokens('Song (feat. Drake)'), ['song', 'drake']);
  assert.deepEqual(extractCoreSearchTokens('Song ft. Drake'), ['song', 'drake']);
  assert.deepEqual(extractCoreSearchTokens('Song featuring Drake'), ['song', 'drake']);
  assert.deepEqual(extractCoreSearchTokens('Song Drake'), ['song', 'drake']);

  // Version tags match backend trackMatcher.js taxonomy
  assert.deepEqual([...extractVersionTags('Midnight (Live Acoustic)')].sort(), ['acoustic', 'live']);
  assert.deepEqual([...extractVersionTags('Song - Slowed + Reverb')], ['slowed']);
  assert.equal(damerauLevenshtein('blu', 'blue', 2), 1);
  assert.equal(damerauLevenshtein('horu', 'hour', 2), 1);

  const catalog = [
    { master_track_id: 1, title: 'Midnight (Remix)', artists: 'Nova', album_title: 'Night' },
    { master_track_id: 2, title: 'Midnight (Live)', artists: 'Nova', album_title: 'Night' },
    { master_track_id: 3, title: 'Midnight', artists: 'Nova', album_title: 'Night' },
    { master_track_id: 4, title: 'Midnight (Acoustic)', artists: 'Nova', album_title: 'Night' },
    { master_track_id: 5, title: 'Blue Hour', artists: 'Atlas', album_title: 'Sky' },
    { master_track_id: 6, title: 'Café Lumière', artists: 'Søren', album_title: 'Paris' },
    { master_track_id: 7, title: '夜に駆ける', artists: 'YOASOBI', album_title: 'THE BOOK' },
    { master_track_id: 8, title: "Don't Look Back", artists: 'Echo feat. Mira', album_title: 'Drive' },
  ];

  // Plain query: plain base title MUST outrank versioned variants, and all variants remain distinct
  const plainMidnight = filterAndRankTracks('Midnight', catalog);
  assert.deepEqual(plainMidnight.map((t) => t.master_track_id), [3, 1, 2, 4]);

  // Explicit version queries: matching version MUST outrank plain base title and mismatched variants
  const remixMidnight = filterAndRankTracks('Midnight Remix', catalog);
  assert.equal(remixMidnight[0].master_track_id, 1);
  const acousticMidnight = filterAndRankTracks('Midnight (Acoustic)', catalog);
  assert.equal(acousticMidnight[0].master_track_id, 4);
  const liveMidnight = filterAndRankTracks('Midnight Live', catalog);
  assert.equal(liveMidnight[0].master_track_id, 2);

  // Typo tolerance: "Blu Horu" -> "Blue Hour"
  const typo = filterAndRankTracks('Blu Horu', catalog);
  assert.equal(typo[0]?.master_track_id, 5);

  // Short token (len <= 2) must NOT fuzzy-match unrelated words
  assert.equal(scoreTrackFilterMatch('ab', { title: 'Blue Hour', artists: 'Atlas' }), 0);

  // Diacritics & non-Latin & apostrophe & feat normalization
  assert.equal(filterAndRankTracks('cafe soren', catalog)[0]?.master_track_id, 6);
  assert.equal(filterAndRankTracks('夜に駆ける', catalog)[0]?.master_track_id, 7);
  assert.equal(filterAndRankTracks('dont look back ft mira', catalog)[0]?.master_track_id, 8);

  // Japanese dakuten / combining marks stay intact without splitting tokens
  const dakutenCatalog = [
    { master_track_id: 101, title: '東京バンド', artists: 'がく', album_title: '夜風' },
    { master_track_id: 102, title: '東京ハント', artists: 'かく', album_title: '昼風' },
  ];
  assert.equal(filterAndRankTracks('東京バンド', dakutenCatalog)[0]?.master_track_id, 101);
  assert.equal(filterAndRankTracks('東京ハ\u3099ント\u3099', dakutenCatalog)[0]?.master_track_id, 101);
  assert.equal(filterAndRankTracks('か\u3099く', dakutenCatalog)[0]?.master_track_id, 101);
  assert.equal(scoreTrackFilterMatch('が', dakutenCatalog[0]) > scoreTrackFilterMatch('が', dakutenCatalog[1]), true);

  // Typo work is capped, but exact and token matches still scan the full library.
  const huge = Array.from({ length: MAX_SCANNED_CANDIDATES + 25 }, (_, i) => ({
    master_track_id: i + 1,
    title: i === MAX_SCANNED_CANDIDATES + 10 ? 'UniqueNeedleTrack' : `Filler ${i}`,
    artists: 'Artist',
  }));
  assert.equal(filterAndRankTracks('UniqueNeedleTrack', huge)[0]?.master_track_id, MAX_SCANNED_CANDIDATES + 11);
  assert.equal(filterAndRankTracks('UniqeNeedleTrack', huge).length, 0);
});

test('Spotify import success requires the server summary, including valid zero counters', () => {
  assert.equal(isSpotifyHistoryImportResult(null), false);
  assert.equal(isSpotifyHistoryImportResult({}), false);
  assert.equal(isSpotifyHistoryImportResult({ rows_received: 3, accepted: 2, inserted: 2 }), false);
  assert.equal(isSpotifyHistoryImportResult({ rows_received: 3, accepted: 0, inserted: 0, duplicates: 0, merged: 0 }), true);
});

test('Spotify sync releases the request slot on token change without clearing a newer request', async () => {
  const profile = await read('client/src/components/ProfilePage.jsx');
  assert.match(profile, /setSyncBusy\(false\);\s*setSyncError\(''\);\s*return \(\) => \{\s*const controller = syncRequest\.current;\s*syncRequest\.current = null;\s*controller\?\.abort\(\);\s*\};\s*\}, \[token\]\)/);
  assert.match(profile, /finally \{\s*if \(syncRequest\.current === controller\) \{\s*syncRequest\.current = null;\s*setSyncBusy\(false\)/);
});

test('Phase 25: contextMenuPosition computes measured clamped trigger origin across viewports', () => {
  // Normal below placement
  const below = computeContextMenuPlacement({
    triggerRect: { top: 100, right: 300, bottom: 132, left: 268, width: 32 },
    menuWidth: 200,
    menuHeight: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
    align: 'right',
  });
  assert.equal(below.openUp, false);
  assert.equal(below.left, 100);
  assert.equal(below.top, 136);
  assert.equal(below.maxHeight, null);
  assert.equal(below.transformOrigin, '184px 0px');

  // Flipped up placement near bottom edge
  const up = computeContextMenuPlacement({
    triggerRect: { top: 720, right: 300, bottom: 752, left: 268, width: 32 },
    menuWidth: 200,
    menuHeight: 180,
    viewportWidth: 1280,
    viewportHeight: 800,
    align: 'right',
  });
  assert.equal(up.openUp, true);
  assert.equal(up.top, 536);
  assert.equal(up.originY, 180);

  // Narrow mobile viewport clamps menu width and origin
  const mobile = computeContextMenuPlacement({
    triggerRect: { top: 40, right: 310, bottom: 72, left: 278, width: 32 },
    menuWidth: 280,
    menuHeight: 160,
    viewportWidth: 320,
    viewportHeight: 568,
    align: 'right',
  });
  assert.ok(mobile.left >= 8);
  assert.ok(mobile.maxWidth <= 304);
  assert.ok(mobile.originX >= 0 && mobile.originX <= mobile.maxWidth);

  // Ultra-short viewport keeps at least 48px height and clamps inside margins
  const shortVp = computeContextMenuPlacement({
    triggerRect: { top: 30, right: 200, bottom: 60, left: 168, width: 32 },
    menuWidth: 180,
    menuHeight: 260,
    viewportWidth: 400,
    viewportHeight: 90,
  });
  assert.ok(shortVp.maxHeight >= 48 && shortVp.maxHeight <= 74);
  assert.ok(shortVp.top >= 8);
});

test('Phase 25: formValidation helpers enforce email, 6-digit code, playlist title, and honest upload phases', () => {
  assert.equal(isValidEmailAddress('listener@example.com'), true);
  assert.equal(isValidEmailAddress('bad..dot@example.com'), false);
  assert.equal(isValidEmailAddress('.lead@example.com'), false);
  assert.equal(isValidEmailAddress('no-tld@localhost'), false);

  assert.equal(normalizeSixDigitCode(' 12-34 5678 '), '123456');
  assert.equal(validateEmailChangeCode('123456'), '');
  assert.notEqual(validateEmailChangeCode('12345'), '');
  assert.notEqual(validateEmailChangeCode('abcdef'), '');

  assert.deepEqual(validateEmailChangeRequest({
    email: 'same@example.com',
    currentPassword: '',
    currentEmail: 'SAME@example.com',
  }), {
    newEmail: 'Enter a different email address than your current one.',
    currentPassword: 'Enter your current password to continue.',
  });
  assert.deepEqual(validateEmailChangeRequest({
    email: 'new@example.com',
    currentPassword: 'secret',
    currentEmail: 'old@example.com',
  }), {});

  assert.notEqual(validatePlaylistTitle('   '), '');
  assert.notEqual(validatePlaylistTitle('a'.repeat(151)), '');
  assert.equal(validatePlaylistTitle('Late-night'), '');

  const errs = { newEmail: 'Bad', currentPassword: 'Missing' };
  assert.deepEqual(clearCorrectedFieldError(errs, 'newEmail', ''), { currentPassword: 'Missing' });
  assert.equal(clearCorrectedFieldError(errs, 'newEmail', 'Still bad'), errs);

  // Upload progress state machine
  assert.equal(deriveUploadProgressState({ uploading: false }).visible, false);

  const det = deriveUploadProgressState({
    uploading: true,
    phase: 'uploading',
    loaded: 512,
    total: 1024,
    percent: 50,
    lengthComputable: true,
  });
  assert.equal(det.indeterminate, false);
  assert.equal(det.value, 50);
  assert.equal(det.max, 100);
  assert.match(det.statusText, /Uploading file… 50%/);

  const undet = deriveUploadProgressState({
    uploading: true,
    phase: 'uploading',
    loaded: 200,
    total: 0,
    lengthComputable: false,
  });
  assert.equal(undet.indeterminate, true);
  assert.equal(undet.value, undefined);
  assert.equal(undet.statusText, 'Uploading file…');

  const proc = deriveUploadProgressState({
    uploading: true,
    phase: 'processing',
    loaded: 1024,
    total: 1024,
    percent: 100,
    lengthComputable: true,
  });
  assert.equal(proc.indeterminate, true);
  assert.equal(proc.value, undefined);
  assert.equal(proc.ariaLabel, 'Processing uploaded Spotify history');
  assert.equal(proc.statusText, 'Upload sent. Processing history on server…');
});

test('Phase 25: UI contracts cover TrackList sticky bar, SearchBar focus, ContextMenu motion, Export/XHR, ProfilePage, CreatePlaylistDialog, Queue drag, and reduced motion', async () => {
  const [
    trackList,
    likedView,
    playlistView,
    searchBar,
    contextMenu,
    dialog,
    importExport,
    api,
    profile,
    createPlaylist,
    authModal,
    nowPlaying,
    tokensCss,
    componentsCss,
    dialogsCss,
    playerCss,
  ] = await Promise.all([
    read('client/src/components/TrackList.jsx'),
    read('client/src/components/LikedSongsView.jsx'),
    read('client/src/components/PlaylistView.jsx'),
    read('client/src/components/SearchBar.jsx'),
    read('client/src/components/ui/ContextMenu.jsx'),
    read('client/src/components/ui/Dialog.jsx'),
    read('client/src/components/ImportExportModal.jsx'),
    read('client/src/api.js'),
    read('client/src/components/ProfilePage.jsx'),
    read('client/src/components/CreatePlaylistDialog.jsx'),
    read('client/src/components/AuthModal.jsx'),
    read('client/src/components/NowPlayingPanel.jsx'),
    read('client/src/styles/tokens.css'),
    read('client/src/styles/components.css'),
    read('client/src/styles/dialogs.css'),
    read('client/src/styles/player.css'),
  ]);

  // TrackList conditional sticky bar + forgiving filter + no bulk UI in Liked/Playlist views
  assert.match(trackList, /className="library-selection-bar"/);
  assert.match(trackList, /filterAndRankTracks\(trimmedQuery, base, compareBySortMode\)/);
  assert.match(trackList, /bulkBusy/);
  assert.match(trackList, /setGenreFilter\(''\)/);
  assert.match(trackList, /restoreSelectionFocus/);
  assert.match(componentsCss, /\.library-selection-bar\s*\{[^}]*position:\s*sticky;/);
  assert.doesNotMatch(likedView, /library-selection-bar|selectedIds/);
  assert.doesNotMatch(playlistView, /library-selection-bar|selectedIds/);

  // SearchBar non-reflowing focus + preserved invariants
  assert.doesNotMatch(componentsCss, /\.search-field:focus-within\s+\.search-kbd\s*\{[^}]*display:\s*none/);
  assert.match(componentsCss, /\.search-field:focus-within\s+\.search-kbd\s*\{[^}]*opacity:\s*0;[\s\S]*?visibility:\s*hidden;/);
  assert.match(searchBar, /isComposingRef/);
  assert.match(searchBar, /suggestGenRef/);
  assert.match(searchBar, /AbortController/);
  assert.match(searchBar, /180/);

  // ContextMenu measured origin, untransformed layout dimensions, visualViewport, pointerdown, <=100ms enter
  assert.match(contextMenu, /computeContextMenuPlacement/);
  assert.match(contextMenu, /menu\.offsetWidth\s*\|\|\s*mRect\.width\s*\|\|\s*200/);
  assert.match(contextMenu, /menu\.offsetHeight\s*\|\|\s*mRect\.height\s*\|\|\s*200/);
  assert.match(contextMenu, /visualViewport/);
  assert.match(contextMenu, /addEventListener\('pointerdown', handleOutside\)/);
  assert.match(contextMenu, /transformOrigin:/);
  assert.match(contextMenu, /is-entering/);
  assert.match(componentsCss, /context-menu-enter\s+95ms/);

  // Dialog reduced motion is instant
  assert.match(dialog, /reduceMotion \? \{ duration: 0 \}/);

  // ImportExportModal stable CTA + truthful indeterminate progress
  assert.match(importExport, /cta-stable-label/);
  assert.match(importExport, /export-progress-indeterminate/);
  assert.match(importExport, /Exporting playlist to \{platform\}… Waiting for \{platform\} to finish\./);
  assert.doesNotMatch(importExport, /className="export-progress-indeterminate"[^>]*value=/);
  assert.match(dialogsCss, /grid-area:\s*1\s*\/\s*1/);

  // api.js XHR upload phases
  assert.match(api, /phase:\s*'uploading'/);
  assert.match(api, /xhr\.upload\.onload\s*=/);
  assert.match(api, /phase:\s*'processing'/);

  // ProfilePage field validation, password clearing, session fences, 6-digit code, single <progress>
  assert.match(profile, /email-change-new-error/);
  assert.match(profile, /email-change-password-error/);
  assert.match(profile, /email-change-code-error/);
  assert.match(profile, /pattern="\[0-9\]\{6\}"/);
  assert.match(profile, /maxLength=\{6\}/);
  assert.match(profile, /normalizeSixDigitCode/);
  assert.match(profile, /disabled=\{emailBusy\}/);
  assert.doesNotMatch(profile, /disabled=\{emailBusy \|\| !emailCode\.trim\(\)\}/);
  assert.match(profile, /mountedRef/);
  assert.match(profile, /tokenRef/);
  assert.match(profile, /emailEpochRef/);
  assert.match(profile, /lastRotatedTokenRef/);
  assert.match(profile, /spotify-json-error/);
  assert.match(profile, /spotify-json-hint/);
  assert.equal((profile.match(/<progress\b/g) || []).length, 1);

  // CreatePlaylistDialog field validation & AuthModal single-field OTP untouched
  assert.match(createPlaylist, /create-playlist-name-error/);
  assert.match(createPlaylist, /disabled=\{loading\}/);
  assert.doesNotMatch(createPlaylist, /disabled=\{loading \|\| !title\.trim\(\)\}/);
  assert.doesNotMatch(authModal, /otp-digit|code-box|input\[0\]/);

  // NowPlayingPanel queue drag touch/focus fixes & native select preserved
  assert.match(nowPlaying, /onLostPointerCapture=\{handleDragPointerCancel\}/);
  assert.match(nowPlaying, /handleRefs/);
  assert.match(nowPlaying, /reorderingFocusUidRef/);
  assert.match(nowPlaying, /id="np-preferred-platform"/);
  assert.match(playerCss, /@media \(pointer: coarse\)[\s\S]*?\.queue-drag-handle\s*\{[^}]*min-width:\s*2\.4rem;[\s\S]*?min-height:\s*2\.4rem;/);
  assert.doesNotMatch(nowPlaying, /rotate\(/);

  // tokens.css reduced motion keeps state indicators visible and disables transforms
  assert.match(tokensCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?transform:\s*none\s*!important;/);
  assert.match(tokensCss, /\.spinner,[\s\S]*?\.signal-bar,[\s\S]*?\.export-progress-indeterminate,[\s\S]*?\.hold-confirm-progress,[\s\S]*?\.queue-row\.is-dragging,[\s\S]*?\.queue-row\.is-grabbed\s*\{[^}]*visibility:\s*visible\s*!important;[^}]*opacity:\s*1\s*!important;/);
});
