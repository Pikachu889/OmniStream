import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFile(path.join(root, file), 'utf8');

async function extractModule(relPath, startMarker, endMarker, suffix = '') {
  const source = await read(relPath);
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `markers must exist in ${relPath}`);
  const body = source.slice(start, end);
  const url = `data:text/javascript;charset=utf-8,${encodeURIComponent(`${body}\n${suffix}`).replace(/'/g, '%27')}`;
  return { url, mod: await import(url) };
}

const atlas = await extractModule(
  'client/src/components/ListeningAtlasView.jsx',
  'function readAtlasPage',
  'export function AtlasIcon',
  'export { readAtlasPage };',
);
const milestonesPanel = await extractModule(
  'client/src/components/MilestonesPanel.jsx',
  'function mergeHistory',
  'export default function MilestonesPanel',
  'export { mergeHistory };',
);

test('Phase 21: Atlas response boundary keeps valid pages and rejects malformed roots and nested data', () => {
  const { readAtlasPage } = atlas.mod;
  const valid = {
    scope: 'combined',
    recent_window_days: 90,
    tracks: [{
      key: 'mt:41', master_track_id: 41, external_id: 'AbCdEfGhIjKlMnOpQrStUv',
      title: 'Signal Drift', genre: null,
      artists: [{ key: 'Local:artist:2', name: 'Neon Horizon', artist_id: 2 }],
      sources: [
        { provider: 'Spotify', external_id: 'AbCdEfGhIjKlMnOpQrStUv', relationship: 'available' },
        { provider: 'YouTube', external_id: 'dQw4w9WgXcQ', relationship: 'listened' },
      ],
      plays: 3, recent_plays: 1,
    }],
    facets: {
      genres: [{ id: 'unsorted', name: 'Unsorted', track_count: 1 }],
      providers: [{ provider: 'Spotify', track_count: 1, saved_count: 1, listened_count: 0 }],
    },
    next_cursor: 'opaque-cursor',
  };

  const page = readAtlasPage(valid);
  assert.equal(page.tracks.length, 1);
  assert.equal(page.tracks[0].key, 'mt:41');
  assert.equal(page.tracks[0].genre, null, 'catalog-null genre remains the client Unsorted representation');
  assert.equal(page.tracks[0].artists[0].name, 'Neon Horizon');
  assert.deepEqual(page.tracks[0].sources.map((source) => source.relationship), ['available', 'listened']);
  assert.equal(page.facets.genres[0].id, 'unsorted');
  assert.equal(page.facets.providers[0].provider, 'Spotify');
  assert.equal(page.next_cursor, 'opaque-cursor');

  const malformed = readAtlasPage({
    tracks: [
      {
        key: 'mt:1', title: 'Malformed neighbors', genre: 'Rock',
        artists: ['Neon Horizon', { key: 'Local:artist:3', name: 'Valid Artist' }, { name: 'missing key' }],
        sources: [
          { provider: 'Spotify', external_id: 'AbCdEfGhIjKlMnOpQrStUv', relationship: 'available' },
          { provider: 'YouTube', external_id: 'dQw4w9WgXcQ', relationship: 'watched' },
          { provider: '', external_id: 'x', relationship: 'listened' },
          null,
        ],
      },
      { title: 'missing key' },
      { key: 'mt:2' },
    ],
    facets: { genres: 'not-an-array', providers: [{ provider: 'Spotify' }, { provider: 7 }, null] },
    next_cursor: 42,
  });
  assert.equal(malformed.tracks.length, 1, 'tracks without a stable key/title or with unusable nested rows still render safely');
  assert.equal(malformed.tracks[0].genre, null);
  assert.deepEqual(malformed.tracks[0].artists.map((artist) => artist.name), ['Valid Artist']);
  assert.deepEqual(malformed.tracks[0].sources.map((source) => source.provider), ['Spotify']);
  assert.deepEqual(malformed.facets, { genres: [], providers: [{ provider: 'Spotify' }] });
  assert.equal(malformed.next_cursor, null);

  assert.deepEqual(readAtlasPage({ tracks: [] }).facets, { genres: [], providers: [] });
  for (const invalid of [null, undefined, {}, { tracks: null }, { tracks: {} }, { tracks: 'bad' }]) {
    assert.throws(() => readAtlasPage(invalid), /incomplete response/, `must reject ${JSON.stringify(invalid)}`);
  }
});

test('Phase 21: milestone history pagination deduplicates by key and sequence without dropping order', () => {
  const { mergeHistory } = milestonesPanel.mod;
  const existing = [
    { key: 'first_steps', sequence: '9', display_name: 'First steps' },
    { key: 'local_signal', sequence: '8', display_name: 'Local signal' },
  ];
  const incoming = [
    { key: 'local_signal', sequence: '8', display_name: 'Local signal duplicate' },
    { key: 'shared_signal', sequence: '7', display_name: 'Shared signal' },
    { key: 'first_steps', sequence: '6', display_name: 'First steps older sequence' },
  ];
  const merged = mergeHistory(existing, incoming);
  assert.equal(merged.length, 4);
  assert.deepEqual(merged.map((item) => `${item.key}:${item.sequence}`), [
    'first_steps:9', 'local_signal:8', 'shared_signal:7', 'first_steps:6',
  ]);
  assert.equal(merged[1].display_name, 'Local signal', 'duplicate snapshots keep the first immutable record');
  assert.deepEqual(mergeHistory(existing, existing), existing);
  assert.deepEqual(mergeHistory([], incoming), incoming);
});

test('Phase 21: milestone toasts deduplicate by account/key/sequence, reset per account, and honor reduced motion and Escape', async () => {
  const app = await read('client/src/App.jsx');
  assert.ok(app.includes('`${currentUserId}:${milestone.key}:${milestone.sequence}`'),
    'toast identity is scoped to the account and immutable unlock sequence');
  assert.match(app, /seenMilestones\.current\.has\(id\)/);
  assert.match(app, /seenMilestones\.current\.add\(id\)/);
  assert.match(app, /seenMilestones\.current\.clear\(\)/);
  assert.match(app, /setMilestoneToasts\(\[\]\)/);
  assert.match(app, /if \(fresh\.length\) setMilestoneToasts/);
  assert.match(app, /useReducedMotion\(\)/);
  assert.match(app, /initial=\{reduceMotion \? false : \{ opacity: 0, y: 8 \}\}/);
  assert.match(app, /event\.key === 'Escape'/);
  assert.match(app, /role="status"/);
  assert.match(app, /onOpenProfileSection\('milestones'\)/);
});

test('Phase 21: Atlas map controls are keyboard-operable, export locally, and stop decorative motion under reduced motion', async () => {
  const [view, css, panel] = await Promise.all([
    read('client/src/components/ListeningAtlasView.jsx'),
    read('client/src/styles/atlas.css'),
    read('client/src/components/MilestonesPanel.jsx'),
  ]);

  assert.match(view, /event\.key !== 'Enter' && event\.key !== ' '/);
  assert.match(view, /event\.preventDefault\(\)/);
  assert.match(view, /event\.stopPropagation\(\)/);
  assert.match(view, /role="button" tabIndex=\{0\}/);
  assert.match(view, /aria-pressed=\{genre === region\.id\}/);
  assert.match(view, /aria-pressed=\{selected\}/);
  assert.match(view, /aria-label=\{`Genre: \$\{region\.name\}`\}/);
  assert.match(view, /Export SVG/);
  assert.match(view, /Export PNG/);
  assert.match(view, /disabled=\{!ready \|\| !map\.regions\.length \|\| exporting\}/);
  assert.match(view, /omnistream-listening-atlas\.\$\{extension\}/);
  assert.match(view, /image\/svg\+xml;charset=utf-8/);
  assert.match(view, /canvas\.toBlob\([\s\S]*'image\/png'\)/);
  assert.match(view, /URL\.createObjectURL\(blob\)/);
  assert.match(view, /URL\.revokeObjectURL\(url\)/);

  assert.match(css, /\.atlas-svg-node:focus-visible \.atlas-node-focus-ring/);
  assert.match(css, /\.atlas-svg-region:focus-visible \.atlas-region-outline/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /\.atlas-pulse-ring \{\s*animation: none !important;\s*opacity: 0\.65;/);

  assert.match(panel, /const HISTORY_PAGE_SIZE = 20/);
  assert.match(panel, /loadPage\(\{ cursor: nextCursor, append: true \}\)/);
  assert.match(panel, /setLoadMoreError\(message\)/);
  assert.match(panel, /role="progressbar"/);
  assert.match(panel, /aria-valuenow=\{clamped\}/);
});
