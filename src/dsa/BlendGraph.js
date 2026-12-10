/**
 * Bipartite User-Track-Genre Graph for Algorithmic "Blend" Playlists.
 * Pure from-scratch adjacency list + BFS/weighted intersection implementation.
 */

class BlendGraph {
  /**
   * Initialize an empty BlendGraph.
   * Time: O(1) | Space: O(1)
   */
  constructor() {
    this.userToTracks = new Map(); // userId -> Map<trackId, weight>
    this.trackToUsers = new Map(); // trackId -> Map<userId, weight>
    this.trackToGenre = new Map(); // trackId -> genreId
    this.genreToTracks = new Map(); // genreId -> Set<trackId>
  }

  /**
   * Build the graph from user-track interaction edges and optional track-genre edges.
   * Time: O(V + E) | Space: O(V + E)
   * @param {Object} data
   * @param {Array<{userId: string|number, trackId: string|number, weight?: number}>} [data.userTracks=[]]
   * @param {Array<{trackId: string|number, genreId: string|number}>} [data.trackGenres=[]]
   */
  build({ userTracks = [], trackGenres = [] } = {}) {
    if (!Array.isArray(userTracks) || !Array.isArray(trackGenres)) {
      throw new TypeError('userTracks and trackGenres must be arrays');
    }

    this.userToTracks.clear();
    this.trackToUsers.clear();
    this.trackToGenre.clear();
    this.genreToTracks.clear();

    for (const edge of userTracks) {
      if (!edge || edge.userId == null || edge.trackId == null) continue;
      const weight = typeof edge.weight === 'number' && edge.weight > 0 ? edge.weight : 1;
      this.addUserTrackEdge(edge.userId, edge.trackId, weight);
    }

    for (const tg of trackGenres) {
      if (!tg || tg.trackId == null || tg.genreId == null) continue;
      this.trackToGenre.set(tg.trackId, tg.genreId);
      if (!this.genreToTracks.has(tg.genreId)) {
        this.genreToTracks.set(tg.genreId, new Set());
      }
      this.genreToTracks.get(tg.genreId).add(tg.trackId);
    }
  }

  /**
   * Add or accumulate a weighted edge between a user and a track.
   * Time: O(1) average | Space: O(1)
   * @param {string|number} userId
   * @param {string|number} trackId
   * @param {number} [weight=1]
   */
  addUserTrackEdge(userId, trackId, weight = 1) {
    if (userId == null || trackId == null) {
      throw new TypeError('userId and trackId are required');
    }
    if (typeof weight !== 'number' || Number.isNaN(weight) || weight <= 0) {
      throw new RangeError('weight must be a positive number');
    }

    if (!this.userToTracks.has(userId)) {
      this.userToTracks.set(userId, new Map());
    }
    const uMap = this.userToTracks.get(userId);
    uMap.set(trackId, (uMap.get(trackId) || 0) + weight);

    if (!this.trackToUsers.has(trackId)) {
      this.trackToUsers.set(trackId, new Map());
    }
    const tMap = this.trackToUsers.get(trackId);
    tMap.set(userId, (tMap.get(userId) || 0) + weight);
  }

  /**
   * Find blended tracks for two users using BFS neighborhood expansion and weighted intersection.
   * Time: O(V + E + K log K) where K = candidate tracks | Space: O(K)
   * @param {string|number} userA
   * @param {string|number} userB
   * @param {number} [limit=20]
   * @returns {Array<{trackId: string|number, score: number, userAWeight: number, userBWeight: number, isShared: boolean}>}
   */
  findBlend(userA, userB, limit = 20) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new RangeError('limit must be a non-negative integer');
    }
    if (limit === 0 || userA == null || userB == null) {
      return [];
    }

    const tracksA = this.userToTracks.get(userA) || new Map();
    const tracksB = this.userToTracks.get(userB) || new Map();
    if (tracksA.size === 0 && tracksB.size === 0) {
      return [];
    }

    // BFS 1-hop: collect all candidate tracks from both users and compute genre overlap
    const genreA = this._computeUserGenres(tracksA);
    const genreB = this._computeUserGenres(tracksB);
    const sharedGenres = new Set();
    for (const g of genreA.keys()) {
      if (genreB.has(g)) sharedGenres.add(g);
    }

    const candidateIds = new Set([...tracksA.keys(), ...tracksB.keys()]);

    // BFS 2-hop: expand through shared genres to surface bridge tracks
    for (const g of sharedGenres) {
      const genreTracks = this.genreToTracks.get(g);
      if (!genreTracks) continue;
      for (const tid of genreTracks) {
        candidateIds.add(tid);
      }
    }

    const scored = [];
    for (const trackId of candidateIds) {
      const wA = tracksA.get(trackId) || 0;
      const wB = tracksB.get(trackId) || 0;
      const isShared = wA > 0 && wB > 0;
      const genreId = this.trackToGenre.get(trackId);
      const genreBonus = genreId != null && sharedGenres.has(genreId) ? 2 : 0;
      const sharedBonus = isShared ? 5 : 0;
      const score = wA + wB + sharedBonus + genreBonus;

      if (score > 0) {
        scored.push({
          trackId,
          score,
          userAWeight: wA,
          userBWeight: wB,
          isShared,
        });
      }
    }

    // Deterministic ordering: highest score first, then shared before non-shared, then trackId ascending
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.isShared !== b.isShared) return a.isShared ? -1 : 1;
      if (a.trackId < b.trackId) return -1;
      if (a.trackId > b.trackId) return 1;
      return 0;
    });

    return scored.slice(0, limit);
  }

  _computeUserGenres(trackWeights) {
    const genres = new Map();
    for (const [trackId, weight] of trackWeights.entries()) {
      const genreId = this.trackToGenre.get(trackId);
      if (genreId != null) {
        genres.set(genreId, (genres.get(genreId) || 0) + weight);
      }
    }
    return genres;
  }
}

module.exports = BlendGraph;
