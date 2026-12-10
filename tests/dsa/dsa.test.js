const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TrieSearch,
  LRUCache,
  BlendGraph,
  SmartShuffleHeap,
} = require('../../src/dsa');

test('TrieSearch: prefix search, fuzzy Levenshtein search, and validation', () => {
  const trie = new TrieSearch();
  assert.equal(trie.size, 0);
  assert.deepEqual(trie.searchPrefix('neon'), []);
  assert.deepEqual(trie.fuzzySearch('neon'), []);

  trie.insert('Neon Boulevard', { id: 1 });
  trie.insert('Neon Rain', { id: 2 });
  trie.insert('Night Bus Window', { id: 45 });
  trie.insert('Coffee & Vinyl', { id: 9 });
  assert.equal(trie.size, 4);

  const prefixHits = trie.searchPrefix('neo', 5);
  assert.deepEqual(
    prefixHits.map((r) => r.term),
    ['Neon Boulevard', 'Neon Rain']
  );

  // Typo tolerance: "Neon Rian" (distance 2) and "Neom Rain" (distance 1)
  const fuzzyHits = trie.fuzzySearch('Neom Rain', 2, 5);
  assert.equal(fuzzyHits[0].term, 'Neon Rain');
  assert.equal(fuzzyHits[0].distance, 1);

  assert.throws(() => trie.insert(123), TypeError);
  assert.throws(() => trie.fuzzySearch('a', -1), RangeError);
});

test('LRUCache: O(1) get/put, LRU eviction, promotion, delete, and capacity validation', () => {
  assert.throws(() => new LRUCache(0), RangeError);
  assert.throws(() => new LRUCache(-3), RangeError);

  const cache = new LRUCache(2);
  assert.equal(cache.put('track:1', 'yt_001'), null);
  assert.equal(cache.put('track:2', 'sc_002'), null);
  assert.equal(cache.size, 2);

  // Access track:1 so track:2 becomes LRU
  assert.equal(cache.get('track:1'), 'yt_001');

  // Inserting track:3 must evict track:2
  const evicted = cache.put('track:3', 'sp_003');
  assert.equal(evicted, 'track:2');
  assert.equal(cache.get('track:2'), undefined);
  assert.equal(cache.get('track:1'), 'yt_001');
  assert.equal(cache.get('track:3'), 'sp_003');

  assert.equal(cache.delete('track:1'), true);
  assert.equal(cache.delete('track:1'), false);
  assert.equal(cache.size, 1);

  cache.clear();
  assert.equal(cache.size, 0);
});

test('BlendGraph: weighted intersection, shared genre bridge, deduplication, and empty cases', () => {
  const graph = new BlendGraph();
  assert.deepEqual(graph.findBlend(1, 2, 10), []);

  graph.build({
    userTracks: [
      { userId: 1, trackId: 1, weight: 4 },
      { userId: 1, trackId: 9, weight: 3 },
      { userId: 1, trackId: 14, weight: 2 },
      { userId: 2, trackId: 1, weight: 3 },
      { userId: 2, trackId: 9, weight: 2 },
      { userId: 2, trackId: 5, weight: 4 },
    ],
    trackGenres: [
      { trackId: 1, genreId: 1 },
      { trackId: 9, genreId: 3 },
      { trackId: 14, genreId: 4 },
      { trackId: 5, genreId: 2 },
      { trackId: 34, genreId: 1 }, // bridge track in shared genre 1
    ],
  });

  const blend = graph.findBlend(1, 2, 10);
  // Track 1 (4+3+5 shared +2 genre = 14) and Track 9 (3+2+5 shared +2 genre = 12) top the list
  assert.equal(blend[0].trackId, 1);
  assert.equal(blend[0].isShared, true);
  assert.equal(blend[1].trackId, 9);
  assert.equal(blend[1].isShared, true);

  // Deduplication check
  const ids = blend.map((b) => b.trackId);
  assert.equal(new Set(ids).size, ids.length);
});

test('SmartShuffleHeap: min-heap ordering, stable tie-breaking, and computeWeight', () => {
  const heap = new SmartShuffleHeap();
  assert.equal(heap.peek(), null);
  assert.equal(heap.pop(), null);

  const wHighAffinity = SmartShuffleHeap.computeWeight({
    skipRate: 0.0,
    recencyHours: 48,
    affinity: 0.9,
  });
  const wOftenSkipped = SmartShuffleHeap.computeWeight({
    skipRate: 0.8,
    recencyHours: 2,
    affinity: 0.2,
  });

  assert.ok(wHighAffinity < wOftenSkipped);

  heap.push({ id: 'skipped' }, wOftenSkipped);
  heap.push({ id: 'favorite' }, wHighAffinity);
  heap.push({ id: 'tie_first' }, 3.0);
  heap.push({ id: 'tie_second' }, 3.0);

  assert.equal(heap.size, 4);
  assert.equal(heap.peek().item.id, 'favorite');

  const order = [];
  while (heap.size > 0) {
    order.push(heap.pop().item.id);
  }
  assert.deepEqual(order, ['favorite', 'tie_first', 'tie_second', 'skipped']);
});
