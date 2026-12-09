import { useEffect, useState } from "react";
import { listJobs, type Job } from "./api";

export type Connection = "connecting" | "live" | "reconnecting";

/**
 * Keeps a job list in sync with the SSE endpoint. The server pushes the full
 * list on every tick, so each event replaces the current state.
 */
export function useLiveJobs() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    // The stream's first event arrives after the server's poll interval, so load immediately.
    listJobs()
      .then((initial) => active && setJobs((current) => (current.length ? current : initial)))
      .catch((e: Error) => active && setError(e.message));

    const source = new EventSource("/api/jobs-live");
    source.onopen = () => {
      setConnection("live");
      setError(null);
    };
    source.onmessage = (event) => {
      try {
        setJobs(JSON.parse(event.data) as Job[]);
      } catch {
        setError("Received malformed data from the live stream");
      }
    };
    // EventSource reconnects on its own; just reflect the state.
    source.onerror = () => setConnection("reconnecting");

    return () => {
      active = false;
      source.close();
    };
  }, []);

  /** Show a freshly submitted job right away instead of waiting for the next tick. */
  const addJob = (job: Job) =>
    setJobs((current) => (current.some((j) => j.id === job.id) ? current : [job, ...current]));

  return { jobs, connection, error, addJob };
}
