import { useState, type FormEvent } from "react";
import { submitJob, type Job } from "./api";
import { useLiveJobs } from "./useLiveJobs";
import WorkersCard from "./WorkersCard";

const EXAMPLES = [
  "Promise.resolve(42)",
  "new Promise((r) => setTimeout(() => r('done after 3s'), 3000))",
  "[1, 2, 3].map((n) => n * 2)",
  "(() => { throw new Error('boom') })()",
];

const formatTime = (value: string | Date) => new Date(value).toLocaleTimeString();

function StatusBadge({ status }: { status: Job["status"] }) {
  return <span className={`badge badge-${status}`}>{status}</span>;
}

function JobRow({ job }: { job: Job }) {
  return (
    <li className="job">
      <div className="job-head">
        <StatusBadge status={job.status} />
        <code className="job-id" title={job.id}>
          {job.id.slice(0, 8)}
        </code>
        <time className="job-time">{formatTime(job.submitted_at)}</time>
      </div>
      <pre className="job-fn">{job.fn}</pre>
      {job.result !== null && job.result !== "" && (
        <div className={`job-result ${job.status === "failed" ? "is-error" : ""}`}>
          <span>{job.status === "failed" ? "Error" : "Result"}</span>
          <pre>{job.result}</pre>
        </div>
      )}
    </li>
  );
}

export default function App() {
  const { jobs, connection, error, addJob } = useLiveJobs();
  const [fn, setFn] = useState(EXAMPLES[0]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!fn.trim() || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      addJob(await submitJob(fn));
    } catch (e) {
      setSubmitError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  const counts = jobs.reduce<Record<string, number>>((acc, j) => {
    acc[j.status] = (acc[j.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <main className="app">
      <header className="header">
        <h1>Job Worker</h1>
        <span className={`conn conn-${connection}`}>
          <i /> {connection}
        </span>
      </header>

      <section className="card">
        <h2>Submit a job</h2>
        <form onSubmit={onSubmit}>
          <label htmlFor="fn">JavaScript expression (executed with eval on the worker)</label>
          <textarea
            id="fn"
            rows={4}
            value={fn}
            onChange={(e) => setFn(e.target.value)}
            spellCheck={false}
            placeholder="Promise.resolve(42)"
          />
          <div className="examples">
            {EXAMPLES.map((example) => (
              <button type="button" key={example} className="chip" onClick={() => setFn(example)}>
                {example.length > 28 ? `${example.slice(0, 28)}…` : example}
              </button>
            ))}
          </div>
          <div className="actions">
            <button type="submit" disabled={submitting || !fn.trim()}>
              {submitting ? "Submitting…" : "Submit job"}
            </button>
            {submitError && <span className="error">{submitError}</span>}
          </div>
        </form>
      </section>

      <WorkersCard />

      <section className="card">
        <div className="list-head">
          <h2>Jobs</h2>
          <div className="counts">
            {(["pending", "processing", "done", "failed"] as const).map((s) => (
              <span key={s} className={`badge badge-${s}`}>
                {s} {counts[s] ?? 0}
              </span>
            ))}
          </div>
        </div>
        {error && <p className="error">{error}</p>}
        {jobs.length === 0 ? (
          <p className="empty">No jobs yet. Submit one above.</p>
        ) : (
          <ul className="jobs">
            {jobs.map((job) => (
              <JobRow key={job.id} job={job} />
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
