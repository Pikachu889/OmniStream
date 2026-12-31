import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function extractModule(relPath, startMarker, endMarker, preamble = '', suffix = '') {
  const source = await readFile(path.join(root, relPath), 'utf8');
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `markers must exist in ${relPath}`);
  const body = source.slice(start, end);
  const url = `data:text/javascript;charset=utf-8,${encodeURIComponent(`${preamble}\n${body}\n${suffix}`).replace(/'/g, '%27')}`;
  return { url, mod: await import(url) };
}

const credits = await extractModule(
  'client/src/components/SongCreditsDialog.jsx',
  'const VALID_PROVIDER_KINDS',
  'function CopyLinkIcon()',
);
const lyrics = await extractModule(
  'client/src/components/LyricsPanel.jsx',
  'const LRC_TIMESTAMP_RE',
  'export default function LyricsPanel',
  `import { isSafeHttpsUrl } from '${credits.url}';`,
  'export { isSafeGeniusUrl };',
);

test('Phase 20: track information identity prefers safe provider identity for live tracks and falls back to local', () => {
  const { getTrackInformationIdentity } = credits.mod;
  assert.deepEqual(getTrackInformationIdentity({ master_track_id: 12 }), {
    kind: 'local',
    id: '12',
    paramValue: 'local:12',
  });
  assert.deepEqual(getTrackInformationIdentity({
    _kind: 'live',
    provider: 'Spotify',
    external_id: '7aBcDeFgHiJkLmNoPqRsTu',
  }), {
    kind: 'Spotify',
    id: '7aBcDeFgHiJkLmNoPqRsTu',
    paramValue: 'provider:Spotify:7aBcDeFgHiJkLmNoPqRsTu',
  });
  assert.equal(
    getTrackInformationIdentity({
      _kind: 'live',
      provider: 'YouTube',
      external_id: 'dQw4w9WgXcQ',
      master_track_id: 12,
    }).kind,
    'YouTube',
    'live tracks must use provider identity even when a catalog ID exists',
  );
  assert.deepEqual(getTrackInformationIdentity({
    _kind: 'live',
    provider: 'YouTube',
    external_id: 'aB1cD2eF3_g',
  }), {
    kind: 'YouTube',
    id: 'aB1cD2eF3_g',
    paramValue: 'provider:YouTube:aB1cD2eF3_g',
  });
  assert.deepEqual(getTrackInformationIdentity({
    _kind: 'live',
    provider: 'SoundCloud',
    external_id: '123456789012',
  }), {
    kind: 'SoundCloud',
    id: '123456789012',
    paramValue: 'provider:SoundCloud:123456789012',
  });
  assert.deepEqual(
    getTrackInformationIdentity({ provider: 'Deezer', external_id: '1234', master_track_id: 12 }),
    { kind: 'local', id: '12', paramValue: 'local:12' },
  );
  assert.deepEqual(
    getTrackInformationIdentity({ _kind: 'live', provider: 'Spotify', external_id: '../etc/passwd', master_track_id: 12 }),
    { kind: 'local', id: '12', paramValue: 'local:12' },
    'unsafe provider ID falls back to local identity',
  );
  for (const bad of [
    { provider: 'Spotify', external_id: '../etc/passwd' },
    { _kind: 'live', provider: 'Spotify', external_id: '7aBcDeFgHiJkLmNoPqRsT!' },
    { _kind: 'live', provider: 'YouTube', external_id: 'dQw4w9WgX?Q' },
    { _kind: 'live', provider: 'SoundCloud', external_id: '12345/67890' },
    { _kind: 'live', provider: 'Spotify', external_id: '' },
  ]) {
    assert.equal(getTrackInformationIdentity(bad), null, `must reject ${JSON.stringify(bad)}`);
  }
  assert.equal(getTrackInformationIdentity(null), null);
  assert.equal(getTrackInformationIdentity({ master_track_id: 0, provider: 'Deezer', external_id: 'x' }), null);
});

test('Phase 20: credits deep-link params accept safe real-format IDs and reject unsafe punctuation, malformed IDs, and oversized values', () => {
  const { parseCreditsParam } = credits.mod;
  assert.deepEqual(parseCreditsParam('local:42'), { kind: 'local', id: '42', paramValue: 'local:42' });
  for (const [input, kind, id] of [
    [' provider:SoundCloud:123456789 ', 'SoundCloud', '123456789'],
    ['provider:Spotify:7aBcDeFgHiJkLmNoPqRsTu', 'Spotify', '7aBcDeFgHiJkLmNoPqRsTu'],
    ['provider:YouTube:dQw4w9WgXcQ', 'YouTube', 'dQw4w9WgXcQ'],
    ['provider:YouTube:aB1cD2eF3_g', 'YouTube', 'aB1cD2eF3_g'],
    ['provider:SoundCloud:123456789012', 'SoundCloud', '123456789012'],
  ]) {
    assert.deepEqual(parseCreditsParam(input), { kind, id, paramValue: `provider:${kind}:${id}` });
  }
  for (const bad of [
    null,
    42,
    '',
    'local:0',
    'local:-3',
    'local:99999999999999999999999',
    'local:12abc',
    'provider:Deezer:123',
    'provider:Spotify:',
    'provider::abc',
    ' provider:SoundCloud:abc-123 ',
    'provider:Spotify:a.b:c',
    'provider:Spotify:bad/id',
    'provider:Spotify:bad?x=1',
    'provider:Spotify:7aBcDeFgHiJkLmNoPqRsT!',
    'provider:Spotify:7aBcDeFgHiJkLmNoPqRsT',
    'provider:Spotify:7aBcDeFgHiJkLmNoPqRsTuV',
    'provider:YouTube:dQw4w9WgX?Q',
    'provider:YouTube:dQw4w9WgXc',
    'provider:YouTube:dQw4w9WgXcQ/extra',
    'provider:SoundCloud:123456789012345678901',
    'provider:SoundCloud:12a456',
    'provider:SoundCloud:12/456',
    `local:${'1'.repeat(300)}`,
  ]) {
    assert.equal(parseCreditsParam(bad), null, `must reject ${JSON.stringify(bad)}`);
  }
});

test('Phase 20: HTTPS external-link guard rejects plaintext schemes and embedded credentials', () => {
  const { isSafeHttpsUrl } = credits.mod;
  assert.equal(isSafeHttpsUrl('https://open.spotify.com/track/AbCdEfGhIjKlMnOpQrStUv'), true);
  assert.equal(isSafeHttpsUrl('https://genius.com/lyrics'), true);
  assert.equal(isSafeHttpsUrl('http://genius.com/lyrics'), false);
  assert.equal(isSafeHttpsUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpsUrl('https://user:pass@genius.com/lyrics'), false);
  assert.equal(isSafeHttpsUrl(''), false);
  assert.equal(isSafeHttpsUrl(null), false);
});

test('Phase 20: LRC parser handles offsets, repeated timestamps, metadata tags, and fraction milliseconds', () => {
  const { parseLrcLines } = lyrics.mod;
  assert.equal(parseLrcLines(null), null);
  assert.equal(parseLrcLines('Plain lyrics without timestamps'), null);
  assert.equal(parseLrcLines(''), null);
  assert.equal(parseLrcLines('[00:70.00]Invalid seconds'), null);

  const parsed = parseLrcLines([
    '[ti:Mock Title]',
    '[ar:Mock Artist]',
    '[offset:-500]',
    '[00:01.00][00:03.500]Line A',
    '[00:02]Line B',
  ].join('\n'));
  assert.deepEqual(parsed, [
    { time_ms: 1500, text: 'Line A' },
    { time_ms: 2500, text: 'Line B' },
    { time_ms: 4000, text: 'Line A' },
  ]);
  assert.deepEqual(parseLrcLines('[00:01.25]Quarter'), [{ time_ms: 1250, text: 'Quarter' }]);
});

test('Phase 20: Genius link guard allows exact official domains while rejecting subdomains, lookalikes, and credentials', () => {
  const { isSafeGeniusUrl } = lyrics.mod;
  assert.equal(isSafeGeniusUrl('https://genius.com/Mock-Song-lyrics'), true);
  assert.equal(isSafeGeniusUrl('https://www.genius.com/Mock-Song-lyrics'), true);
  assert.equal(isSafeGeniusUrl('https://GENIUS.COM/Mock-Song-lyrics'), true);
  assert.equal(isSafeGeniusUrl('https://lyrics.genius.com/Mock-Song-lyrics'), false);
  assert.equal(isSafeGeniusUrl('https://api.genius.com/Mock-Song-lyrics'), false);
  assert.equal(isSafeGeniusUrl('https://genius.com'), false);
  assert.equal(isSafeGeniusUrl('https://genius.com.evil.example/lyrics'), false);
  assert.equal(isSafeGeniusUrl('https://www.genius.com.evil.example/lyrics'), false);
  assert.equal(isSafeGeniusUrl('https://evil.example/?u=https://genius.com'), false);
  assert.equal(isSafeGeniusUrl('http://genius.com/lyrics'), false);
  assert.equal(isSafeGeniusUrl('https://user@genius.com/lyrics'), false);
});
