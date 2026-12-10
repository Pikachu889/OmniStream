/**
 * LRU Cache implemented from scratch with a Doubly Linked List + Hash Map.
 * Guarantees O(1) average time complexity for get, put, and delete.
 */

class DLLNode {
  constructor(key, value) {
    this.key = key;
    this.value = value;
    this.prev = null;
    this.next = null;
  }
}

class LRUCache {
  /**
   * Initialize bounded LRU cache.
   * Time: O(1) | Space: O(capacity)
   * @param {number} capacity - Must be a positive integer
   */
  constructor(capacity = 100) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError('capacity must be a positive integer');
    }
    this.capacity = capacity;
    this.map = new Map();

    // Sentinel head (most recently used side) and tail (least recently used side)
    this.head = new DLLNode(null, null);
    this.tail = new DLLNode(null, null);
    this.head.next = this.tail;
    this.tail.prev = this.head;
  }

  /**
   * Retrieve value by key and promote entry to most-recently-used.
   * Time: O(1) average | Space: O(1)
   * @param {*} key
   * @returns {*|undefined}
   */
  get(key) {
    if (!this.map.has(key)) {
      return undefined;
    }
    const node = this.map.get(key);
    this._moveToFront(node);
    return node.value;
  }

  /**
   * Insert or update key-value pair; evicts LRU entry if at capacity.
   * Time: O(1) average | Space: O(1)
   * @param {*} key
   * @param {*} value
   * @returns {*} evicted key if eviction occurred, otherwise null
   */
  put(key, value) {
    if (key === undefined || key === null) {
      throw new TypeError('key cannot be null or undefined');
    }

    if (this.map.has(key)) {
      const node = this.map.get(key);
      node.value = value;
      this._moveToFront(node);
      return null;
    }

    let evictedKey = null;
    if (this.map.size >= this.capacity) {
      const lru = this.tail.prev;
      if (lru && lru !== this.head) {
        this._removeNode(lru);
        this.map.delete(lru.key);
        evictedKey = lru.key;
      }
    }

    const newNode = new DLLNode(key, value);
    this._insertFront(newNode);
    this.map.set(key, newNode);
    return evictedKey;
  }

  /**
   * Remove a specific key from the cache (useful for availability invalidation).
   * Time: O(1) average | Space: O(1)
   * @param {*} key
   * @returns {boolean}
   */
  delete(key) {
    if (!this.map.has(key)) {
      return false;
    }
    const node = this.map.get(key);
    this._removeNode(node);
    this.map.delete(key);
    return true;
  }

  /**
   * Clear all entries from the cache.
   * Time: O(1) | Space: O(1)
   */
  clear() {
    this.map.clear();
    this.head.next = this.tail;
    this.tail.prev = this.head;
  }

  /**
   * Current number of cached entries.
   * Time: O(1) | Space: O(1)
   * @returns {number}
   */
  get size() {
    return this.map.size;
  }

  _insertFront(node) {
    node.next = this.head.next;
    node.prev = this.head;
    this.head.next.prev = node;
    this.head.next = node;
  }

  _removeNode(node) {
    node.prev.next = node.next;
    node.next.prev = node.prev;
    node.prev = null;
    node.next = null;
  }

  _moveToFront(node) {
    this._removeNode(node);
    this._insertFront(node);
  }
}

module.exports = LRUCache;
