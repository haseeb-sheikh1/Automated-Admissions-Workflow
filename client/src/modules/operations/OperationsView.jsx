import { useEffect, useRef, useState } from 'react';
import { IconRefresh } from '../../core/icons/Icons.jsx';
import { operationsApi } from './operationsApi.js';
import { formatUserError } from '../../core/utils/friendlyErrors.js';

const STATUSES = ['FAILED', 'PENDING', 'PROCESSING', 'COMPLETED'];

export function OperationsView() {
  const [status, setStatus] = useState('FAILED');
  const [data, setData] = useState({ jobs: [], summary: {} });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [retryingId, setRetryingId] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const requestVersion = useRef(0);

  async function loadJobs(silent = false) {
    const requestId = ++requestVersion.current;
    if (silent) setRefreshing(true);
    else setLoading(true);
    try {
      const next = await operationsApi.listOutbox(status);
      if (requestId === requestVersion.current) {
        setData(next || { jobs: [], summary: {} });
        setError('');
      }
    } catch (err) {
      if (requestId === requestVersion.current) setError(formatUserError(err, 'Could not load background jobs.'));
    } finally {
      if (requestId === requestVersion.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }

  useEffect(() => {
    void loadJobs();
    let inFlight = false;
    const refresh = async () => {
      if (document.visibilityState !== 'visible' || inFlight) return;
      inFlight = true;
      try { await loadJobs(true); } finally { inFlight = false; }
    };
    const interval = setInterval(refresh, 15000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [status]);

  async function retryJob(job) {
    setRetryingId(job.id);
    setNotice('');
    try {
      await operationsApi.retryOutboxJob(job.id);
      setNotice(`Job #${job.id} was queued to retry.`);
      await loadJobs(true);
    } catch (err) {
      setError(formatUserError(err, 'Could not retry this job. Refresh the list and try again.'));
    } finally {
      setRetryingId(null);
    }
  }

  return (
    <section className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {STATUSES.map((value) => (
          <button key={value} type="button" onClick={() => setStatus(value)} className={`rounded-xl border p-4 text-left transition ${status === value ? 'border-blue-300 bg-blue-50' : 'border-slate-200 bg-white hover:border-slate-300'}`}>
            <span className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">{value.toLowerCase()}</span>
            <strong className="mt-1 block text-xl text-slate-900">{data.summary?.[value] ?? '—'}</strong>
          </button>
        ))}
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-3">
          <div>
            <h2 className="m-0 text-sm font-semibold text-slate-900">Background jobs</h2>
            <p className="mb-0 mt-1 text-xs text-slate-500">Job payloads are hidden. Failed jobs can be safely requeued for another attempt.</p>
          </div>
          <button type="button" onClick={() => void loadJobs(true)} disabled={refreshing} className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60">
            <IconRefresh className={`size-4 ${refreshing ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
        {error && <div className="m-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800" role="alert">{error}</div>}
        {notice && <div className="m-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800" role="status">{notice}</div>}
        {loading ? <p className="px-4 py-8 text-center text-xs text-slate-500">Loading jobs…</p> : !data.jobs?.length ? (
          <p className="px-4 py-8 text-center text-xs text-slate-500">No {status.toLowerCase()} jobs.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-xs">
              <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500"><tr><th className="px-4 py-3">Job</th><th className="px-4 py-3">Queue</th><th className="px-4 py-3">Attempts</th><th className="px-4 py-3">Last updated</th><th className="px-4 py-3">Last error</th><th className="px-4 py-3">Action</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {data.jobs.map((job) => (
                  <tr key={job.id} className="align-top">
                    <td className="px-4 py-3"><strong className="block text-slate-800">{job.job_type}</strong><span className="mt-1 block font-mono text-[10px] text-slate-400">#{job.id}</span></td>
                    <td className="px-4 py-3 text-slate-600">{job.queue_name}</td>
                    <td className="px-4 py-3 tabular-nums text-slate-600">{job.attempts}</td>
                    <td className="px-4 py-3 text-slate-600">{job.updated_at ? new Date(job.updated_at).toLocaleString() : '—'}</td>
                    <td className="max-w-sm whitespace-pre-wrap break-words px-4 py-3 text-rose-700">{job.last_error || '—'}</td>
                    <td className="px-4 py-3">{job.status === 'FAILED' && <button type="button" onClick={() => void retryJob(job)} disabled={retryingId === job.id} className="rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1.5 font-semibold text-blue-800 hover:bg-blue-100 disabled:opacity-60">{retryingId === job.id ? 'Requeuing…' : 'Retry job'}</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
