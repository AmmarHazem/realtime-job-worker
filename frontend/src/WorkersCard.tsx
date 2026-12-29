import { useState } from "react";
import { MAX_WORKERS, MIN_WORKERS } from "./api";
import { useWorkers } from "./useWorkers";

export default function WorkersCard() {
  const { state, available, scale } = useWorkers();
  // The value being edited; null means "follow what the cluster reports".
  const [target, setTarget] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (available === null) {
    return (
      <section className="card">
        <h2>Workers</h2>
        <p className="empty">Loading…</p>
      </section>
    );
  }
  if (!available || !state) {
    return (
      <section className="card">
        <h2>Workers</h2>
        <p className="empty">
          Scaling isn&apos;t available here. It needs the Kubernetes deployment.
        </p>
      </section>
    );
  }

  const value = target ?? state.desired;
  const changed = value !== state.desired;
  const starting = Math.max(state.desired - state.ready, 0);

  async function apply() {
    setSaving(true);
    setError(null);
    try {
      await scale(value);
      setTarget(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card">
      <div className="list-head">
        <h2>Workers</h2>
        <span className="muted" role="status" aria-live="polite">
          {state.ready} of {state.desired} ready
          {starting > 0 && ` · ${starting} starting`}
        </span>
      </div>

      <div className="worker-dots" aria-hidden="true">
        {Array.from({ length: state.desired }, (_, i) => (
          <i key={i} className={i < state.ready ? "dot dot-ready" : "dot dot-starting"} />
        ))}
      </div>

      <div className="stepper">
        <button
          type="button"
          className="step"
          aria-label="Fewer workers"
          disabled={saving || value <= MIN_WORKERS}
          onClick={() => setTarget(value - 1)}
        >
          −
        </button>
        <output className="stepper-value" aria-label="Number of workers">
          {value}
        </output>
        <button
          type="button"
          className="step"
          aria-label="More workers"
          disabled={saving || value >= MAX_WORKERS}
          onClick={() => setTarget(value + 1)}
        >
          +
        </button>
        <button type="button" className="apply" disabled={!changed || saving} onClick={apply}>
          {saving ? "Scaling…" : "Apply"}
        </button>
        {changed && !saving && (
          <button type="button" className="link" onClick={() => setTarget(null)}>
            Reset
          </button>
        )}
      </div>

      {value < state.desired && (
        <p className="muted hint">
          A stopping worker finishes its current job first (very long jobs may be cut off).
        </p>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
