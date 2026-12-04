/**
 * @fileoverview A bounded in-process map whose entries expire a fixed time after they are set.
 * Every entry gets the same lifetime, so the entry set longest ago is also the next to expire,
 * and it is the one dropped when the map grows past its bound.
 * @module services/pubchem/ttl-cache
 */

export class TtlCache<K, V> {
  private readonly entries = new Map<K, { expiresAt: number; value: V }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs: number, maxEntries: number) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  /** The value set for `key` less than `ttlMs` ago; undefined once that time is up. */
  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return;
    }
    return entry.value;
  }

  /** Sets `key` for `ttlMs` from now, then drops the entry set longest ago if the map holds more
   * than `maxEntries`. */
  set(key: K, value: V): void {
    // Deleted first, so a key set again moves to the end of the insertion order.
    this.entries.delete(key);
    this.entries.set(key, { expiresAt: Date.now() + this.ttlMs, value });
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
  }
}
