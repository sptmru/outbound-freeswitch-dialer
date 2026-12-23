import { callOutcomes, type AgentHistoryResponse } from "@outbound-dialer/shared";
import { useEffect, useState } from "react";
import { PhoneIncoming, PhoneOutgoing } from "lucide-react";
import { apiFetch } from "../../api";
import { getErrorMessage } from "../../lib/errors";
import { formatDuration } from "../../lib/formatters";
import { formatCallLifecycleStatus } from "../../lib/call-formatters";
import { formatOutcomeFilterOption } from "./history-formatters";

const acwHint =
  "Time between the end of this call and the start of your next call on the same day, including idle time and breaks.";
const duration = (seconds: number | null) => (seconds === null ? "—" : formatDuration(seconds));

export function AgentHistory({ refreshVersion }: { refreshVersion: number }) {
  const [data, setData] = useState<AgentHistoryResponse | null>(null);
  const [error, setError] = useState("");
  const [filters, setFilters] = useState({ from: "", to: "", direction: "", outcome: "" });
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const invalid = filters.from > filters.to;
  useEffect(() => {
    if (invalid) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ page: String(page) });
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    setError("");
    apiFetch<AgentHistoryResponse>("/agent/calls?" + query, { signal: controller.signal })
      .then((response) => {
        if (!controller.signal.aborted) setData(response);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(getErrorMessage(reason, "Could not load call history"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [filters, invalid, page, refreshVersion]);
  const from = filters.from || data?.from || "";
  const to = filters.to || data?.to || "";
  function update(change: Partial<typeof filters>) {
    setLoading(true);
    setFilters({ ...filters, ...change });
    setPage(1);
  }
  const summary = data?.summary;
  const pages = data ? Math.max(1, Math.ceil(data.summary.total / data.pageSize)) : 1;
  return (
    <section className="panel agent-history" aria-label="My calls">
      <div className="history-filters">
        <label>
          From
          <input
            type="date"
            value={from}
            onChange={(event) =>
              update(
                event.target.value
                  ? { from: event.target.value, to: to || event.target.value }
                  : { from: "", to: "" }
              )
            }
          />
        </label>
        <label>
          To
          <input
            type="date"
            value={to}
            onChange={(event) =>
              update(
                event.target.value
                  ? { from: from || event.target.value, to: event.target.value }
                  : { from: "", to: "" }
              )
            }
          />
        </label>
        <label>
          Direction
          <select value={filters.direction} onChange={(event) => update({ direction: event.target.value })}>
            <option value="">All directions</option>
            <option value="inbound">Inbound</option>
            <option value="outbound">Outbound</option>
          </select>
        </label>
        <label>
          Outcome
          <select value={filters.outcome} onChange={(event) => update({ outcome: event.target.value })}>
            <option value="">All outcomes</option>
            {callOutcomes.map((value) => (
              <option key={value} value={value}>
                {formatOutcomeFilterOption(value)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="secondary-action compact-action"
          onClick={() => update({ from: "", to: "" })}
        >
          Today
        </button>
      </div>
      {invalid ? (
        <p role="alert">From must be on or before To.</p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : loading ? (
        <p role="status">Loading calls…</p>
      ) : (
        data &&
        summary && (
          <>
            <dl className="agent-totals">
              {Object.entries({
                "Total calls": summary.total,
                Inbound: summary.inbound,
                Outbound: summary.outbound,
                "Avg. wait": duration(summary.averageWaitSeconds),
                "Total talk": duration(summary.totalTalkSeconds),
                "Avg. talk": duration(summary.averageTalkSeconds),
                "Total ACW (estimated)": duration(summary.totalEstimatedAcwSeconds)
              }).map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <div className="agent-history-scroll">
              <table aria-label="Personal call history">
                <thead>
                  <tr>
                    <th>Time ({data.timeZone})</th>
                    <th>Direction</th>
                    <th>Contact</th>
                    <th>Wait time</th>
                    <th>Talk time</th>
                    <th title={acwHint}>ACW (estimated)</th>
                    <th>Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((call) => (
                    <tr key={call.id}>
                      <td>
                        {new Date(call.createdAt).toLocaleString(undefined, {
                          timeZone: data.timeZone,
                          dateStyle: "short",
                          timeStyle: "medium"
                        })}
                      </td>
                      <td>
                        {call.direction === "inbound" ? (
                          <>
                            <PhoneIncoming size={15} /> Inbound
                          </>
                        ) : (
                          <>
                            <PhoneOutgoing size={15} /> Outbound
                          </>
                        )}
                      </td>
                      <td>
                        <strong>{call.leadName}</strong>
                        <small>{call.phoneNumber}</small>
                      </td>
                      <td>{duration(call.waitSeconds)}</td>
                      <td>{duration(call.talkSeconds)}</td>
                      <td>{duration(call.estimatedAcwSeconds)}</td>
                      <td>
                        <b className={`outcome-badge outcome-${call.outcome ?? call.state}`}>
                          {call.outcome
                            ? formatOutcomeFilterOption(call.outcome)
                            : formatCallLifecycleStatus(call.state, call.outcome)}
                        </b>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!data.items.length && <p>No calls found for these filters.</p>}
            <small>
              Wait time is the caller’s time in queue. Estimated ACW includes idle time and breaks until your
              next call that day. A dash means no measurement is available.
            </small>
            <div className="pagination-controls">
              <button
                className="secondary-action compact-action"
                disabled={page <= 1}
                onClick={() => {
                  setLoading(true);
                  setPage(page - 1);
                }}
              >
                Previous
              </button>
              <span>
                Page {page} of {pages}
              </span>
              <button
                className="secondary-action compact-action"
                disabled={page >= pages}
                onClick={() => {
                  setLoading(true);
                  setPage(page + 1);
                }}
              >
                Next
              </button>
            </div>
          </>
        )
      )}
    </section>
  );
}
