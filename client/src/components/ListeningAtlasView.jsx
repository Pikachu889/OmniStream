import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fetchListeningAtlas } from '../api';
import { formatCount } from '../lib/format';

const MAP_WIDTH = 256;
const RECENT_DAYS = 90;
const SCOPES = ['combined', 'saved', 'recent'];
const EMPTY_PAGE = { tracks: [], facets: { providers: [], genres: [] }, next_cursor: null };
const SVG_NS = 'http://www.w3.org/2000/svg';
const genreKey = (track) => String(track.genre?.id ?? 'unsorted');
const label = (name, length) => name.length > length ? name.slice(0, length - 1) + '…' : name;

function readAtlasPage(data) {
  if (!Array.isArray(data?.tracks)) throw new Error('The Atlas returned an incomplete response.');
  const list = (value) => Array.isArray(value) ? value : [];
  const isName = (value) => typeof value === 'string' && value.trim().length > 0;
  const isGenre = (entry) => isName(entry?.name) &&
    (entry.id == null || typeof entry.id === 'string' || Number.isInteger(entry.id));

  const tracks = data.tracks.filter((track) => isName(track?.key) && isName(track.title)).map((track) => ({
    ...track,
    genre: isGenre(track.genre) ? track.genre : null,
    artists: list(track.artists).filter((artist) => isName(artist?.key) && isName(artist.name)),
    sources: list(track.sources).filter((source) => isName(source?.provider) &&
      (source.relationship === 'available' || source.relationship === 'listened')),
  }));
  return {
    tracks,
    facets: {
      genres: list(data.facets?.genres).filter(isGenre),
      providers: list(data.facets?.providers).filter((item) => isName(item?.provider)),
    },
    next_cursor: typeof data.next_cursor === 'string' ? data.next_cursor : null,
  };
}

export function AtlasIcon({ width = 18, height = 18 }) {
  return (
    <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <path d="m6.6 16.8 4.3-9m2.5-.1 4.3 6.2M7.9 18l8.4-2" />
      <circle cx="5.5" cy="19" r="2.4" /><circle cx="12" cy="5.5" r="2.4" /><circle cx="19" cy="15.5" r="2.4" />
    </svg>
  );
}

function buildMap(tracks) {
  const genres = new Map();
  const savedByArtist = new Map();
  for (const track of tracks) {
    const id = genreKey(track);
    if (!genres.has(id)) genres.set(id, { id, name: track.genre?.name || 'Unsorted', artists: new Map() });
    const region = genres.get(id);
    for (const artist of track.artists) {
      if (!region.artists.has(artist.key)) {
        region.artists.set(artist.key, { ...artist, recent: false, relationships: new Set() });
      }
      const node = region.artists.get(artist.key);
      node.recent ||= track.recent_plays > 0;
      for (const source of track.sources) node.relationships.add(source.relationship);
      if (track.saved_at != null) {
        if (!savedByArtist.has(artist.key)) savedByArtist.set(artist.key, new Set());
        savedByArtist.get(artist.key).add(track.master_track_id ?? track.key);
      }
    }
  }
  let height = 8;
  const regions = [...genres.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).map((region) => {
    const nodes = [...region.artists.values()].sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
    const y = height;
    const regionHeight = 52 + Math.max(1, Math.ceil(nodes.length / 2)) * 70;
    height += regionHeight + 8;
    return { ...region, nodes, y, height: regionHeight };
  });
  return { regions, savedByArtist, height };
}

function onSvgKey(event, select) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  event.stopPropagation();
  select();
}

function AtlasMap({ map, genre, artist, setGenre, setArtist, svgRef }) {
  return (
    <svg ref={svgRef} className="atlas-svg" width={MAP_WIDTH} height={map.height}
      viewBox={`0 0 ${MAP_WIDTH} ${map.height}`} aria-label="Listening constellation"
      fontFamily="system-ui, sans-serif">
      <rect width={MAP_WIDTH} height={map.height} fill="var(--color-ink)" />
      {map.regions.map((region) => {
        const selectRegion = () => setGenre(genre === region.id ? '' : region.id);
        return (
          <g key={region.id} transform={`translate(0 ${region.y})`}>
            <rect x="8" width="240" height={region.height} rx="7" fill="var(--color-surface)" stroke="var(--color-line-strong)" />
            <g className="atlas-svg-region" role="button" tabIndex={0} aria-label={`Genre: ${region.name}`}
              aria-pressed={genre === region.id} onClick={selectRegion} onKeyDown={(event) => onSvgKey(event, selectRegion)}>
              <rect className="atlas-region-outline" x="12" y="4" width="232" height="44" rx="5"
                fill="var(--color-raised)" stroke={genre === region.id ? 'var(--color-signal)' : 'transparent'} />
              <text x="23" y="30" fontSize="12" fontWeight="700" fill="var(--color-paper)">{label(region.name, 30)}</text>
            </g>
            {!region.nodes.length && <text x="23" y="78" fontSize="10" fill="var(--color-secondary)">No credited artists</text>}
            {region.nodes.map((node, index) => {
              const count = map.savedByArtist.get(node.key)?.size ?? 0;
              const radius = 4 + 13 * count / (count + 8);
              const selected = artist?.key === node.key;
              const select = () => setArtist(selected ? null : { key: node.key, name: node.name });
              return (
                <g key={node.key} className="atlas-svg-node" role="button" tabIndex={0} aria-pressed={selected}
                  aria-label={`${node.name}, ${count} distinct saved tracks${node.recent ? ', played recently' : ''}`}
                  onClick={select} onKeyDown={(event) => onSvgKey(event, select)}
                  transform={`translate(${index % 2 === 0 ? 68 : 188} ${76 + Math.floor(index / 2) * 70})`}>
                  <rect x="-53" y="-22" width="106" height="62" fill="transparent" />
                  {node.relationships.has('available') && (
                    <path d="M-34 0H0" stroke="var(--color-signal)" strokeWidth="1" />
                  )}
                  {node.relationships.has('listened') && (
                    <path d="M0 0H34" stroke="var(--color-coral)" strokeWidth="1" strokeDasharray="3 3" />
                  )}
                  {node.recent && <circle className="atlas-pulse-ring" r={radius + 4} fill="none" stroke="var(--color-coral)" />}
                  <circle r={radius} fill={selected ? 'var(--color-paper)' : 'var(--color-signal)'} />
                  <rect className="atlas-node-focus-ring" x="-53" y="-22" width="106" height="62" rx="5" fill="none" stroke="var(--color-signal)" />
                  <text x="0" y="33" textAnchor="middle" fontSize="9" fill="var(--color-paper)">{label(node.name, 19)}</text>
                </g>
              );
            })}
          </g>
        );
      })}
    </svg>
  );
}

function snapshotMap(svg) {
  const mapHeight = Number(svg.getAttribute('height'));
  const width = MAP_WIDTH;
  const height = mapHeight + 91;
  const colors = getComputedStyle(svg);
  const rootColors = getComputedStyle(document.documentElement);
  const root = document.createElementNS(SVG_NS, 'svg');
  const add = (tag, attributes, text) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (text) node.textContent = text;
    root.append(node);
    return node;
  };
  root.setAttribute('width', width);
  root.setAttribute('height', height);
  root.setAttribute('viewBox', `0 0 ${width} ${height}`);
  root.setAttribute('font-family', 'system-ui, sans-serif');
  add('title', {}, 'OmniStream Listening Atlas');
  add('rect', { width, height, fill: 'var(--color-ink)' });
  add('text', { x: 12, y: 23, 'font-weight': 700, 'font-size': 15, fill: 'var(--color-paper)' }, 'OmniStream Listening Atlas');
  add('text', { x: 12, y: 40, 'font-size': 9, fill: 'var(--color-secondary)' }, new Date().toISOString());
  const map = add('g', { transform: 'translate(0 49)' });
  for (const child of svg.children) map.append(child.cloneNode(true));
  map.querySelectorAll('.atlas-node-focus-ring').forEach((node) => node.remove());
  const legendY = mapHeight + 69;
  add('path', { d: `M12 ${legendY}h13`, stroke: 'var(--color-signal)' });
  add('text', { x: 30, y: legendY + 3, 'font-size': 9, fill: 'var(--color-paper)' }, 'Available');
  add('path', { d: `M86 ${legendY}h13`, stroke: 'var(--color-coral)', 'stroke-dasharray': '3 3' });
  add('text', { x: 104, y: legendY + 3, 'font-size': 9, fill: 'var(--color-paper)' }, 'Listened');
  add('circle', { cx: 169, cy: legendY, r: 4, stroke: 'var(--color-coral)', fill: 'none' });
  add('text', { x: 178, y: legendY + 3, 'font-size': 9, fill: 'var(--color-paper)' }, 'Recent play');
  for (const node of root.querySelectorAll('*')) {
    for (const attr of [...node.attributes]) {
      const variable = /^var\((--[\w-]+)\)$/.exec(attr.value);
      if (variable) {
        const resolved = colors.getPropertyValue(variable[1]).trim() || rootColors.getPropertyValue(variable[1]).trim();
        node.setAttribute(attr.name, resolved);
      }
      if (['class', 'tabindex', 'role'].includes(attr.name) || attr.name.startsWith('aria-')) node.removeAttribute(attr.name);
    }
  }
  const blob = new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml;charset=utf-8' });
  return { blob, width, height };
}

function download(blob, extension) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `omnistream-listening-atlas.${extension}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function toPng({ blob, width, height }) {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(2, Math.max(1, window.devicePixelRatio || 1), 4096 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => {
      canvas.toBlob((png) => png ? resolve(png) : reject(new Error('PNG export failed.')), 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function playbackTrack(track) {
  const sources = track.sources.filter((source) => source.relationship === 'available' && source.external_id);
  if (!sources.length) return null;
  const artists = track.artists.map((artist) => artist.name);
  if (track.master_track_id != null) return { ...track, artists };
  return { ...track, ...sources[0], artists, sources, _kind: 'live', playable: true };
}

export default function ListeningAtlasView({ token, accountId, ...props }) {
  return <AtlasSession key={`${accountId ?? ''}:${token}`} token={token} {...props} />;
}

function AtlasSession({ token, embedded, onPlayTrack, onOpenEntity, onSearchFallback }) {
  const [scope, setScope] = useState('combined');
  const [provider, setProvider] = useState('');
  const [genre, setGenre] = useState('');
  const [artist, setArtist] = useState(null);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(EMPTY_PAGE);
  const [loading, setLoading] = useState(Boolean(token));
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [revision, setRevision] = useState(0);
  const [paneMode, setPaneMode] = useState('both'); // 'both' | 'map' | 'ledger'
  const requestRef = useRef(null);
  const svgRef = useRef(null);
  const sessionRef = useRef(null);
  const filterKey = JSON.stringify([scope, provider, genre, query, revision]);
  const filterRef = useRef(filterKey);
  filterRef.current = filterKey;

  useLayoutEffect(() => {
    const session = new AbortController();
    sessionRef.current = session;
    return () => session.abort();
  }, []);

  useEffect(() => {
    if (!token) return;
    setLoading(true);
    setLoadingMore(false);
    setError('');
    const timer = setTimeout(() => load(), query.trim() ? 250 : 0);
    return () => {
      clearTimeout(timer);
      requestRef.current?.abort();
    };
  }, [token, filterKey]);

  async function load(cursor) {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const session = sessionRef.current;
    const isCurrent = () => !controller.signal.aborted && !session.signal.aborted && filterRef.current === filterKey;
    setError('');
    if (cursor) setLoadingMore(true);
    try {
      const response = await fetchListeningAtlas(token, {
        scope, provider, genre_id: genre, q: query.trim(), cursor, recent_days: RECENT_DAYS, limit: 30,
      }, controller.signal);
      if (!isCurrent()) return;
      const data = readAtlasPage(response);
      setPage((previous) => ({
        ...data,
        filterKey,
        tracks: cursor ? [...new Map([...previous.tracks, ...data.tracks].map((track) => [track.key, track])).values()] : data.tracks,
      }));
    } catch (err) {
      if (isCurrent()) setError(err.message || 'The Atlas could not be loaded.');
    } finally {
      if (isCurrent()) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }

  function selectGenre(id) {
    setArtist(null);
    setGenre(id);
  }

  function resetFilters() {
    setScope('combined');
    setProvider('');
    setQuery('');
    selectGenre('');
  }

  async function exportMap(extension) {
    if (!svgRef.current || exporting) return;
    const session = sessionRef.current;
    setExportError('');
    setExporting(true);
    try {
      const snapshot = snapshotMap(svgRef.current);
      const blob = extension === 'png' ? await toPng(snapshot) : snapshot.blob;
      if (!session.signal.aborted) download(blob, extension);
    } catch {
      if (!session.signal.aborted) setExportError(`The ${extension.toUpperCase()} could not be exported.`);
    } finally {
      if (!session.signal.aborted) setExporting(false);
    }
  }

  const map = useMemo(() => buildMap(page.tracks), [page.tracks]);
  const ready = !loading && page.filterKey === filterKey;
  const ledger = artist ? page.tracks.filter((track) => track.artists.some((entry) => entry.key === artist.key)) : page.tracks;
  const facets = page.facets;
  const genres = [...facets.genres];
  if (!genres.some((item) => String(item.id ?? 'unsorted') === 'unsorted')) {
    genres.push({ id: 'unsorted', name: 'Unsorted' });
  }
  const Heading = embedded ? 'h2' : 'h1';

  return (
    <section className={`atlas-view${embedded ? ' is-embedded' : ''}`} aria-label="Listening Atlas">
      <header className="atlas-header">
        <div>
          <Heading className="atlas-title">Listening Atlas</Heading>
          <p className="atlas-subtitle">Explore saved songs and recent listening. Select a genre or artist to filter the track ledger.</p>
        </div>
        <div className="atlas-header-actions">
          <button type="button" className="btn btn-secondary btn-sm" disabled={!ready || !map.regions.length || exporting} onClick={() => exportMap('svg')}>Export SVG</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!ready || !map.regions.length || exporting} onClick={() => exportMap('png')}>Export PNG</button>
          {exportError && <p role="alert" className="field-hint">{exportError}</p>}
        </div>
      </header>
      <div className="atlas-controls">
        <div className="atlas-controls-top">
          <div className="atlas-scope-toggle" role="group" aria-label="Atlas scope">
            {SCOPES.map((value) => (
              <button type="button" key={value} className="atlas-scope-btn" aria-pressed={scope === value}
                onClick={() => { setScope(value); setArtist(null); }}>
                {value === 'recent' ? `Recent (${page.recent_window_days ?? RECENT_DAYS}d)` : value === 'saved' ? 'Saved' : 'Combined'}
              </button>
            ))}
          </div>
          <div className="atlas-search-wrap">
            <input className="atlas-search-input" type="search" aria-label="Search Atlas tracks and artists"
              placeholder="Search tracks or artists" value={query} onChange={(event) => { setQuery(event.target.value); setArtist(null); }} />
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={resetFilters}>Reset filters</button>
        </div>
        <div className="atlas-facet-row" role="group" aria-label="Genres">
          <span className="atlas-facet-label">Genre</span>
          <button type="button" className="atlas-chip" aria-pressed={!genre} onClick={() => selectGenre('')}>All genres</button>
          {genres.map((item) => {
            const id = String(item.id ?? 'unsorted');
            return (
              <button type="button" key={id} className="atlas-chip" aria-pressed={genre === id} onClick={() => selectGenre(id)}>
                {id === 'unsorted' ? 'Unsorted' : item.name}
                {item.track_count != null && <span className="atlas-chip-count">{formatCount(item.track_count)}</span>}
              </button>
            );
          })}
        </div>
        <div className="atlas-facet-row" role="group" aria-label="Providers">
          <span className="atlas-facet-label">Provider</span>
          <button type="button" className="atlas-chip" aria-pressed={!provider} onClick={() => { setProvider(''); setArtist(null); }}>All providers</button>
          {facets.providers.map((item) => (
            <button type="button" key={item.provider} className="atlas-chip" aria-pressed={provider === item.provider}
              onClick={() => { setProvider(item.provider); setArtist(null); }}>
              {item.provider}<span className="atlas-chip-count">{formatCount(item.saved_count)} saved · {formatCount(item.listened_count)} listened</span>
            </button>
          ))}
        </div>
      </div>
      {loading && <p className="field-hint" role="status">Loading Atlas…</p>}
      {error && (
        <div className="alert alert-error" role="alert">
          {error} <button type="button" className="btn btn-secondary btn-sm" onClick={() => ready && page.next_cursor ? load(page.next_cursor) : setRevision((value) => value + 1)}>Retry</button>
        </div>
      )}
      {ready && !error && !page.tracks.length && <p className="atlas-empty">No tracks match these filters.</p>}
      {ready && page.tracks.length > 0 && (
        <>
          <div className="atlas-pane-switch" role="group" aria-label="Atlas view layout">
            {[
              ['both', 'Map & ledger'],
              ['map', 'Constellation'],
              ['ledger', 'Track ledger'],
            ].map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="atlas-scope-btn"
                aria-pressed={paneMode === value}
                onClick={() => setPaneMode(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className={`atlas-workspace is-pane-${paneMode}`}>
            <section className="atlas-map-card" aria-label="Constellation" hidden={paneMode === 'ledger'}>
              <div className="atlas-pane-head">
                <h3 className="atlas-pane-title">Constellation</h3>
                <p className="atlas-pane-meta">Node size shows distinct saved tracks in the loaded results.</p>
              </div>
              <div className="atlas-svg-wrap">
                <AtlasMap map={map} genre={genre} artist={artist} setGenre={selectGenre} setArtist={setArtist} svgRef={svgRef} />
              </div>
              <div className="atlas-legend">
                <span className="atlas-legend-item"><i className="atlas-legend-line" />Available</span>
                <span className="atlas-legend-item"><i className="atlas-legend-line is-listened" />Listened</span>
                <span className="atlas-legend-item"><i className="atlas-legend-dot" />Recent play</span>
              </div>
            </section>
            {paneMode !== 'map' && (
              <section className="atlas-ledger-card" aria-label="Track ledger">
                <div className="atlas-pane-head">
                  <h3 className="atlas-pane-title">Track ledger</h3>
                  <span className="atlas-pane-meta">{formatCount(ledger.length)} shown · {formatCount(page.tracks.length)} loaded</span>
                </div>
                {artist && (
                  <div className="atlas-inspector" aria-live="polite">
                    <div><strong>{artist.name}</strong><p className="atlas-inspector-meta">{formatCount(map.savedByArtist.get(artist.key)?.size)} distinct saved tracks</p></div>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setArtist(null)}>Clear artist</button>
                  </div>
                )}
                <ul className="atlas-track-list">
                  {ledger.map((track) => {
                    const playable = playbackTrack(track);
                    return (
                      <li key={track.key} className="atlas-track-row">
                        <div className="atlas-track-main">
                          <div className="atlas-track-info">
                            <p className="atlas-track-title">{track.title}</p>
                            <div className="atlas-track-artists">
                              {track.artists.map((entry) => (
                                <button type="button" key={entry.key} className="atlas-artist-link"
                                  onClick={() => entry.artist_id != null
                                    ? onOpenEntity({ provider: 'Local', kind: 'artist', external_id: String(entry.artist_id), name: entry.name })
                                    : onSearchFallback(entry.name)}>
                                  {entry.name}
                                </button>
                              ))}
                            </div>
                          </div>
                          {playable && <button type="button" className="btn btn-secondary btn-sm" aria-label={`Play ${track.title}`} onClick={() => onPlayTrack(playable)}>Play</button>}
                        </div>
                        <div className="atlas-track-meta">
                          <div className="atlas-rel-list">
                            {track.sources.map((source) => (
                              <span key={`${source.provider}:${source.external_id}:${source.relationship}`} className={`atlas-rel-badge is-${source.relationship}`}>
                                {source.provider} · {source.relationship === 'available' ? 'Available' : 'Listened'}
                              </span>
                            ))}
                          </div>
                          <span className="atlas-track-stats">{track.genre?.name || 'Unsorted'} · {formatCount(track.plays)} plays</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {ledger.length === 0 && <p className="atlas-empty">No tracks for this artist in the loaded results.</p>}
                {page.next_cursor && (
                  <div className="atlas-ledger-foot">
                    <button type="button" className="btn btn-secondary btn-sm" disabled={loadingMore} onClick={() => load(page.next_cursor)}>
                      {loadingMore ? 'Loading…' : 'Load more'}
                    </button>
                  </div>
                )}
              </section>
            )}
          </div>
        </>
      )}
    </section>
  );
}
