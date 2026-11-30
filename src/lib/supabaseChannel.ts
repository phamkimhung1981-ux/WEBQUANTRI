import { subscribeQuotaManager, getQuotaManagerState } from '../utils/firestoreQuotaManager';

interface CacheEntry<T> {
  data: T;
  fetchedAt: number;
  ttlMs: number;
}

const supabaseMemoryCache = new Map<string, CacheEntry<unknown>>();
const supabaseInFlight = new Map<string, Promise<unknown>>();

export function getCachedSupabaseValue<T>(cacheKey: string, allowStale = false): T | undefined {
  const entry = supabaseMemoryCache.get(cacheKey);
  if (!entry) return undefined;
  if (allowStale || Date.now() - entry.fetchedAt < entry.ttlMs) {
    return entry.data as T;
  }
  return undefined;
}

export function setCachedSupabaseValue<T>(
  cacheKey: string,
  data: T,
  ttlMs = 3 * 60 * 1000
): void {
  supabaseMemoryCache.set(cacheKey, {
    data,
    fetchedAt: Date.now(),
    ttlMs,
  });
}

export function invalidateSupabaseCache(keyOrPrefix: string): void {
  for (const key of Array.from(supabaseMemoryCache.keys())) {
    if (key === keyOrPrefix || key.startsWith(`${keyOrPrefix}:`) || key.startsWith(keyOrPrefix)) {
      supabaseMemoryCache.delete(key);
    }
  }
}

export function clearAllSupabaseCaches(): void {
  supabaseMemoryCache.clear();
  supabaseInFlight.clear();
}

export interface SupabaseSubscriptionChannel<T> {
  subscribe: (callback: (data: T) => void, onError?: (err: Error) => void) => () => void;
  refresh: (force?: boolean) => Promise<T | undefined>;
  publish: (data: T) => void;
  invalidate: (autoRefreshIfSubscribed?: boolean) => void;
  getSnapshot: () => T | undefined;
}

/**
 * Kênh đồng bộ có bộ nhớ đệm TTL & chống gọi trùng (in-flight deduplication)
 * dành riêng cho Supabase — hoàn toàn độc lập với hạn mức Firestore.
 */
export function createSupabaseSubscriptionChannel<T>(options: {
  cacheKey: string;
  ttlMs: number;
  fetcher: () => Promise<T>;
  getFallback?: () => T | undefined;
  onData?: (data: T) => void;
  onError?: (err: unknown) => void;
}): SupabaseSubscriptionChannel<T> {
  const subscribers = new Set<(data: T) => void>();
  const errorHandlers = new Set<(err: Error) => void>();
  let unsubManualSync: (() => void) | null = null;
  let lastSeenEpoch = getQuotaManagerState().epoch;

  const notifySubscribers = (data: T) => {
    subscribers.forEach((cb) => {
      try {
        cb(data);
      } catch {
        // isolate subscriber UI errors
      }
    });
  };

  const refresh = async (force = false): Promise<T | undefined> => {
    const now = Date.now();
    const existing = supabaseMemoryCache.get(options.cacheKey);

    if (!force && existing && now - existing.fetchedAt < existing.ttlMs) {
      const cached = existing.data as T;
      notifySubscribers(cached);
      return cached;
    }

    const inflight = supabaseInFlight.get(options.cacheKey);
    if (inflight) {
      try {
        const shared = (await inflight) as T;
        notifySubscribers(shared);
        return shared;
      } catch {
        // handled by original caller
      }
    }

    const promise = (async () => {
      try {
        const data = await options.fetcher();
        supabaseMemoryCache.set(options.cacheKey, {
          data,
          fetchedAt: Date.now(),
          ttlMs: options.ttlMs,
        });
        options.onData?.(data);
        notifySubscribers(data);
        return data;
      } catch (err) {
        options.onError?.(err);
        const fallback =
          getCachedSupabaseValue<T>(options.cacheKey, true) ?? options.getFallback?.();
        if (fallback !== undefined) {
          notifySubscribers(fallback);
          return fallback;
        }
        const asError = err instanceof Error ? err : new Error(String(err));
        errorHandlers.forEach((eh) => {
          try {
            eh(asError);
          } catch {
            // ignore
          }
        });
        return undefined;
      } finally {
        supabaseInFlight.delete(options.cacheKey);
      }
    })();

    supabaseInFlight.set(options.cacheKey, promise);
    return promise;
  };

  const ensureManualSyncListener = () => {
    if (unsubManualSync) return;
    lastSeenEpoch = getQuotaManagerState().epoch;
    unsubManualSync = subscribeQuotaManager((qs) => {
      if (qs.epoch > lastSeenEpoch) {
        lastSeenEpoch = qs.epoch;
        if (subscribers.size > 0) {
          void refresh(true);
        }
      }
    });
  };

  const maybeReleaseManualSyncListener = () => {
    if (subscribers.size === 0 && unsubManualSync) {
      unsubManualSync();
      unsubManualSync = null;
    }
  };

  return {
    subscribe(callback, onError) {
      subscribers.add(callback);
      if (onError) errorHandlers.add(onError);
      ensureManualSyncListener();

      const immediate =
        getCachedSupabaseValue<T>(options.cacheKey, true) ?? options.getFallback?.();
      if (immediate !== undefined) {
        try {
          callback(immediate);
        } catch {
          // ignore
        }
      }

      void refresh(false);

      return () => {
        subscribers.delete(callback);
        if (onError) errorHandlers.delete(onError);
        maybeReleaseManualSyncListener();
      };
    },
    refresh,
    publish(data: T) {
      setCachedSupabaseValue(options.cacheKey, data, options.ttlMs);
      options.onData?.(data);
      notifySubscribers(data);
    },
    invalidate(autoRefreshIfSubscribed = true) {
      invalidateSupabaseCache(options.cacheKey);
      if (autoRefreshIfSubscribed && subscribers.size > 0) {
        void refresh(true);
      }
    },
    getSnapshot() {
      return getCachedSupabaseValue<T>(options.cacheKey, true) ?? options.getFallback?.();
    },
  };
}
