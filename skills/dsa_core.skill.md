# DSA Core Skill
- Implement from scratch in `/src/dsa/`; JavaScript or Python to match repository language. No third-party graph, trie, heap, or cache libraries.
- Export small deterministic interfaces; validate inputs and handle empty data.
- Trie: `insert(term)`, `searchPrefix(prefix, limit)`, `fuzzySearch(query, maxDistance, limit)`. Prefix traversal O(L + output); fuzzy matching uses Levenshtein distance with pruning and documented bounds.
- LRUCache: `get(key)`, `put(key, value)`, optional `delete/clear`; doubly linked list + hash map; O(1) average get/put; enforce positive capacity and evict least-recently-used entry.
- BlendGraph: represent user/track or user/genre edges; `build(...)`, `findBlend(userA, userB, limit)` via BFS/weighted intersection; avoid duplicate tracks; deterministic score/tie ordering; target O(V+E) traversal.
- SmartShuffleHeap: min-heap `push(item, weight)`, `pop()`, `peek()`, `size`; O(log N) insert/remove, O(1) peek. Lower score means earlier playback; score combines skip rate, recency, and affinity with explicit defaults.
- Document time/space complexity in every public method header. Keep pure DSA separate from DB/API concerns. Stable tie-breaking and focused unit tests required.

OUTPUT PROTOCOL: Return ONLY production-ready code for the requested file. Do NOT output conversational filler, introductory summaries, or trailing explanations. Use concise inline comments only for complex SQL joins or Big-O algorithmic steps. If a file exceeds 150 lines, split it cleanly or ask before continuing.
