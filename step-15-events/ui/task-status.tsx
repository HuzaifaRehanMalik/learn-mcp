// TaskStatus (step 14): progress of a sales report task, then the finished report.
// It starts from get_report_status's result and, while the report is still being built, asks again every
// few seconds through the host (app.callServerTool). It stops as soon as the run reaches an end state.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { money, readResult, Shell, useTool } from "./shared";

type Report = {
  period: { from: string; to: string };
  total: { orders: number; units: number; revenue: number };
  by_month: { month: string; orders: number; units: number; revenue: number }[];
  top_products: { product: string; units: number; revenue: number }[];
  top_customers: { customer: string; orders: number; revenue: number }[];
};
type Status = {
  run_id: string;
  workflow_status: string;
  report_status: string;
  current_step: string;
  error: string | null;
  question: string | null;
  summary: string | null;
  report: Report | null;
};

const FINISHED = ["awaiting_approval", "published", "refused", "expired", "cancelled", "failed"];
const POLL_MS = 3000;
const LABEL: Record<string, string> = {
  running: "Building",
  awaiting_approval: "Built, waiting for an admin to approve",
  published: "Published",
  refused: "Stopped",
  expired: "Expired",
  cancelled: "Cancelled",
  failed: "Failed",
};

// "read page 2 of 3" becomes a bar; any other step shows as text only.
function progress(step: string): number | null {
  const m = /page (\d+) of (\d+)/.exec(step);
  return m ? Math.min(1, Number(m[1]) / Math.max(1, Number(m[2]))) : null;
}

function TaskStatus() {
  const state = useTool<Status>("TaskStatus");
  const [view, setView] = useState<Status | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (state.data) setView(state.data); }, [state.data]);

  const runId = view?.run_id;
  const done = view ? FINISHED.includes(view.report_status) : false;
  useEffect(() => {
    if (!state.app || !runId || done) return;
    const timer = setTimeout(async () => {
      try {
        const { data, error } = readResult<Status>(await state.app!.callServerTool({ name: "get_report_status", arguments: { run_id: runId } }));
        if (data) { setView(data); setErr(null); } else setErr(error);
      } catch (e) {
        setErr(`Could not check the report: ${(e as Error).message}`);
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [state.app, runId, done, view]);

  const p = view ? progress(view.current_step) : null;
  const r = view?.report;
  return (
    <Shell title="Sales report" state={state}>
      {view && (
        <>
          <p aria-live="polite"><strong>{LABEL[view.report_status] ?? view.report_status}</strong>{done ? "" : `: ${view.current_step}`}</p>
          {!done && p !== null && <progress max={1} value={p} aria-label="Progress" style={{ width: "100%" }} />}
          {view.question && <p className="muted">Waiting for your answer: {view.question}</p>}
          {view.error && view.report_status !== "running" && <p className="error">{view.error}</p>}
          {err && <p className="error" role="alert">{err}</p>}
          {r && (
            <>
              <p>
                {r.period.from} to {r.period.to}: <strong>{r.total.orders}</strong> orders, {r.total.units} units, revenue <strong>{money(r.total.revenue)}</strong>
              </p>
              <table>
                <caption className="muted">By month</caption>
                <thead><tr><th>Month</th><th>Orders</th><th>Revenue</th></tr></thead>
                <tbody>
                  {r.by_month.map((m) => (
                    <tr key={m.month}><td>{m.month}</td><td>{m.orders}</td><td>{money(m.revenue)}</td></tr>
                  ))}
                </tbody>
              </table>
              <p className="muted">
                Top product: {r.top_products[0]?.product ?? "-"}. Top customer: {r.top_customers[0]?.customer ?? "-"}.
              </p>
            </>
          )}
        </>
      )}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
