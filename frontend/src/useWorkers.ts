import { useCallback, useEffect, useState } from "react";
import { getWorkerState, setWorkerReplicas, type WorkerState } from "./api";

const POLL_MS = 3000;

/**
 * Tracks the worker Deployment's desired and ready replica counts. Ready lags behind desired
 * while pods start, so this polls. `available` is null until the first response; it becomes
 * false if the endpoint never works (for example when running under Docker Compose).
 */
export function useWorkers() {
  const [state, setState] = useState<WorkerState | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);

  const load = useCallback(async () => {
    try {
      setState(await getWorkerState());
      setAvailable(true);
    } catch {
      // A transient failure after a successful load keeps the last known state.
      setAvailable((previous) => previous ?? false);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const scale = useCallback(
    async (replicas: number) => {
      await setWorkerReplicas(replicas);
      setState((current) => (current ? { ...current, desired: replicas } : current));
      void load();
    },
    [load],
  );

  return { state, available, scale };
}
