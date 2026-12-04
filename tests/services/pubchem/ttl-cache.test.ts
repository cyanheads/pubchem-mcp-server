/**
 * @fileoverview TtlCache: a bounded in-process map whose entries expire a fixed time after they
 * are set, dropping the entry set longest ago once it holds more than its bound.
 * @module tests/services/pubchem/ttl-cache
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TtlCache } from '@/services/pubchem/ttl-cache.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('TtlCache', () => {
  it('returns a value until its time is up, then nothing', () => {
    const cache = new TtlCache<number, boolean>(1_000, 10);
    cache.set(10, false);

    vi.advanceTimersByTime(999);
    expect(cache.get(10)).toBe(false);
    vi.advanceTimersByTime(1);
    expect(cache.get(10)).toBeUndefined();
  });

  it('restarts an entry’s time when it is set again', () => {
    const cache = new TtlCache<number, number>(1_000, 10);
    cache.set(10, 1);
    vi.advanceTimersByTime(600);
    cache.set(10, 2);
    vi.advanceTimersByTime(600);

    expect(cache.get(10)).toBe(2);
  });

  it('drops the entry set longest ago once it holds more than its bound', () => {
    const cache = new TtlCache<number, number>(1_000, 2);
    cache.set(1, 1);
    cache.set(2, 2);
    cache.set(1, 11);
    cache.set(3, 3);

    expect(cache.get(2)).toBeUndefined();
    expect(cache.get(1)).toBe(11);
    expect(cache.get(3)).toBe(3);
  });
});
