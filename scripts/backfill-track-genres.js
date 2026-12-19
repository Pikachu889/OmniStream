require('dotenv').config();
const db = require('../src/backend/config/db');
const { enrichTrackGenre } = require('../src/backend/services/musicBrainzService');

async function main() {
  if (!String(process.env.MUSICBRAINZ_CONTACT || '').trim()) {
    throw new Error('Set MUSICBRAINZ_CONTACT before running genre enrichment.');
  }

  try {
    await db.query(
      `DELETE FROM MusicBrainz_Cache
       WHERE JSON_EXTRACT(payload_json, '$.genre') IS NULL`
    );
    const tracks = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.isrc_code,
              mt.duration_seconds * 1000 AS duration_ms,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ' ') AS artists
       FROM Master_Tracks mt
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       WHERE mt.genre_source = 'unknown'
         AND mt.is_demo = FALSE
         AND EXISTS (
           SELECT 1 FROM Platform_Sources ps
           WHERE ps.master_track_id = mt.master_track_id
             AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
         )
       GROUP BY mt.master_track_id, mt.title, mt.isrc_code, mt.duration_seconds
       ORDER BY mt.master_track_id`
    );

    let enriched = 0;
    for (let index = 0; index < tracks.length; index += 1) {
      const track = tracks[index];
      const result = await enrichTrackGenre(track.master_track_id, {
        isrc: track.isrc_code,
        title: track.title,
        artists: track.artists ? [track.artists] : [],
        duration_ms: track.duration_ms,
      });
      if (result) enriched += 1;
      if ((index + 1) % 25 === 0 || index === tracks.length - 1) {
        console.log(`Genre enrichment processed ${index + 1}/${tracks.length}; enriched ${enriched}.`);
      }
    }
    if (!tracks.length) console.log('No provider tracks need genre enrichment.');
    console.log('Tracks without a confident MusicBrainz match remain Unclassified.');
  } finally {
    await db.getPool().end();
  }
}

main().catch((error) => {
  console.error(`Genre backfill failed: ${error.message}`);
  process.exitCode = 1;
});
