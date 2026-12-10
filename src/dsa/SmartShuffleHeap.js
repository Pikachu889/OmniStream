/**
 * Min-Heap Priority Queue for "Smart Shuffle" playback ordering.
 * Pure from-scratch binary min-heap with stable FIFO tie-breaking.
 * Lower weight = higher playback priority (played earlier).
 */

class SmartShuffleHeap {
  /**
   * Initialize an empty Min-Heap.
   * Time: O(1) | Space: O(1)
   */
  constructor() {
    this._heap = [];
    this._seq = 0;
  }

  /**
   * Compute a deterministic playback weight from skip rate, recency, and user affinity.
   * Lower score means earlier playback:
   * - Higher skipRate (0..1) increases weight (pushes track later)
   * - Higher recencyHours (hours since last play) decreases weight (surfaces older unplayed tracks)
   * - Higher affinity (0..1) decreases weight (prioritizes liked/often-played tracks)
   * Time: O(1) | Space: O(1)
   * @param {Object} [metrics={}]
   * @param {number} [metrics.skipRate=0] - Fraction in [0, 1]
   * @param {number} [metrics.recencyHours=24] - Non-negative hours since last play
   * @param {number} [metrics.affinity=0.5] - Affinity score in [0, 1]
   * @returns {number}
   */
  static computeWeight({
    skipRate = 0,
    recencyHours = 24,
    affinity = 0.5,
  } = {}) {
    const safeSkip = Math.min(Math.max(Number(skipRate) || 0, 0), 1);
    const safeRecency = Math.max(Number(recencyHours) || 0, 0);
    const safeAffinity = Math.min(Math.max(Number(affinity) || 0, 0), 1);

    const recencyBonus = Math.min(safeRecency / 24, 2); // capped at 2.0
    return Number(
      (5.0 + safeSkip * 4.0 - safeAffinity * 3.0 - recencyBonus).toFixed(6)
    );
  }

  /**
   * Insert an item into the min-heap.
   * Time: O(log N) | Space: O(1)
   * @param {*} item
   * @param {number} [weight] - Optional explicit numeric weight; computed from item metrics if omitted
   * @returns {number} new heap size
   */
  push(item, weight) {
    if (item === undefined || item === null) {
      throw new TypeError('item cannot be null or undefined');
    }
    const resolvedWeight =
      weight !== undefined ? weight : SmartShuffleHeap.computeWeight(item);

    if (typeof resolvedWeight !== 'number' || Number.isNaN(resolvedWeight)) {
      throw new TypeError('weight must be a valid number');
    }

    const entry = {
      item,
      weight: resolvedWeight,
      seq: this._seq++,
    };
    this._heap.push(entry);
    this._siftUp(this._heap.length - 1);
    return this._heap.length;
  }

  /**
   * Remove and return the item with the smallest weight.
   * Time: O(log N) | Space: O(1)
   * @returns {{item: *, weight: number}|null}
   */
  pop() {
    if (this._heap.length === 0) {
      return null;
    }
    const min = this._heap[0];
    const last = this._heap.pop();
    if (this._heap.length > 0) {
      this._heap[0] = last;
      this._siftDown(0);
    }
    return { item: min.item, weight: min.weight };
  }

  /**
   * Return the smallest-weight item without removing it.
   * Time: O(1) | Space: O(1)
   * @returns {{item: *, weight: number}|null}
   */
  peek() {
    if (this._heap.length === 0) {
      return null;
    }
    const min = this._heap[0];
    return { item: min.item, weight: min.weight };
  }

  /**
   * Current number of items in the heap.
   * Time: O(1) | Space: O(1)
   * @returns {number}
   */
  get size() {
    return this._heap.length;
  }

  _compare(a, b) {
    if (a.weight !== b.weight) return a.weight - b.weight;
    return a.seq - b.seq;
  }

  _siftUp(idx) {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this._compare(this._heap[i], this._heap[parent]) < 0) {
        const tmp = this._heap[i];
        this._heap[i] = this._heap[parent];
        this._heap[parent] = tmp;
        i = parent;
      } else {
        break;
      }
    }
  }

  _siftDown(idx) {
    let i = idx;
    const n = this._heap.length;
    while (true) {
      let smallest = i;
      const left = (i << 1) + 1;
      const right = left + 1;

      if (left < n && this._compare(this._heap[left], this._heap[smallest]) < 0) {
        smallest = left;
      }
      if (right < n && this._compare(this._heap[right], this._heap[smallest]) < 0) {
        smallest = right;
      }
      if (smallest === i) break;

      const tmp = this._heap[i];
      this._heap[i] = this._heap[smallest];
      this._heap[smallest] = tmp;
      i = smallest;
    }
  }
}

module.exports = SmartShuffleHeap;
