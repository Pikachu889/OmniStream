/**
 * Trie (Prefix Tree) + Levenshtein Distance fuzzy search.
 * Pure from-scratch implementation with zero external DSA libraries.
 */

class TrieNode {
  constructor() {
    this.children = new Map();
    this.isEnd = false;
    this.entries = [];
  }
}

class TrieSearch {
  /**
   * Initialize an empty Trie.
   * Time: O(1) | Space: O(1)
   */
  constructor() {
    this.root = new TrieNode();
    this._termCount = 0;
  }

  /**
   * Insert a term and optional metadata payload into the Trie.
   * Time: O(L) where L = term.length | Space: O(L)
   * @param {string} term
   * @param {*} [metadata=null]
   * @returns {boolean}
   */
  insert(term, metadata = null) {
    if (typeof term !== 'string') {
      throw new TypeError('term must be a string');
    }
    const normalized = term.trim().toLowerCase();
    if (!normalized) {
      return false;
    }

    let node = this.root;
    for (let i = 0; i < normalized.length; i++) {
      const ch = normalized[i];
      if (!node.children.has(ch)) {
        node.children.set(ch, new TrieNode());
      }
      node = node.children.get(ch);
    }

    const exists = node.entries.some(
      (e) => e.term === term.trim() && e.metadata === metadata
    );
    if (!exists) {
      node.entries.push({ term: term.trim(), normalized, metadata });
      if (!node.isEnd) {
        node.isEnd = true;
        this._termCount += 1;
      }
    }
    return true;
  }

  /**
   * Search for exact prefix matches.
   * Time: O(L + K log K) where L = prefix.length, K = collected subtree matches
   * Space: O(K)
   * @param {string} prefix
   * @param {number} [limit=10]
   * @returns {Array<{term: string, metadata: *}>}
   */
  searchPrefix(prefix, limit = 10) {
    if (typeof prefix !== 'string') {
      throw new TypeError('prefix must be a string');
    }
    const maxResults = this._normalizeLimit(limit);
    const normalized = prefix.trim().toLowerCase();
    if (!normalized || maxResults === 0) {
      return [];
    }

    let node = this.root;
    for (let i = 0; i < normalized.length; i++) {
      const ch = normalized[i];
      if (!node.children.has(ch)) {
        return [];
      }
      node = node.children.get(ch);
    }

    const results = [];
    this._collectSubtree(node, results, maxResults * 3);
    results.sort((a, b) => a.normalized.localeCompare(b.normalized));
    return results.slice(0, maxResults).map(({ term, metadata }) => ({
      term,
      metadata,
    }));
  }

  /**
   * Fuzzy search using Trie-guided Levenshtein DP with branch-and-bound pruning.
   * Time: O(M * Q) worst-case where M = Trie nodes visited, Q = query.length (pruned when min row > maxDistance)
   * Space: O(H * Q) recursion stack where H = max term length
   * @param {string} query
   * @param {number} [maxDistance=2]
   * @param {number} [limit=10]
   * @returns {Array<{term: string, metadata: *, distance: number}>}
   */
  fuzzySearch(query, maxDistance = 2, limit = 10) {
    if (typeof query !== 'string') {
      throw new TypeError('query must be a string');
    }
    if (!Number.isInteger(maxDistance) || maxDistance < 0) {
      throw new RangeError('maxDistance must be a non-negative integer');
    }
    const maxResults = this._normalizeLimit(limit);
    const normalized = query.trim().toLowerCase();
    if (!normalized || maxResults === 0) {
      return [];
    }

    const qLen = normalized.length;
    const initialRow = new Array(qLen + 1);
    for (let j = 0; j <= qLen; j++) {
      initialRow[j] = j;
    }

    const matches = [];
    const sortedKeys = Array.from(this.root.children.keys()).sort();
    for (const ch of sortedKeys) {
      this._searchLevenshtein(
        this.root.children.get(ch),
        ch,
        normalized,
        initialRow,
        maxDistance,
        matches
      );
    }

    // Deterministic ordering: smallest edit distance first, then lexicographical
    matches.sort((a, b) => {
      if (a.distance !== b.distance) return a.distance - b.distance;
      return a.normalized.localeCompare(b.normalized);
    });

    return matches
      .slice(0, maxResults)
      .map(({ term, metadata, distance }) => ({ term, metadata, distance }));
  }

  /**
   * Return number of unique normalized terms in the Trie.
   * Time: O(1) | Space: O(1)
   * @returns {number}
   */
  get size() {
    return this._termCount;
  }

  _collectSubtree(node, results, cap) {
    if (results.length >= cap) return;
    if (node.isEnd) {
      for (const entry of node.entries) {
        results.push(entry);
        if (results.length >= cap) return;
      }
    }
    const keys = Array.from(node.children.keys()).sort();
    for (const ch of keys) {
      this._collectSubtree(node.children.get(ch), results, cap);
      if (results.length >= cap) return;
    }
  }

  _searchLevenshtein(node, ch, query, prevRow, maxDistance, matches) {
    const qLen = query.length;
    const currRow = new Array(qLen + 1);
    currRow[0] = prevRow[0] + 1;

    let minInRow = currRow[0];
    for (let j = 1; j <= qLen; j++) {
      const insertCost = currRow[j - 1] + 1;
      const deleteCost = prevRow[j] + 1;
      const replaceCost = prevRow[j - 1] + (query[j - 1] === ch ? 0 : 1);
      const best = Math.min(insertCost, deleteCost, replaceCost);
      currRow[j] = best;
      if (best < minInRow) minInRow = best;
    }

    if (node.isEnd && currRow[qLen] <= maxDistance) {
      for (const entry of node.entries) {
        matches.push({
          term: entry.term,
          normalized: entry.normalized,
          metadata: entry.metadata,
          distance: currRow[qLen],
        });
      }
    }

    // Prune subtree if minimum possible edit distance exceeds maxDistance
    if (minInRow <= maxDistance) {
      const keys = Array.from(node.children.keys()).sort();
      for (const nextCh of keys) {
        this._searchLevenshtein(
          node.children.get(nextCh),
          nextCh,
          query,
          currRow,
          maxDistance,
          matches
        );
      }
    }
  }

  _normalizeLimit(limit) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new RangeError('limit must be a non-negative integer');
    }
    return Math.min(limit, 100);
  }
}

module.exports = TrieSearch;
