"use client";

import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { errorMessage } from "./media-utils";

interface AsyncState<T> {
  data: T | null;
  error: string | null;
  key: string;
  settled: string | null;
}

export function useAsync<T>(key: string, load: () => Promise<T>) {
  const [state, setState] = useState<AsyncState<T>>({ data: null, error: null, key, settled: null });
  const [version, setVersion] = useState(0);
  const request = `${key}#${version}`;
  const run = useEffectEvent(load);

  useEffect(() => {
    let cancelled = false;
    run().then(
      (data) => {
        if (!cancelled) setState({ data, error: null, key, settled: request });
      },
      (error: unknown) => {
        if (cancelled) return;
        setState((prev) => ({
          data: prev.key === key ? prev.data : null,
          error: errorMessage(error),
          key,
          settled: request,
        }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key, request]);

  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const mutate = useCallback((update: (data: T) => T) => {
    setState((prev) => (prev.data === null ? prev : { ...prev, data: update(prev.data) }));
  }, []);

  const fresh = state.key === key;
  return {
    data: fresh ? state.data : null,
    error: fresh ? state.error : null,
    loading: state.settled !== request,
    reload,
    mutate,
  };
}
