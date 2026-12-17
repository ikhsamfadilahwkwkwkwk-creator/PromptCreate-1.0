import { useCallback, useEffect, useRef, useState } from 'react';
import { messageOf } from './api';

export interface Loaded<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => Promise<void>;
}

/** Loads data on mount and whenever `load` changes; `reload()` refreshes on demand. */
export function useLoad<T>(load: () => Promise<T>): Loaded<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const latest = useRef(0);

  useEffect(() => {
    const ticket = (latest.current += 1);
    load().then(
      (result) => {
        if (ticket !== latest.current) return; // superseded by a newer request
        setData(result);
        setError(null);
        setLoading(false);
      },
      (e: unknown) => {
        if (ticket !== latest.current) return;
        setError(messageOf(e));
        setLoading(false);
      },
    );
    return () => {
      latest.current += 1;
    };
  }, [load]);

  const reload = useCallback(async () => {
    const ticket = (latest.current += 1);
    try {
      const result = await load();
      if (ticket !== latest.current) return;
      setData(result);
      setError(null);
    } catch (e) {
      if (ticket === latest.current) setError(messageOf(e));
    } finally {
      if (ticket === latest.current) setLoading(false);
    }
  }, [load]);

  return { data, error, loading, reload };
}

export function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [value, delayMs]);
  return debounced;
}
